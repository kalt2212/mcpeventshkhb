import { describe, expect, it } from 'vitest';
import { ERR, EventsError } from '../src/catalog.js';
import { Hub } from '../src/hub.js';
import { setAccessory } from '../src/tools.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import { toAccessoryMetadata } from '../src/source/homebridge.js';

const writer = { name: 'claw', role: 'control' as const };

function lamp(extra: Record<string, unknown>) {
  const a = fakeAccessory('Desk Lamp', 'Lightbulb', 'Brightness', 50, { format: 'uint8', canWrite: true });
  a.characteristics[0] = { ...a.characteristics[0]!, ...extra } as typeof a.characteristics[0];
  return a;
}
function setup(extra: Record<string, unknown>) {
  const source = new FakeSource();
  source.add(lamp(extra));
  return { source, hub: new Hub({ source, logger: () => {} }) };
}

describe('wire metadata mapping (verified against hap-nodejs and hap-client)', () => {
  it('reads minStep from the wire key minStep', () => {
    expect(toAccessoryMetadata({ minStep: 5 })).toMatchObject({ step: 5 });
  });
  it('reads validValues from the wire key valid-values, not validValues', () => {
    expect(toAccessoryMetadata({ 'valid-values': [0, 1, 2] })).toMatchObject({ validValues: [0, 1, 2] });
    expect(toAccessoryMetadata({ validValues: [0, 1, 2] } as never)).not.toHaveProperty('validValues');
  });
  it('omits metadata that is absent', () => {
    expect(toAccessoryMetadata({})).toEqual({});
  });
});

describe('step check (fail-closed, ERR.InvalidParams)', () => {
  it('refuses a value off the step grid from minValue', async () => {
    const { hub, source } = setup({ minValue: 0, maxValue: 100, step: 5 });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 47 })).rejects.toMatchObject({ code: ERR.InvalidParams });
    expect(source.list()[0]!.values.Brightness).toBe(50);
  });
  it('accepts a value on the step grid', async () => {
    const { hub } = setup({ minValue: 0, maxValue: 100, step: 5 });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 45 })).resolves.toBeDefined();
  });
  it('measures the step from minValue, not from zero', async () => {
    const { hub } = setup({ minValue: 10, maxValue: 100, step: 5 });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 12 })).rejects.toMatchObject({ code: ERR.InvalidParams });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 15 })).resolves.toBeDefined();
  });
  it('does not block a write when the characteristic has no step', async () => {
    const { hub } = setup({ minValue: 0, maxValue: 100 });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 47 })).resolves.toBeDefined();
  });
});

describe('valid-values check (fail-closed, ERR.InvalidParams)', () => {
  it('refuses a value that is not in the valid set and names the allowed values', async () => {
    const { hub } = setup({ validValues: [0, 1, 2] });
    const err = await setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 7 }).catch((e) => e);
    expect(err).toBeInstanceOf(EventsError);
    expect(err.code).toBe(ERR.InvalidParams);
    expect(err.message).toContain('0, 1, 2');
  });
  it('accepts a value in the valid set', async () => {
    const { hub } = setup({ validValues: [0, 1, 2] });
    await expect(setAccessory(hub, writer, { accessory: 'Desk Lamp', characteristic: 'Brightness', value: 2 })).resolves.toBeDefined();
  });
});
