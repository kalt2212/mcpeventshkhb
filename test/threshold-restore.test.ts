import { describe, expect, it } from 'vitest';
import { Hub } from '../src/hub.js';
import { ThresholdWatches } from '../src/threshold.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import type { SavedWatches, WatchStore } from '../src/channel.js';

const humidity = () => fakeAccessory('Living Humidity', 'HumiditySensor', 'CurrentRelativeHumidity', 50, { format: 'uint8', canWrite: false });
const sub = { name: 'accessory.changed' as const, accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } };

function memoryStore(initial: SavedWatches = { nextId: 1, watches: [] }): WatchStore & { current: SavedWatches } {
  const store = { current: structuredClone(initial), load: () => structuredClone(store.current), save: (s: SavedWatches) => { store.current = structuredClone(s); } };
  return store;
}

describe('threshold watches survive a restart', () => {
  it('re-hydrates a stored threshold watch on startup, with its last side', () => {
    const store = memoryStore({ nextId: 2, watches: [{ id: 'w1', event: 'accessory.changed', arguments: { accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } }, lastSide: 'above' }] });
    const restored = new ThresholdWatches(() => {}, { store, owner: 'claw' });
    const [w] = restored.list('claw');
    expect(w).toBeDefined();
    expect(w!.lastSide).toBe('above');
  });

  it('after a restart, fires only on a real crossing against the restored side (no duplicate on the same side)', () => {
    const source = new FakeSource();
    const a = source.add(humidity());
    const store = memoryStore();
    // Before the restart: the reading went above the bound, and the side was saved.
    const before = new Hub({ source, logger: () => {}, thresholdStore: store, thresholdOwner: 'claw' });
    before.thresholds.watch(sub, 'claw');
    source.change(a.id, 'CurrentRelativeHumidity', 70);
    expect(store.current.watches[0]?.lastSide).toBe('above');

    // Restart: a new hub reads the same store, and the reading is still above the bound.
    const after = new Hub({ source, logger: () => {}, thresholdStore: store, thresholdOwner: 'claw' });
    expect(after.thresholds.list('claw')).toHaveLength(1);
    const mark = after.log.cursorNow();
    source.change(a.id, 'CurrentRelativeHumidity', 72);
    const fired = after.log.read(mark, { filter: (e) => e.data.threshold !== undefined }).events;
    expect(fired).toHaveLength(0);

    // A real crossing back below and up again does fire.
    source.change(a.id, 'CurrentRelativeHumidity', 55);
    source.change(a.id, 'CurrentRelativeHumidity', 65);
    const crossings = after.log.read(mark, { filter: (e) => e.data.threshold !== undefined }).events.map((e) => e.data.value);
    // 55 is a real crossing back below the bound, then 65 a crossing back up: both fire, nothing on the same side.
    expect(crossings).toEqual([55, 65]);
  });
});
