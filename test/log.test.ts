import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log.js';
import type { NewEvent } from '../src/types.js';

function ev(name: NewEvent['name'] = 'accessory.changed', accessoryId = 'a1'): NewEvent {
  return {
    name,
    timestamp: new Date(0).toISOString(),
    data: { summary: 's', accessoryId, accessoryName: 'A', serviceType: 'Switch', characteristic: 'On', value: 1 },
  };
}

describe('EventLog', () => {
  it('assigns sequence numbers and event ids', () => {
    const log = new EventLog({ bootId: 'b' });
    const a = log.append(ev());
    const b = log.append(ev());
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.eventId).toBe('b-1');
    expect(log.cursorNow()).toBe('b:2');
  });

  it('a null cursor starts from now and returns nothing', () => {
    const log = new EventLog({ bootId: 'b' });
    log.append(ev());
    expect(log.read(null)).toEqual({ events: [], cursor: 'b:1', truncated: false, hasMore: false });
  });

  it('returns events after the cursor and advances it', () => {
    const log = new EventLog({ bootId: 'b' });
    const start = log.read(null).cursor;
    log.append(ev());
    log.append(ev());
    const r = log.read(start);
    expect(r.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(r.cursor).toBe('b:2');
    expect(log.read(r.cursor).events).toEqual([]);
  });

  it('applies the filter and maxEvents to matching events only', () => {
    const log = new EventLog({ bootId: 'b' });
    log.append(ev('accessory.changed', 'x'));
    log.append(ev('accessory.changed', 'y'));
    log.append(ev('accessory.changed', 'x'));
    log.append(ev('accessory.changed', 'x'));
    const filter = (e: { data: { accessoryId: string } }) => e.data.accessoryId === 'x';
    const first = log.read('b:0', { filter, maxEvents: 2 });
    expect(first.events.map((e) => e.seq)).toEqual([1, 3]);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toBe('b:3');
    const second = log.read(first.cursor, { filter, maxEvents: 2 });
    expect(second.events.map((e) => e.seq)).toEqual([4]);
    expect(second.hasMore).toBe(false);
  });

  it('skips events older than maxAgeMs', () => {
    let now = 1_000_000;
    const log = new EventLog({ bootId: 'b', now: () => now });
    log.append(ev());
    now += 10_000;
    log.append(ev());
    const r = log.read('b:0', { maxAgeMs: 5_000 });
    expect(r.events.map((e) => e.seq)).toEqual([2]);
    // Events were skipped for being too old, so the reader is told there is a gap.
    expect(r.truncated).toBe(true);
    expect(log.read(r.cursor, { maxAgeMs: 5_000 }).truncated).toBe(false);
  });

  it('evicts beyond maxEvents and reports truncation for a cursor that fell out', () => {
    const log = new EventLog({ bootId: 'b', maxEvents: 3 });
    for (let i = 0; i < 5; i++) log.append(ev());
    const stale = log.read('b:0');
    expect(stale.truncated).toBe(true);
    expect(stale.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(log.read('b:2').truncated).toBe(false);
    expect(log.read('b:1').truncated).toBe(true);
  });

  it('evicts by age', () => {
    let now = 0;
    const log = new EventLog({ bootId: 'b', maxAgeMs: 1000, now: () => now });
    log.append(ev());
    now = 5000;
    log.append(ev());
    const r = log.read('b:0');
    expect(r.truncated).toBe(true);
    expect(r.events.map((e) => e.seq)).toEqual([2]);
  });

  it('treats a cursor from another process or a malformed one as truncated', () => {
    const log = new EventLog({ bootId: 'b' });
    log.append(ev());
    for (const cursor of ['other:7', 'garbage', 'b:999', 'b:-1', '']) {
      const r = log.read(cursor);
      expect(r.truncated, cursor).toBe(true);
      expect(r.cursor).toBe('b:1');
    }
  });

  it('notifies listeners until unsubscribed', () => {
    const log = new EventLog({ bootId: 'b' });
    const seen: number[] = [];
    const off = log.onAppend((e) => seen.push(e.seq));
    log.append(ev());
    off();
    log.append(ev());
    expect(seen).toEqual([1]);
  });

  it('one failing listener does not stop the others', () => {
    const log = new EventLog({ bootId: 'b' });
    const seen: number[] = [];
    log.onAppend(() => {
      throw new Error('boom');
    });
    log.onAppend((e) => seen.push(e.seq));
    log.append(ev());
    expect(seen).toEqual([1]);
  });
});
