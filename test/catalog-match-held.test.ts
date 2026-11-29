import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERR, EVENT_TYPES, EventsError, parseArgs } from '../src/catalog.js';
import { HeldWatches } from '../src/held.js';
import { matches, resolveAccessory } from '../src/match.js';
import type { Accessory, HomeEvent, NewEvent, RawChange, Value } from '../src/types.js';

function accessory(name: string, values: Record<string, Value> = { On: 0 }, extra: Partial<Accessory> = {}): Accessory {
  return { id: `${name.toLowerCase().replace(/\W/g, '')}-0123456789abcdef`, name, serviceType: 'Switch', values, characteristics: [], ...extra };
}

function event(name: HomeEvent['name'], data: Partial<HomeEvent['data']> = {}): HomeEvent {
  return {
    seq: 1,
    eventId: 'e',
    name,
    timestamp: '',
    data: { summary: '', accessoryId: 'frontdoor-0123456789abcdef', accessoryName: 'Front Door', serviceType: 'ContactSensor', characteristic: 'ContactSensorState', value: 1, ...data },
  };
}

function codeOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof EventsError ? e.code : -1;
  }
  return undefined;
}

describe('catalog', () => {
  it('lists exactly the five event types, each offering poll and push', () => {
    expect(EVENT_TYPES.map((t) => t.name)).toEqual(['sensor.triggered', 'sensor.cleared', 'security.changed', 'state.held', 'accessory.changed']);
    for (const t of EVENT_TYPES) expect(t.delivery).toEqual(['poll', 'push']);
  });

  it('accepts missing arguments as "no filter"', () => {
    expect(parseArgs('sensor.triggered', undefined)).toEqual({ name: 'sensor.triggered' });
  });

  it('rejects an unknown event type as NotFound and names the valid ones', () => {
    expect(codeOf(() => parseArgs('door.opened', {}))).toBe(ERR.NotFound);
    expect(() => parseArgs('door.opened', {})).toThrow(/sensor\.triggered/);
  });

  it('rejects unknown keys and names the valid ones', () => {
    expect(codeOf(() => parseArgs('security.changed', { room: 'x' }))).toBe(ERR.InvalidParams);
    expect(() => parseArgs('security.changed', { room: 'x' })).toThrow(/Valid arguments: accessory/);
  });

  it('rejects wrong types', () => {
    expect(codeOf(() => parseArgs('sensor.triggered', { kinds: ['door'] }))).toBe(ERR.InvalidParams);
    expect(codeOf(() => parseArgs('sensor.triggered', { accessory: 5 }))).toBe(ERR.InvalidParams);
    expect(codeOf(() => parseArgs('sensor.triggered', []))).toBe(ERR.InvalidParams);
  });

  it('requires every state.held argument and bounds forSeconds', () => {
    const ok = { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: true, forSeconds: 600 };
    expect(parseArgs('state.held', ok)).toEqual({ name: 'state.held', accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 });
    expect(codeOf(() => parseArgs('state.held', { ...ok, forSeconds: undefined }))).toBe(ERR.InvalidParams);
    expect(codeOf(() => parseArgs('state.held', { ...ok, forSeconds: 0 }))).toBe(ERR.InvalidParams);
    expect(codeOf(() => parseArgs('state.held', { ...ok, forSeconds: 90000 }))).toBe(ERR.InvalidParams);
    expect(codeOf(() => parseArgs('state.held', { ...ok, equals: {} }))).toBe(ERR.InvalidParams);
  });
});

describe('matches', () => {
  it('requires the event name', () => {
    expect(matches(event('sensor.triggered'), { name: 'sensor.cleared' })).toBe(false);
    expect(matches(event('sensor.triggered'), { name: 'sensor.triggered' })).toBe(true);
  });
  it('filters by accessory name (any case), id and id prefix', () => {
    const e = event('sensor.triggered');
    expect(matches(e, { name: 'sensor.triggered', accessory: 'front door' })).toBe(true);
    expect(matches(e, { name: 'sensor.triggered', accessory: 'frontdoor-0123456789abcdef' })).toBe(true);
    expect(matches(e, { name: 'sensor.triggered', accessory: 'frontdoo' })).toBe(true);
    expect(matches(e, { name: 'sensor.triggered', accessory: 'Back Door' })).toBe(false);
    expect(matches(e, { name: 'sensor.triggered', accessory: 'front' })).toBe(false);
  });
  it('filters by room, kinds and characteristic', () => {
    const e = event('sensor.triggered', { room: 'Hall', kind: 'contact' });
    expect(matches(e, { name: 'sensor.triggered', room: 'hall' })).toBe(true);
    expect(matches(e, { name: 'sensor.triggered', room: 'Kitchen' })).toBe(false);
    expect(matches(event('sensor.triggered'), { name: 'sensor.triggered', room: 'Hall' })).toBe(false);
    expect(matches(e, { name: 'sensor.triggered', kinds: ['motion', 'contact'] })).toBe(true);
    expect(matches(e, { name: 'sensor.triggered', kinds: ['leak'] })).toBe(false);
    expect(matches(event('accessory.changed'), { name: 'accessory.changed', characteristic: 'contactsensorstate' })).toBe(true);
  });
  it('matches state.held only for the same value and duration', () => {
    const e = event('state.held', { value: 1, heldSeconds: 600 });
    const sub = { name: 'state.held' as const, accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 };
    expect(matches(e, sub)).toBe(true);
    expect(matches(e, { ...sub, forSeconds: 60 })).toBe(false);
    expect(matches(e, { ...sub, equals: 0 })).toBe(false);
  });
});

describe('resolveAccessory', () => {
  const all = [accessory('Front Door'), accessory('Back Door'), accessory('Lamp'), { ...accessory('Lamp'), id: 'lamp2-0123456789abcdef', room: 'Office' }];
  it('finds by exact name ignoring case and by id', () => {
    expect(resolveAccessory('front door', all).name).toBe('Front Door');
    expect(resolveAccessory('lamp2-0123456789abcdef', all).room).toBe('Office');
    expect(resolveAccessory('backdoor', all).name).toBe('Back Door');
  });
  it('refuses an ambiguous name and lists the candidates with ids', () => {
    expect(codeOf(() => resolveAccessory('Lamp', all))).toBe(ERR.InvalidParams);
    expect(() => resolveAccessory('Lamp', all)).toThrow(/matches 2 accessories.*id lamp-012.*id lamp2-01/);
  });
  it('suggests near misses for an unknown name', () => {
    expect(codeOf(() => resolveAccessory('Door', all))).toBe(ERR.NotFound);
    expect(() => resolveAccessory('Door', all)).toThrow(/Did you mean: "Front Door".*"Back Door"/);
    expect(() => resolveAccessory('Toaster', all)).toThrow(/list_accessories/);
    expect(() => resolveAccessory('Toaster', [])).toThrow(/unreachable/);
  });
});

describe('HeldWatches', () => {
  let door: Accessory;
  let emitted: NewEvent[];
  let held: HeldWatches;
  const sub = { name: 'state.held' as const, accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 };
  const change = (value: Value): RawChange => {
    const previous = door.values.ContactSensorState ?? null;
    door.values.ContactSensorState = value;
    return { accessory: door, characteristic: 'ContactSensorState', previous, value, at: Date.now() };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    door = accessory('Front Door', { ContactSensorState: 0 }, { serviceType: 'ContactSensor' });
    emitted = [];
    held = new HeldWatches({ list: () => [door], emit: (e) => emitted.push(e) });
  });
  afterEach(() => vi.useRealTimers());

  it('fires once after the value has held for forSeconds', () => {
    held.acquire(sub);
    held.onChange(change(1));
    vi.advanceTimersByTime(599_000);
    expect(emitted).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.data).toMatchObject({ value: 1, heldSeconds: 600, accessoryName: 'Front Door', summary: 'Front Door: contact opened for 10 min' });
    vi.advanceTimersByTime(3_600_000);
    expect(emitted).toHaveLength(1);
  });

  it('does not fire if the value changes first, and re-arms when it returns', () => {
    held.acquire(sub);
    held.onChange(change(1));
    vi.advanceTimersByTime(300_000);
    held.onChange(change(0));
    vi.advanceTimersByTime(600_000);
    expect(emitted).toEqual([]);
    held.onChange(change(true));
    vi.advanceTimersByTime(600_000);
    expect(emitted).toHaveLength(1);
    held.onChange(change(0));
    held.onChange(change(1));
    vi.advanceTimersByTime(600_000);
    expect(emitted).toHaveLength(2);
  });

  it('counts from the moment of watching when the value already matches', () => {
    door.values.ContactSensorState = 1;
    held.acquire(sub);
    vi.advanceTimersByTime(600_000);
    expect(emitted).toHaveLength(1);
  });

  it('shares one timer between identical watches and cancels when all are released', () => {
    const a = held.acquire(sub);
    const b = held.acquire({ ...sub, accessory: 'front door', characteristic: 'contactsensorstate' });
    expect(held.size).toBe(1);
    held.onChange(change(1));
    a();
    a();
    expect(held.size).toBe(1);
    b();
    expect(held.size).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(emitted).toEqual([]);
  });

  it('keeps a touched watch alive for the lease and drops it afterwards', () => {
    held.touch(sub, 300_000);
    vi.advanceTimersByTime(200_000);
    held.touch(sub, 300_000);
    vi.advanceTimersByTime(200_000);
    expect(held.size).toBe(1);
    vi.advanceTimersByTime(100_001);
    expect(held.size).toBe(0);
  });

  it('does not assert a held state while Homebridge is unreachable', () => {
    let connected = true;
    const cautious = new HeldWatches({ list: () => [door], emit: (e) => emitted.push(e), connected: () => connected });
    cautious.acquire(sub);
    cautious.onChange(change(1));
    connected = false;
    vi.advanceTimersByTime(600_000);
    expect(emitted).toEqual([]);
    connected = true;
    vi.advanceTimersByTime(30_000);
    expect(emitted).toHaveLength(1);
  });

  it('drops the pending report if the value changed while Homebridge was unreachable', () => {
    let connected = true;
    const cautious = new HeldWatches({ list: () => [door], emit: (e) => emitted.push(e), connected: () => connected });
    cautious.acquire(sub);
    cautious.onChange(change(1));
    connected = false;
    vi.advanceTimersByTime(600_000);
    connected = true;
    cautious.onChange(change(0));
    vi.advanceTimersByTime(60_000);
    expect(emitted).toEqual([]);
  });

  it('gives each owner its own quota, so one agent cannot use up everyone\'s held watches', () => {
    const distinct = (n: number) => ({ ...sub, forSeconds: 1000 + n });
    for (let i = 0; i < 50; i++) held.touch(distinct(i), 300_000, 'greedy');
    expect(codeOf(() => held.touch(distinct(50), 300_000, 'greedy'))).toBe(ERR.ResourceExhausted);
    expect(() => held.acquire(distinct(60), 'polite')).not.toThrow();
    // Asking again for one it already holds is not a new watch.
    expect(() => held.touch(distinct(3), 300_000, 'greedy')).not.toThrow();
    vi.advanceTimersByTime(300_001);
    expect(() => held.touch(distinct(50), 300_000, 'greedy')).not.toThrow();
  });

  it('rejects a watch on an unknown accessory', () => {
    expect(codeOf(() => held.acquire({ ...sub, accessory: 'Nope' }))).toBe(ERR.NotFound);
  });
});

describe('a held watch on something the accessory does not have', () => {
  it('is refused, naming what it does have, instead of matching "no value"', () => {
    const door = accessory('Front Door', { ContactSensorState: 0, StatusLowBattery: 0 }, { serviceType: 'ContactSensor' });
    const held = new HeldWatches({ list: () => [door], emit: () => {} });
    for (const equals of [null, 0, 1]) {
      let error: unknown;
      try {
        held.acquire({ name: 'state.held', accessory: 'Front Door', characteristic: 'ContactSensorStat', equals, forSeconds: 60 });
      } catch (e) {
        error = e;
      }
      expect(error, String(equals)).toBeInstanceOf(EventsError);
      expect((error as EventsError).code).toBe(ERR.InvalidParams);
      expect((error as Error).message).toBe('"Front Door" has no characteristic "ContactSensorStat". It has: ContactSensorState, StatusLowBattery.');
    }
    expect(held.size).toBe(0);
    // The name is still matched whatever its capitals.
    held.acquire({ name: 'state.held', accessory: 'Front Door', characteristic: 'contactsensorstate', equals: 1, forSeconds: 60 });
    expect(held.size).toBe(1);
  });
});

describe('how a held state is worded', () => {
  const say = (serviceType: string, characteristic: string, value: Value, forSeconds = 600) => {
    vi.useFakeTimers();
    try {
      const a = accessory('Thing', { [characteristic]: value }, { serviceType });
      const out: NewEvent[] = [];
      const held = new HeldWatches({ list: () => [a], emit: (e) => out.push(e) });
      held.acquire({ name: 'state.held', accessory: 'Thing', characteristic, equals: typeof value === 'boolean' ? (value ? 1 : 0) : value, forSeconds });
      vi.advanceTimersByTime(forSeconds * 1000);
      return out[0]!.data.summary;
    } finally {
      vi.useRealTimers();
    }
  };

  it('says what the state means for sensors, locks, garage doors and alarms', () => {
    expect(say('ContactSensor', 'ContactSensorState', 1)).toBe('Thing: contact opened for 10 min');
    expect(say('ContactSensor', 'ContactSensorState', 0)).toBe('Thing: contact closed for 10 min');
    expect(say('MotionSensor', 'MotionDetected', true, 90)).toBe('Thing: motion detected for 2 min');
    expect(say('GarageDoorOpener', 'CurrentDoorState', 0)).toBe('Thing: garage door open for 10 min');
    expect(say('LockMechanism', 'LockCurrentState', 0, 7200)).toBe('Thing: unlocked for 2 h');
  });

  it('falls back to the characteristic and its value for anything else', () => {
    expect(say('Lightbulb', 'On', 1)).toBe('Thing: On has been 1 for 10 min');
    expect(say('Thermostat', 'TargetTemperature', 21)).toBe('Thing: TargetTemperature has been 21 for 10 min');
    expect(say('LockMechanism', 'LockCurrentState', 9)).toBe('Thing: LockCurrentState has been 9 for 10 min');
  });
});

describe('two accessories that cannot be told apart by name or short id', () => {
  it('are listed with ids that do tell them apart', () => {
    const twins = [
      { ...accessory('Lamp'), id: 'aaaaaaaa1111'.padEnd(64, '0') },
      { ...accessory('Lamp'), id: 'aaaaaaaa2222'.padEnd(64, '0') },
    ];
    for (const ref of ['Lamp', 'aaaaaaaa']) {
      let message = '';
      try {
        resolveAccessory(ref, twins);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, ref).toMatch(/matches 2 accessories/);
      expect(message, ref).toContain('id aaaaaaaa1');
      expect(message, ref).toContain('id aaaaaaaa2');
      // Each id shown resolves to exactly one of them.
      const ids = [...message.matchAll(/id ([0-9a-z]+)\)/g)].map((m) => m[1]!);
      expect(ids).toHaveLength(2);
      expect(new Set(ids.map((id) => resolveAccessory(id, twins).id)).size).toBe(2);
    }
  });
});

describe('more matches than are shown', () => {
  it('offers ids that are unique among all of them, not only the ones listed', () => {
    const lamps = ['aaaaaaaa10', 'aaaaaaaa20', 'aaaaaaaa30', 'aaaaaaaa40', 'aaaaaaaa50', 'aaaaaaaa11'].map((id) => ({ ...accessory('Lamp'), id: id.padEnd(64, '0') }));
    let message = '';
    try {
      resolveAccessory('Lamp', lamps);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/matches 6 accessories/);
    const ids = [...message.matchAll(/id ([0-9a-z]+)\)/g)].map((m) => m[1]!);
    expect(ids).toHaveLength(5);
    // Every id shown names exactly one accessory.
    for (const id of ids) expect(resolveAccessory(id, lamps).id.startsWith(id)).toBe(true);
  });
});

describe('a mistyped accessory name', () => {
  const all = [accessory('Front Door'), accessory('Back Door'), accessory('Desk Lamp'), accessory('TV')];
  const hint = (ref: string) => {
    try {
      resolveAccessory(ref, all);
    } catch (e) {
      return (e as Error).message;
    }
    return 'resolved';
  };

  it('is answered with the accessories it is close to', () => {
    expect(hint('Front Dor')).toMatch(/No accessory called "Front Dor"\. Did you mean: "Front Door" \(/);
    expect(hint('desk lmap')).toMatch(/Did you mean: "Desk Lamp"/);
    expect(hint('Frontdoor')).toMatch(/Did you mean: "Front Door"/);
  });

  it('does not suggest something unrelated, least of all for a short name', () => {
    expect(hint('Garage')).toMatch(/Call list_accessories/);
    expect(hint('TX')).toMatch(/Call list_accessories/);
    expect(hint('Door')).toMatch(/Did you mean: "Front Door".*"Back Door"/);
  });
});

describe('during: a time-of-day window', () => {
  // Built from local time, so the test means the same in any timezone.
  const at = (h: number, m = 0) => new Date(2026, 0, 15, h, m, 0).toISOString();
  const door = (h: number, m = 0) => ({ ...event('sensor.triggered', { kind: 'contact' }), timestamp: at(h, m) });

  it('parses "HH:MM-HH:MM" into minutes of the day', () => {
    expect(parseArgs('sensor.triggered', { during: '23:00-07:30' })).toEqual({ name: 'sensor.triggered', during: { from: 23 * 60, to: 7 * 60 + 30 } });
    expect(parseArgs('accessory.changed', { during: ' 9:05 - 17:00 ' }).during).toEqual({ from: 9 * 60 + 5, to: 17 * 60 });
  });

  it('is accepted by every event type', () => {
    for (const t of EVENT_TYPES) {
      const args = t.name === 'state.held' ? { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600, during: '22:00-06:00' } : { during: '22:00-06:00' };
      expect(parseArgs(t.name, args).during, t.name).toEqual({ from: 22 * 60, to: 6 * 60 });
      expect((t.inputSchema as any).properties.during, t.name).toBeDefined();
    }
  });

  it('rejects anything that is not a real window, saying what the format is', () => {
    for (const bad of ['23:00', '25:00-07:00', '23:60-07:00', 'night', '', 23, '07:00-07:00', '23:00-07:00-08:00']) {
      let message = '';
      try {
        parseArgs('sensor.triggered', { during: bad });
      } catch (e) {
        expect(e instanceof EventsError && e.code, String(bad)).toBe(ERR.InvalidParams);
        message = (e as Error).message;
      }
      expect(message, String(bad)).toMatch(/HH:MM-HH:MM/);
    }
  });

  it('matches only events inside a window that does not cross midnight, start included and end excluded', () => {
    const sub = parseArgs('sensor.triggered', { during: '09:00-17:00' });
    expect(matches(door(8, 59), sub)).toBe(false);
    expect(matches(door(9, 0), sub)).toBe(true);
    expect(matches(door(16, 59), sub)).toBe(true);
    expect(matches(door(17, 0), sub)).toBe(false);
    expect(matches(door(23, 0), sub)).toBe(false);
  });

  it('matches across midnight', () => {
    const sub = parseArgs('sensor.triggered', { during: '23:00-07:00' });
    expect(matches(door(22, 59), sub)).toBe(false);
    expect(matches(door(23, 0), sub)).toBe(true);
    expect(matches(door(3, 30), sub)).toBe(true);
    expect(matches(door(6, 59), sub)).toBe(true);
    expect(matches(door(7, 0), sub)).toBe(false);
    expect(matches(door(12, 0), sub)).toBe(false);
  });

  it('applies to a held state by the time it is reported', () => {
    const sub = parseArgs('state.held', { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600, during: '23:00-07:00' });
    const held = (h: number) => ({ ...event('state.held', { value: 1, heldSeconds: 600 }), timestamp: at(h) });
    expect(matches(held(1), sub)).toBe(true);
    expect(matches(held(13), sub)).toBe(false);
  });

  it('without during, the time of day does not matter', () => {
    expect(matches(door(3), parseArgs('sensor.triggered', {}))).toBe(true);
  });
});
