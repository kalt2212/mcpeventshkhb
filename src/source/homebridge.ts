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
  unit?: string | null;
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

export interface HomebridgeSourceOptions {
  url: string;
  username: string;
  password: string;
  /** How often to re-read over REST while the live socket is unavailable. */
  pollFallbackMs?: number;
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
  private readonly log: (message: string) => void;
  private token = '';
  private snapshot = new Map<string, Accessory>();
  private rooms = new Map<string, string>();
  private missingSince = new Map<string, number>();
  private socket?: Socket;
  private retry?: ReturnType<typeof setTimeout>;
  private backoff = 1000;
  private stopped = false;
  private loaded = false;
  private status: SourceStatus = { connected: false };

  constructor(private readonly opts: HomebridgeSourceOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.pollFallbackMs = opts.pollFallbackMs ?? 5000;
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
    this.backoff = 1000;
    this.setStatus({ connected: true });
    this.openSocket();
  }

  /** Re-reads everything over REST and reports whatever changed since the last look. */
  private async refresh(): Promise<void> {
    if (!this.token) await this.login();
    const res = await this.request('/api/accessories');
    // The UI answers 400 "Homebridge must be running in insecure mode to access accessories."
    if (res.status === 400) throw new Error('Homebridge is not running in insecure mode, so its accessories cannot be read.');
    if (!res.ok) throw new Error(`Homebridge returned HTTP ${res.status} for the accessory list.`);
    const services = (await res.json()) as UiService[];
    await this.loadRooms();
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
    this.apply(services);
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
      });
    } catch (e) {
      throw unreachable(this.base, e);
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
    // After connecting, the UI pushes its whole cached list more than once before it settles, and that
    // cache can be older than what we just read over REST. Taking it at face value reports changes that
    // never happened (a door "closing" on start-up). So full lists are not trusted as news: they only
    // prompt a fresh REST read, which is then compared with what we know. Real changes arrive as short
    // lists holding just the services that changed.
    let resync: ReturnType<typeof setTimeout> | undefined;
    socket.on('connect', () => socket.emit('get-accessories'));
    socket.on('accessories-data', (services: unknown) => {
      if (!Array.isArray(services)) return;
      const known = this.snapshot.size;
      const fullList = known > 1 && services.length >= known;
      if (!fullList) {
        this.apply(services as UiService[]);
        return;
      }
      if (resync) clearTimeout(resync);
      resync = setTimeout(() => {
        if (this.socket === socket) void this.refresh().catch(() => {});
      }, 500);
      resync.unref?.();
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

  private closeSocket(): void {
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

  /** Merges services into the snapshot and emits a change for every value that differs. */
  private apply(services: UiService[]): void {
    const at = Date.now();
    for (const service of services) {
      // Ids are echoed to agents as they are, so anything that is not a plain identifier is left out.
      if (!service || typeof service.uniqueId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(service.uniqueId) || HOUSEKEEPING.has(service.type)) continue;
      const next = this.toAccessory(service);
      const previous = this.snapshot.get(next.id);
      this.snapshot.set(next.id, next);
      // The first time we see an accessory is a snapshot, not news.
      if (!previous || !this.loaded) continue;
      for (const [characteristic, value] of Object.entries(next.values)) {
        const before = previous.values[characteristic];
        if (before === undefined || before === value) continue;
        this.emitter.emit('change', { accessory: next, characteristic, previous: before, value, at } satisfies RawChange);
      }
    }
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
