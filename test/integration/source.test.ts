import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HomebridgeSource } from '../../src/source/homebridge.js';
import type { RawChange } from '../../src/types.js';
import { startHomebridge, TESTKIT_ACCESSORIES, until, type TestHomebridge } from '../helpers/homebridge.js';

describe('HomebridgeSource against a real Homebridge', () => {
  let hb: TestHomebridge;
  let source: HomebridgeSource;
  const changes: RawChange[] = [];

  beforeAll(async () => {
    hb = await startHomebridge();
    source = new HomebridgeSource({ url: hb.url, username: hb.username, password: hb.password });
    source.on('change', (c) => changes.push(c));
    await source.start();
  });

  afterAll(async () => {
    await source?.stop();
    await hb?.stop();
  });

  const find = (name: string) => source.list().find((a) => a.name === name)!;
  const seen = (name: string, characteristic: string, value: unknown) =>
    changes.some((c) => c.accessory.name === name && c.characteristic === characteristic && Number(c.value) === Number(value));

  it('lists the accessories without the bridge housekeeping services', () => {
    const names = source.list().map((a) => a.name);
    for (const n of TESTKIT_ACCESSORIES) expect(names).toContain(n);
    expect(source.list().some((a) => a.serviceType === 'ProtocolInformation')).toBe(false);
    expect(find('Front Door')).toMatchObject({ serviceType: 'ContactSensor', values: { ContactSensorState: 0 } });
    expect(source.connected).toBe(true);
  });

  it('emits nothing for the initial snapshot', () => {
    expect(changes).toEqual([]);
  });

  it('reports a physical change within three seconds', async () => {
    await hb.control('Front Door', 1);
    await until(() => seen('Front Door', 'ContactSensorState', 1), 3000, 'the door change');
    const c = changes.find((x) => x.accessory.name === 'Front Door')!;
    expect(Number(c.previous)).toBe(0);
    expect(find('Front Door').values.ContactSensorState).toBe(1);
  });

  it('writes a characteristic and reports the resulting change', async () => {
    const updated = await source.set(find('Desk Lamp').id, 'On', true);
    expect(Number(updated.values.On)).toBe(1);
    await until(() => seen('Desk Lamp', 'On', 1), 3000, 'the lamp change');
  });

  it('follows a lock from target to current state', async () => {
    await source.set(find('Back Lock').id, 'LockTargetState', 0);
    await until(() => seen('Back Lock', 'LockCurrentState', 0), 3000, 'the lock to unlock');
  });

  it('recovers from an expired token without the caller noticing', async () => {
    (source as unknown as { token: string }).token = 'expired';
    const updated = await source.set(find('Desk Lamp').id, 'On', false);
    expect(Number(updated.values.On)).toBe(0);
  });

  it('rejects wrong credentials without echoing the password', async () => {
    const bad = new HomebridgeSource({ url: hb.url, username: hb.username, password: 'wrong-secret-pw' });
    const err = await bad.start().then(
      () => null,
      (e: Error) => e,
    );
    await bad.stop();
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/username or password/i);
    expect(err!.message).not.toContain('wrong-secret-pw');
  });
});
