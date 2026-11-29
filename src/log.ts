import { randomBytes } from 'node:crypto';
import type { HomeEvent, NewEvent } from './types.js';

export interface ReadOptions {
  maxEvents?: number;
  maxAgeMs?: number;
  filter?: (e: HomeEvent) => boolean;
}

export interface ReadResult {
  events: HomeEvent[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

interface Entry {
  event: HomeEvent;
  at: number;
}

/**
 * In-memory ring buffer of recent events. A cursor is `<bootId>:<seq>` and
 * means "everything up to and including seq has been seen". Cursors from an
 * earlier process, or older than what is retained, read as truncated.
 */
export class EventLog {
  private readonly maxEvents: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly bootId: string;
  private entries: Entry[] = [];
  private lastSeq = 0;
  private listeners = new Set<(e: HomeEvent) => void>();

  constructor(opts: { maxEvents?: number; maxAgeMs?: number; now?: () => number; bootId?: string } = {}) {
    this.maxEvents = opts.maxEvents ?? 1000;
    this.maxAgeMs = opts.maxAgeMs ?? 60 * 60 * 1000;
    this.now = opts.now ?? Date.now;
    this.bootId = opts.bootId ?? randomBytes(4).toString('hex');
  }

  append(e: NewEvent): HomeEvent {
    const seq = ++this.lastSeq;
    const event: HomeEvent = { ...e, seq, eventId: `${this.bootId}-${seq}` };
    this.entries.push({ event, at: this.now() });
    this.evict();
    for (const cb of [...this.listeners]) {
      try {
        cb(event);
      } catch {
        // A consumer's failure must not affect the others or the producer.
      }
    }
    return event;
  }

  cursorNow(): string {
    return this.cursorFor(this.lastSeq);
  }

  cursorFor(seq: number): string {
    return `${this.bootId}:${seq}`;
  }

  read(cursor: string | null, opts: ReadOptions = {}): ReadResult {
    this.evict();
    if (cursor === null) {
      return { events: [], cursor: this.cursorNow(), truncated: false, hasMore: false };
    }
    const oldestSeq = this.entries[0]?.event.seq ?? this.lastSeq + 1;
    let after = this.parse(cursor);
    let truncated = false;
    if (after === null || after > this.lastSeq || after < oldestSeq - 1) {
      truncated = true;
      after = oldestSeq - 1;
    }
    const limit = opts.maxEvents ?? 100;
    const minAt = opts.maxAgeMs === undefined ? -Infinity : this.now() - opts.maxAgeMs;
    const events: HomeEvent[] = [];
    let position = after;
    let hasMore = false;
    for (const { event, at } of this.entries) {
      if (event.seq <= after) continue;
      // Events left out for being too old are a gap the reader must be told about.
      if (at < minAt && (!opts.filter || opts.filter(event))) truncated = true;
      const wanted = at >= minAt && (!opts.filter || opts.filter(event));
      if (wanted && events.length >= limit) {
        hasMore = true;
        break;
      }
      if (wanted) events.push(event);
      position = event.seq;
    }
    return { events, cursor: this.cursorFor(position), truncated, hasMore };
  }

  /** The most recent matching events, oldest first. */
  recent(limit: number, filter?: (e: HomeEvent) => boolean): HomeEvent[] {
    this.evict();
    const out: HomeEvent[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const event = this.entries[i]!.event;
      if (!filter || filter(event)) out.push(event);
    }
    return out.reverse();
  }

  /** A retained event by id, if it has not been evicted. */
  get(eventId: string): HomeEvent | undefined {
    this.evict();
    return this.entries.find((x) => x.event.eventId === eventId)?.event;
  }

  /** Cursor positioned just after the given event; undefined when the id is not from this process. */
  cursorAfter(eventId: string): string | undefined {
    const m = /^(.+)-(\d+)$/.exec(eventId);
    return m && m[1] === this.bootId ? this.cursorFor(Number(m[2])) : undefined;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  onAppend(cb: (e: HomeEvent) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private parse(cursor: string): number | null {
    const m = /^([^:]+):(\d+)$/.exec(cursor);
    if (!m || m[1] !== this.bootId) return null;
    return Number(m[2]);
  }

  private evict(): void {
    const minAt = this.now() - this.maxAgeMs;
    let drop = Math.max(0, this.entries.length - this.maxEvents);
    while (drop < this.entries.length && this.entries[drop]!.at < minAt) drop++;
    if (drop > 0) this.entries.splice(0, drop);
  }
}
