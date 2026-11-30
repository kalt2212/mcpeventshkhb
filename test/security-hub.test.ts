import { describe, expect, it } from 'vitest';
import { ERR, EventsError } from '../src/catalog.js';
import { Hub } from '../src/hub.js';
import type { Agent } from '../src/agents.js';
import { setAccessory } from '../src/tools.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const control: Agent = { name: 'alice', role: 'control' };
const security: Agent = { name: 'guard', role: 'security' };

function withDevices(extra: Parameters<FakeSource['add']>[0][] = [], opts: { protectedAccessories?: string[] } = {}) {
  const source = new FakeSource();
  const created = extra.map((a) => source.add(a));
  const hub = new Hub({ source, ...opts });
  return { source, hub, created };
}

async function failure(p: Promise<unknown>): Promise<EventsError> {
  try {
    await p;
  } catch (e) {
    return e as EventsError;
  }
  throw new Error('expected a failure');
}

describe('control role operates everyday devices by default (finding 1, no usability regression)', () => {
  it.each([
    ['Lightbulb', 'On', true],
    ['Fan', 'On', true],
    ['Switch', 'On', true],
    ['Outlet', 'On', true],
    ['Speaker', 'Mute', true],
    ['Television', 'Active', 1],
    ['WindowCovering', 'TargetPosition', 50],
  ])('lets control change a %s', async (serviceType, characteristic, value) => {
    const device = fakeAccessory('Device', serviceType, characteristic, typeof value === 'boolean' ? false : 0, {
      format: typeof value === 'boolean' ? 'bool' : 'int',
      canWrite: true,
      min: 0,
      max: 100,
    });
    const { hub, created } = withDevices([device]);
    await expect(setAccessory(hub, control, { accessory: 'Device', characteristic, value })).resolves.toBeDefined();
    expect(created[0]!.values[characteristic]).toBe(value);
  });

  it('lets control change a thermostat', async () => {
    const thermostat = fakeAccessory('Hall Thermostat', 'Thermostat', 'TargetHeatingCoolingState', 0, { format: 'int', canWrite: true, min: 0, max: 3 });
    const { hub, created } = withDevices([thermostat]);
    await setAccessory(hub, control, { accessory: 'Hall Thermostat', characteristic: 'TargetHeatingCoolingState', value: 3 });
    expect(created[0]!.values.TargetHeatingCoolingState).toBe(3);
  });
});

describe('control role is refused for high-impact devices (finding 1)', () => {
  it.each([
    ['LockMechanism', 'LockTargetState', 1],
    ['GarageDoorOpener', 'TargetDoorState', 1],
    ['SecuritySystem', 'SecuritySystemTargetState', 1],
    ['Door', 'TargetPosition', 100],
    ['Window', 'TargetPosition', 100],
    ['Valve', 'Active', 1],
  ])('refuses control on a %s and asks for the security role', async (serviceType, characteristic, value) => {
    const device = fakeAccessory('Critical', serviceType, characteristic, 0, { format: 'int', canWrite: true, min: 0, max: 100 });
    const { hub, created } = withDevices([device]);
    const err = await failure(setAccessory(hub, control, { accessory: 'Critical', characteristic, value }));
    expect(err.code).toBe(ERR.Forbidden);
    expect(err.message).toMatch(/security/);
    expect(created[0]!.values[characteristic]).toBe(0);
  });

  it('still lets the security role operate a valve', async () => {
    const valve = fakeAccessory('Water Valve', 'Valve', 'Active', 0, { format: 'int', canWrite: true, min: 0, max: 1 });
    const { hub, created } = withDevices([valve]);
    await setAccessory(hub, security, { accessory: 'Water Valve', characteristic: 'Active', value: 1 });
    expect(created[0]!.values.Active).toBe(1);
  });

  it('fails closed for a service type it does not know', async () => {
    const unknown = fakeAccessory('Mystery', 'SomeFutureService', 'On', 0, { format: 'bool', canWrite: true });
    const { hub } = withDevices([unknown]);
    expect((await failure(setAccessory(hub, control, { accessory: 'Mystery', characteristic: 'On', value: true }))).code).toBe(ERR.Forbidden);
  });

  it('keeps the owner opt-in: protectedAccessories still forces the security role on an ordinary device', async () => {
    const lamp = fakeAccessory('Porch Light', 'Lightbulb', 'On', 0, { format: 'bool', canWrite: true });
    const { hub, created } = withDevices([lamp], { protectedAccessories: ['porch light'] });
    expect((await failure(setAccessory(hub, control, { accessory: 'Porch Light', characteristic: 'On', value: true }))).code).toBe(ERR.Forbidden);
    expect(created[0]!.values.On).toBe(0);
  });
});

describe('characteristic values are scalars only (finding 13)', () => {
  const lamp = () => fakeAccessory('Lamp', 'Lightbulb', 'On', 0, { format: 'bool', canWrite: true });

  it.each([
    ['an object', { nested: true }],
    ['an array', [1, 2]],
    ['null', null],
  ])('rejects %s as a value for a boolean characteristic', async (_label, value) => {
    const { hub } = withDevices([lamp()]);
    const err = await failure(setAccessory(hub, control, { accessory: 'Lamp', characteristic: 'On', value: value as never }));
    expect(err.code).toBe(ERR.InvalidParams);
  });

  it('rejects an object for a numeric characteristic', async () => {
    const dimmer = fakeAccessory('Dimmer', 'Lightbulb', 'Brightness', 50, { format: 'int', canWrite: true, min: 0, max: 100 });
    const { hub } = withDevices([dimmer]);
    const err = await failure(setAccessory(hub, control, { accessory: 'Dimmer', characteristic: 'Brightness', value: { x: 1 } as never }));
    expect(err.code).toBe(ERR.InvalidParams);
  });

  it('rejects an oversized string for a string characteristic', async () => {
    const tv = fakeAccessory('TV', 'Television', 'ConfiguredName', 'TV', { format: 'string', canWrite: true });
    const { hub } = withDevices([tv]);
    const err = await failure(setAccessory(hub, control, { accessory: 'TV', characteristic: 'ConfiguredName', value: 'x'.repeat(65) }));
    expect(err.code).toBe(ERR.InvalidParams);
  });
});

describe('integer characteristics reject fractional values (fail closed)', () => {
  it.each([50.5, NaN, Infinity])('rejects %s for an int characteristic', async (value) => {
    const dimmer = fakeAccessory('Dimmer', 'Lightbulb', 'Brightness', 50, { format: 'int', canWrite: true, min: 0, max: 100 });
    const { hub } = withDevices([dimmer]);
    const err = await failure(setAccessory(hub, control, { accessory: 'Dimmer', characteristic: 'Brightness', value }));
    expect(err.code).toBe(ERR.InvalidParams);
  });

  it('still accepts a whole number for an int characteristic', async () => {
    const dimmer = fakeAccessory('Dimmer', 'Lightbulb', 'Brightness', 50, { format: 'int', canWrite: true, min: 0, max: 100 });
    const { hub, created } = withDevices([dimmer]);
    await setAccessory(hub, control, { accessory: 'Dimmer', characteristic: 'Brightness', value: 70 });
    expect(created[0]?.values.Brightness).toBe(70);
  });
});
