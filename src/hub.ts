import { ERR, EventsError, type Subscription } from './catalog.js';
import { EventEngine } from './engine.js';
import { HeldWatches } from './held.js';
import { EventLog } from './log.js';
import { matches, refMatches, resolveAccessory } from './match.js';
import type { Accessory, AccessorySource, HomeEvent, Value } from './types.js';

/** Service types that can let someone into the home or disarm it. */
const PROTECTED_TYPES = new Set(['LockMechanism', 'GarageDoorOpener', 'SecuritySystem', 'Door', 'Window']);

export interface HubOptions {
  source: AccessorySource;
  engine?: EventEngine;
  log?: EventLog;
  /** Extra accessories (name or id) the owner wants treated like locks. */
  protectedAccessories?: string[];
  allowSecurityControl?: boolean;
  logger?: (message: string) => void;
}

/** Wires source → engine → log, and is the only thing the MCP layer talks to. */
export class Hub {
  readonly source: AccessorySource;
  readonly log: EventLog;
  readonly held: HeldWatches;
  readonly allowSecurityControl: boolean;
  private readonly engine: EventEngine;
  private readonly protectedRefs: string[];
  private readonly logger: (message: string) => void;
  private lastError?: string;

  constructor(opts: HubOptions) {
    this.source = opts.source;
    this.engine = opts.engine ?? new EventEngine();
    this.log = opts.log ?? new EventLog();
    this.protectedRefs = opts.protectedAccessories ?? [];
    this.allowSecurityControl = opts.allowSecurityControl ?? false;
    this.logger = opts.logger ?? (() => {});
    this.held = new HeldWatches({ list: () => this.source.list(), emit: (e) => this.log.append(e) });
    this.source.on('change', (c) => {
      this.held.onChange(c);
      for (const e of this.engine.process(c)) this.log.append(e);
    });
    this.source.on('status', (s) => {
      this.lastError = s.error;
    });
  }

  /** Never throws: an unreachable Homebridge is retried by the source in the background. */
  async start(): Promise<void> {
    try {
      await this.source.start();
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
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

  isProtected(a: Accessory): boolean {
    return PROTECTED_TYPES.has(a.serviceType) || this.protectedRefs.some((ref) => refMatches(ref, a.id, a.name));
  }

  async setAccessory(ref: string, characteristic: string, value: Value): Promise<Accessory> {
    const accessory = resolveAccessory(ref, this.accessories());
    const target = accessory.characteristics.find((c) => c.type.toLowerCase() === characteristic.toLowerCase());
    const writable = accessory.characteristics.filter((c) => c.canWrite).map((c) => c.type);
    if (!target) {
      throw new EventsError(ERR.InvalidParams, `"${accessory.name}" has no characteristic "${characteristic}". Writable: ${writable.join(', ') || 'none'}.`);
    }
    if (!target.canWrite) {
      throw new EventsError(ERR.InvalidParams, `${target.type} on "${accessory.name}" is read-only. Writable: ${writable.join(', ') || 'none'}.`);
    }
    if (this.isProtected(accessory) && !this.allowSecurityControl) {
      throw new EventsError(
        ERR.Forbidden,
        `"${accessory.name}" is a protected device (lock, garage door, alarm or owner-protected) and control is disabled. Do not retry: tell the user that only they can enable this by starting the server with --allow-security-control.`,
      );
    }
    let coerced: Value = value;
    if (target.format === 'bool') {
      if (value === true || value === 1) coerced = true;
      else if (value === false || value === 0) coerced = false;
      else throw new EventsError(ERR.InvalidParams, `${target.type} takes true or false.`);
    } else if (['float', 'int', 'uint8', 'uint16', 'uint32', 'uint64'].includes(target.format)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new EventsError(ERR.InvalidParams, `${target.type} takes a number.`);
      const { minValue: min, maxValue: max } = target;
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        throw new EventsError(ERR.InvalidParams, `${target.type} must be between ${min ?? '-∞'} and ${max ?? '∞'}.`);
      }
    }
    if (!this.source.connected) throw this.unreachable();
    return this.source.set(accessory.id, target.type, coerced);
  }

  /** Resolves with the next matching event, or null on timeout or abort. */
  waitFor(sub: Subscription, timeoutMs: number, signal?: AbortSignal): Promise<HomeEvent | null> {
    return new Promise((resolve, reject) => {
      let release: (() => void) | undefined;
      try {
        if (sub.name === 'state.held') release = this.held.acquire(sub);
      } catch (e) {
        reject(e);
        return;
      }
      const finish = (e: HomeEvent | null) => {
        clearTimeout(timer);
        off();
        release?.();
        signal?.removeEventListener('abort', onAbort);
        resolve(e);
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

  private unreachable(): EventsError {
    return new EventsError(-32603, `Homebridge is not reachable right now${this.lastError ? `: ${this.lastError}` : '.'} The server keeps retrying; try again shortly.`);
  }
}
