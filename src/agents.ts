import { sanitizeText } from './sanitize.js';
import type { Value } from './types.js';

/** read: observe only. control: also change ordinary accessories. security: also locks, garage doors and alarms. */
export type Role = 'read' | 'control' | 'security';

export interface Agent {
  name: string;
  role: Role;
  /**
   * Whether this agent keeps its role when it connects from the internet
   * through the secret-URL path. Without it, such connections are read-only.
   */
  cloudControl?: boolean;
}

export const ROLES: Role[] = ['read', 'control', 'security'];
export const AGENT_NAME = /^[A-Za-z0-9_-]{1,32}$/;

const norm = (v: Value): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

interface Write {
  agent: string;
  characteristic: string;
  value: Value;
  at: number;
}

/**
 * Remembers which agent just changed what, so the resulting events can say
 * who caused them and other agents are not woken in a loop.
 */
export class Attribution {
  private writes = new Map<string, Write>();

  constructor(
    private readonly ttlMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  record(accessoryId: string, characteristic: string, value: Value, agent: string): void {
    this.writes.set(accessoryId, { agent, characteristic, value: norm(value), at: this.now() });
  }

  /**
   * The agent behind a change, if any. The written characteristic must show
   * the written value; any other characteristic of that accessory counts,
   * because a lock is written through its target state and reports through
   * its current state.
   */
  causedBy(accessoryId: string, characteristic: string, value: Value): string | undefined {
    const w = this.writes.get(accessoryId);
    if (!w) return undefined;
    if (this.now() - w.at > this.ttlMs) {
      this.writes.delete(accessoryId);
      return undefined;
    }
    if (characteristic === w.characteristic && norm(value) !== w.value) return undefined;
    return w.agent;
  }
}

export interface Claim {
  eventId: string;
  agent: string;
  at: string;
  note?: string;
}

/** First agent to claim an event owns it; everyone else is told who has it. */
export class Claims {
  private claims = new Map<string, Claim>();

  constructor(private readonly now: () => number = Date.now) {}

  claim(eventId: string, agent: string, note?: string): { won: boolean; claim: Claim } {
    const existing = this.claims.get(eventId);
    if (existing) return { won: existing.agent === agent, claim: existing };
    const text = sanitizeText(note, 200);
    const claim: Claim = { eventId, agent, at: new Date(this.now()).toISOString(), ...(text ? { note: text } : {}) };
    this.claims.set(eventId, claim);
    return { won: true, claim };
  }

  get(eventId: string): Claim | undefined {
    return this.claims.get(eventId);
  }

  /** Drops claims on events that are no longer retained. */
  prune(isRetained: (eventId: string) => boolean): void {
    for (const id of [...this.claims.keys()]) if (!isRetained(id)) this.claims.delete(id);
  }

  get size(): number {
    return this.claims.size;
  }
}
