import { Attribution, Claims, type Agent, type Claim } from './agents.js';
import { ERR, EventsError, parseArgs, type Subscription } from './catalog.js';
import { EventEngine } from './engine.js';
import { HeldWatches } from './held.js';
import type { EventHistory } from './history.js';
import { ThresholdWatches } from './threshold.js';
import type { WatchStore } from './channel.js';
import { EventLog } from './log.js';
import { matches, refMatches, resolveAccessory } from './match.js';
import { sanitizeText } from './sanitize.js';
import type { Accessory, AccessorySource, HomeEvent, Value } from './types.js';

/** Service types that can let someone into the home, open it, or disarm it. Only the security role may operate them. */
const CRITICAL_TYPES = new Set(['LockMechanism', 'GarageDoorOpener', 'SecuritySystem', 'Door', 'Window', 'Valve']);

/**
 * Everyday devices the control role may operate out of the box. Anything not listed here, including
 * service types this build does not know, needs the security role: an allowlist fails closed.
 */
const CONTROL_SAFE_TYPES = new Set([
  'Lightbulb',
  'Switch',
  'Outlet',
  'Fan',
  'Speaker',
  'Television',
  'WindowCovering',
  'Thermostat',
  'HeaterCooler',
  'AirPurifier',
  'Humidifier',
  'Dehumidifier',
  'Faucet',
  'IrrigationSystem',
]);

const SCALAR_FORMATS = ['bool', 'float', 'int', 'uint8', 'uint16', 'uint32', 'uint64', 'string'];

/** HomeKit's limit for a string characteristic such as ConfiguredName. */
const MAX_STRING_LENGTH = 64;

export interface HubOptions {
  source: AccessorySource;
  engine?: EventEngine;
  log?: EventLog;
  /** Extra accessories (name or id) the owner wants treated like locks. */
  protectedAccessories?: string[];
  logger?: (message: string) => void;
  now?: () => number;
  /** Durable history of every event; without it events live only in memory. */
  history?: EventHistory;
  /** Where threshold watches are saved, so they are rebuilt with their side after a restart. */
  thresholdStore?: WatchStore;
  thresholdOwner?: string;
}

/** How long a held-state watch made by wait_for_event outlives the wait, so the next wait continues it. */
const HELD_WAIT_LEASE_MS = 5 * 60_000;

export interface WaitResult {
  event: HomeEvent | null;
  /** Pass back as `after` so nothing that happens between two waits is missed. */
  next: string;
  truncated: boolean;
}

/** Wires source → engine → log, and is the only thing the MCP layer talks to. One hub is shared by every connected agent. */
export class Hub {
  readonly source: AccessorySource;
  readonly log: EventLog;
  readonly held: HeldWatches;
  readonly thresholds: ThresholdWatches;
  readonly claims: Claims;
  readonly history?: EventHistory;
  private readonly attribution: Attribution;
  /** Last write queued per accessory id: writes to one device run one after another. */
  private readonly writeQueue = new Map<string, Promise<unknown>>();
  private readonly engine: EventEngine;
  private readonly protectedRefs: string[];
  private readonly logger: (message: string) => void;
  private readonly now: () => number;
  private lastError?: string;
  private disconnectedSince?: number;

  constructor(opts: HubOptions) {
    this.source = opts.source;
    this.engine = opts.engine ?? new EventEngine();
    this.log = opts.log ?? new EventLog();
    this.protectedRefs = opts.protectedAccessories ?? [];
    this.logger = opts.logger ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.claims = new Claims(this.now);
    this.history = opts.history;
    this.log.onAppend((e) => {
      try {
        this.history?.recordEvent(e);
      } catch (err) {
        this.logger(`event history: could not record an event: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    this.attribution = new Attribution(10_000, this.now);
    this.thresholds = new ThresholdWatches((e) => this.log.append(e), opts.thresholdStore ? { store: opts.thresholdStore, owner: opts.thresholdOwner ?? 'shared' } : undefined);
    this.held = new HeldWatches({ list: () => this.source.list(), emit: (e) => this.log.append(e), connected: () => this.source.connected });
    if (!this.source.connected) this.disconnectedSince = this.now();
    this.source.on('change', (c) => {
      this.held.onChange(c);
      this.thresholds.onChange(c);
      const agent = this.attribution.causedBy(c.accessory.id, c.characteristic, c.value);
      for (const e of this.engine.process(c)) this.log.append(agent ? { ...e, data: { ...e.data, causedBy: agent } } : e);
    });
    this.source.on('status', (s) => {
      this.lastError = s.error;
      if (s.connected) this.disconnectedSince = undefined;
      else this.disconnectedSince ??= this.now();
    });
  }

  /** Never throws: an unreachable Homebridge is retried by the source in the background. */
  async start(): Promise<void> {
    try {
      await this.source.start();
      this.disconnectedSince = undefined;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.disconnectedSince ??= this.now();
      this.logger(`${this.lastError} Will keep retrying.`);
    }
  }

  async stop(): Promise<void> {
    await this.source.stop();
  }

  /** Current accessories. Throws a clear error when there is nothing to show because Homebridge is unreachable. */
  accessories(): Accessory[] {
    const all = this.source.list();
    if (all.length === 0 && !this.source.connected) throw this.unreachable();
    return all;
  }

  /** A one-line warning to put in front of anything read from the snapshot while Homebridge is down. */
  staleNotice(): string | undefined {
    if (this.source.connected) return undefined;
    const since = this.disconnectedSince !== undefined ? ` since ${new Date(this.disconnectedSince).toISOString()}` : '';
    return `WARNING: Homebridge has been unreachable${since}. The state shown may be stale and no new events can arrive until it reconnects.`;
  }

  /** Whether writing to this accessory needs the security role: critical service types and anything the owner listed. */
  isProtected(a: Accessory): boolean {
    return CRITICAL_TYPES.has(a.serviceType) || this.protectedRefs.some((ref) => refMatches(ref, a.id, a.name));
  }

  /** Whether an agent may see and change this accessory: everything, unless the owner listed what it is exposed to. */
  exposes(agent: Agent, a: Accessory): boolean {
    return agent.exposed === undefined || agent.exposed.some((ref) => refMatches(ref, a.id, a.name));
  }

  /** Whether the control role may operate this accessory: an everyday type on the allowlist, and not protected. */
  private controlAllowed(a: Accessory): boolean {
    return CONTROL_SAFE_TYPES.has(a.serviceType) && !this.isProtected(a);
  }

  /** Entries of the owner's `protected` list that match nothing: probably a typo, which would leave that device unprotected. */
  unmatchedProtected(): string[] {
    const all = this.source.list();
    return this.protectedRefs.filter((ref) => !all.some((a) => refMatches(ref, a.id, a.name)));
  }

  /**
   * Validates a subscription an agent asked for and pins it to real things:
   * a mistyped accessory or room fails here, with the candidates, instead of
   * silently never firing.
   */
  subscription(name: string, args: unknown): Subscription {
    const sub = parseArgs(name, args);
    const all = this.source.list();
    if (all.length === 0) return sub; // Nothing to validate against yet; names are matched as events arrive.
    if (sub.accessory !== undefined) sub.accessory = resolveAccessory(sub.accessory, all).id;
    if (sub.room !== undefined) {
      const rooms = [...new Set(all.flatMap((a) => (a.room ? [a.room] : [])))];
      const room = sub.room.toLowerCase();
      if (!rooms.some((r) => r.toLowerCase() === room)) {
        throw new EventsError(
          ERR.NotFound,
          `No room called "${sub.room}". ${rooms.length ? `Rooms: ${rooms.sort().join(', ')}.` : 'No room layout is defined in Homebridge, so filter by accessory instead.'}`,
          { kind: 'room' },
        );
      }
    }
    return sub;
  }

  /**
   * Changes one characteristic on behalf of an agent. Every change and every
   * refusal for lack of permission is written to the log, so the owner can
   * see afterwards which agent did what.
   */
  async setAccessory(agent: Agent, ref: string, characteristic: string, value: Value): Promise<Accessory> {
    const what = `${sanitizeText(characteristic, 40)}=${sanitizeText(String(value), 40)}`;
    try {
      const result = await this.serialized(ref, () => this.change(agent, ref, characteristic, value));
      this.logger(`audit: agent "${agent.name}" set "${sanitizeText(result.name)}" ${what}`);
      return result;
    } catch (e) {
      if (e instanceof EventsError && e.code === ERR.Forbidden) this.logger(`audit: REFUSED agent "${agent.name}" (${agent.role}) setting "${sanitizeText(ref)}" ${what}`);
      throw e;
    }
  }

  /**
   * Runs writes to the same accessory one after another, so two agents (or two
   * calls of one agent) cannot interleave on a device. Keyed by the reference
   * as given; a write that cannot resolve still fails inside its own turn.
   */
  private serialized<T>(ref: string, run: () => Promise<T>): Promise<T> {
    const key = this.accessories().find((a) => refMatches(ref, a.id, a.name))?.id ?? ref;
    const previous = this.writeQueue.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    const tail = next.catch(() => {});
    this.writeQueue.set(key, tail);
    void tail.then(() => {
      if (this.writeQueue.get(key) === tail) this.writeQueue.delete(key);
    });
    return next;
  }

  private async change(agent: Agent, ref: string, characteristic: string, value: Value): Promise<Accessory> {
    if (agent.readOnly) {
      throw new EventsError(ERR.Forbidden, `Agent "${agent.name}" is read-only and cannot change accessories. Do not retry: tell the user that only they can change this agent's settings.`);
    }
    if (agent.role === 'read') {
      throw new EventsError(
        ERR.Forbidden,
        agent.account !== undefined
          ? `Agent "${agent.name}" is read-only on connections that come from the internet or through a proxy, and cannot change accessories. Do not retry: tell the user that only they can allow it, with "cloudControl" for this agent (or --allow-cloud-control).`
          : `Agent "${agent.name}" is read-only and cannot change accessories. Do not retry: tell the user that only they can change this agent's role.`,
      );
    }
    // Anything that is not a plain scalar is refused before it reaches Homebridge.
    if (value === null || typeof value === 'object' || Array.isArray(value)) {
      throw new EventsError(ERR.InvalidParams, `The value for "${sanitizeText(characteristic, 40)}" must be a single true/false, number or text, not an object or list.`);
    }
    const accessory = resolveAccessory(ref, this.accessories());
    if (!this.exposes(agent, accessory)) {
      throw new EventsError(ERR.Forbidden, `"${accessory.name}" is not exposed to agent "${agent.name}". Do not retry: tell the user it must be added to this agent's exposed list.`);
    }
    const target = accessory.characteristics.find((c) => c.type.toLowerCase() === characteristic.toLowerCase());
    const writable = accessory.characteristics.filter((c) => c.canWrite).map((c) => c.type);
    if (!target) {
      throw new EventsError(ERR.InvalidParams, `"${accessory.name}" has no characteristic "${characteristic}". Writable: ${writable.join(', ') || 'none'}.`);
    }
    if (!target.canWrite) {
      throw new EventsError(ERR.InvalidParams, `${target.type} on "${accessory.name}" is read-only. Writable: ${writable.join(', ') || 'none'}.`);
    }
    if (agent.role !== 'security' && !(agent.role === 'control' && this.controlAllowed(accessory))) {
      const critical = this.isProtected(accessory);
      throw new EventsError(
        ERR.Forbidden,
        critical
          ? `"${accessory.name}" is a protected device (lock, garage door, alarm, valve, or owner-protected) and agent "${agent.name}" is not allowed to operate it. Do not retry or look for another way: tell the user that only they can enable this (--allow-security-control, or the "security" role).`
          : `"${accessory.name}" is a ${accessory.serviceType} and agent "${agent.name}" may not operate that type. Do not retry or look for another way: tell the user that only they can enable this (the "security" role).`,
      );
    }
    let coerced: Value = value;
    if (target.format === 'bool') {
      if (value === true || value === 1) coerced = true;
      else if (value === false || value === 0) coerced = false;
      else throw new EventsError(ERR.InvalidParams, `${target.type} takes true or false.`);
    } else if (['float', 'int', 'uint8', 'uint16', 'uint32', 'uint64'].includes(target.format)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new EventsError(ERR.InvalidParams, `${target.type} takes a number.`);
      if (target.format !== 'float' && !Number.isInteger(value)) throw new EventsError(ERR.InvalidParams, `${target.type} takes a whole number.`);
      const { minValue: min, maxValue: max } = target;
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        throw new EventsError(ERR.InvalidParams, `${target.type} must be between ${min ?? '-∞'} and ${max ?? '∞'}.`);
      }
      // An enumerated set is exact; it wins over a step, as in HAP.
      if (target.validValues !== undefined) {
        if (!target.validValues.includes(value)) {
          throw new EventsError(ERR.InvalidParams, `${target.type} must be one of ${target.validValues.join(', ')}.`);
        }
      } else if (target.step !== undefined && target.step > 0) {
        // Steps are counted from minValue (0 when unset), as HAP does. Compared with a tolerance for float error.
        const origin = min ?? 0;
        const k = (value - origin) / target.step;
        if (Math.abs(k - Math.round(k)) > 1e-9) {
          throw new EventsError(ERR.InvalidParams, `${target.type} must change in steps of ${target.step} from ${origin}.`);
        }
      }
    } else if (target.format === 'string') {
      if (typeof value === 'string' && value.length > MAX_STRING_LENGTH) {
        throw new EventsError(ERR.InvalidParams, `${target.type} must be at most ${MAX_STRING_LENGTH} characters.`);
      }
    } else if (!SCALAR_FORMATS.includes(target.format)) {
      throw new EventsError(ERR.InvalidParams, `${target.type} has an unsupported format and cannot be set through this tool.`);
    }
    if (!this.source.connected) throw this.unreachable();
    // A write that changes nothing causes nothing, so it must not claim whatever happens next.
    const norm = (v: Value | undefined) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
    const changes = norm(accessory.values[target.type]) !== norm(coerced);
    // Record before writing: the resulting change can arrive before the write returns.
    const withdraw = changes ? this.attribution.record(accessory.id, target.type, coerced, agent.name) : undefined;
    try {
      return await this.source.set(accessory.id, target.type, coerced);
    } catch (e) {
      withdraw?.();
      throw e;
    }
  }

  /**
   * Resolves with the next matching event, or with `event: null` on timeout or
   * abort. With `after`, events that happened since that position are
   * returned first, so an agent that was busy between two waits misses nothing.
   */
  waitFor(sub: Subscription, timeoutMs: number, signal?: AbortSignal, after?: string, owner?: string): Promise<WaitResult> {
    return new Promise((resolve, reject) => {
      try {
        // A held state needs its timer running for as long as the caller is interested, which is longer
        // than one wait: a wait is capped at five minutes and "open for ten" must still be noticed. So the
        // watch is leased, not held for the call: it lasts for this wait and a while after it, and each
        // wait renews it. The event it produces is then found through `after` by the following wait.
        if (sub.name === 'state.held') this.held.touch(sub, timeoutMs + HELD_WAIT_LEASE_MS, owner);
      } catch (e) {
        reject(e);
        return;
      }
      let truncated = false;
      if (after !== undefined) {
        const backlog = this.log.read(after, { filter: (e) => matches(e, sub), maxEvents: 1 });
        truncated = backlog.truncated;
        const first = backlog.events[0];
        if (first) {
          resolve({ event: first, next: this.log.cursorFor(first.seq), truncated });
          return;
        }
      }
      const finish = (e: HomeEvent | null) => {
        clearTimeout(timer);
        off();
        signal?.removeEventListener('abort', onAbort);
        resolve({ event: e, next: e ? this.log.cursorFor(e.seq) : this.log.cursorNow(), truncated });
      };
      const onAbort = () => finish(null);
      const off = this.log.onAppend((e) => {
        if (matches(e, sub)) finish(e);
      });
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (signal?.aborted) finish(null);
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** First agent to claim an event owns it. */
  claim(eventId: string, agent: Agent, note?: string): { won: boolean; claim: Claim; event: HomeEvent } {
    // Claiming tells every other agent to stand down, so an observer must not be able to do it.
    if (agent.role === 'read') {
      throw new EventsError(ERR.Forbidden, `Agent "${agent.name}" is read-only and cannot claim events: a claim tells other agents not to act.`);
    }
    const event = this.log.get(eventId);
    if (!event) {
      throw new EventsError(ERR.NotFound, `No event "${eventId}" in the last hour. Use the eventId exactly as it arrived, or call recent_events.`, { kind: 'event' });
    }
    this.claims.prune((id) => this.log.get(id) !== undefined);
    return { ...this.claims.claim(eventId, agent.name, note), event };
  }

  private unreachable(): EventsError {
    return new EventsError(-32603, `Homebridge is not reachable right now${this.lastError ? `: ${this.lastError}` : '.'} The server keeps retrying; try again shortly.`);
  }
}
