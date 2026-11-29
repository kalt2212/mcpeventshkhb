import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { ChannelBridge, hubSubscribe } from '../src/channel.js';
import { Hub } from '../src/hub.js';
import { buildServer } from '../src/mcp/server.js';
import { listAccessories, listEventTypes, recentEvents, waitForEvent } from '../src/tools.js';
import { wakeText } from '../src/wake.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

/**
 * Everything an agent reads costs tokens, and the tool list and instructions
 * are paid by every session whether or not it ever touches the home. These
 * budgets keep that cost from creeping back up. The estimate is the usual
 * rule of thumb of four characters per token.
 */
const tokens = (s: string) => Math.ceil(s.length / 4);

async function fixedCost(opts: { channel: boolean; wakeStyle?: 'channel' | 'message' }) {
  const hub = new Hub({ source: new FakeSource() });
  const channel = opts.channel ? new ChannelBridge({ subscribe: hubSubscribe(hub), send: () => {} }) : undefined;
  const mcp = buildServer(hub, { version: '0', agent: { name: 'salon', role: 'control' }, ...(channel ? { channel, wakeStyle: opts.wakeStyle ?? 'channel' } : {}) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name: 'budget', version: '0' });
  await client.connect(b);
  const tools = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  const cost = { tools: tokens(JSON.stringify(tools)), instructions: tokens(client.getInstructions() ?? ''), count: tools.length };
  await client.close();
  return cost;
}

describe('token budget', () => {
  // Before trimming this was about 1800 tokens (1400 of tool list and 400 of instructions).
  it('a session with the channel pays at most ~1400 tokens for having the server connected', async () => {
    const c = await fixedCost({ channel: true });
    expect(c.count).toBe(10);
    expect(c.tools).toBeLessThanOrEqual(1120);
    expect(c.instructions).toBeLessThanOrEqual(290);
  });

  it('a session woken through its own host pays about the same', async () => {
    const c = await fixedCost({ channel: true, wakeStyle: 'message' });
    expect(c.tools + c.instructions).toBeLessThanOrEqual(1420);
  });

  // Before trimming: about 1330.
  it('a plain session pays at most ~1000', async () => {
    const c = await fixedCost({ channel: false });
    expect(c.count).toBe(7);
    expect(c.tools + c.instructions).toBeLessThanOrEqual(1020);
  });

  // Before trimming: about 880.
  it('describing the event types costs a few hundred tokens, not a schema dump', () => {
    expect(tokens(listEventTypes())).toBeLessThanOrEqual(260);
  });

  // Before trimming: about 100.
  it('a wake-up message is a few dozen tokens', () => {
    const text = wakeText('Front Door: contact opened\nnote: Tell the user.', { event: 'sensor.triggered', event_id: '9f2c1a7b-42', accessory_id: '06fd00e9', watch_id: 'w1' });
    expect(tokens(text)).toBeLessThanOrEqual(45);
  });

  it('an event returned by a tool is small and uses the short accessory id', async () => {
    const source = new FakeSource();
    const door = source.add({ ...fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0), id: '06fd00e9'.padEnd(64, 'a') });
    const hub = new Hub({ source });
    const waiting = waitForEvent(hub, { event: 'sensor.triggered', timeoutSeconds: 5 });
    source.change(door.id, 'ContactSensorState', 1);
    const text = await waiting;
    expect(tokens(text)).toBeLessThanOrEqual(85);
    expect(JSON.parse(text).data.accessoryId).toBe('06fd00e9');
    expect(tokens(recentEvents(hub, { limit: 1 }))).toBeLessThanOrEqual(30);
  });

  it('a large home is listed in pages, not all at once', () => {
    const source = new FakeSource();
    for (let i = 0; i < 150; i++) source.add({ ...fakeAccessory(`Lamp ${i}`, 'Lightbulb', 'On', 0, { room: `Room ${i % 5}` }), id: String(i).padStart(8, '0').padEnd(64, 'b') });
    const hub = new Hub({ source });
    const all = listAccessories(hub, {});
    expect(all.split('\n').length).toBeLessThanOrEqual(63);
    expect(all).toMatch(/90 more\. Narrow with room or type, or pass offset=60\./);
    expect(tokens(all)).toBeLessThanOrEqual(900);
    const next = listAccessories(hub, { offset: 120 });
    expect(next).toMatch(/Lamp 149/);
    expect(next).not.toMatch(/more\. Narrow/);
    expect(listAccessories(hub, { room: 'room 1' }).split('\n')).toHaveLength(31);
    // Past the end there is nothing to list, and it says so instead of returning a bare header.
    expect(listAccessories(hub, { offset: 500 })).toBe('No accessories from offset 500: there are 150.');
  });
});
