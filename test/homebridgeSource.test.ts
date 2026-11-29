import { afterEach, describe, expect, it } from 'vitest';
import { HomebridgeSource } from '../src/source/homebridge.js';
import { fakeUi, service, type UiService } from './helpers/fakeUi.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const door = (v: number) => service(1, 'ContactSensor', 'Front Door', 'ContactSensorState', v);
const lamp = (v: number) => service(2, 'Lightbulb', 'Lamp', 'On', v);
const garage = (v: number) => service(3, 'GarageDoorOpener', 'Garage', 'CurrentDoorState', v);

/**
 * What the live connection to the Homebridge UI may and may not report as a
 * change. Every case here was first seen as a wrong event, or a missing one,
 * with the real source against a UI that behaves like the real one.
 */
describe('HomebridgeSource over the UI socket', () => {
  let ui: Awaited<ReturnType<typeof fakeUi>>;
  let source: HomebridgeSource;
  let changes: string[];

  const start = async (home: UiService[], opts: { marker?: string | null; trustAfterMs?: number; changeWinsMs?: number; pollFallbackMs?: number } = {}) => {
    ui = await fakeUi(home, opts);
    source = new HomebridgeSource({
      url: ui.url,
      username: 'u',
      password: 'p',
      ...(opts.trustAfterMs !== undefined ? { trustAfterMs: opts.trustAfterMs } : {}),
      ...(opts.changeWinsMs !== undefined ? { changeWinsMs: opts.changeWinsMs } : {}),
      ...(opts.pollFallbackMs !== undefined ? { pollFallbackMs: opts.pollFallbackMs } : {}),
    });
    changes = [];
    source.on('change', (c) => changes.push(`${c.accessory.name}.${c.characteristic} ${c.previous}->${c.value}`));
    await source.start();
    const deadline = Date.now() + 3000;
    while (ui.state.gets === 0 && Date.now() < deadline) await sleep(10);
    expect(ui.state.gets).toBe(1);
  };
  const state = (name: string) => Object.values(source.list().find((a) => a.name === name)!.values)[0];

  afterEach(async () => {
    await source?.stop();
    await ui?.close();
  });

  it('does not take the list the UI had cached as news, even in a home with one accessory', async () => {
    await start([garage(1)]);
    ui.cached([garage(0)]); // from before: "open"
    await sleep(80);
    ui.fresh([garage(1)]);
    await sleep(150);
    expect(changes).toEqual([]);
    expect(state('Garage')).toBe(1);
  });

  it('does not take a cached list as news when it is shorter than what is known', async () => {
    await start([door(0), lamp(0), garage(1)]);
    ui.cached([door(1), lamp(0)]); // saved while one bridge was down
    await sleep(80);
    ui.fresh([door(0), lamp(0), garage(1)]);
    await sleep(150);
    expect(changes).toEqual([]);
  });

  it('reports what really changed between its own first look and the UI\'s fresh list', async () => {
    await start([door(0), lamp(0)]);
    ui.cached([door(0), lamp(0)]);
    ui.fresh([door(1), lamp(0)]);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
  });

  it('reports a change at once, even when it touches every accessory of a small home', async () => {
    await start([door(0), lamp(0)]);
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    const before = Date.now();
    ui.changed([door(1), lamp(1)]);
    while (changes.length < 2 && Date.now() - before < 2000) await sleep(5);
    expect(Date.now() - before).toBeLessThan(300);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Lamp.On 0->1']);
    // No second look over REST is needed for it, so none can fail or come back stale.
    expect(ui.state.restCalls).toBe(1);
  });

  it('reports both edges of a short pulse', async () => {
    await start([door(0), lamp(0)]);
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    ui.changed([door(1), lamp(1)]);
    await sleep(100);
    ui.changed([door(0), lamp(0)]);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Lamp.On 0->1', 'Front Door.ContactSensorState 1->0', 'Lamp.On 1->0']);
  });

  it('keeps up with changes that come faster than twice a second', async () => {
    const temp = (v: number) => service(4, 'TemperatureSensor', 'Temp', 'CurrentTemperature', v);
    const hum = (v: number) => service(5, 'HumiditySensor', 'Hum', 'CurrentRelativeHumidity', v);
    await start([temp(20), hum(40)]);
    ui.fresh([temp(20), hum(40)]);
    await sleep(50);
    for (let i = 1; i <= 5; i++) {
      ui.changed([temp(20 + i), hum(40 + i)]);
      await sleep(60);
    }
    expect(changes).toHaveLength(10);
  });

  it('does not let a full list that was read a moment earlier undo a change that arrived meanwhile', async () => {
    await start([door(0), lamp(0), garage(1)]);
    ui.fresh([door(0), lamp(0), garage(1)]);
    await sleep(50);
    // The UI reads every accessory for its periodic full list ("closed")...
    const readEarlier = [door(0), lamp(0), garage(1)];
    // ...the door opens, which it reports straight away...
    ui.changed([door(1)]);
    await sleep(30);
    // ...and only then does the list it had read get sent.
    ui.fresh(readEarlier);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    expect(state('Front Door')).toBe(1);
  });

  it('when a full list disagrees with a change that just arrived, looks again a moment later and settles it', async () => {
    // Case 1: the list really was newer (the door closed again and that change never arrived on its own).
    await start([door(0), lamp(0)], { changeWinsMs: 300 });
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    ui.changed([door(1)]);
    await sleep(30);
    ui.state.services = [door(0), lamp(0)]; // what Homebridge really says now
    ui.fresh([door(0), lamp(0)]);
    await sleep(100);
    // Not believed at once...
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    // ...but settled as soon as the doubt can be resolved.
    await sleep(600);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Front Door.ContactSensorState 1->0']);
    expect(state('Front Door')).toBe(0);
    await source.stop();
    await ui.close();

    // Case 2: the list was the stale one. Looking again confirms the change and reports nothing more.
    await start([door(0), lamp(0)], { changeWinsMs: 300 });
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    ui.state.services = [door(1), lamp(0)];
    ui.changed([door(1)]);
    await sleep(30);
    ui.fresh([door(0), lamp(0)]);
    await sleep(700);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    expect(state('Front Door')).toBe(1);
  });

  it('keeps looking until it can settle such a disagreement when Homebridge does not answer the first time', async () => {
    await start([door(0), lamp(0)], { changeWinsMs: 200, pollFallbackMs: 100 });
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    ui.changed([door(1)]);
    await sleep(30);
    ui.state.services = [door(0), lamp(0)]; // the door closed again, and only the list says so
    ui.fresh([door(0), lamp(0)]);
    ui.state.failRest = 2; // Homebridge is busy when the second look is due
    await sleep(350);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    await sleep(500);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Front Door.ContactSensorState 1->0']);
  });

  it('drops a second look that was overtaken by a newer read, instead of bringing older values back', async () => {
    await start([door(0), lamp(0)], { changeWinsMs: 200, pollFallbackMs: 100 });
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    // A disagreement, so a second look is due in a moment...
    ui.state.services = [door(1), lamp(0)];
    ui.changed([door(1)]);
    await sleep(30);
    ui.fresh([door(0), lamp(0)]);
    // ...and Homebridge takes its time to answer it, with what was true when it was asked.
    ui.state.delayRest = 700;
    await sleep(350);
    expect(ui.state.delayRest).toBe(0);
    // Meanwhile the lamp is turned on and the live connection breaks: everything is read again, and that read is the newer one.
    ui.state.services = [door(1), lamp(1)];
    ui.dropClients();
    await sleep(300);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Lamp.On 0->1']);
    // The slow answer arrives last and still says the lamp is off.
    await sleep(500);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Lamp.On 0->1']);
    expect(state('Lamp')).toBe(1);
  });

  it('reports nothing from a read that was still on its way when it was stopped', async () => {
    await start([door(0), lamp(0)], { changeWinsMs: 200, pollFallbackMs: 100 });
    ui.fresh([door(0), lamp(0)]);
    await sleep(50);
    ui.state.services = [door(1), lamp(1)];
    ui.changed([door(1)]);
    await sleep(30);
    ui.fresh([door(0), lamp(0)]);
    ui.state.delayRest = 400;
    await sleep(350);
    expect(ui.state.delayRest).toBe(0);
    await source.stop();
    await sleep(500);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
  });

  it('still takes a full list as the truth for everything that did not just change', async () => {
    await start([door(0), lamp(0), garage(1)]);
    ui.fresh([door(0), lamp(0), garage(1)]);
    await sleep(50);
    ui.changed([door(1)]);
    await sleep(30);
    ui.fresh([door(0), lamp(1), garage(1)]);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Lamp.On 0->1']);
  });

  it('an announcement that is not followed by a list does not swallow the next change', async () => {
    await start([door(0), lamp(0)]);
    ui.fresh([door(0), lamp(0)]);
    // The UI announces Matter accessories too, and sends no list when there are none.
    ui.announce('matter-accessories-ready-for-control');
    await sleep(50);
    ui.changed([door(1)]);
    await sleep(40);
    ui.changed([door(0)]);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1', 'Front Door.ContactSensorState 1->0']);
  });

  it('understands the announcement older versions of the UI send', async () => {
    await start([garage(1)], { marker: 'accessories-ready-for-control' });
    ui.cached([garage(0)]);
    await sleep(60);
    ui.fresh([garage(1)]);
    await sleep(60);
    ui.changed([garage(0)]);
    await sleep(150);
    expect(changes).toEqual(['Garage.CurrentDoorState 1->0']);
  });

  it('with a UI that never announces anything, catches up with what it ignored while it was waiting', async () => {
    await start([door(0), lamp(0)], { marker: null, trustAfterMs: 200 });
    // A fresh list with a real change arrives unannounced, and is taken for the cache.
    ui.state.services = [door(1), lamp(0)];
    ui.fresh([door(1), lamp(0)]);
    await sleep(100);
    expect(changes).toEqual([]);
    // Nothing else arrives. Once the wait is over, it looks for itself.
    await sleep(400);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    expect(state('Front Door')).toBe(1);
  });

  it('with a UI that never announces anything, keeps trying to catch up when Homebridge does not answer the first time', async () => {
    await start([door(0), lamp(0)], { marker: null, trustAfterMs: 200, pollFallbackMs: 100 });
    ui.state.services = [door(1), lamp(0)];
    ui.fresh([door(1), lamp(0)]); // unannounced: taken for the cache
    ui.state.failRest = 2; // Homebridge is busy when the wait is over
    await sleep(280);
    expect(changes).toEqual([]);
    // The door sends nothing more. The state is read again until it can be.
    await sleep(500);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
    expect(state('Front Door')).toBe(1);
  });

  it('with a UI that never announces anything, starts trusting what arrives after a wait rather than staying deaf', async () => {
    await start([door(0), lamp(0)], { marker: null, trustAfterMs: 200 });
    ui.cached([door(1), lamp(0)]);
    await sleep(300);
    expect(changes).toEqual([]);
    ui.changed([door(1)]);
    await sleep(150);
    expect(changes).toEqual(['Front Door.ContactSensorState 0->1']);
  });
});

describe('HomebridgeSource signing in', () => {
  it('does not send the password on to wherever a redirect points', async () => {
    const { createServer } = await import('node:http');
    const listen = (handler: Parameters<typeof createServer>[1]) =>
      new Promise<{ url: string; close: () => void }>((resolve) => {
        const server = createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() }));
      });
    let received = 0;
    const elsewhere = await listen((_req, res) => {
      received++;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 't' }));
    });
    // 307 keeps the method and the body: a client that follows it posts the password again.
    const front = await listen((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/api/auth/login` });
      res.end();
    });
    const source = new HomebridgeSource({ url: front.url, username: 'u', password: 'p' });
    try {
      await expect(source.start()).rejects.toThrow(new RegExp(`redirect to ${elsewhere.url} \\(HTTP 307\\), and the password is not sent on`));
      expect(received).toBe(0);
    } finally {
      await source.stop();
      front.close();
      elsewhere.close();
    }
  });
});
