import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startHomebridge, until, type TestHomebridge } from '../helpers/homebridge.js';
import { RawStdio } from '../helpers/rawStdio.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');
const Any = z.any();
const TOKENS = { T_ALICE: 'alice-secret-0123456789', T_GUARD: 'guard-secret-0123456789', T_READER: 'reader-secret-012345678' };

/**
 * One shared server, three agents with different roles on one real Homebridge:
 *  - alice (control) is a Claude Code-style stdio session going through the bridge
 *  - guard (security) and reader (read) are plain HTTP MCP clients, as any other LLM's client would be
 */
describe('several agents sharing one home', () => {
  let hb: TestHomebridge;
  let dir: string;
  let server: ChildProcess;
  let url: string;
  let alice: RawStdio;
  let guard: Client;
  let reader: Client;

  const connect = async (token: string) => {
    const client = new Client({ name: 'agent', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };
  const poll = (client: Client, name: string, cursor: string | null, args: Record<string, unknown> = {}) =>
    client.request({ method: 'events/poll', params: { name, arguments: args, cursor } }, Any) as Promise<any>;

  beforeAll(async () => {
    hb = await startHomebridge();
    dir = await mkdtemp(path.join(tmpdir(), 'hb-agents-'));
    const config = path.join(dir, 'agents.json');
    await writeFile(
      config,
      JSON.stringify({
        agents: [
          { name: 'alice', tokenEnv: 'T_ALICE', role: 'control' },
          { name: 'guard', tokenEnv: 'T_GUARD', role: 'security' },
          { name: 'reader', tokenEnv: 'T_READER', role: 'read' },
        ],
      }),
    );
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    url = `http://127.0.0.1:${port}/mcp`;
    const env = { ...process.env, HOMEBRIDGE_URL: hb.url, HOMEBRIDGE_USERNAME: hb.username, HOMEBRIDGE_PASSWORD: hb.password, ...TOKENS } as Record<string, string>;
    server = spawn('node', [cli, '--http', '--port', String(port), '--config', config], { env, stdio: 'ignore' });
    await until(async () => (await fetch(url, { method: 'POST' })).status === 401, 15_000, 'the shared server');

    guard = await connect(TOKENS.T_GUARD);
    reader = await connect(TOKENS.T_READER);
    alice = new RawStdio(cli, ['--connect', url], { ...(process.env as Record<string, string>), HOMEBRIDGE_EVENTS_TOKEN: TOKENS.T_ALICE });
    const init = await alice.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code-like', version: '0' } });
    expect(init.result.capabilities.experimental).toHaveProperty('claude/channel');
    expect(init.result.instructions).toMatch(/agent "alice" with role "control"/);
    alice.notify('notifications/initialized');
  });

  afterAll(async () => {
    await alice?.close().catch(() => {});
    await guard?.close().catch(() => {});
    await reader?.close().catch(() => {});
    server?.kill('SIGKILL');
    await hb?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('the bridge offers the shared tools plus the watch tools', async () => {
    const reply = await alice.request('tools/list');
    expect(reply.result.tools.map((t: any) => t.name).sort()).toEqual(
      ['claim_event', 'get_accessory', 'list_accessories', 'list_event_types', 'list_watches', 'recent_events', 'set_accessory', 'unwatch_event', 'wait_for_event', 'watch_event'].sort(),
    );
    expect((await alice.tool('list_accessories')).text).toMatch(/\| Front Door \| ContactSensor \|/);
  });

  it('a mistyped watch is rejected through the bridge with suggestions', async () => {
    const r = await alice.tool('watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Frnt Door' } });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/No accessory called "Frnt Door"/);
  });

  let doorEventId = '';

  it('a physical change wakes the bridged agent through its channel', async () => {
    const watch = await alice.tool('watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Check who came in.' });
    expect(watch.text).toMatch(/^Watching\. w\d+/);
    await hb.control('Front Door', 1);
    await until(() => alice.channelEvents().length > 0, 8000, 'the channel event via the bridge');
    const event = alice.channelEvents()[0];
    expect(event.content).toBe('Front Door: contact opened\nnote: Check who came in.');
    doorEventId = event.meta.event_id;
    expect(doorEventId).toMatch(/-\d+$/);
  });

  it('only one agent gets to handle an event that several saw', async () => {
    const [a, r] = await Promise.all([alice.tool('claim_event', { eventId: doorEventId, note: 'asking the user' }), tool(guard, 'claim_event', { eventId: doorEventId })]);
    const texts = [a.text, r.text];
    expect(texts.filter((t) => t.startsWith('Claimed.'))).toHaveLength(1);
    expect(texts.filter((t) => t.startsWith('Already claimed by'))).toHaveLength(1);
    expect((await tool(reader, 'recent_events', { event: 'sensor.triggered' })).text).toMatch(/claimedBy=(alice|guard)/);
    const observer = await tool(reader, 'claim_event', { eventId: doorEventId });
    expect(observer.isError).toBe(true);
    expect(observer.text).toMatch(/read-only and cannot claim/);
  });

  it('a change made by one agent does not wake the others, and is attributed', async () => {
    const start = await poll(reader, 'accessory.changed', null);
    const set = await alice.tool('set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true });
    expect(set.isError).toBe(false);
    let everything: any;
    await until(
      async () => {
        everything = await poll(reader, 'accessory.changed', start.cursor, { includeAgentCaused: true });
        return everything.events.length > 0;
      },
      5000,
      'the lamp change to be recorded',
    );
    expect(everything.events[0].data).toMatchObject({ accessoryName: 'Desk Lamp', causedBy: 'alice' });
    expect((await poll(reader, 'accessory.changed', start.cursor)).events).toEqual([]);
  });

  it('roles are enforced for every agent, including through the bridge', async () => {
    const readOnly = await tool(reader, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: false });
    expect(readOnly.isError).toBe(true);
    expect(readOnly.text).toMatch(/read-only/);
    const noLocks = await alice.tool('set_accessory', { accessory: 'Back Lock', characteristic: 'LockTargetState', value: 0 });
    expect(noLocks.isError).toBe(true);
    expect(noLocks.text).toMatch(/not allowed to operate it/);
  });

  it('when the security agent unlocks the door, the others are told and who did it', async () => {
    const before = alice.channelEvents().length;
    await alice.tool('watch_event', { event: 'security.changed', note: 'Someone changed a lock.' });
    const unlock = await tool(guard, 'set_accessory', { accessory: 'Back Lock', characteristic: 'LockTargetState', value: 0 });
    expect(unlock.isError).toBe(false);
    await until(() => alice.channelEvents().length > before, 8000, 'the lock event via the bridge');
    const event = alice.channelEvents().at(-1);
    expect(event.content).toBe('Back Lock: unlocked\nnote: Someone changed a lock.');
    expect(event.meta).toMatchObject({ event: 'security.changed', caused_by: 'guard', priority: 'high' });
  });

  it('a bridge with a wrong token explains itself instead of hanging', async () => {
    const stranger = new RawStdio(cli, ['--connect', url], { ...(process.env as Record<string, string>), HOMEBRIDGE_EVENTS_TOKEN: 'not-a-real-token-000000' });
    try {
      await stranger.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
      stranger.notify('notifications/initialized');
      const r = await stranger.tool('list_accessories');
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/token|not reachable/i);
    } finally {
      await stranger.close().catch(() => {});
    }
  });
});
