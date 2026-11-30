import { EventEmitter } from 'node:events';
import { io, type Socket } from 'socket.io-client';
import { sanitizeText, sanitizeValue } from '../sanitize.js';
import type { Accessory, AccessorySource, Characteristic, RawChange, SourceStatus, Value } from '../types.js';

interface UiCharacteristic {
  type: string;
  value: Value;
  format: string;
  canWrite: boolean;
  minValue?: number | null;
  maxValue?: number | null;
  minStep?: number | null;
  'valid-values'?: number[] | null;
  unit?: string | null;
}

/** The metadata this server checks before a write. Wire names: minStep and valid-values (hap-client, hap-nodejs). */
export function toAccessoryMetadata(c: { minStep?: unknown; 'valid-values'?: unknown }): { step?: number; validValues?: number[] } {
  const out: { step?: number; validValues?: number[] } = {};
  if (typeof c.minStep === 'number' && Number.isFinite(c.minStep)) out.step = c.minStep;
  const vv = c['valid-values'];
  if (Array.isArray(vv) && vv.every((v) => typeof v === 'number' && Number.isFinite(v))) out.validValues = vv as number[];
  return out;
}

interface UiService {
  uniqueId: string;
  type: string;
  serviceName?: string;
  values?: Record<string, Value>;
  serviceCharacteristics?: UiCharacteristic[];
  accessoryInformation?: Record<string, unknown>;
}

interface UiRoom {
  name: string;
  services?: Array<{ uniqueId: string }>;
}

const HOUSEKEEPING = new Set(['ProtocolInformation', 'AccessoryInformation']);
const MAX_BACKOFF_MS = 30_000;
/** How often to retry after Homebridge rejected the credentials. */
const AUTH_RETRY_MS = 5 * 60_000;
/** A host that accepts the connection and then says nothing must not stall a retry or a tool call. */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long an accessory may be absent from Homebridge before it is forgotten. */
const FORGET_AFTER_MS = 10 * 60_000;
/** A full list may have been read just before a change that was reported first; for this long the change wins. */
const CHANGE_WINS_MS = 2000;

export interface HomebridgeSourceOptions {
  url: string;
  username: string;
  password: string;
  /** How often to re-read over REST while the live socket is unavailable. */
  pollFallbackMs?: number;
  /** How long to wait for the UI to announce a freshly read list before trusting what it sends anyway. */
  trustAfterMs?: number;
  /** For how long a change reported on its own prevails over a full list that disagrees with it. */
  changeWinsMs?: number;
  log?: (message: string) => void;
}

/**
 * Reads accessories from the Homebridge UI API and reports every
 * characteristic change. Live changes arrive over the UI's socket.io
 * namespace; if that is unavailable it falls back to re-reading over REST.
 */
export class HomebridgeSource implements AccessorySource {
  private readonly base: string;
  private readonly emitter = new EventEmitter();
  private readonly pollFallbackMs: number;
  private readonly changeWinsMs: number;
  /** A pending second look over REST, after something the socket said was not taken at its word. */
  private reread?: ReturnType<typeof setTimeout>;
  private readonly log: (message: string) => void;
  private token = '';
  private snapshot = new Map<string, Accessory>();
  private rooms = new Map<string, string>();
  private missingSince = new Map<string, number>();
  /** When each characteristic was last changed by a short list, by accessory id and characteristic. */
  private changedAt = new Map<string, number>();
  private socket?: Socket;
  private retry?: ReturnType<typeof setTimeout>;
  /** Counts reads over REST, so that an answer overtaken by a later read can be told apart and dropped. */
  private reads = 0;
  private backoff = 1000;
  private stopped = false;
  private loaded = false;
  private status: SourceStatus = { connected: false };

  constructor(private readonly opts: HomebridgeSourceOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.pollFallbackMs = opts.pollFallbackMs ?? 5000;
    this.changeWinsMs = opts.changeWinsMs ?? CHANGE_WINS_MS;
    this.log = opts.log ?? (() => {});
  }

  get connected(): boolean {
    return this.status.connected;
  }

  on(ev: 'change', cb: (c: RawChange) => void): void;
  on(ev: 'status', cb: (s: SourceStatus) => void): void;
  on(ev: string, cb: (arg: never) => void): void {
    this.emitter.on(ev, cb as (...args: unknown[]) => void);
  }

  /** Resolves once the first snapshot is loaded. If it fails it rejects, and keeps retrying in the background. */
  async start(): Promise<void> {
    this.stopped = false;
    try {
      await this.connect();
    } catch (e) {
      this.setStatus({ connected: false, error: message(e) });
      this.scheduleRetry(this.backoff);
      throw e;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    this.closeSocket();
    this.setStatus({ connected: false });
  }

  list(): Accessory[] {
    return [...this.snapshot.values()];
  }

  async set(id: string, characteristic: string, value: Value): Promise<Accessory> {
    const res = await this.request(`/api/accessories/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ characteristicType: characteristic, value }),
    });
    if (!res.ok) {
      const detail = await res.json().then(
        (b: unknown) => (b as { message?: unknown }).message,
        () => undefined,
      );
      throw new Error(`Homebridge refused to set ${characteristic}: ${sanitizeText(typeof detail === 'string' ? detail : `HTTP ${res.status}`, 200)}`);
    }
    const service = (await res.json()) as UiService;
    this.apply([service]);
    return this.snapshot.get(id) ?? this.toAccessory(service);
  }

  private async connect(): Promise<void> {
    await this.refresh();
    if (this.stopped) return;
    this.backoff = 1000;
    this.setStatus({ connected: true });
    this.openSocket();
  }

  /** Re-reads everything over REST and reports whatever changed since the last look. */
  private async refresh(): Promise<void> {
    const read = ++this.reads;
    if (!this.token) await this.login();
    const res = await this.request('/api/accessories');
    // The UI answers 400 "Homebridge must be running in insecure mode to access accessories."
    if (res.status === 400) throw new Error('Homebridge is not running in insecure mode, so its accessories cannot be read.');
    if (!res.ok) throw new Error(`Homebridge returned HTTP ${res.status} for the accessory list.`);
    const services = (await res.json()) as UiService[];
    await this.loadRooms();
    // An answer can arrive after a read that was asked later, or after the source was stopped. What it
    // carries is then the older of the two, and applying it would report changes that are not news.
    if (read !== this.reads || this.stopped) return;
    // Right after Homebridge restarts, its UI answers before the accessories are back.
    // Forgetting them at that moment would hide every change that happened while it was
    // down, so an accessory is only dropped once it has stayed missing for a while.
    const seen = new Set(services.map((s) => s.uniqueId));
    const now = Date.now();
    for (const id of [...this.snapshot.keys()]) {
      if (seen.has(id)) {
        this.missingSince.delete(id);
        continue;
      }
      const since = this.missingSince.get(id) ?? now;
      this.missingSince.set(id, since);
      if (now - since > FORGET_AFTER_MS) {
        this.snapshot.delete(id);
        this.missingSince.delete(id);
      }
    }
    this.apply(services, true);
    this.loaded = true;
  }

  private async loadRooms(): Promise<void> {
    try {
      const res = await this.request('/api/accessories/layout');
      if (!res.ok) return;
      const layout = (await res.json()) as UiRoom[];
      const rooms = new Map<string, string>();
      for (const room of Array.isArray(layout) ? layout : []) {
        const name = sanitizeText(room.name);
        for (const s of room.services ?? []) if (name) rooms.set(s.uniqueId, name);
      }
      this.rooms = rooms;
    } catch {
      // Rooms are a nicety; never fail the snapshot because of them.
    }
  }

  private async login(): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: this.opts.username, password: this.opts.password }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        // A redirect would have the password sent again to wherever it points, which could be plain HTTP.
        redirect: 'manual',
      });
    } catch (e) {
      throw unreachable(this.base, e);
    }
    if (res.status >= 300 && res.status < 400) {
      let to = '';
      try {
        to = ` to ${new URL(res.headers.get('location') ?? '', this.base).origin}`;
      } catch {
        // No usable address in the answer: say it without one.
      }
      throw new Error(`Homebridge answered the login with a redirect${to} (HTTP ${res.status}), and the password is not sent on to another address. Use the address it redirects to as the Homebridge URL.`);
    }
    if (res.status === 401 || res.status === 403) throw new Error('Homebridge rejected the username or password.');
    if (!res.ok) throw new Error(`Homebridge login failed with HTTP ${res.status}.`);
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new Error('Homebridge login returned no access token.');
    this.token = body.access_token;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const send = async () => {
      try {
        return await fetch(`${this.base}${path}`, {
          ...init,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          // Nothing that carries a credential is sent on to another address.
          redirect: 'manual',
        });
      } catch (e) {
        throw unreachable(this.base, e);
      }
    };
    if (!this.token) await this.login();
    let res = await send();
    if (res.status === 401) {
      await this.login();
      res = await send();
    }
    return res;
  }

  private openSocket(): void {
    this.closeSocket();
    const socket = io(`${this.base}/accessories`, {
      query: { token: this.token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 10_000,
    });
    this.socket = socket;
    // What the UI sends on this connection, as homebridge-config-ui-x does it:
    //  1. the list it had cached, which can be much older than what we just read over REST;
    //  2. an announcement, then a list read from the accessories at that moment;
    //  3. from then on, short lists with only the services that changed;
    //  4. a few seconds later, and whenever asked to refresh, another announced full list.
    // So nothing is believed until the first announcement (that is the cache), and after it
    // everything is: changes are applied as they come, with no second look that could be late,
    // fail, or come back older than a change already reported.
    let fresh = false;
    let fullNext = false;
    const announced = () => {
      fresh = true;
      fullNext = true;
    };
    socket.on('hap-accessories-ready-for-control', announced);
    socket.on('accessories-ready-for-control', announced); // UI 4.x
    // Announced too, but with no list after it when the home has no Matter accessories.
    socket.on('matter-accessories-ready-for-control', () => {
      fresh = true;
    });
    // A UI that announces nothing must not leave us deaf: after a while, what arrives is taken as it is.
    // Whatever it sent meanwhile was ignored as possibly its cache, so the state is read once more
    // over REST to catch up with any real change among it.
    const trust = setTimeout(() => {
      if (fresh || this.socket !== socket) return;
      fresh = true;
      this.rereadAfter(0);
    }, this.opts.trustAfterMs ?? 10_000);
    trust.unref?.();
    socket.on('connect', () => socket.emit('get-accessories'));
    socket.on('accessories-data', (services: unknown) => {
      if (!Array.isArray(services) || !fresh) return;
      const full = fullNext;
      fullNext = false;
      this.apply(services as UiService[], full);
    });
    const lost = (why: string) => {
      if (this.socket !== socket) return;
      this.closeSocket();
      this.log(`live connection lost (${why}); falling back to polling`);
      this.scheduleRetry(this.pollFallbackMs);
    };
    socket.on('disconnect', (reason) => lost(String(reason)));
    socket.on('connect_error', (e) => lost(e.message));
  }

  /**
   * Reads the state again over REST after `delayMs`. Only a read that succeeds settles what was in doubt,
   * so a failed one is tried again, for as long as the connection that raised the doubt lasts: once that
   * one is lost or replaced, everything is read again anyway.
   */
  private rereadAfter(delayMs: number): void {
    if (this.reread || this.stopped) return;
    const socket = this.socket;
    const attempt = () => {
      this.reread = undefined;
      if (this.stopped || this.socket !== socket || !this.status.connected) return;
      this.refresh().catch(() => {
        if (this.stopped || this.socket !== socket || this.reread) return;
        this.reread = setTimeout(attempt, this.pollFallbackMs);
        this.reread.unref?.();
      });
    };
    this.reread = setTimeout(attempt, delayMs);
    this.reread.unref?.();
  }

  private closeSocket(): void {
    if (this.reread) clearTimeout(this.reread);
    this.reread = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
    }
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.stopped) return;
      this.connect().catch((e) => {
        this.setStatus({ connected: false, error: message(e) });
        // Wrong credentials will not fix themselves; do not hammer the login endpoint.
        this.backoff = /username or password/i.test(message(e)) ? AUTH_RETRY_MS : Math.min(this.backoff * 2, MAX_BACKOFF_MS);
        this.scheduleRetry(this.backoff);
      });
    }, delayMs);
    this.retry.unref?.();
  }

  private setStatus(next: SourceStatus): void {
    const changed = next.connected !== this.status.connected || next.error !== this.status.error;
    this.status = next;
    if (changed) {
      if (next.error) this.log(next.error);
      this.emitter.emit('status', next);
    }
  }

  /**
   * Merges services into the snapshot and emits a change for every value that
   * differs. `full` marks a list of everything: reading it takes the UI a
   * moment, so a change that happened meanwhile, and was already reported on
   * its own, is newer than what the list says and is kept.
   */
  private apply(services: UiService[], full = false): void {
    const at = Date.now();
    if (this.changedAt.size > 500) {
      for (const [key, when] of this.changedAt) if (at - when > this.changeWinsMs) this.changedAt.delete(key);
    }
    let disputed = false;
    for (const service of services) {
      // Ids are echoed to agents as they are, so anything that is not a plain identifier is left out.
      if (!service || typeof service.uniqueId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(service.uniqueId) || HOUSEKEEPING.has(service.type)) continue;
      const next = this.toAccessory(service);
      const previous = this.snapshot.get(next.id);
      if (full && previous) {
        for (const characteristic of Object.keys(next.values)) {
          const before = previous.values[characteristic];
          const changed = this.changedAt.get(`${next.id}\u0000${characteristic}`);
          if (before === undefined || before === next.values[characteristic] || changed === undefined || at - changed > this.changeWinsMs) continue;
          disputed = true;
          next.values[characteristic] = before;
          const detail = next.characteristics.find((c) => c.type === characteristic);
          if (detail) detail.value = before;
        }
      }
      this.snapshot.set(next.id, next);
      // The first time we see an accessory is a snapshot, not news.
      if (!previous || !this.loaded) continue;
      for (const [characteristic, value] of Object.entries(next.values)) {
        const before = previous.values[characteristic];
        if (before === undefined || before === value) continue;
        if (!full) this.changedAt.set(`${next.id}\u0000${characteristic}`, at);
        this.emitter.emit('change', { accessory: next, characteristic, previous: before, value, at } satisfies RawChange);
      }
    }
    // The list was not believed where it contradicted a change just reported. Usually it was simply read
    // before that change; but it could be the newer of the two. Nothing in what the UI sends tells which,
    // so once the change is no longer "just reported" the state is read again and whatever it says stands.
    if (disputed) this.rereadAfter(this.changeWinsMs + 100);
  }

  private toAccessory(service: UiService): Accessory {
    const info = service.accessoryInformation ?? {};
    const name = sanitizeText(service.serviceName) || sanitizeText(info.Name) || service.uniqueId.slice(0, 8);
    const characteristics: Characteristic[] = (service.serviceCharacteristics ?? []).map((c) => ({
      type: sanitizeText(c.type),
      value: sanitizeValue(c.value),
      format: sanitizeText(c.format),
      canWrite: Boolean(c.canWrite),
      ...(typeof c.minValue === 'number' ? { minValue: c.minValue } : {}),
      ...(typeof c.maxValue === 'number' ? { maxValue: c.maxValue } : {}),
      ...toAccessoryMetadata(c),
      ...(c.unit ? { unit: sanitizeText(c.unit) } : {}),
    }));
    const room = this.rooms.get(service.uniqueId);
    return {
      id: service.uniqueId,
      name,
      serviceType: sanitizeText(service.type) || 'Unknown',
      ...(room ? { room } : {}),
      // Sanitise where data enters, so nothing downstream ever sees raw text from the home.
      values: Object.fromEntries(Object.entries(service.values ?? {}).map(([k, v]) => [sanitizeText(k), sanitizeValue(v)])),
      characteristics,
    };
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function unreachable(base: string, cause: unknown): Error {
  const code = (cause as { cause?: { code?: string } })?.cause?.code;
  return new Error(`Homebridge is unreachable at ${base}${code ? ` (${code})` : ''}.`);
}
