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
  /**
   * Set when this agent's host expects a webhook delivery to carry the event id
   * as its `webhook-id` (ChatGPT documents that). Otherwise every delivery has
   * an id of its own, as the events specification requires.
   */
  webhookId?: 'event';
  /**
   * Who the limits and in-flight requests of this connection are counted
   * against, when that is not the agent itself. A caller that arrives from the
   * internet and is cut down to read-only gets its own account: it stands in
   * for the agent, and must not be able to use up or cancel what the real
   * agent has.
   */
  account?: string;
  /** Accessory names or ids this agent may see and change. Absent means all of them. */
  exposed?: string[];
  /** Refuses every change, whatever the role. */
  readOnly?: boolean;
}

/** The name limits and in-flight requests are kept under. It can never equal another agent's name: names cannot contain "@". */
export function accountOf(agent: Agent): string {
  return agent.account ?? agent.name;
}

export const ROLES: Role[] = ['read', 'control', 'security'];
export const AGENT_NAME = /^[A-Za-z0-9_-]{1,32}$/;

const norm = (v: Value): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

interface Write {
  agent: string;
  value: Value;
  at: number;
  /** The written characteristic has shown the written value. */
  directSeen: boolean;
}

/**
 * Devices that are written through a target state and report through a
 * current state. `accepts` says whether a current value is the result of the
 * target that was written: 'final' when it has arrived, 'transit' on the way.
 */
const FOLLOWERS: Record<string, { current: string; accepts: (target: Value, current: Value) => 'final' | 'transit' | false }> = {
  LockTargetState: { current: 'LockCurrentState', accepts: (t, c) => (t === c ? 'final' : false) },
  TargetDoorState: { current: 'CurrentDoorState', accepts: (t, c) => (t === c ? 'final' : (t === 0 && c === 2) || (t === 1 && c === 3) ? 'transit' : false) },
  SecuritySystemTargetState: { current: 'SecuritySystemCurrentState', accepts: (t, c) => (t === c ? 'final' : false) },
  TargetPosition: { current: 'CurrentPosition', accepts: (t, c) => (t === c ? 'final' : false) },
  TargetHeatingCoolingState: { current: 'CurrentHeatingCoolingState', accepts: (t, c) => (t === c ? 'final' : false) },
};

const key = (accessoryId: string, characteristic: string) => `${accessoryId}\u0000${characteristic}`;

/**
 * Remembers which agent just wrote what, so the resulting events can say who
 * caused them and other agents are not woken in a loop. It is deliberately
 * narrow: only the written characteristic showing the written value, and the
 * matching current state for target/current pairs, each at most once. Anything
 * else that happens to that accessory is treated as physical.
 */
export class Attribution {
  private writes = new Map<string, Write>();

  constructor(
    private readonly ttlMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Notes that an agent is writing a value. Returns the function that takes
   * the note back, for a write that did not happen: it removes this record
   * only, never a later one on the same characteristic, whoever made it.
   */
  record(accessoryId: string, characteristic: string, value: Value, agent: string): () => void {
    const k = key(accessoryId, characteristic);
    const write: Write = { agent, value: norm(value), at: this.now(), directSeen: false };
    this.writes.set(k, write);
    return () => {
      if (this.writes.get(k) === write) this.writes.delete(k);
    };
  }

  private live(k: string, ttl: number): Write | undefined {
    const w = this.writes.get(k);
    if (w && this.now() - w.at > ttl) {
      this.writes.delete(k);
      return undefined;
    }
    return w;
  }

  /** The agent behind a change, if it is the direct, expected result of that agent's write. */
  causedBy(accessoryId: string, characteristic: string, value: Value): string | undefined {
    const v = norm(value);
    const directKey = key(accessoryId, characteristic);
    const follower = FOLLOWERS[characteristic];
    // Doors and locks take a while to move, so a pending target is remembered for longer.
    const direct = this.live(directKey, follower ? this.ttlMs * 3 : this.ttlMs);
    if (direct && !direct.directSeen && direct.value === v) {
      direct.directSeen = true;
      if (!follower) this.writes.delete(directKey);
      return direct.agent;
    }
    for (const [target, f] of Object.entries(FOLLOWERS)) {
      if (f.current !== characteristic) continue;
      const k = key(accessoryId, target);
      const w = this.live(k, this.ttlMs * 3);
      if (!w) continue;
      const outcome = f.accepts(w.value, v);
      if (outcome === 'final') this.writes.delete(k);
      if (outcome) return w.agent;
    }
    return undefined;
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
