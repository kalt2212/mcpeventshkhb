import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startHomebridge, until, type TestHomebridge } from '../helpers/homebridge.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');
const Any = z.any();

let hb: TestHomebridge;
const env = () => ({ ...process.env, HOMEBRIDGE_URL: hb.url, HOMEBRIDGE_USERNAME: hb.username, HOMEBRIDGE_PASSWORD: hb.password }) as Record<string, string>;

beforeAll(async () => {
  hb = await startHomebridge();
});
afterAll(async () => {
  await hb?.stop();
});

/** Speaks newline-delimited JSON-RPC to the CLI the way a 2025-era client such as Claude Code does. */
class RawStdio {
  readonly messages: any[] = [];
  private child: ChildProcess;
  private nextId = 1;

  constructor(args: string[] = []) {
    this.child = spawn('node', [cli, ...args], { env: env(), stdio: ['pipe', 'pipe', 'ignore'] });
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      if (line.trim()) this.messages.push(JSON.parse(line));
    });
  }

  notify(method: string, params?: unknown) {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    await until(() => this.messages.some((m) => m.id === id), 10_000, `the reply to ${method}`);
    return this.messages.find((m) => m.id === id);
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const reply = await this.request('tools/call', { name, arguments: args });
    return { text: reply.result.content[0].text, isError: Boolean(reply.result.isError) };
  }

  channelEvents() {
    return this.messages.filter((m) => m.method === 'notifications/claude/channel').map((m) => m.params);
  }

  /** Closes stdin and reports the exit code, the way a client ends a stdio session. */
  async close(): Promise<number | null> {
    const exited = new Promise<number | null>((resolve) => this.child.once('exit', resolve));
    this.child.stdin!.end();
    const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5000))]);
    if (code === 'timeout') {
      this.child.kill('SIGKILL');
      throw new Error('the server did not exit after stdin closed');
    }
    return code;
  }
}

describe('as a Claude Code channel (2025-era stdio)', () => {
  let session: RawStdio;

  beforeAll(async () => {
    session = new RawStdio();
    const init = await session.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code-like', version: '0' } });
    expect(init.result.capabilities.experimental).toHaveProperty('claude/channel');
    expect(init.result.instructions).toMatch(/untrusted/);
    session.notify('notifications/initialized');
  });

  it('offers the nine tools', async () => {
    const reply = await session.request('tools/list');
    expect(reply.result.tools.map((t: any) => t.name).sort()).toEqual(
      ['get_accessory', 'list_accessories', 'list_event_types', 'list_watches', 'recent_events', 'set_accessory', 'unwatch_event', 'wait_for_event', 'watch_event'].sort(),
    );
  });

  it('lists the real accessories', async () => {
    const { text } = await session.tool('list_accessories');
    expect(text).toMatch(/\| Front Door \| ContactSensor \|/);
    expect(text).toMatch(/\| Back Lock \| LockMechanism \| .*\[protected\]/);
  });

  it('wakes the session when a watched door opens, with the note', async () => {
    const watch = await session.tool('watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Tell the user the front door opened.' });
    expect(watch.text).toMatch(/^Watching\. w\d+/);
    await hb.control('Hall Motion', true);
    await hb.control('Front Door', 1);
    await until(() => session.channelEvents().length > 0, 5000, 'the channel event');
    const events = session.channelEvents();
    expect(events).toHaveLength(1);
    expect(events[0].content).toBe('Front Door: contact opened\nnote: Tell the user the front door opened.');
    expect(events[0].meta).toMatchObject({ event: 'sensor.triggered' });
    expect(events[0].meta.accessory_id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('controls a lamp but refuses the lock', async () => {
    const lamp = await session.tool('set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true });
    expect(lamp).toMatchObject({ isError: false });
    expect(lamp.text).toMatch(/On=(1|true)/);
    const lock = await session.tool('set_accessory', { accessory: 'Back Lock', characteristic: 'LockTargetState', value: 0 });
    expect(lock.isError).toBe(true);
    expect(lock.text).toMatch(/--allow-security-control/);
  });

  it('wait_for_event returns the next matching event', async () => {
    const waiting = session.tool('wait_for_event', { event: 'sensor.triggered', arguments: { kinds: ['leak'] }, timeoutSeconds: 10 });
    await new Promise((r) => setTimeout(r, 300));
    await hb.control('Kitchen Leak', 1);
    const got = JSON.parse((await waiting).text);
    expect(got).toMatchObject({ name: 'sensor.triggered', data: { kind: 'leak', accessoryName: 'Kitchen Leak' } });
  });

  it('exits cleanly when the client closes stdin', async () => {
    expect(await session.close()).toBe(0);
  });
});

describe('MCP Events over stdio with the SDK client', () => {
  it('polls and streams real changes', async () => {
    const client = new Client({ name: 'events-client', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: [cli], env: env(), stderr: 'ignore' }));
    try {
      expect(client.getServerCapabilities()?.extensions).toHaveProperty('io.modelcontextprotocol/events');
      const list = (await client.request({ method: 'events/list' }, Any)) as any;
      expect(list.events).toHaveLength(5);

      const start = (await client.request({ method: 'events/poll', params: { name: 'sensor.cleared', cursor: null } }, Any)) as any;
      await hb.control('Hall Motion', false);
      let polled: any;
      await until(
        async () => {
          polled = await client.request({ method: 'events/poll', params: { name: 'sensor.cleared', cursor: start.cursor } }, Any);
          return polled.events.length > 0;
        },
        5000,
        'the polled event',
      );
      expect(polled.events[0]).toMatchObject({ name: 'sensor.cleared', data: { accessoryName: 'Hall Motion', kind: 'motion' } });
      expect(polled.nextPollMs).toBe(2000);

      const pushed: any[] = [];
      client.setNotificationHandler('notifications/events/active', { params: Any }, (p: any) => void pushed.push({ active: p }));
      client.setNotificationHandler('notifications/events/event', { params: Any }, (p: any) => void pushed.push({ event: p }));
      const abort = new AbortController();
      const stream = client.request({ method: 'events/stream', params: { name: 'accessory.changed', arguments: { accessory: 'Desk Lamp' }, cursor: null } }, Any, { signal: abort.signal }).catch(() => undefined);
      await until(() => pushed.some((p) => p.active), 5000, 'the stream confirmation');
      await hb.control('Desk Lamp', false);
      await until(() => pushed.some((p) => p.event), 5000, 'the pushed event');
      const event = pushed.find((p) => p.event).event;
      expect(event).toMatchObject({ name: 'accessory.changed', data: { accessoryName: 'Desk Lamp', characteristic: 'On' } });
      expect(typeof event.cursor).toBe('string');
      abort.abort();
      await stream;
    } finally {
      await client.close();
    }
  });
});

describe('HTTP mode', () => {
  const token = 'integration-token-0123456789';
  let child: ChildProcess;
  let url: string;

  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    url = `http://127.0.0.1:${port}/mcp`;
    child = spawn('node', [cli, '--http', '--port', String(port)], { env: { ...env(), HOMEBRIDGE_EVENTS_TOKEN: token }, stdio: 'ignore' });
    await until(async () => (await fetch(url, { method: 'POST' })).status === 401, 10_000, 'the HTTP server');
  });
  afterAll(() => {
    child?.kill('SIGKILL');
  });

  it('rejects requests without the bearer token', async () => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const wrong = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: '{}' });
    expect(wrong.status).toBe(401);
  });

  it('serves tools and event polling to an authenticated client, without the channel tools', async () => {
    const client = new Client({ name: 'http-client', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual(['get_accessory', 'list_accessories', 'list_event_types', 'recent_events', 'set_accessory', 'wait_for_event']);
      const start = (await client.request({ method: 'events/poll', params: { name: 'sensor.triggered', cursor: null } }, Any)) as any;
      await hb.control('Front Door', 0);
      await new Promise((r) => setTimeout(r, 2200));
      await hb.control('Front Door', 1);
      let polled: any;
      await until(
        async () => {
          polled = await client.request({ method: 'events/poll', params: { name: 'sensor.triggered', arguments: { kinds: ['contact'] }, cursor: start.cursor } }, Any);
          return polled.events.length > 0;
        },
        5000,
        'the polled event over HTTP',
      );
      expect(polled.events[0].data.summary).toBe('Front Door: contact opened');
    } finally {
      await client.close();
    }
  });
});
