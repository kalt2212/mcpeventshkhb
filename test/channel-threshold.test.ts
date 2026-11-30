import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChannelBridge, hubSubscribe } from '../src/channel.js';
import { Hub } from '../src/hub.js';
import { StateFile } from '../src/state.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const humidity = () => fakeAccessory('Living Humidity', 'HumiditySensor', 'CurrentRelativeHumidity', 50, { format: 'uint8', canWrite: false });
const args = { accessory: 'Living Humidity', characteristic: 'CurrentRelativeHumidity', threshold: { above: 60 } };

/** One "process": a fresh hub and channel on the same source and state file, as after a restart. */
function boot(source: FakeSource, statePath: string) {
  const hub = new Hub({ source, logger: () => {} });
  const sent: string[] = [];
  const channel = new ChannelBridge({
    subscribe: hubSubscribe(hub, 'claw'),
    send: (content) => { sent.push(content); },
    store: new StateFile(statePath).for('claw'),
    limitPerMinute: 1000,
    priorityPerAccessoryPerMinute: 1000,
  });
  return { hub, channel, sent };
}

describe('threshold watch created by an agent, end to end (watch_event -> channel -> hub)', () => {
  it('persists its side and, after a restart, fires only on a genuine crossing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chthr-'));
    try {
      const statePath = path.join(dir, 'state.json');
      const source = new FakeSource();
      const a = source.add(humidity());

      // Process 1: the agent creates the watch and the reading goes above the bound.
      const first = boot(source, statePath);
      await first.channel.add({ event: 'accessory.changed', arguments: args });
      source.change(a.id, 'CurrentRelativeHumidity', 70);
      expect(first.sent.length).toBe(1);
      first.channel.stop();

      // Restart: process 2 restores the watch from the state file.
      const second = boot(source, statePath);
      await second.channel.restore();
      expect(second.channel.pendingCount).toBe(0);

      // Still above the bound after the restart: no spurious wake-up.
      source.change(a.id, 'CurrentRelativeHumidity', 72);
      expect(second.sent.length).toBe(0);

      // A genuine crossing below and back above does wake the agent.
      source.change(a.id, 'CurrentRelativeHumidity', 55);
      source.change(a.id, 'CurrentRelativeHumidity', 65);
      expect(second.sent.length).toBe(2);
      second.channel.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
