import { ERR, EventsError, type Subscription } from './catalog.js';
import { describeState } from './engine.js';
import { resolveAccessory } from './match.js';
import { sanitizeText } from './sanitize.js';
import type { Accessory, NewEvent, RawChange, Value } from './types.js';

type Timer = ReturnType<typeof setTimeout>;

interface Watch {
  key: string;
  accessoryId: string;
  characteristic: string;
  equals: Value;
  forSeconds: number;
  /** How many holds (references or poll leases, across all owners) keep this watch alive. */
  holds: number;
  timer?: Timer;
  fired: boolean;
}

/** What one owner holds on one watch. */
interface Hold {
  refs: number;
  lease?: Timer;
}

/** How often a due report is re-checked while Homebridge is unreachable. */
const RECHECK_MS = 30_000;

/** Each distinct watch holds a timer and can add an event to the shared log, so the number is bounded. */
export const MAX_HELD_WATCHES = 200;
/** One agent may not use up the table for everyone else. */
export const MAX_HELD_WATCHES_PER_OWNER = 50;

const norm = (v: Value | undefined): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null));

/**
 * Derives `state.held` events ("the door has been open for 10 minutes").
 * These need live timers, so they only exist while something is watching.
 * Identical watches are shared; every hold belongs to an owner (an agent), and
 * each owner has its own quota.
 */
export class HeldWatches {
  private watches = new Map<string, Watch>();
  private owners = new Map<string, Map<Watch, Hold>>();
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

  /** Starts (or shares) a watch. Returns the function that releases it. Throws if the accessory is unknown or a quota is reached. */
  acquire(s: Subscription, owner = 'shared'): () => void {
    const { watch, hold } = this.hold(s, owner);
    hold.refs++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      hold.refs--;
      this.settle(owner, watch, hold);
    };
  }

  /** Poll lease: keeps the watch alive for ttlMs after the owner's most recent call. */
  touch(s: Subscription, ttlMs: number, owner = 'shared'): void {
    const { watch, hold } = this.hold(s, owner);
    if (hold.lease) this.clearTimer(hold.lease);
    hold.lease = this.setTimer(() => {
      hold.lease = undefined;
      this.settle(owner, watch, hold);
    }, ttlMs);
    hold.lease.unref?.();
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

  /** Finds or creates the watch and this owner's hold on it, enforcing both quotas for a hold that is new. */
  private hold(s: Subscription, owner: string): { watch: Watch; hold: Hold } {
    const accessory = resolveAccessory(s.accessory ?? '', this.deps.list());
    const known = Object.keys(accessory.values);
    const characteristic = known.find((k) => k.toLowerCase() === (s.characteristic ?? '').toLowerCase());
    // A name the accessory does not have would read as "no value" for ever, and match a watch for null.
    if (characteristic === undefined) {
      throw new EventsError(ERR.InvalidParams, `"${sanitizeText(accessory.name)}" has no characteristic "${sanitizeText(s.characteristic, 60)}". It has: ${known.join(', ') || 'none'}.`);
    }
    const equals = norm(s.equals);
    const key = JSON.stringify([accessory.id, characteristic, equals, s.forSeconds]);

    let watch = this.watches.get(key);
    const held = this.owners.get(owner) ?? new Map<Watch, Hold>();
    const existing = watch && held.get(watch);
    if (existing) return { watch: watch!, hold: existing };

    if (held.size >= MAX_HELD_WATCHES_PER_OWNER) {
      throw new EventsError(
        ERR.ResourceExhausted,
        `You already hold ${MAX_HELD_WATCHES_PER_OWNER} different state.held watches. Reuse one, or wait for the ones you no longer poll to expire.`,
        { limit: 'heldWatches', max: MAX_HELD_WATCHES_PER_OWNER },
      );
    }
    if (!watch) {
      if (this.watches.size >= MAX_HELD_WATCHES) {
        throw new EventsError(ERR.ResourceExhausted, `Too many state.held watches are active (${MAX_HELD_WATCHES}). Try again later.`, {
          limit: 'heldWatches',
          max: MAX_HELD_WATCHES,
        });
      }
      watch = { key, accessoryId: accessory.id, characteristic, equals, forSeconds: s.forSeconds!, holds: 0, fired: false };
      this.watches.set(key, watch);
      // A value that already matches counts from now: "the garage was already open".
      if (norm(accessory.values[characteristic]) === equals) this.arm(watch);
    }
    const hold: Hold = { refs: 0 };
    held.set(watch, hold);
    this.owners.set(owner, held);
    watch.holds++;
    return { watch, hold };
  }

  /** Drops an owner's hold once it has neither references nor a lease, and the watch once nobody holds it. */
  private settle(owner: string, watch: Watch, hold: Hold): void {
    if (hold.refs > 0 || hold.lease) return;
    const held = this.owners.get(owner);
    if (held?.get(watch) !== hold) return;
    held.delete(watch);
    if (held.size === 0) this.owners.delete(owner);
    watch.holds--;
    if (watch.holds > 0) return;
    if (watch.timer) this.clearTimer(watch.timer);
    watch.timer = undefined;
    this.watches.delete(watch.key);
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
    const meaning = describeState(w.characteristic, w.equals);
    this.deps.emit({
      name: 'state.held',
      timestamp: new Date(this.now()).toISOString(),
      data: {
        summary: meaning ? `${name}: ${meaning} for ${formatDuration(w.forSeconds)}` : `${name}: ${w.characteristic} has been ${String(w.equals)} for ${formatDuration(w.forSeconds)}`,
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
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round((seconds / 3600) * 10) / 10} h`;
}
