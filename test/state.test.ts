import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelBridge, GIVE_UP_RESTORING_MS, hubSubscribe, listWatches, MAX_WATCHES, unwatchEvent, type WatchStore } from '../src/channel.js';
import { Hub } from '../src/hub.js';
import { StateFile } from '../src/state.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

describe('StateFile', () => {
  let dir: string;
  let file: string;
  let logs: string[];
  const open = () => new StateFile(file, (m) => logs.push(m));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'hbe-state-'));
    file = path.join(dir, 'sub', 'state.json');
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('starts empty when there is no file, without creating one', () => {
    expect(open().for('openclaw').load()).toEqual({ nextId: 1, watches: [] });
    expect(existsSync(file)).toBe(false);
  });

  it('saves one agent\'s watches where only the owner can read them, and reads them back', () => {
    const watches = [{ id: 'w3', event: 'sensor.triggered', arguments: { accessory: 'Front Door', during: '23:00-07:00' }, note: 'Tell the user.', once: true, expiresAt: 123 }];
    open().for('openclaw').save({ nextId: 4, watches });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(open().for('openclaw').load()).toEqual({ nextId: 4, watches });
    expect(open().for('hermes').load()).toEqual({ nextId: 1, watches: [] });
    // No temporary file is left behind.
    expect(readdirSync(path.dirname(file))).toEqual(['state.json']);
  });

  it('keeps what other agents saved', () => {
    const state = open();
    state.for('openclaw').save({ nextId: 2, watches: [{ id: 'w1', event: 'security.changed' }] });
    state.for('hermes').save({ nextId: 5, watches: [] });
    const again = open();
    expect(again.for('openclaw').load().watches).toHaveLength(1);
    expect(again.for('hermes').load().nextId).toBe(5);
  });

  it('sets a corrupt file aside instead of crashing or overwriting it', () => {
    open().for('a').save({ nextId: 2, watches: [] });
    writeFileSync(file, '{"version":1,"agents":');
    const state = open();
    expect(state.for('a').load()).toEqual({ nextId: 1, watches: [] });
    expect(logs.join('\n')).toMatch(/could not be read/);
    expect(readFileSync(`${file}.corrupt`, 'utf8')).toBe('{"version":1,"agents":');
    state.for('a').save({ nextId: 3, watches: [] });
    expect(open().for('a').load().nextId).toBe(3);
  });

  it('drops entries that are not watches, keeping the valid ones', () => {
    open().for('a').save({ nextId: 2, watches: [] });
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        agents: {
          a: {
            nextId: 'x',
            watches: [{ id: 'w1', event: 'security.changed' }, { id: '../etc', event: 'security.changed' }, { id: 'w2' }, 'nope', { id: 'w3', event: 'sensor.triggered', arguments: [], note: 7 }],
          },
          broken: 'not an agent section',
        },
      }),
    );
    const loaded = open().for('a').load();
    expect(loaded.watches).toEqual([{ id: 'w1', event: 'security.changed' }]);
    expect(loaded.nextId).toBe(2);
    expect(logs.join('\n')).toMatch(/ignored 4 saved watches/);
  });

  it('reports a failed write once and carries on', () => {
    const state = new StateFile(path.join(dir, 'state.json', 'cannot', 'be.json'), (m) => logs.push(m));
    writeFileSync(path.join(dir, 'state.json'), 'a file where a folder is needed');
    const store = state.for('a');
    expect(() => store.save({ nextId: 2, watches: [] })).not.toThrow();
    store.save({ nextId: 3, watches: [] });
    expect(logs.filter((l) => /could not be saved/.test(l))).toHaveLength(1);
  });
});

describe('watches that survive a restart', () => {
  let source: FakeSource;
  let hub: Hub;
  let door: Accessory;
  let sent: Array<{ content: string; meta: Record<string, string> }>;
  let saved: { nextId: number; watches: any[] };
  let saves: number;
  let bridges: ChannelBridge[];
  const store: WatchStore = {
    load: () => structuredClone(saved),
    save: (s) => {
      saved = structuredClone(s);
      saves++;
    },
  };
  const start = () => {
    const b = new ChannelBridge({ subscribe: hubSubscribe(hub, 'openclaw'), send: (content, meta) => sent.push({ content, meta }), store });
    bridges.push(b);
    return b;
  };
  /** A fresh hub over the same home, like the process starting again. */
  const restart = () => {
    for (const b of bridges) b.stop();
    hub = new Hub({ source });
    sent = [];
    return start();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    hub = new Hub({ source });
    sent = [];
    saved = { nextId: 1, watches: [] };
    saves = 0;
    bridges = [];
  });
  afterEach(() => {
    for (const b of bridges) b.stop();
    vi.useRealTimers();
  });

  it('saves a watch the agent creates, but not the owner\'s fixed ones', async () => {
    const b = start();
    await b.add({ event: 'security.changed', note: 'fixed' }, 'config');
    expect(saves).toBe(0);
    const w = await b.add({ event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Tell the user.', expiresInMinutes: 60 });
    expect(saved.watches).toEqual([{ id: w.id, event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Tell the user.', expiresAt: Date.now() + 3_600_000 }]);
    expect(saved.nextId).toBe(3);
  });

  it('brings a watch back after a restart with the same id, and it fires', async () => {
    const w = await start().add({ event: 'sensor.triggered', arguments: { accessory: 'Front Door' }, note: 'Tell the user.' });
    const b = restart();
    await b.restore();
    expect(b.list()).toEqual([{ id: w.id, event: 'sensor.triggered', args: { accessory: 'Front Door' }, note: 'Tell the user.', source: 'agent' }]);
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toBe('Front Door: contact opened\nnote: Tell the user.');
    expect(sent[0]!.meta.watch_id).toBe(w.id);
  });

  it('stopping the server does not forget the watches', async () => {
    const b = start();
    await b.add({ event: 'security.changed' });
    b.stop();
    expect(saved.watches).toHaveLength(1);
  });

  it('never reuses an id, even for the owner\'s watches added before restoring', async () => {
    const first = start();
    await first.add({ event: 'security.changed' });
    const second = await first.add({ event: 'sensor.triggered' });
    first.remove(second.id);
    const b = restart();
    const fixed = await b.add({ event: 'sensor.cleared' }, 'config');
    await b.restore();
    const fresh = await b.add({ event: 'accessory.changed' });
    expect(new Set([fixed.id, fresh.id, ...b.list().map((w) => w.id)]).size).toBe(3);
    expect([fixed.id, fresh.id]).not.toContain(second.id);
  });

  it('forgets a watch when the agent removes it, when it expires, and when a one-shot fires', async () => {
    const b = start();
    const removed = await b.add({ event: 'security.changed' });
    const expiring = await b.add({ event: 'sensor.cleared', expiresInMinutes: 5 });
    const once = await b.add({ event: 'sensor.triggered', once: true });
    expect(saved.watches.map((w) => w.id)).toEqual([removed.id, expiring.id, once.id]);
    expect(unwatchEvent(b, { id: removed.id })).toMatch(/Removed/);
    expect(saved.watches.map((w) => w.id)).toEqual([expiring.id, once.id]);
    source.change(door.id, 'ContactSensorState', 1);
    expect(saved.watches.map((w) => w.id)).toEqual([expiring.id]);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(saved.watches).toEqual([]);
  });

  it('does not bring back a watch that expired while the server was down, and keeps the deadline of one that did not', async () => {
    const first = start();
    await first.add({ event: 'security.changed', expiresInMinutes: 5 });
    const longer = await first.add({ event: 'sensor.triggered', expiresInMinutes: 30 });
    for (const b of bridges) b.stop();
    vi.advanceTimersByTime(10 * 60_000);
    const b = restart();
    await b.restore();
    expect(b.list().map((w) => w.id)).toEqual([longer.id]);
    expect(saved.watches.map((w) => w.id)).toEqual([longer.id]);
    vi.advanceTimersByTime(20 * 60_000 + 1);
    expect(b.list()).toEqual([]);
  });

  it('keeps a watch whose accessory is not there yet, shows why, and activates it when the accessory appears', async () => {
    saved = { nextId: 2, watches: [{ id: 'w1', event: 'sensor.triggered', arguments: { accessory: 'Garage Door' }, note: 'n' }] };
    source.connected = false;
    const b = start();
    await b.restore();
    expect(b.pendingCount).toBe(1);
    expect(listWatches(b)).toMatch(/^w1 \| sensor\.triggered \| .*NOT ACTIVE YET: No accessory called "Garage Door"/);
    expect(saved.watches).toHaveLength(1);
    expect(sent).toEqual([]);

    const garage = source.add(fakeAccessory('Garage Door', 'ContactSensor', 'ContactSensorState', 0));
    source.connected = true;
    await b.retryPending(true);
    expect(b.pendingCount).toBe(0);
    expect(listWatches(b)).not.toMatch(/NOT ACTIVE/);
    source.change(garage.id, 'ContactSensorState', 1);
    expect(sent.map((s) => s.content)).toEqual(['Garage Door: contact opened\nnote: n']);
  });

  it('gives up on a watch that still cannot be created well after Homebridge is back, and tells the agent', async () => {
    saved = { nextId: 2, watches: [{ id: 'w1', event: 'sensor.triggered', arguments: { accessory: 'Old Sensor' } }] };
    const b = start();
    await b.restore();
    // While Homebridge is unreachable nothing can be concluded, however long it lasts.
    vi.advanceTimersByTime(GIVE_UP_RESTORING_MS * 3);
    await b.retryPending(false);
    expect(b.pendingCount).toBe(1);

    await b.retryPending(true);
    vi.advanceTimersByTime(GIVE_UP_RESTORING_MS - 1000);
    await b.retryPending(true);
    expect(b.pendingCount).toBe(1);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1000);
    await b.retryPending(true);
    expect(b.pendingCount).toBe(0);
    expect(saved.watches).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.meta).toEqual({ event: 'watch_lost', watch_id: 'w1' });
    expect(sent[0]!.content).toMatch(/Watch w1 \(sensor\.triggered\) could not be restored after a restart.*No accessory called "Old Sensor"/);
  });

  it('lets the agent remove a watch that is not active yet, and counts it towards the limit', async () => {
    saved = { nextId: 2, watches: [{ id: 'w1', event: 'sensor.triggered', arguments: { accessory: 'Old Sensor' } }] };
    const b = start();
    await b.restore();
    for (let i = 0; i < MAX_WATCHES - 1; i++) await b.add({ event: 'security.changed' });
    await expect(b.add({ event: 'security.changed' })).rejects.toThrow(/already 50 watches/);
    expect(unwatchEvent(b, { id: 'w1' })).toBe('Removed w1.');
    expect(b.pendingCount).toBe(0);
    expect(saved.watches.some((w) => w.id === 'w1')).toBe(false);
    await b.add({ event: 'security.changed' });
  });

  it('a watch removed while it was being restored stays removed', async () => {
    saved = { nextId: 2, watches: [{ id: 'w1', event: 'sensor.triggered', arguments: { accessory: 'Front Door' } }] };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = hubSubscribe(hub, 'openclaw');
    const b = new ChannelBridge({
      subscribe: async (...a) => {
        await gate;
        return inner(...a);
      },
      send: (content, meta) => sent.push({ content, meta }),
      store,
    });
    bridges.push(b);
    const restoring = b.restore();
    expect(b.remove('w1')).toBe(true);
    release();
    await restoring;
    expect(b.list()).toEqual([]);
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toEqual([]);
    expect(saved.watches).toEqual([]);
  });

  it('a watch removed while a later retry was creating it does not stay in the saved file', async () => {
    saved = { nextId: 2, watches: [{ id: 'w1', event: 'sensor.triggered', arguments: { accessory: 'Front Door' } }] };
    let attempts = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = hubSubscribe(hub, 'openclaw');
    const b = new ChannelBridge({
      subscribe: async (...a) => {
        // The first attempt fails, as when the accessory is not there yet; the second one is slow.
        if (++attempts === 1) throw new Error('not yet');
        await gate;
        return inner(...a);
      },
      send: (content, meta) => sent.push({ content, meta }),
      store,
    });
    bridges.push(b);
    await b.restore();
    expect(b.pendingCount).toBe(1);
    const retrying = b.retryPending(true);
    expect(b.remove('w1')).toBe(true);
    // Saved at the moment of removal, and not put back when the slow attempt finishes.
    expect(saved.watches).toEqual([]);
    release();
    await retrying;
    expect(saved.watches).toEqual([]);
    expect(b.list()).toEqual([]);
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toEqual([]);
  });

  it('says whether watches survive a restart', () => {
    expect(start().persistent).toBe(true);
    expect(new ChannelBridge({ subscribe: hubSubscribe(hub), send: () => {} }).persistent).toBe(false);
  });
});
