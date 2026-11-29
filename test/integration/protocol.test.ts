import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startHomebridge, until, type TestHomebridge } from '../helpers/homebridge.js';
import { RawStdio } from '../helpers/rawStdio.js';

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

describe('as a Claude Code channel (2025-era stdio)', () => {
  let session: RawStdio;

  beforeAll(async () => {
    session = new RawStdio(cli, [], env());
    const init = await session.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code-like', version: '0' } });
    expect(init.result.capabilities.experimental).toHaveProperty('claude/channel');
    expect(init.result.instructions).toMatch(/untrusted/);
    session.notify('notifications/initialized');
  });

  it('offers the ten tools', async () => {
    const reply = await session.request('tools/list');
    expect(reply.result.tools.map((t: any) => t.name).sort()).toEqual(
      ['claim_event', 'get_accessory', 'list_accessories', 'list_event_types', 'list_watches', 'recent_events', 'set_accessory', 'unwatch_event', 'wait_for_event', 'watch_event'].sort(),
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
    expect(events[0].meta.accessory_id).toMatch(/^[0-9a-f]{8}$/);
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

describe('protocol era on stdio', () => {
  // Claude Code only delivers channel messages on a connection opened the 2025 way. A real session
  // showed "this connection's protocol version has no channel delivery path" when the server also
  // accepted the 2026-07-28 opening, so a channel connection must not offer it.
  const negotiated = async (args: string[]) => {
    const client = new Client({ name: 'era-probe', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: [cli, ...args], env: env(), stderr: 'ignore' }));
    try {
      return { version: client.getNegotiatedProtocolVersion() ?? '', channel: 'claude/channel' in (client.getServerCapabilities()?.experimental ?? {}) };
    } finally {
      await client.close();
    }
  };

  it('a channel connection speaks only the 2025 era, where Claude Code delivers channel messages', async () => {
    const r = await negotiated([]);
    expect(r.channel).toBe(true);
    expect(r.version).toMatch(/^2025-/);
  });

  const discover = async (args: string[]) => {
    const session = new RawStdio(cli, args, env());
    try {
      return await session.request('server/discover', {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      });
    } finally {
      await session.close().catch(() => {});
    }
  };

  it('a channel connection refuses the 2026 opening, so the client falls back to the era that has channels', async () => {
    const reply = await discover([]);
    expect(reply.error).toMatchObject({ code: -32601 });
  });

  it('without the channel, the 2026 revision is served', async () => {
    const reply = await discover(['--no-channel']);
    expect(reply.result.supportedVersions).toContain('2026-07-28');
    expect(reply.result.capabilities.extensions).toHaveProperty('io.modelcontextprotocol/events');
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

      const filter = { accessory: 'Hall Motion' };
      const start = (await client.request({ method: 'events/poll', params: { name: 'sensor.cleared', arguments: filter, cursor: null } }, Any)) as any;
      await hb.control('Hall Motion', false);
      let polled: any;
      await until(
        async () => {
          polled = await client.request({ method: 'events/poll', params: { name: 'sensor.cleared', arguments: filter, cursor: start.cursor } }, Any);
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
      expect(tools.tools.map((t) => t.name).sort()).toEqual(['claim_event', 'get_accessory', 'list_accessories', 'list_event_types', 'recent_events', 'set_accessory', 'wait_for_event']);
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
