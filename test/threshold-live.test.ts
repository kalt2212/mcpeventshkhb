import { describe, expect, it } from 'vitest';
import { Hub } from '../src/hub.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const humidity = () => fakeAccessory('Living Humidity', 'HumiditySensor', 'CurrentRelativeHumidity', 50, { format: 'uint8', canWrite: false });

function setup() {
  const source = new FakeSource();
  const a = source.add(humidity());
  const hub = new Hub({ source, logger: () => {} });
  return { source, hub, id: a.id };
}

describe('threshold watch on the live path (hub change handler)', () => {
  it('fires once on a real crossing above the bound and not on repeated samples on the same side', () => {
    const { source, hub, id } = setup();
    const sub = { name: 'accessory.changed' as const, accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } };
    hub.thresholds.watch(sub, 'claw');
    const before = hub.log.cursorNow();
    source.change(id, 'CurrentRelativeHumidity', 55);
    source.change(id, 'CurrentRelativeHumidity', 61);
    source.change(id, 'CurrentRelativeHumidity', 62);
    source.change(id, 'CurrentRelativeHumidity', 63);
    const fired = hub.log.read(before, { filter: (e) => e.name === 'accessory.changed' && e.data.threshold !== undefined }).events;
    expect(fired.map((e) => e.data.value)).toEqual([61]);
  });

  it('fires again when the reading falls back below and crosses up again', () => {
    const { source, hub, id } = setup();
    hub.thresholds.watch({ name: 'accessory.changed', accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } }, 'claw');
    const before = hub.log.cursorNow();
    for (const v of [61, 59, 61]) source.change(id, 'CurrentRelativeHumidity', v);
    const values = hub.log.read(before, { filter: (e) => e.name === 'accessory.changed' && e.data.threshold !== undefined }).events.map((e) => e.data.value);
    // The first reading (61) only records the side: nothing was seen before it, so it is not a crossing.
    expect(values).toEqual([59, 61]);
  });

  it('stores the last side on the watch, so a later sample on the same side is not a crossing', () => {
    const { source, hub, id } = setup();
    hub.thresholds.watch({ name: 'accessory.changed', accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } }, 'claw');
    source.change(id, 'CurrentRelativeHumidity', 70);
    const [w] = hub.thresholds.list('claw');
    expect(w!.lastSide).toBe('above');
  });
});
