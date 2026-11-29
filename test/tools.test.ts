import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERR, EventsError } from '../src/catalog.js';
import { Hub } from '../src/hub.js';
import { getAccessory, listAccessories, listEventTypes, recentEvents, setAccessory, waitForEvent } from '../src/tools.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

function home(opts: { allowSecurityControl?: boolean; protectedAccessories?: string[] } = {}) {
  const source = new FakeSource();
  const door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0, { room: 'Hall' }));
  const lamp = source.add(fakeAccessory('Desk Lamp', 'Switch', 'On', 0, { format: 'bool', canWrite: true, room: 'Office' }));
  const dimmer = source.add(fakeAccessory('Dimmer', 'Lightbulb', 'Brightness', 50, { format: 'int', canWrite: true, min: 0, max: 100 }));
  const lock = source.add(fakeAccessory('Back Lock', 'LockMechanism', 'LockTargetState', 1, { canWrite: true }));
  const relay = source.add(fakeAccessory('Garage Relay', 'Switch', 'On', 0, { format: 'bool', canWrite: true }));
  const hub = new Hub({ source, ...opts });
  return { source, hub, door, lamp, dimmer, lock, relay };
}

async function failure(p: Promise<unknown> | (() => unknown)): Promise<EventsError> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e as EventsError;
  }
  throw new Error('expected a failure');
}

describe('list_accessories', () => {
  it('is one compact line per accessory with a short id', () => {
    const { hub } = home();
    const out = listAccessories(hub, {});
    const lines = out.split('\n');
    expect(lines[0]).toBe('id | name | type | room | state');
    expect(lines).toContain('frontdoo | Front Door | ContactSensor | Hall | ContactSensorState=0');
    expect(lines).toContain('backlock | Back Lock | LockMechanism | - | LockTargetState=1 [protected]');
    expect(lines).toHaveLength(6);
  });
  it('filters by room and type, ignoring case', () => {
    const { hub } = home();
    expect(listAccessories(hub, { room: 'office' }).split('\n')).toHaveLength(2);
    expect(listAccessories(hub, { type: 'switch' }).split('\n')).toHaveLength(3);
  });
  it('explains what exists when nothing matches', () => {
    const { hub } = home();
    expect(listAccessories(hub, { room: 'Attic' })).toMatch(/Rooms present: Hall, Office/);
  });
  it('says Homebridge is unreachable instead of returning an empty list', async () => {
    const hub = new Hub({ source: Object.assign(new FakeSource(), { connected: false }) });
    expect((await failure(() => listAccessories(hub, {}))).message).toMatch(/not reachable/);
  });
});

describe('get_accessory', () => {
  it('accepts the short id from the list', () => {
    const { hub } = home();
    const detail = JSON.parse(getAccessory(hub, { accessory: 'dimmer-0' }));
    expect(detail).toMatchObject({ name: 'Dimmer', protected: false });
    expect(detail.characteristics[0]).toEqual({ type: 'Brightness', value: 50, format: 'int', writable: true, min: 0, max: 100 });
  });
  it('lists candidates for an unknown name', async () => {
    const { hub } = home();
    expect((await failure(() => getAccessory(hub, { accessory: 'Lamp' }))).message).toMatch(/Did you mean: "Desk Lamp"/);
  });
});

describe('set_accessory', () => {
  it('changes a writable characteristic', async () => {
    const { hub, lamp } = home();
    expect(await setAccessory(hub, { accessory: 'desk lamp', characteristic: 'on', value: true })).toMatch(/^Done\. deskLamp|^Done\. desklamp/i);
    expect(lamp.values.On).toBe(true);
  });
  it('refuses locks unless the owner allowed security control', async () => {
    const { hub, lock } = home();
    const err = await failure(setAccessory(hub, { accessory: 'Back Lock', characteristic: 'LockTargetState', value: 0 }));
    expect(err.code).toBe(ERR.Forbidden);
    expect(err.message).toMatch(/--allow-security-control/);
    expect(lock.values.LockTargetState).toBe(1);
    const allowed = home({ allowSecurityControl: true });
    await setAccessory(allowed.hub, { accessory: 'Back Lock', characteristic: 'LockTargetState', value: 0 });
    expect(allowed.lock.values.LockTargetState).toBe(0);
  });
  it('refuses an ordinary switch the owner marked as protected', async () => {
    const { hub, relay } = home({ protectedAccessories: ['garage relay'] });
    const err = await failure(setAccessory(hub, { accessory: 'Garage Relay', characteristic: 'On', value: true }));
    expect(err.code).toBe(ERR.Forbidden);
    expect(relay.values.On).toBe(0);
  });
  it('refuses read-only and unknown characteristics, naming the writable ones', async () => {
    const { hub } = home();
    expect((await failure(setAccessory(hub, { accessory: 'Front Door', characteristic: 'ContactSensorState', value: 1 }))).message).toMatch(/read-only/);
    expect((await failure(setAccessory(hub, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 1 }))).message).toMatch(/Writable: On/);
  });
  it('validates the value type and range', async () => {
    const { hub } = home();
    expect((await failure(setAccessory(hub, { accessory: 'Dimmer', characteristic: 'Brightness', value: 150 }))).message).toMatch(/between 0 and 100/);
    expect((await failure(setAccessory(hub, { accessory: 'Dimmer', characteristic: 'Brightness', value: 'high' }))).message).toMatch(/takes a number/);
    expect((await failure(setAccessory(hub, { accessory: 'Desk Lamp', characteristic: 'On', value: 'yes' }))).message).toMatch(/true or false/);
  });
  it('reports an unreachable Homebridge', async () => {
    const { hub, source } = home();
    source.setConnected(false);
    expect((await failure(setAccessory(hub, { accessory: 'Desk Lamp', characteristic: 'On', value: true }))).message).toMatch(/not reachable/);
  });
});

describe('events through tools', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('wait_for_event resolves with the next matching event', async () => {
    const { hub, source, door, lamp } = home();
    const waiting = waitForEvent(hub, { event: 'sensor.triggered', arguments: { kinds: ['contact'] }, timeoutSeconds: 30 });
    source.change(lamp.id, 'On', 1);
    source.change(door.id, 'ContactSensorState', 1);
    const got = JSON.parse(await waiting);
    expect(got).toMatchObject({ name: 'sensor.triggered', data: { accessoryName: 'Front Door', summary: 'Front Door: contact opened', kind: 'contact' } });
  });

  it('wait_for_event times out with a hint, clamped to 300 seconds', async () => {
    const { hub } = home();
    const waiting = waitForEvent(hub, { event: 'security.changed', timeoutSeconds: 9999 });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(JSON.parse(await waiting)).toMatchObject({ timedOut: true, waitedSeconds: 300 });
  });

  it('wait_for_event supports state.held and releases its watch', async () => {
    const { hub, source, door } = home();
    const waiting = waitForEvent(hub, { event: 'state.held', arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 60 }, timeoutSeconds: 120 });
    source.change(door.id, 'ContactSensorState', 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(JSON.parse(await waiting)).toMatchObject({ name: 'state.held', data: { heldSeconds: 60 } });
    expect(hub.held.size).toBe(0);
  });

  it('wait_for_event rejects bad arguments before waiting', async () => {
    const { hub } = home();
    expect((await failure(waitForEvent(hub, { event: 'door.opened' }))).code).toBe(ERR.NotFound);
  });

  it('recent_events returns history, filtered', () => {
    const { hub, source, door, lamp } = home();
    expect(recentEvents(hub, {})).toMatch(/No matching events/);
    source.change(door.id, 'ContactSensorState', 1);
    source.change(lamp.id, 'On', 1);
    const all = recentEvents(hub, {}).split('\n');
    expect(all).toHaveLength(3);
    const filtered = recentEvents(hub, { event: 'sensor.triggered' }).split('\n');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatch(/\| sensor\.triggered \| Front Door: contact opened \| accessoryId=frontdoo \| eventId=/);
  });

  it('list_event_types describes the five types', () => {
    expect(listEventTypes().match(/^\S+:/gm)).toHaveLength(5);
  });
});
