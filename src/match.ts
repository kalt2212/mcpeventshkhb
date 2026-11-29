import { ERR, EventsError, type Subscription } from './catalog.js';
import { isPriority } from './engine.js';
import type { Accessory, HomeEvent } from './types.js';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** True when the reference names this accessory: full id, id prefix (8+ chars) or exact name ignoring case. */
export function refMatches(ref: string, id: string, name: string): boolean {
  if (ref === id || same(ref, name)) return true;
  return ref.length >= 8 && id.startsWith(ref);
}

/** Whether a moment falls inside a time-of-day window, in this machine's local time. */
export function inWindow(timestamp: string, w: { from: number; to: number }): boolean {
  const t = new Date(timestamp);
  const minute = t.getHours() * 60 + t.getMinutes();
  return w.from < w.to ? minute >= w.from && minute < w.to : minute >= w.from || minute < w.to;
}

export function matches(e: HomeEvent, s: Subscription): boolean {
  if (e.name !== s.name) return false;
  if (s.during !== undefined && !inWindow(e.timestamp, s.during)) return false;
  const d = e.data;
  // Anti-loop: changes an agent made do not wake other subscribers, unless they are safety-relevant.
  if (d.causedBy !== undefined && !s.includeAgentCaused && !isPriority(e)) return false;
  if (s.accessory !== undefined && !refMatches(s.accessory, d.accessoryId, d.accessoryName)) return false;
  if (s.room !== undefined && (d.room === undefined || !same(s.room, d.room))) return false;
  if (s.characteristic !== undefined && !same(s.characteristic, d.characteristic)) return false;
  if (s.kinds !== undefined && (d.kind === undefined || !s.kinds.includes(d.kind))) return false;
  if (s.name === 'state.held') {
    if (d.value !== s.equals || d.heldSeconds !== s.forSeconds) return false;
  }
  return true;
}

function describe(a: Accessory): string {
  return `"${a.name}" (${a.serviceType}${a.room ? ', ' + a.room : ''}, id ${a.id.slice(0, 8)})`;
}

/**
 * Finds exactly one accessory for a reference an agent typed. Never guesses:
 * an ambiguous or unknown reference fails with the candidates spelled out.
 */
export function resolveAccessory(ref: string, all: Accessory[]): Accessory {
  const exactId = all.find((a) => a.id === ref);
  if (exactId) return exactId;
  const hits = all.filter((a) => refMatches(ref, a.id, a.name));
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw new EventsError(
      ERR.InvalidParams,
      `"${ref}" matches ${hits.length} accessories: ${hits.slice(0, 5).map(describe).join('; ')}. Use the id instead of the name.`,
    );
  }
  const needle = ref.toLowerCase();
  const near = all.filter((a) => a.name.toLowerCase().includes(needle) || needle.includes(a.name.toLowerCase()));
  const hint = near.length
    ? ` Did you mean: ${near.slice(0, 5).map(describe).join('; ')}?`
    : all.length
      ? ' Call list_accessories to see what exists.'
      : ' No accessories are known yet; Homebridge may be unreachable.';
  throw new EventsError(ERR.NotFound, `No accessory called "${ref}".${hint}`, { kind: 'accessory' });
}
