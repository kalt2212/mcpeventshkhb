import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Hub } from '../src/hub.js';
import { EventLog } from '../src/log.js';
import { attachEvents, SUBSCRIPTION_ID_KEY } from '../src/mcp/events.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const Any = z.any();
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('MCP Events extension', () => {
  let source: FakeSource;
  let hub: Hub;
  let client: Client;
  let door: Accessory;
  let lamp: Accessory;
  let notes: Array<{ method: string; params: Record<string, any> }>;

  const call = (method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }) =>
    client.request({ method, ...(params ? { params } : {}) }, Any, options) as Promise<any>;
  const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e: { code: number; data?: any; message: string }) => e);

  beforeEach(async () => {
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    lamp = source.add(fakeAccessory('Desk Lamp', 'Switch', 'On', 0, { format: 'bool', canWrite: true }));
    hub = new Hub({ source, log: new EventLog({ bootId: 'boot' }) });
    const mcp = new McpServer({ name: 'test', version: '0' });
    attachEvents(mcp, hub, { heartbeatMs: 60, heartbeatBounds: [50, 60_000] });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await mcp.connect(a);
    client = new Client({ name: 'c', version: '0' });
    notes = [];
    for (const m of ['active', 'event', 'heartbeat', 'error', 'terminated']) {
      client.setNotificationHandler(`notifications/events/${m}`, { params: Any }, (params: any) => {
        notes.push({ method: m, params });
      });
    }
    await client.connect(b);
  });

  afterEach(async () => {
    await client.close();
  });

  it('advertises the extension', () => {
    expect(client.getServerCapabilities()?.extensions).toHaveProperty('io.modelcontextprotocol/events');
  });

  it('lists the five event types with schemas and delivery modes', async () => {
    const r = await call('events/list');
    // resultType is stamped by the SDK on the wire and consumed by the client; the protocol test checks the raw wire.
    expect(r.events.map((e: any) => e.name)).toEqual(['sensor.triggered', 'sensor.cleared', 'security.changed', 'state.held', 'accessory.changed']);
    expect(r.events[0]).toMatchObject({ delivery: ['poll', 'push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } });
  });

  it('polls: a null cursor bootstraps, later polls return what happened since', async () => {
    const start = await call('events/poll', { name: 'sensor.triggered', cursor: null });
    expect(start).toEqual({ events: [], cursor: 'boot:0', truncated: false, hasMore: false, nextPollMs: 2000 });
    source.change(lamp.id, 'On', 1);
    source.change(door.id, 'ContactSensorState', 1);
    const next = await call('events/poll', { name: 'sensor.triggered', arguments: { accessory: 'Front Door' }, cursor: start.cursor });
    expect(next.events).toHaveLength(1);
    expect(next.events[0]).toMatchObject({ name: 'sensor.triggered', data: { summary: 'Front Door: contact opened', kind: 'contact' } });
    expect(next.events[0].eventId).toMatch(/^boot-\d+$/);
    expect(next.events[0]).not.toHaveProperty('cursor');
    expect((await call('events/poll', { name: 'sensor.triggered', cursor: next.cursor })).events).toEqual([]);
  });

  it('honours maxEvents with hasMore', async () => {
    for (const v of [1, 0, 1, 0]) source.change(lamp.id, 'On', v);
    const r = await call('events/poll', { name: 'accessory.changed', cursor: 'boot:0', maxEvents: 3 });
    expect(r.events).toHaveLength(3);
    expect(r.hasMore).toBe(true);
    const rest = await call('events/poll', { name: 'accessory.changed', cursor: r.cursor, maxEvents: 3 });
    expect(rest.events).toHaveLength(1);
    expect(rest.hasMore).toBe(false);
  });

  it('reports a stale cursor as truncated instead of failing', async () => {
    source.change(lamp.id, 'On', 1);
    const r = await call('events/poll', { name: 'accessory.changed', cursor: 'previous-process:42' });
    expect(r.truncated).toBe(true);
    expect(r.events).toHaveLength(1);
  });

  it('uses the extension error codes', async () => {
    expect((await errorOf(call('events/poll', { name: 'door.opened', cursor: null })))).toMatchObject({ code: -32023, data: { kind: 'event' } });
    expect((await errorOf(call('events/poll', { name: 'security.changed', arguments: { room: 'x' }, cursor: null })))?.code).toBe(-32602);
    expect((await errorOf(call('events/poll', { cursor: null })))?.code).toBe(-32602);
    expect((await errorOf(call('events/subscribe', { name: 'sensor.triggered', delivery: { mode: 'webhook', url: 'https://x' } })))).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'webhook' },
    });
    expect((await errorOf(call('events/unsubscribe', {})))?.code).toBe(-32026);
    expect((await errorOf(call('events/stream', { name: 'state.held', arguments: { accessory: 'Nope', characteristic: 'On', equals: 1, forSeconds: 5 }, cursor: null })))?.code).toBe(-32023);
  });

  it('keeps a state.held watch alive through polling', async () => {
    const args = { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 1 };
    const start = await call('events/poll', { name: 'state.held', arguments: args, cursor: null });
    expect(hub.held.size).toBe(1);
    source.change(door.id, 'ContactSensorState', 1);
    await tick(1100);
    const r = await call('events/poll', { name: 'state.held', arguments: args, cursor: start.cursor });
    expect(r.events).toHaveLength(1);
    expect(r.events[0].data).toMatchObject({ heldSeconds: 1, value: 1 });
  });

  it('streams: confirmation, live events with cursors, heartbeats, then stops on cancel', async () => {
    const abort = new AbortController();
    const stream = call('events/stream', { name: 'sensor.triggered', cursor: null, heartbeatMs: 50 }, { signal: abort.signal }).catch(() => 'cancelled');
    await tick();
    expect(notes[0]).toMatchObject({ method: 'active', params: { cursor: 'boot:0', truncated: false, heartbeatMs: 50 } });
    const subscriptionId = notes[0]!.params._meta[SUBSCRIPTION_ID_KEY];
    expect(subscriptionId).toBeDefined();

    source.change(lamp.id, 'On', 1);
    source.change(door.id, 'ContactSensorState', 1);
    await tick();
    const events = notes.filter((n) => n.method === 'event');
    expect(events).toHaveLength(1);
    expect(events[0]!.params).toMatchObject({ name: 'sensor.triggered', cursor: 'boot:2', data: { accessoryName: 'Front Door' }, _meta: { [SUBSCRIPTION_ID_KEY]: subscriptionId } });

    await tick(150);
    const beats = notes.filter((n) => n.method === 'heartbeat');
    expect(beats.length).toBeGreaterThanOrEqual(1);
    expect(beats.at(-1)!.params).toMatchObject({ cursor: 'boot:3', _meta: { [SUBSCRIPTION_ID_KEY]: subscriptionId } });

    abort.abort();
    await stream;
    await tick();
    const before = notes.length;
    source.change(door.id, 'ContactSensorState', 0);
    source.change(door.id, 'ContactSensorState', 1);
    await tick(150);
    expect(notes.length).toBe(before);
  });

  it('streams: replays from a cursor before going live, in order', async () => {
    source.change(door.id, 'ContactSensorState', 1);
    source.change(door.id, 'ContactSensorState', 0);
    const abort = new AbortController();
    const stream = call('events/stream', { name: 'accessory.changed', cursor: 'boot:0' }, { signal: abort.signal }).catch(() => 'cancelled');
    await tick();
    source.change(lamp.id, 'On', 1);
    await tick();
    expect(notes[0]).toMatchObject({ method: 'active', params: { cursor: 'boot:0', truncated: false } });
    expect(notes.filter((n) => n.method === 'event').map((n) => n.params.cursor)).toEqual(['boot:2', 'boot:4', 'boot:5']);
    abort.abort();
    await stream;
  });

  it('streams: a client that stops reading cannot make the server queue without bound', async () => {
    const abort = new AbortController();
    let release: (() => void) | undefined;
    let blocked = false;
    client.setNotificationHandler('notifications/events/event', { params: Any }, async (params: any) => {
      notes.push({ method: 'event', params });
      if (!blocked) {
        blocked = true;
        await new Promise<void>((r) => (release = r));
      }
    });
    const stream = call('events/stream', { name: 'accessory.changed', cursor: null }, { signal: abort.signal }).catch(() => 'cancelled');
    await tick();
    for (let i = 0; i < 2500; i++) source.change(lamp.id, 'On', i % 2 ? 0 : 1);
    await tick(100);
    release?.();
    await tick(300);
    const delivered = notes.filter((n) => n.method === 'event').length;
    expect(delivered).toBeLessThanOrEqual(1100);
    expect(notes.filter((n) => n.method === 'active' && n.params.truncated === true).length).toBeGreaterThanOrEqual(1);
    abort.abort();
    await stream;
  });

  it('streams: releases a state.held watch on cancel', async () => {
    const abort = new AbortController();
    const args = { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 };
    const stream = call('events/stream', { name: 'state.held', arguments: args, cursor: null }, { signal: abort.signal }).catch(() => 'cancelled');
    await tick();
    expect(hub.held.size).toBe(1);
    abort.abort();
    await stream;
    await tick();
    expect(hub.held.size).toBe(0);
  });
});
