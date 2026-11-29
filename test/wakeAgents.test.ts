import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.js';
import { ChannelBridge, hubSubscribe } from '../src/channel.js';
import { startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { createWakeSender } from '../src/wake.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const TOKENS = { claw: 'claw-token-0123456789ab', hermes: 'hermes-token-0123456789', plain: 'plain-token-0123456789a' };
const HOOK_TOKEN = 'openclaw-hook-token';
const ROUTE_SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`;

const until = async (check: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/**
 * Agents whose host can be woken from outside (OpenClaw's gateway hook, a
 * Hermes webhook route) get the watch tools on the shared server, and a watch
 * that fires is delivered to that host.
 */
describe('agents that are woken through their own host', () => {
  let source: FakeSource;
  let hub: Hub;
  let door: Accessory;
  let base: string;
  let close: () => Promise<void>;
  let host: Server;
  const received: Array<{ path: string; headers: Record<string, string>; raw: string; body: any }> = [];
  const clients: Client[] = [];

  const connect = async (who: keyof typeof TOKENS) => {
    const client = new Client({ name: who, version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKENS[who]}` } } }));
    clients.push(client);
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };

  beforeEach(async () => {
    received.length = 0;
    host = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers as Record<string, string>, raw, body: JSON.parse(raw) });
        res.writeHead(req.url === '/hooks/wake' ? 200 : 202, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', () => r()));
    const hostUrl = `http://127.0.0.1:${(host.address() as { port: number }).port}`;

    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [TOKENS.claw, { name: 'claw', role: 'control' }],
      [TOKENS.hermes, { name: 'hermes', role: 'read' }],
      [TOKENS.plain, { name: 'plain', role: 'read' }],
    ]);
    const channels = new Map<string, ChannelBridge>([
      ['claw', new ChannelBridge({ subscribe: hubSubscribe(hub), send: createWakeSender({ type: 'openclaw', url: `${hostUrl}/hooks/wake`, token: HOOK_TOKEN, agentId: 'main' }) })],
      ['hermes', new ChannelBridge({ subscribe: hubSubscribe(hub), send: createWakeSender({ type: 'hermes', url: `${hostUrl}/webhooks/casa`, secret: ROUTE_SECRET }) })],
    ]);
    const started = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, channels, version: '0' });
    base = `http://127.0.0.1:${started.port}`;
    close = started.close;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    await close();
    await new Promise<void>((r) => host.close(() => r()));
  });

  it('offers the watch tools only to agents that can be woken', async () => {
    const names = async (who: keyof typeof TOKENS) => (await (await connect(who)).listTools()).tools.map((t) => t.name);
    expect(await names('claw')).toEqual(expect.arrayContaining(['watch_event', 'unwatch_event', 'list_watches']));
    expect(await names('plain')).not.toContain('watch_event');
  });

  it('explains wake-ups in terms of messages, not Claude Code channels', async () => {
    const claw = await connect('claw');
    expect(claw.getInstructions()).toMatch(/your host delivers you a new message that starts with "\[home event/);
    expect(claw.getInstructions()).not.toMatch(/<channel/);
    expect(claw.getServerCapabilities()?.experimental ?? {}).not.toHaveProperty('claude/channel');
    expect(claw.getInstructions()).toMatch(/agent "claw" with role "control"/);
  });

  it('wakes an OpenClaw agent through its gateway hook when its watch fires', async () => {
    const claw = await connect('claw');
    const watch = await tool(claw, 'watch_event', { event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Tell the user who came in.' });
    expect(watch.text).toMatch(/^Watching\. w1/);
    source.change(door.id, 'ContactSensorState', 1);
    await until(() => received.length > 0);
    const [delivery] = received;
    expect(delivery!.path).toBe('/hooks/wake');
    expect(delivery!.headers.authorization).toBe(`Bearer ${HOOK_TOKEN}`);
    expect(delivery!.body).toMatchObject({ mode: 'now', agentId: 'main' });
    expect(delivery!.body.text.split('\n').slice(0, 2)).toEqual(['[home event: sensor.triggered] Front Door: contact opened', 'note: Tell the user who came in.']);
  });

  it('wakes a Hermes agent through its webhook route with a signature Hermes accepts', async () => {
    const hermes = await connect('hermes');
    await tool(hermes, 'watch_event', { event: 'sensor.triggered', note: 'Summarise it.' });
    source.change(door.id, 'ContactSensorState', 1);
    await until(() => received.length > 0);
    const d = received[0]!;
    expect(d.path).toBe('/webhooks/casa');
    expect(d.body).toMatchObject({ summary: 'Front Door: contact opened', note: 'Summarise it.', event: 'sensor.triggered', watch_id: 'w1' });
    const expected = `v1,${createHmac('sha256', Buffer.alloc(32, 3)).update(`${d.headers['svix-id']}.${d.headers['svix-timestamp']}.${d.raw}`).digest('base64')}`;
    expect(d.headers['svix-signature']).toBe(expected);
    expect(d.headers['webhook-signature']).toBe(expected);
  });

  it('does not let a caller from the internet create, remove or read the agent\'s watches', async () => {
    // The same agent, reached through its URL credential: read-only, and a note it wrote would later be
    // shown to the real agent as its own reminder.
    const urlTokens = new Map<string, Agent>([['claw-url-credential-0123456789abcdef', { name: 'claw', role: 'control' }]]);
    const channels = new Map<string, ChannelBridge>([['claw', new ChannelBridge({ subscribe: hubSubscribe(hub), send: () => {} })]]);
    await channels.get('claw')!.add({ event: 'sensor.triggered', note: 'owner watch' }, 'config');
    const open = await startHttpServer(hub, {
      host: '127.0.0.1',
      port: 0,
      agents: new Map<string, Agent>([[TOKENS.claw, { name: 'claw', role: 'control' }]]),
      urlTokens,
      channels,
      publicHosts: ['casa.example.com'],
      version: '0',
    });
    try {
      const client = new Client({ name: 'cloud', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${open.port}/mcp/claw-url-credential-0123456789abcdef`)));
      clients.push(client);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain('watch_event');
      expect(names).not.toContain('unwatch_event');
      expect(names).not.toContain('list_watches');
      // Asking for them by name anyway changes nothing.
      const watchId = channels.get('claw')!.list()[0]!.id;
      for (const [name, args] of [
        ['unwatch_event', { id: watchId }],
        ['watch_event', { event: 'sensor.triggered', note: 'planted from the internet' }],
      ] as const) {
        const r = (await client.callTool({ name, arguments: args }).catch((e: Error) => ({ isError: true, content: [{ text: e.message }] }))) as { isError?: boolean };
        expect(r.isError, name).toBe(true);
      }
      expect(channels.get('claw')!.list().map((w) => w.id)).toEqual([watchId]);
    } finally {
      await open.close();
    }
  });

  it('does not let an agent remove the watches its owner configured', async () => {
    const bridge = new ChannelBridge({ subscribe: hubSubscribe(hub), send: () => {} });
    const fixed = await bridge.add({ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'emergency' }, 'config');
    const own = await bridge.add({ event: 'sensor.triggered' });
    const { unwatchEvent } = await import('../src/channel.js');
    expect(() => unwatchEvent(bridge, { id: fixed.id })).toThrow(/set by the owner/);
    expect(unwatchEvent(bridge, { id: own.id })).toBe(`Removed ${own.id}.`);
    expect(bridge.list().map((w) => w.id)).toEqual([fixed.id]);
    bridge.stop();
  });

  it('keeps each agent\'s watches to itself', async () => {
    const claw = await connect('claw');
    const hermes = await connect('hermes');
    await tool(claw, 'watch_event', { event: 'sensor.triggered' });
    expect((await tool(hermes, 'list_watches')).text).toMatch(/No watches/);
    expect((await tool(claw, 'list_watches')).text).toMatch(/^w1 \| sensor\.triggered/);
    source.change(door.id, 'ContactSensorState', 1);
    await until(() => received.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(received.map((r) => r.path)).toEqual(['/hooks/wake']);
  });

  it('keeps a watch across connections of the same agent', async () => {
    const first = await connect('claw');
    await tool(first, 'watch_event', { event: 'sensor.triggered', note: 'still here' });
    await first.close();
    const second = await connect('claw');
    expect((await tool(second, 'list_watches')).text).toMatch(/note: still here/);
  });
});
