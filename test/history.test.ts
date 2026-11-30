import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventHistory } from '../src/history.js';
import { Hub } from '../src/hub.js';
import { eventHistory } from '../src/tools.js';
import type { HomeEvent } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

function ev(seq: number, timestamp: string, accessoryId: string, accessoryName: string, characteristic: string, value: string | number | boolean | null): HomeEvent {
  return {
    seq,
    eventId: `ev${seq}`,
    name: 'accessory.changed',
    timestamp,
    data: { summary: `${accessoryName} ${characteristic} is ${String(value)}`, accessoryId, accessoryName, serviceType: 'ContactSensor', characteristic, value },
  };
}

describe('EventHistory', () => {
  let history: EventHistory;
  beforeEach(() => {
    history = new EventHistory(':memory:');
  });
  afterEach(() => {
    history.close();
  });

  it('records an event and returns it newest first with its fields', () => {
    history.recordEvent(ev(1, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 0));
    history.recordEvent(ev(2, '2026-11-30T11:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
    const rows = history.queryEvents({});
    expect(rows.map((r) => r.value)).toEqual(['1', '0']);
    expect(rows[0]).toMatchObject({ timestamp: '2026-11-30T11:00:00.000Z', accessoryId: 'door1', accessoryName: 'Front Door', characteristic: 'ContactSensorState' });
  });

  it('keeps the full event as raw_payload', () => {
    const e = ev(1, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1);
    history.recordEvent(e);
    expect(JSON.parse(history.queryEvents({})[0]!.rawPayload)).toEqual(e);
  });

  it('filters by accessory id', () => {
    history.recordEvent(ev(1, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
    history.recordEvent(ev(2, '2026-11-30T10:05:00.000Z', 'lamp1', 'Desk Lamp', 'On', true));
    expect(history.queryEvents({ accessoryId: 'lamp1' }).map((r) => r.accessoryName)).toEqual(['Desk Lamp']);
  });

  it('filters by since and limits the count', () => {
    history.recordEvent(ev(1, '2026-11-30T09:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
    history.recordEvent(ev(2, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 0));
    history.recordEvent(ev(3, '2026-11-30T11:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
    expect(history.queryEvents({ since: '2026-11-30T09:30:00.000Z' })).toHaveLength(2);
    expect(history.queryEvents({ limit: 1 })[0]!.timestamp).toBe('2026-11-30T11:00:00.000Z');
  });

  it('returns the latest event for an accessory and characteristic, or nothing', () => {
    history.recordEvent(ev(1, '2026-11-30T09:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
    history.recordEvent(ev(2, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 0));
    expect(history.getLatestEvent('door1', 'ContactSensorState')?.timestamp).toBe('2026-11-30T10:00:00.000Z');
    expect(history.getLatestEvent('door1', 'Other')).toBeUndefined();
    expect(history.getLatestEvent('nope', 'ContactSensorState')).toBeUndefined();
  });

  it('keeps events across a reopen of a file database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hist-'));
    const path = join(dir, 'events.db');
    try {
      const a = new EventHistory(path);
      a.recordEvent(ev(1, '2026-11-30T10:00:00.000Z', 'door1', 'Front Door', 'ContactSensorState', 1));
      a.close();
      const b = new EventHistory(path);
      expect(b.queryEvents({})).toHaveLength(1);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Hub with history', () => {
  it('records every event the log appends', () => {
    const history = new EventHistory(':memory:');
    const hub = new Hub({ source: new FakeSource(), history });
    hub.log.append({ name: 'sensor.triggered', timestamp: '2026-11-30T10:00:00.000Z', data: { summary: 'Front Door opened', accessoryId: 'door1', accessoryName: 'Front Door', serviceType: 'ContactSensor', characteristic: 'ContactSensorState', value: 1, kind: 'contact' } });
    expect(history.queryEvents({})).toHaveLength(1);
    history.close();
  });
});

describe('event_history tool', () => {
  it('says history is off when no database is configured', () => {
    const hub = new Hub({ source: new FakeSource() });
    expect(eventHistory(hub, {})).toMatch(/not enabled/);
  });

  it('answers when a door was last opened, by accessory name', () => {
    const source = new FakeSource();
    const door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0, { room: 'Hall' }));
    const history = new EventHistory(':memory:');
    const hub = new Hub({ source, history });
    history.recordEvent(ev(1, '2026-11-30T10:00:00.000Z', door.id, 'Front Door', 'ContactSensorState', 1));
    const out = eventHistory(hub, { accessory: 'Front Door', characteristic: 'ContactSensorState', limit: 1 });
    expect(out).toContain('2026-11-30T10:00:00.000Z');
    expect(out).toContain('ContactSensorState=1');
    history.close();
  });

  it('says so when the accessory is unknown', () => {
    const history = new EventHistory(':memory:');
    const hub = new Hub({ source: new FakeSource(), history });
    expect(() => eventHistory(hub, { accessory: 'Attic Fan' })).toThrow(/No accessory called "Attic Fan"/);
    history.close();
  });
});

describe('get_event_history MCP tool', () => {
  it('is offered only when a history database is configured', async () => {
    const { Client } = await import('@modelcontextprotocol/client');
    const { InMemoryTransport } = await import('@modelcontextprotocol/server');
    const { buildServer } = await import('../src/mcp/server.js');
    const names = async (hub: Hub) => {
      const mcp = buildServer(hub, { version: '0', agent: { name: 'tester', role: 'control' } });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await mcp.connect(a);
      const client = new Client({ name: 'history', version: '0' });
      await client.connect(b);
      const list = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      return list;
    };
    const history = new EventHistory(':memory:');
    expect(await names(new Hub({ source: new FakeSource() }))).not.toContain('get_event_history');
    expect(await names(new Hub({ source: new FakeSource(), history }))).toContain('get_event_history');
    history.close();
  });
});
