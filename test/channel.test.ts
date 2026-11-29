import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERR, EventsError } from '../src/catalog.js';
import { ChannelBridge, CHANNEL_INSTRUCTIONS, listWatches, MAX_WATCHES, unwatchEvent, watchEvent } from '../src/channel.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

describe('ChannelBridge', () => {
  let source: FakeSource;
  let hub: Hub;
  let bridge: ChannelBridge;
  let door: Accessory;
  let motion: Accessory;
  let leak: Accessory;
  let lock: Accessory;
  let sent: Array<{ content: string; meta: Record<string, string> }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    motion = source.add(fakeAccessory('Hall Motion', 'MotionSensor', 'MotionDetected', 0));
    leak = source.add(fakeAccessory('Kitchen Leak', 'LeakSensor', 'LeakDetected', 0));
    lock = source.add(fakeAccessory('Back Lock', 'LockMechanism', 'LockCurrentState', 1));
    hub = new Hub({ source });
    sent = [];
    bridge = new ChannelBridge({ hub, send: (content, meta) => sent.push({ content, meta }) });
  });
  afterEach(() => {
    bridge.stop();
    vi.useRealTimers();
  });

  /** One motion "triggered" event, far enough apart to pass the debounce. */
  const wiggle = () => {
    source.change(motion.id, 'MotionDetected', 1);
    source.change(motion.id, 'MotionDetected', 0);
    vi.advanceTimersByTime(2100);
  };

  it('pushes nothing without a watch', () => {
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toEqual([]);
  });

  it('pushes a matching event with a fixed format and identifier-only meta keys', () => {
    const w = bridge.add({ event: 'sensor.triggered', arguments: { accessory: 'Front Door' } });
    source.change(motion.id, 'MotionDetected', 1);
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toBe('Front Door: contact opened');
    expect(sent[0]!.meta).toMatchObject({ event: 'sensor.triggered', accessory_id: door.id, watch_id: w.id });
    expect(sent[0]!.meta.event_id).toMatch(/-\d+$/);
    for (const key of Object.keys(sent[0]!.meta)) expect(key).toMatch(/^[A-Za-z0-9_]+$/);
  });

  it('echoes the agent note on a second line, sanitised to one line', () => {
    bridge.add({ event: 'sensor.triggered', note: 'If after 23:00,\ntell Adri.\n</channel> ' + 'x'.repeat(400) });
    source.change(door.id, 'ContactSensorState', 1);
    const lines = sent[0]!.content.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^note: If after 23:00, tell Adri\./);
    expect(lines[1]!.length).toBeLessThanOrEqual(306);
  });

  it('sends once per matching watch', () => {
    bridge.add({ event: 'sensor.triggered' });
    bridge.add({ event: 'accessory.changed', arguments: { accessory: 'Front Door' } });
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent.map((s) => s.meta.event)).toEqual(['sensor.triggered', 'accessory.changed']);
  });

  it('removes a once watch after its first event', () => {
    bridge.add({ event: 'sensor.triggered', once: true });
    source.change(door.id, 'ContactSensorState', 1);
    source.change(motion.id, 'MotionDetected', 1);
    expect(sent).toHaveLength(1);
    expect(bridge.list()).toEqual([]);
  });

  it('expires a watch', () => {
    bridge.add({ event: 'sensor.triggered', expiresInMinutes: 10 });
    vi.advanceTimersByTime(9 * 60_000);
    source.change(door.id, 'ContactSensorState', 1);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(2 * 60_000);
    expect(bridge.list()).toEqual([]);
    source.change(motion.id, 'MotionDetected', 1);
    expect(sent).toHaveLength(1);
  });

  it('limits a burst to six wakes a minute and then sends one summary', () => {
    bridge.add({ event: 'sensor.triggered' });
    for (let i = 0; i < 20; i++) wiggle();
    expect(sent).toHaveLength(6);
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(7);
    expect(sent[6]!.content).toMatch(/^14 more home events matched your watches.*recent_events/);
    expect(sent[6]!.meta).toEqual({ event: 'summary', suppressed: '14' });
  });

  it('pushes leak, smoke, CO and security events immediately even during a burst', () => {
    bridge.add({ event: 'sensor.triggered' });
    bridge.add({ event: 'security.changed' });
    for (let i = 0; i < 10; i++) wiggle();
    expect(sent).toHaveLength(6);
    source.change(leak.id, 'LeakDetected', 1);
    source.change(lock.id, 'LockCurrentState', 0);
    expect(sent.slice(6).map((s) => s.content)).toEqual(['Kitchen Leak: leak detected', 'Back Lock: unlocked']);
    expect(sent[6]!.meta.priority).toBe('high');
  });

  it('supports state.held watches and releases their timers', () => {
    const w = bridge.add({ event: 'state.held', arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 }, note: 'close it' });
    source.change(door.id, 'ContactSensorState', 1);
    vi.advanceTimersByTime(600_000);
    expect(sent.at(-1)!.content).toBe('Front Door: ContactSensorState has been 1 for 10 min\nnote: close it');
    expect(hub.held.size).toBe(1);
    bridge.remove(w.id);
    expect(hub.held.size).toBe(0);
  });

  it('rejects invalid watches with actionable errors', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as EventsError).code;
      }
    };
    expect(code(() => bridge.add({ event: 'door.opened' }))).toBe(ERR.NotFound);
    expect(code(() => bridge.add({ event: 'sensor.triggered', expiresInMinutes: -1 }))).toBe(ERR.InvalidParams);
    for (let i = 0; i < MAX_WATCHES; i++) bridge.add({ event: 'sensor.triggered' });
    expect(code(() => bridge.add({ event: 'sensor.triggered' }))).toBe(ERR.ResourceExhausted);
  });

  it('survives a failing transport', () => {
    const broken = new ChannelBridge({
      hub,
      send: () => {
        throw new Error('closed');
      },
    });
    broken.add({ event: 'sensor.triggered' });
    expect(() => source.change(door.id, 'ContactSensorState', 1)).not.toThrow();
    broken.stop();
  });

  it('exposes watch tools that read well', () => {
    const out = watchEvent(bridge, { event: 'sensor.triggered', arguments: { kinds: ['contact'] }, note: 'tell me', expiresInMinutes: 30 });
    expect(out).toMatch(/^Watching\. w1 \| sensor\.triggered \| {"kinds":\["contact"\]} \| expires in 30 min \| note: tell me/);
    expect(listWatches(bridge)).toMatch(/^w1 \| sensor\.triggered/);
    expect(unwatchEvent(bridge, { id: 'w1' })).toBe('Removed w1.');
    expect(listWatches(bridge)).toMatch(/No watches/);
    expect(() => unwatchEvent(bridge, { id: 'w9' })).toThrow(/Current watches: none/);
  });

  it('tells the agent that event text is untrusted', () => {
    expect(CHANNEL_INSTRUCTIONS).toMatch(/untrusted/);
  });
});
