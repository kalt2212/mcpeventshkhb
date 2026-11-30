import { describe, expect, it } from 'vitest';
import { ERR, EventsError, parseArgs } from '../src/catalog.js';
import { crossed, sideOf } from '../src/threshold.js';

describe('threshold side', () => {
  it('is inside a band when between the bounds, outside otherwise', () => {
    expect(sideOf(61, { above: 60 })).toBe('above');
    expect(sideOf(59, { above: 60 })).toBe('below');
    expect(sideOf(15, { above: 10, below: 20 })).toBe('inside');
    expect(sideOf(25, { above: 10, below: 20 })).toBe('outside');
  });
});

describe('threshold crossing (edge-triggered)', () => {
  it('fires once when a reading rises above the bound', () => {
    expect(crossed('below', 61, { above: 60 })).toBe(true);
  });
  it('does not fire again while the reading stays above', () => {
    expect(crossed('above', 62, { above: 60 })).toBe(false);
  });
  it('fires on each crossing when a reading bounces across the bound', () => {
    expect(crossed('below', 61, { above: 60 })).toBe(true);
    expect(crossed('above', 59, { above: 60 })).toBe(true);
  });
  it('fires on entering a band and not on leaving it', () => {
    expect(crossed('outside', 15, { above: 10, below: 20 })).toBe(true);
    expect(crossed('inside', 25, { above: 10, below: 20 })).toBe(true);
    expect(crossed('inside', 15, { above: 10, below: 20 })).toBe(false);
  });
});

describe('threshold validation (fail-closed)', () => {
  const sub = (threshold: unknown, characteristic = 'CurrentRelativeHumidity') =>
    parseArgs('accessory.changed', { accessory: 'Living Humidity', characteristic, threshold });

  it('accepts a single bound', () => {
    expect(sub({ above: 60 }).threshold).toEqual({ above: 60 });
  });
  it('accepts a band when above is less than below', () => {
    expect(sub({ above: 10, below: 20 }).threshold).toEqual({ above: 10, below: 20 });
  });
  it('refuses a band where above is not less than below', () => {
    expect(() => sub({ above: 20, below: 10 })).toThrow(EventsError);
    try { sub({ above: 20, below: 10 }); } catch (e) { expect((e as EventsError).code).toBe(ERR.InvalidParams); }
  });
  it('refuses a threshold with no bound', () => {
    expect(() => sub({})).toThrow(/above|below/);
  });
  it('refuses a non-numeric bound', () => {
    expect(() => sub({ above: '60' })).toThrow(EventsError);
  });
  it('refuses a threshold without a characteristic', () => {
    expect(() => parseArgs('accessory.changed', { accessory: 'Living Humidity', threshold: { above: 60 } })).toThrow(/characteristic/);
  });
});

import { StateFile } from '../src/state.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('threshold side survives a restart', () => {
  it('saves the last side with the watch, so a restart does not re-fire a crossing already seen', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'thr-'));
    try {
      const file = path.join(dir, 'state.json');
      const first = new StateFile(file);
      first.for('claw').save({
        nextId: 2,
        watches: [{ id: 'w1', event: 'accessory.changed', arguments: { threshold: { above: 60 } }, lastSide: 'above' }],
      });
      const reread = new StateFile(file).for('claw').load();
      expect(reread.watches[0]!.lastSide).toBe('above');
      expect(JSON.parse(readFileSync(file, 'utf8')).agents.claw.watches[0].lastSide).toBe('above');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('ignores a saved side that is not a known side name', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'thr-'));
    try {
      const file = path.join(dir, 'state.json');
      const first = new StateFile(file);
      first.for('claw').save({ nextId: 2, watches: [{ id: 'w1', event: 'accessory.changed', lastSide: 'sideways' } as never] });
      expect(new StateFile(file).for('claw').load().watches[0]!.lastSide).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
