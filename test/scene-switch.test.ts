import { describe, expect, it } from 'vitest';
import { Hub } from '../src/hub.js';
import { hubSubscribe } from '../src/channel.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

// A HomeKit scene is not an accessory Homebridge exposes. The only observable form is a Switch the user
// turns on to run the scene. The existing event path must fire on that switch's On change, once per edge.
describe('switch-backed scene trigger', () => {
  it('fires once when the scene switch turns on, and not again while it stays on', async () => {
    const source = new FakeSource();
    const sw = source.add(fakeAccessory('Leaving Home', 'Switch', 'On', false, { format: 'bool', canWrite: true }));
    const hub = new Hub({ source, logger: () => {} });
    const got: string[] = [];
    const stop = await hubSubscribe(hub, 'claw')('accessory.changed', { accessory: 'Leaving Home', characteristic: 'On' }, (e) => got.push(e.eventId));

    source.change(sw.id, 'On', true);
    expect(got.length).toBe(1);

    source.change(sw.id, 'On', true);
    expect(got.length).toBe(1);

    stop();
  });
});
