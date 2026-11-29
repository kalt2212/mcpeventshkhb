import { ERR, EventsError, type Subscription } from './catalog.js';
import { resolveAccessory } from './match.js';
import { sanitizeText } from './sanitize.js';
import type { Accessory, NewEvent, RawChange, Value } from './types.js';

type Timer = ReturnType<typeof setTimeout>;

interface Watch {
  accessoryId: string;
  characteristic: string;
  equals: Value;
  forSeconds: number;
  refs: number;
  timer?: Timer;
  fired: boolean;
  lease?: Timer;
}

/** How often a due report is re-checked while Homebridge is unreachable. */
const RECHECK_MS = 30_000;

/** Each distinct watch holds a timer and can add an event to the shared log, so the number is bounded. */
export const MAX_HELD_WATCHES = 200;

const norm = (v: Value | undefined): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null));

/**
 * Derives `state.held` events ("the door has been open for 10 minutes").
 * These need live timers, so they only exist while something is watching.
 */
export class HeldWatches {
  private watches = new Map<string, Watch>();
  private readonly setTimer: (cb: () => void, ms: number) => Timer;
  private readonly clearTimer: (t: Timer) => void;
  private readonly now: () => number;

  constructor(
    private readonly deps: {
      list: () => Accessory[];
      emit: (e: NewEvent) => void;
      setTimer?: (cb: () => void, ms: number) => Timer;
      clearTimer?: (t: Timer) => void;
      now?: () => number;
      /** Whether the home can currently be seen. A held state is never reported on stale information. */
      connected?: () => boolean;
    },
  ) {
    this.setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));
    this.now = deps.now ?? Date.now;
  }

  /** Starts (or shares) a watch. Returns the function that releases it. Throws if the accessory is unknown. */
  acquire(s: Subscription): () => void {
    const w = this.ensure(s);
    w.refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      w.refs--;
      this.collect(w);
    };
  }

  /** Poll lease: keeps the watch alive for ttlMs after the most recent call. */
  touch(s: Subscription, ttlMs: number): void {
    const w = this.ensure(s);
    if (w.lease) this.clearTimer(w.lease);
    w.lease = this.setTimer(() => {
      w.lease = undefined;
      this.collect(w);
    }, ttlMs);
    w.lease.unref?.();
  }

  onChange(c: RawChange): void {
    for (const w of this.watches.values()) {
      if (w.accessoryId !== c.accessory.id || w.characteristic !== c.characteristic) continue;
      if (norm(c.value) === w.equals) this.arm(w);
      else this.disarm(w);
    }
  }

  get size(): number {
    return this.watches.size;
  }

  private ensure(s: Subscription): Watch {
    const accessory = resolveAccessory(s.accessory ?? '', this.deps.list());
    const characteristic = Object.keys(accessory.values).find((k) => k.toLowerCase() === (s.characteristic ?? '').toLowerCase()) ?? s.characteristic!;
    const equals = norm(s.equals);
    const key = JSON.stringify([accessory.id, characteristic, equals, s.forSeconds]);
    let w = this.watches.get(key);
    if (!w) {
      if (this.watches.size >= MAX_HELD_WATCHES) {
        throw new EventsError(ERR.ResourceExhausted, `Too many state.held watches are active (${MAX_HELD_WATCHES}). Reuse one or wait for old ones to expire.`, { limit: 'heldWatches', max: MAX_HELD_WATCHES });
      }
      w = { accessoryId: accessory.id, characteristic, equals, forSeconds: s.forSeconds!, refs: 0, fired: false };
      this.watches.set(key, w);
      // A value that already matches counts from now: "the garage was already open".
      if (norm(accessory.values[characteristic]) === equals) this.arm(w);
    }
    return w;
  }

  private arm(w: Watch): void {
    if (w.timer || w.fired) return;
    this.schedule(w, w.forSeconds * 1000);
  }

  private schedule(w: Watch, ms: number): void {
    w.timer = this.setTimer(() => {
      w.timer = undefined;
      // While Homebridge is unreachable nobody knows whether the state still holds; check again shortly.
      if (this.deps.connected && !this.deps.connected()) {
        this.schedule(w, RECHECK_MS);
        return;
      }
      w.fired = true;
      this.fire(w);
    }, ms);
    w.timer.unref?.();
  }

  private disarm(w: Watch): void {
    if (w.timer) this.clearTimer(w.timer);
    w.timer = undefined;
    w.fired = false;
  }

  private fire(w: Watch): void {
    const a = this.deps.list().find((x) => x.id === w.accessoryId);
    const name = sanitizeText(a?.name) || w.accessoryId;
    this.deps.emit({
      name: 'state.held',
      timestamp: new Date(this.now()).toISOString(),
      data: {
        summary: `${name}: ${w.characteristic} has been ${String(w.equals)} for ${formatDuration(w.forSeconds)}`,
        accessoryId: w.accessoryId,
        accessoryName: name,
        serviceType: a?.serviceType ?? 'Unknown',
        ...(a?.room ? { room: sanitizeText(a.room) } : {}),
        characteristic: w.characteristic,
        value: w.equals,
        heldSeconds: w.forSeconds,
      },
    });
  }

  private collect(w: Watch): void {
    if (w.refs > 0 || w.lease) return;
    if (w.timer) this.clearTimer(w.timer);
    for (const [key, value] of this.watches) if (value === w) this.watches.delete(key);
  }
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round((seconds / 3600) * 10) / 10} h`;
}
