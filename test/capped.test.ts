import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.js';
import { ChannelBridge, hubSubscribe, watchEvent } from '../src/channel.js';
import { MAX_HELD_WATCHES_PER_OWNER } from '../src/held.js';
import { startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import { rawPost } from './helpers/rawHttp.js';

const BEARER = 'claw-bearer-'.padEnd(40, 'a');
const URLCRED = 'claw-url-'.padEnd(40, 'c');
const OTHER = 'other-bearer-'.padEnd(40, 'e');
const H = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
const rpc = (id: number | undefined, method: string, params: unknown) => JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params });
const held = (forSeconds: number) => ({ accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds });

/**
 * A caller that arrives from the internet with an agent's URL credential is a
 * weaker stand-in for that agent. Whatever it does must not be able to take
 * anything away from the real agent working at home.
 */
describe('a caller from the internet cannot get in the way of the agent it stands in for', () => {
  let hub: Hub;
  let claw: ChannelBridge;
  let base: string;
  let close: () => Promise<void>;
  const local = (token: string, body: string) => rawPost(`${base}/mcp`, { ...H, authorization: `Bearer ${token}` }, body);
  const internet = (body: string) => rawPost(`${base}/mcp/${URLCRED}`, H, body);

  beforeEach(async () => {
    const source = new FakeSource();
    source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [BEARER, { name: 'claw', role: 'control' }],
      [OTHER, { name: 'other', role: 'control' }],
    ]);
    claw = new ChannelBridge({ subscribe: hubSubscribe(hub, 'claw'), send: () => {} });
    const srv = await startHttpServer(hub, {
      host: '127.0.0.1',
      port: 0,
      agents,
      urlTokens: new Map([[URLCRED, agents.get(BEARER)!]]),
      channels: new Map([['claw', claw]]),
      publicHosts: ['casa.example.com'],
      version: '0',
    });
    base = `http://127.0.0.1:${srv.port}`;
    close = srv.close;
  });
  afterEach(async () => {
    claw.stop();
    await close();
  });

  it('does not use up the agent\'s share of held-state watches', async () => {
    let last = { status: 0, body: '' };
    for (let i = 0; i < MAX_HELD_WATCHES_PER_OWNER + 1; i++) last = await internet(rpc(10 + i, 'events/poll', { name: 'state.held', arguments: held(1000 + i), cursor: null }));
    // The caller itself has run into its own limit...
    expect(last.body).toMatch(/You already hold 50 different state\.held watches/);
    // ...and the agent at home has not lost anything.
    await expect(watchEvent(claw, { event: 'state.held', arguments: held(600), note: 'tell me' })).resolves.toMatch(/^Watching\./);
    const waited = await local(BEARER, rpc(99, 'tools/call', { name: 'wait_for_event', arguments: { event: 'state.held', arguments: held(601), timeoutSeconds: 1 } }));
    expect(waited.body).toMatch(/timedOut/);
  });

  it('cannot cancel a request the agent has in flight', async () => {
    let done = false;
    const waiting = local(BEARER, rpc(7, 'tools/call', { name: 'wait_for_event', arguments: { event: 'sensor.triggered', timeoutSeconds: 2 } })).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    await internet(rpc(undefined, 'notifications/cancelled', { requestId: 7 }));
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    // It ends by itself, with its answer.
    expect((await waiting).body).toMatch(/timedOut/);
  });

  it('the agent itself can still cancel its own request from another connection', async () => {
    const started = Date.now();
    const waiting = local(BEARER, rpc(8, 'tools/call', { name: 'wait_for_event', arguments: { event: 'sensor.triggered', timeoutSeconds: 20 } }));
    await new Promise((r) => setTimeout(r, 300));
    await local(BEARER, rpc(undefined, 'notifications/cancelled', { requestId: 8 }));
    await waiting;
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('each agent has its own share of held-state watches over HTTP', () => {
  it('one agent reaching its limit is refused whichever way it asks, and the others are not', async () => {
    const source = new FakeSource();
    source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    const hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [BEARER, { name: 'claw', role: 'control' }],
      [OTHER, { name: 'other', role: 'control' }],
    ]);
    const srv = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, version: '0' });
    const post = (token: string, body: string) => rawPost(`http://127.0.0.1:${srv.port}/mcp`, { ...H, authorization: `Bearer ${token}` }, body);
    try {
      for (let i = 0; i < 50; i++) await post(BEARER, rpc(i, 'events/poll', { name: 'state.held', arguments: held(1000 + i), cursor: null }));
      const refusedPoll = await post(BEARER, rpc(100, 'events/poll', { name: 'state.held', arguments: held(5000), cursor: null }));
      expect(refusedPoll.body).toMatch(/You already hold 50/);
      const refusedWait = await post(BEARER, rpc(101, 'tools/call', { name: 'wait_for_event', arguments: { event: 'state.held', arguments: held(5001), timeoutSeconds: 1 } }));
      expect(refusedWait.body).toMatch(/You already hold 50/);

      const freePoll = await post(OTHER, rpc(1, 'events/poll', { name: 'state.held', arguments: held(5000), cursor: null }));
      expect(freePoll.body).not.toMatch(/You already hold/);
      expect(freePoll.body).toMatch(/"cursor"/);
      const freeWait = await post(OTHER, rpc(2, 'tools/call', { name: 'wait_for_event', arguments: { event: 'state.held', arguments: held(5001), timeoutSeconds: 1 } }));
      expect(freeWait.body).toMatch(/timedOut/);
    } finally {
      await srv.close();
    }
  });
});
