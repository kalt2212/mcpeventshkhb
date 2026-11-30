import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.js';
import { MAX_WAITS_PER_ACCOUNT, startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import { rawPost } from './helpers/rawHttp.js';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const TOKENS = { alice: 'alice-token-0123456789', bob: 'bob-token-0123456789ab' };

describe('wait_for_event concurrency cap', () => {
  let source: FakeSource;
  let hub: Hub;
  let url: URL;
  let close: () => Promise<void>;
  let door: Accessory;
  const clients: Client[] = [];

  const connect = async (who: keyof typeof TOKENS) => {
    const client = new Client({ name: who, version: '0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKENS[who]}` } } }));
    clients.push(client);
    return client;
  };

  // A raw tools/call for wait_for_event, so the status code can be read directly (the MCP client would throw on 429).
  const rawWait = (token: string, timeoutSeconds: number) =>
    rawPost(
      url.toString(),
      { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}` },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_event', arguments: { event: 'sensor.triggered', timeoutSeconds } } }),
    );

  beforeEach(async () => {
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [TOKENS.alice, { name: 'alice', role: 'control' }],
      [TOKENS.bob, { name: 'bob', role: 'control' }],
    ]);
    const started = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, version: '0' });
    url = new URL(`http://127.0.0.1:${started.port}/mcp`);
    close = started.close;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    await close();
  });

  it('refuses the wait that would go past the per-account cap with 429', async () => {
    // Fill the account's allowance with waits that stay open until an event arrives.
    const open: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_WAITS_PER_ACCOUNT; i++) {
      const c = await connect('alice');
      open.push(c.callTool({ name: 'wait_for_event', arguments: { event: 'sensor.triggered', timeoutSeconds: 60 } }).catch(() => undefined));
    }
    await tick(300);
    const refused = await rawWait(TOKENS.alice, 1);
    expect(refused.status).toBe(429);
    // The owner's other accounts are not affected by alice's waits.
    const other = await rawWait(TOKENS.bob, 1);
    expect(other.status).toBe(200);
    // Release the held waits; the account is then allowed to wait again.
    source.change(door.id, 'ContactSensorState', 1);
    await Promise.all(open);
    await tick(100);
    const after = await rawWait(TOKENS.alice, 1);
    expect(after.status).toBe(200);
  }, 20_000);

  it('does not count or refuse calls other than wait_for_event', async () => {
    const open: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_WAITS_PER_ACCOUNT; i++) {
      const c = await connect('alice');
      open.push(c.callTool({ name: 'wait_for_event', arguments: { event: 'sensor.triggered', timeoutSeconds: 60 } }).catch(() => undefined));
    }
    await tick(300);
    const alice = await connect('alice');
    const listed = await alice.listTools();
    expect(listed.tools.length).toBeGreaterThan(0);
    source.change(door.id, 'ContactSensorState', 1);
    await Promise.all(open);
  }, 20_000);
});
