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

function describe(a: Accessory, idLength = 8): string {
  return `"${a.name}" (${a.serviceType}${a.room ? ', ' + a.room : ''}, id ${a.id.slice(0, idLength)})`;
}

/** The shortest id length, from 8 up, at which these accessories all look different. */
function distinctLength(list: Accessory[]): number {
  const longest = Math.max(8, ...list.map((a) => a.id.length));
  for (let n = 8; n < longest; n++) {
    if (new Set(list.map((a) => a.id.slice(0, n))).size === list.length) return n;
  }
  return longest;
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
    const shown = hits.slice(0, 5);
    // Long enough to tell them apart: the usual short id is exactly what failed to. Measured against
    // every match, not only the ones listed, so that each id offered names one accessory.
    const n = distinctLength(hits);
    throw new EventsError(ERR.InvalidParams, `"${ref}" matches ${hits.length} accessories: ${shown.map((a) => describe(a, n)).join('; ')}. Use one of these ids.`);
  }
  const needle = ref.toLowerCase();
  const squeezed = needle.replace(/\s+/g, '');
  // A name that contains or is contained in the reference, or one that is a typo away from it.
  const near = all.filter((a) => {
    const name = a.name.toLowerCase();
    if (name.includes(needle) || needle.includes(name)) return true;
    const compact = name.replace(/\s+/g, '');
    return squeezed.length >= 4 && editDistance(squeezed, compact) <= Math.floor(Math.max(squeezed.length, compact.length) / 5);
  });
  const hint = near.length
    ? ` Did you mean: ${near
        .slice(0, 5)
        .map((a) => describe(a))
        .join('; ')}?`
    : all.length
      ? ' Call list_accessories to see what exists.'
      : ' No accessories are known yet; Homebridge may be unreachable.';
  throw new EventsError(ERR.NotFound, `No accessory called "${ref}".${hint}`, { kind: 'accessory' });
}

/** How many single-character edits (insert, delete, replace, swap of neighbours) turn one string into the other. */
function editDistance(a: string, b: string): number {
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, before[j - 2]! + 1);
      current.push(best);
    }
    before = previous;
    previous = current;
  }
  return previous[b.length]!;
}
