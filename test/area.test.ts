import { describe, expect, it } from 'vitest';
import { Hub } from '../src/hub.js';
import { wakeText, WAKE_BUDGET } from '../src/wake.js';
import { listAccessories } from '../src/tools.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

function hubWith(...list: ReturnType<typeof fakeAccessory>[]) {
  const source = new FakeSource();
  for (const a of list) source.add(a);
  return new Hub({ source, logger: () => {} });
}
const lamp = (room?: string) => ({ ...fakeAccessory('Desk Lamp', 'Lightbulb', 'On', 0, { format: 'bool', canWrite: true }), ...(room ? { room } : {}) });
const sensor = (room?: string) => ({ ...fakeAccessory('Temp', 'TemperatureSensor', 'CurrentTemperature', 21, { format: 'float', canWrite: false }), ...(room ? { room } : {}) });

describe('area context: list_accessories groupBy room', () => {
  it('groups rows under one heading per room, in sorted order', () => {
    const hub = hubWith(lamp('Kitchen'), sensor('Living Room'), { ...lamp('Kitchen'), id: 'k2', name: 'Kitchen Fan' });
    const text = listAccessories(hub, { groupBy: 'room' });
    const kitchen = text.indexOf('Kitchen');
    const living = text.indexOf('Living Room');
    expect(kitchen).toBeGreaterThan(-1);
    expect(living).toBeGreaterThan(-1);
    expect(kitchen).toBeLessThan(living);
    expect(text.match(/^## Kitchen$/m)).not.toBeNull();
    expect(text.match(/^## Living Room$/m)).not.toBeNull();
  });
  it('puts accessories with no room under a final (no room) heading', () => {
    const hub = hubWith(lamp('Kitchen'), { ...sensor(), id: 'n1', name: 'Hall Sensor' });
    const text = listAccessories(hub, { groupBy: 'room' });
    expect(text.match(/^## \(no room\)$/m)).not.toBeNull();
    expect(text.indexOf('(no room)')).toBeGreaterThan(text.indexOf('## Kitchen'));
  });
  it('keeps the flat listing when groupBy is not given', () => {
    const hub = hubWith(lamp('Kitchen'));
    const text = listAccessories(hub, {});
    expect(text).not.toMatch(/^## /m);
  });
  it('sanitises a room name with a newline or angle brackets before printing a heading', () => {
    const hub = hubWith(lamp('Kit\nchen <b>'));
    const text = listAccessories(hub, { groupBy: 'room' });
    expect(text).not.toContain('Kit\nchen');
    expect(text).not.toContain('<b>');
  });
});

describe('area context: wake text room token', () => {
  it('adds room= to the id line when the event has a room', () => {
    const text = wakeText('Desk Lamp: On 0 → 1', { event: 'accessory.changed', accessory_id: 'a1', room: 'Kitchen' });
    expect(text).toContain('room=Kitchen');
  });
  it('omits room= when the event has no room', () => {
    const text = wakeText('Desk Lamp: On 0 → 1', { event: 'accessory.changed', accessory_id: 'a1' });
    expect(text).not.toContain('room=');
  });
  it('keeps the wake text within the summary budget even with a long room name', () => {
    const longRoom = 'R'.repeat(400);
    const text = wakeText('x', { event: 'accessory.changed', room: longRoom });
    expect(text.length).toBeLessThan(WAKE_BUDGET.maxEventChars + 300);
  });
});
