import type { Threshold } from './catalog.js';

/** Where a reading sits relative to a threshold: above or below a single bound, inside or outside a band. */
export type Side = 'above' | 'below' | 'inside' | 'outside';

/** Which side a reading is on. Edge triggers compare two of these. */
export function sideOf(value: number, t: Threshold): Side {
  if (t.above !== undefined && t.below !== undefined) return value >= t.above && value <= t.below ? 'inside' : 'outside';
  if (t.above !== undefined) return value > t.above ? 'above' : 'below';
  return value < (t.below as number) ? 'below' : 'above';
}

/**
 * True only on a crossing: the reading moved to the other side of the threshold since the last side
 * we recorded. Staying on one side never fires, so a jittery reading fires once per real crossing.
 */
export function crossed(lastSide: Side, value: number, t: Threshold): boolean {
  return sideOf(value, t) !== lastSide;
}

import type { Subscription } from './catalog.js';
import type { NewEvent, RawChange, Value } from './types.js';

/** Largest number of threshold watches the hub will hold at once, so one agent cannot flood the log. */
export const MAX_THRESHOLD_WATCHES = 100;

interface LiveWatch {
  id: number;
  owner: string;
  sub: Subscription;
  threshold: Threshold;
  /** Last side seen; undefined until the first reading arrives. */
  lastSide?: Side;
}

/**
 * Live edge triggers. Fed every raw change from the source; a watch emits one `accessory.changed`
 * event only when the reading crosses its threshold, and remembers the side it is on.
 */
export class ThresholdWatches {
  private readonly watches: LiveWatch[] = [];
  private nextId = 1;

  constructor(private readonly emit: (e: NewEvent) => void) {}

  /** Starts a watch. Refuses past the table limit, rather than dropping someone else's watch. */
  watch(sub: Subscription, owner: string): number {
    if (!sub.threshold) throw new Error('watch needs a threshold');
    if (this.watches.length >= MAX_THRESHOLD_WATCHES) throw new Error(`At most ${MAX_THRESHOLD_WATCHES} threshold watches can be active at once.`);
    const id = this.nextId++;
    this.watches.push({ id, owner, sub, threshold: sub.threshold });
    return id;
  }

  list(owner: string): { id: number; lastSide?: Side }[] {
    return this.watches.filter((w) => w.owner === owner).map((w) => ({ id: w.id, ...(w.lastSide ? { lastSide: w.lastSide } : {}) }));
  }

  /** Called for every raw change. Emits an event only on a crossing; the first reading only records a side. */
  onChange(c: RawChange): void {
    if (typeof c.value !== 'number') return;
    for (const w of this.watches) {
      if (w.sub.characteristic?.toLowerCase() !== c.characteristic.toLowerCase()) continue;
      if (w.sub.accessory !== undefined && w.sub.accessory.toLowerCase() !== c.accessory.name.toLowerCase() && w.sub.accessory !== c.accessory.id) continue;
      const side = sideOf(c.value, w.threshold);
      const before = w.lastSide;
      w.lastSide = side;
      if (before === undefined || !crossed(before, c.value, w.threshold)) continue;
      this.emit({
        name: 'accessory.changed',
        timestamp: new Date(c.at).toISOString(),
        data: {
          summary: `${c.accessory.name}: ${c.characteristic} crossed ${side} ${c.value}`,
          accessoryId: c.accessory.id,
          accessoryName: c.accessory.name,
          serviceType: c.accessory.serviceType,
          characteristic: c.characteristic,
          previous: typeof c.previous === 'number' ? c.previous : null,
          value: c.value,
          threshold: w.threshold,
        } as NewEvent['data'],
      });
    }
  }
}
