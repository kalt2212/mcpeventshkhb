import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHomebridge, until, type TestHomebridge } from '../helpers/homebridge.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { PATH: process.env.PATH ?? '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...env } }, (error, out, err) => {
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err });
    });
  });
}

/**
 * The path a new user follows, on a real Homebridge: init writes the
 * configuration, doctor checks it, the server starts from exactly what init
 * wrote, the agent asks to be woken, and the watch outlives a restart.
 */
describe('from nothing to an agent that is woken, and stays woken after a restart', () => {
  let hb: TestHomebridge;
  let dir: string;
  let conf: string;
  let receiver: Server;
  let wakeUrl: string;
  let wakes: Array<{ auth: string | undefined; body: any }>;
  let server: ChildProcess | undefined;
  let port: number;
  let serverArgs: string[];
  let env: Record<string, string>;

  const start = async () => {
    server = spawn('node', [cli, ...serverArgs, '--port', String(port)], { env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } as Record<string, string>, stdio: 'ignore' });
    await until(async () => (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' })).status === 401, 15_000, 'the shared server');
  };
  const stop = async () => {
    const child = server;
    server = undefined;
    // A server that already died is not waited for: its exit event will not come again.
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await gone;
  };
  const agent = async () => {
    const client = new Client({ name: 'agent', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${env.HB_TOKEN_AGENT}` } } }));
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };
  /** Opens the door as a fresh event: closed long enough to get past the debounce, then open. */
  const openDoor = async () => {
    await hb.control('Front Door', 0);
    await new Promise((r) => setTimeout(r, 2300));
    await hb.control('Front Door', 1);
  };

  beforeAll(async () => {
    hb = await startHomebridge();
    dir = await mkdtemp(path.join(tmpdir(), 'hb-setup-'));
    conf = path.join(dir, 'conf');
    wakes = [];
    receiver = createHttpServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (req.method === 'POST') wakes.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(req.method === 'POST' ? 200 : 404).end('{}');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    wakeUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/wake`;
    port = await freePort();
    serverArgs = ['--http', '--env-file', path.join(conf, 'server.env'), '--config', path.join(conf, 'agents.json'), '--state', path.join(conf, 'state.json')];
  });
  afterAll(async () => {
    await stop();
    receiver?.close();
    await hb?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('init writes a configuration and tells what to do next', async () => {
    const { code, out } = await run(['init', '--for', 'webhook', '--wake-url', wakeUrl, '--dir', conf, '--homebridge-url', hb.url, '--homebridge-user', hb.username], { HOMEBRIDGE_PASSWORD: hb.password });
    expect(code).toBe(0);
    expect(out).toContain(`homebridge-events-mcp doctor ${serverArgs.join(' ')}`);
    env = Object.fromEntries(
      readFileSync(path.join(conf, 'server.env'), 'utf8')
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    expect(out).not.toContain(env.HB_TOKEN_AGENT);
    // The unit init wrote is one systemd accepts.
    const unit = path.join(conf, 'homebridge-events-mcp.service');
    const verified = await new Promise<string>((resolve) => execFile('systemd-analyze', ['verify', unit], (_e, o, e) => resolve(`${o}${e}`)));
    expect(verified).not.toMatch(/homebridge-events-mcp\.service:\d+/);
  });

  it('doctor passes on what init wrote, against the real Homebridge', async () => {
    const { code, out } = await run(['doctor', ...serverArgs, '--port', String(port)]);
    expect(out).toMatch(/Signed in to Homebridge at http:\/\/127\.0\.0\.1:\d+ as "admin"/);
    expect(out).toMatch(/7 accessories, of which 3 sensors \(doors, motion, leak, smoke\) and 1 protected/);
    expect(out).toMatch(/The shared server is not running yet/);
    expect(out).toMatch(/The wake-up target answers at http:\/\/127\.0\.0\.1:\d+ for agent "agent", but the wake-up itself was not tried/);
    expect(out).toMatch(/Watches created by agents survive restarts/);
    expect(out).toMatch(/Everything needed is in place/);
    expect(out).not.toMatch(/FAIL/);
    expect(code).toBe(0);
    expect(wakes).toEqual([]);
  });

  it('doctor names what is wrong, and how to fix it, when the password is not right', async () => {
    const { code, out } = await run(['doctor', ...serverArgs], { HOMEBRIDGE_PASSWORD: 'not the password' });
    expect(code).toBe(1);
    expect(out).toMatch(/FAIL {2}Homebridge rejected the username or password\./);
    expect(out).toMatch(/-> HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD must be a user of the Homebridge web interface/);
    expect(out).toMatch(/1 problem to fix/);
  });

  it('doctor --test-wake sends one real wake-up with the configured credential', async () => {
    const { code, out } = await run(['doctor', ...serverArgs, '--port', String(port), '--test-wake']);
    expect(code).toBe(0);
    expect(out).toMatch(/Test wake-up delivered to agent "agent" through webhook/);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.auth).toBe(`Bearer ${env.WAKE_TOKEN}`);
    expect(wakes[0]!.body.text).toMatch(/^\[home\] Test from homebridge-events-mcp doctor/);
    wakes.length = 0;
  });

  it('the server starts from that configuration and wakes the agent for what it asked', async () => {
    await start();
    const client = await agent();
    try {
      expect(client.getInstructions()).toMatch(/Your watches survive restarts of this server/);
      const now = new Date();
      const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const inside = `${hhmm(new Date(now.getTime() - 3_600_000))}-${hhmm(new Date(now.getTime() + 3_600_000))}`;
      const outside = `${hhmm(new Date(now.getTime() + 2 * 3_600_000))}-${hhmm(new Date(now.getTime() + 3 * 3_600_000))}`;
      const kept = await tool(client, 'watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Front Door', during: inside }, note: 'Tell the user the door opened.' });
      expect(kept.text).toMatch(/^Watching\. w\d+/);
      const quiet = await tool(client, 'watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Front Door', during: outside }, note: 'Outside the window: must not arrive.' });
      expect(quiet.isError).toBe(false);
      const list = await tool(client, 'list_watches');
      expect(list.text).toMatch(/from config/);

      await openDoor();
      await until(() => wakes.length > 0, 8000, 'the wake-up');
      await new Promise((r) => setTimeout(r, 500));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.auth).toBe(`Bearer ${env.WAKE_TOKEN}`);
      expect(wakes[0]!.body).toMatchObject({ summary: 'Front Door: contact opened', note: 'Tell the user the door opened.', event: 'sensor.triggered' });
    } finally {
      await client.close();
    }
  });

  it('doctor now sees the server running', async () => {
    const { out } = await run(['doctor', ...serverArgs, '--port', String(port)]);
    expect(out).toMatch(new RegExp(`The shared server is running at http://127\\.0\\.0\\.1:${port}/mcp`));
  });

  it('after a restart the watch is still there, with its id and note, and still wakes the agent', async () => {
    const saved = JSON.parse(readFileSync(path.join(conf, 'state.json'), 'utf8'));
    expect(saved.agents.agent.watches.map((w: any) => w.note)).toEqual(['Tell the user the door opened.', 'Outside the window: must not arrive.']);
    const id = saved.agents.agent.watches[0].id;

    await stop();
    wakes.length = 0;
    await start();
    const client = await agent();
    try {
      const list = await tool(client, 'list_watches');
      expect(list.text).toMatch(new RegExp(`^${id} \\| sensor\\.triggered \\|.*note: Tell the user the door opened\\.$`, 'm'));
      expect(list.text).not.toMatch(/NOT ACTIVE/);

      await openDoor();
      await until(() => wakes.length > 0, 8000, 'the wake-up after the restart');
      await new Promise((r) => setTimeout(r, 500));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.body).toMatchObject({ summary: 'Front Door: contact opened', note: 'Tell the user the door opened.', watch_id: id });

      // The alarm watch that init put in the configuration works without anyone having asked for it.
      wakes.length = 0;
      await hb.control('Kitchen Leak', 0);
      await new Promise((r) => setTimeout(r, 2300));
      await hb.control('Kitchen Leak', 1);
      await until(() => wakes.length > 0, 8000, 'the alarm wake-up');
      expect(wakes[0]!.body).toMatchObject({ summary: 'Kitchen Leak: leak detected', priority: 'high' });
      expect(wakes[0]!.body.note).toMatch(/Emergency at home/);

      // And a watch the agent removes stays removed after the next restart.
      expect((await tool(client, 'unwatch_event', { id })).text).toBe(`Removed ${id}.`);
    } finally {
      await client.close();
    }
    await stop();
    await start();
    const again = await agent();
    try {
      expect((await tool(again, 'list_watches')).text).not.toMatch(new RegExp(`^${id} `, 'm'));
    } finally {
      await again.close();
    }
  });
});
