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

  it('survives a Homebridge crash: reports it, reconnects, and catches up on what changed meanwhile', async () => {
    const statuses: boolean[] = [];
    source.on('status', (s) => statuses.push(s.connected));
    await hb.control('Front Door', 1);
    await until(() => find('Front Door').values.ContactSensorState === 1, 3000, 'the door to be open before the crash');
    changes.length = 0;

    hb.kill();
    await until(() => !source.connected, 20_000, 'the source to notice Homebridge is gone');
    await expect(source.set(find('Desk Lamp').id, 'On', true)).rejects.toThrow(/unreachable/);
    expect(source.list().length).toBeGreaterThan(0);

    // The fake accessories reset to closed on boot, so the door "closed while we were not looking".
    await hb.restart();
    await until(() => source.connected, 60_000, 'the source to reconnect');
    await until(() => seen('Front Door', 'ContactSensorState', 0), 10_000, 'the missed change to be reported');
    expect(statuses).toContain(false);
    expect(statuses.at(-1)).toBe(true);

    changes.length = 0;
    await hb.control('Hall Motion', true);
    await until(() => seen('Hall Motion', 'MotionDetected', 1), 5000, 'live changes after reconnecting');
    expect(changes.filter((c) => c.accessory.name === 'Hall Motion' && Number(c.value) === 1)).toHaveLength(1);
  });
});
