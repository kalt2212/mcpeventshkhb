import { parseArgs, type Subscription, type Threshold } from './catalog.js';
import type { StoredWatch, WatchStore } from './channel.js';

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

import type { NewEvent, RawChange } from './types.js';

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

  constructor(
    private readonly emit: (e: NewEvent) => void,
    private readonly persistence?: { store: WatchStore; owner: string },
  ) {
    if (!persistence) return;
    // Rebuild the saved watches with the side they were on, so the first reading after a restart is judged against it.
    const saved = persistence.store.load();
    this.nextId = saved.nextId;
    for (const stored of saved.watches) {
      const parsed = parseArgs('accessory.changed', stored.arguments ?? {});
      const id = Number(stored.id.slice(1));
      this.watches.push({ id, owner: persistence.owner, sub: parsed, threshold: parsed.threshold!, ...(stored.lastSide ? { lastSide: stored.lastSide } : {}) });
      this.nextId = Math.max(this.nextId, id + 1);
    }
  }

  /** Saves every threshold watch with its side, so a restart resumes where this process left off. */
  private persist(): void {
    if (!this.persistence) return;
    const watches = this.watches.filter((w) => w.owner === this.persistence!.owner).map((w): StoredWatch => ({
      id: `w${w.id}`,
      event: 'accessory.changed',
      arguments: { ...(w.sub.accessory ? { accessory: w.sub.accessory } : {}), characteristic: w.sub.characteristic, threshold: w.threshold },
      ...(w.lastSide ? { lastSide: w.lastSide } : {}),
    }));
    this.persistence.store.save({ nextId: this.nextId, watches });
  }

  /** Starts a watch. Refuses past the table limit, rather than dropping someone else's watch. */
  watch(sub: Subscription, owner: string, start?: number | Side): number {
    if (!sub.threshold) throw new Error('watch needs a threshold');
    if (this.watches.length >= MAX_THRESHOLD_WATCHES) throw new Error(`At most ${MAX_THRESHOLD_WATCHES} threshold watches can be active at once.`);
    const id = this.nextId++;
    // A saved side is used as-is; a reading is turned into the side it sits on. Neither means the first reading sets it.
    const lastSide: Side | undefined = typeof start === 'string' ? start : start !== undefined ? sideOf(start, sub.threshold) : undefined;
    this.watches.push({ id, owner, sub, threshold: sub.threshold, ...(lastSide !== undefined ? { lastSide } : {}) });
    this.persist();
    return id;
  }

  /** Stops a watch. A removed watch is not saved again, so it does not come back after a restart. */
  unwatch(id: number): void {
    const i = this.watches.findIndex((w) => w.id === id);
    if (i < 0) return;
    this.watches.splice(i, 1);
    this.persist();
  }

  /** The side a watch is currently on, or undefined if it has not seen a reading. */
  sideOf(id: number): Side | undefined {
    return this.watches.find((w) => w.id === id)?.lastSide;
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
      if (before !== side) this.persist();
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
