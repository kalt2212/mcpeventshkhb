import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.js';
import { Hub } from '../src/hub.js';
import { EventHistory } from '../src/history.js';
import { wakeText, clipWake } from '../src/wake.js';
import { listAccessories, setAccessory } from '../src/tools.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const lamp = () => fakeAccessory('Desk Lamp', 'Lightbulb', 'On', 0, { format: 'bool', canWrite: true });
const fan = () => fakeAccessory('Ceiling Fan', 'Fan', 'On', 0, { format: 'bool', canWrite: true });

function hubWith(...accessories: ReturnType<typeof lamp>[]) {
  const source = new FakeSource();
  for (const a of accessories) source.add(a);
  return { hub: new Hub({ source, logger: () => {} }), source };
}

describe('exposure allowlist', () => {
  it('hides accessories an agent is not exposed to from listings and reads', async () => {
    const { hub } = hubWith(lamp(), fan());
    const agent: Agent = { name: 'claw', role: 'control', exposed: ['Desk Lamp'] };
    const text = listAccessories(hub, { }, agent);
    expect(text).toContain('Desk Lamp');
    expect(text).not.toContain('Ceiling Fan');
  });
  it('fails closed on writes to accessories outside the allowlist', async () => {
    const { hub, source } = hubWith(lamp(), fan());
    const agent: Agent = { name: 'claw', role: 'control', exposed: ['Desk Lamp'] };
    await expect(setAccessory(hub, agent, { accessory: 'Ceiling Fan', characteristic: 'On', value: true })).rejects.toThrow(/not exposed/);
    expect(source.list().find((a) => a.name === 'Ceiling Fan')!.values.On).toBe(0);
  });
  it('without exposed, every accessory stays visible (backward compatible)', () => {
    const { hub } = hubWith(lamp(), fan());
    const text = listAccessories(hub, {}, { name: 'claw', role: 'control' });
    expect(text).toContain('Ceiling Fan');
  });
});

describe('read-only agents', () => {
  it('rejects set_accessory for an agent with readOnly true, even with the security role', async () => {
    const { hub, source } = hubWith(lamp());
    const agent: Agent = { name: 'watcher', role: 'security', readOnly: true };
    await expect(setAccessory(hub, agent, { accessory: 'Desk Lamp', characteristic: 'On', value: true })).rejects.toThrow(/read-only/);
    expect(source.list()[0]!.values.On).toBe(0);
  });
});

describe('serialized writes per accessory', () => {
  it('runs two writes to the same accessory one after the other', async () => {
    const dimmer = fakeAccessory('Desk Lamp', 'Lightbulb', 'Brightness', 0, { format: 'uint8', canWrite: true, min: 0, max: 100 });
    const { hub, source } = hubWith(dimmer);
    const order: string[] = [];
    const original = source.set.bind(source);
    source.set = async (id, c, v) => {
      order.push(`start ${String(v)}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end ${String(v)}`);
      return original(id, c, v);
    };
    const agent: Agent = { name: 'claw', role: 'control' };
    await Promise.all([hub.setAccessory(agent, 'Desk Lamp', 'Brightness', 10), hub.setAccessory(agent, 'Desk Lamp', 'Brightness', 20)].map((p) => p.catch(() => {})));
    expect(order).toEqual(['start 10', 'end 10', 'start 20', 'end 20']);
  });
});

describe('context budget for wake-ups', () => {
  it('truncates a long note with the truncated marker', () => {
    const note = 'a'.repeat(900);
    const text = wakeText(`Front Door: contact opened\nnote: ${note}`, { event: 'sensor.triggered' }, { maxNoteChars: 500 });
    expect(text).toContain('note: ' + 'a'.repeat(500) + '... [truncated]');
    expect(text).not.toContain('a'.repeat(501));
  });
  it('truncates a long event summary', () => {
    const text = clipWake('x'.repeat(800), { maxEventChars: 300 });
    expect(text.length).toBeLessThanOrEqual(300 + '... [truncated]'.length);
    expect(text.endsWith('... [truncated]')).toBe(true);
  });
  it('leaves short content unchanged', () => {
    expect(clipWake('short', { maxEventChars: 300 })).toBe('short');
  });
});

describe('SQLite tool telemetry', () => {
  it('records agent, action, status and duration for a tool call', () => {
    const h = new EventHistory(':memory:');
    h.recordToolCall({ timestamp: '2026-11-30T10:00:00.000Z', agent: 'claw', action: 'set_accessory', status: 'ok', durationMs: 12 });
    h.recordToolCall({ timestamp: '2026-11-30T10:01:00.000Z', agent: 'claw', action: 'set_accessory', status: 'error', durationMs: 3 });
    const rows = h.queryToolCalls({ limit: 10 });
    expect(rows.map((r) => r.status)).toEqual(['error', 'ok']);
    expect(rows[0]).toMatchObject({ agent: 'claw', action: 'set_accessory', durationMs: 3 });
    h.close();
  });
});
