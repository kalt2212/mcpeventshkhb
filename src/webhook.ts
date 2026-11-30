import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { accountOf, type Agent } from './agents.js';
import { assertCallbackHostAllowed } from './callback-allowlist.js';
import { ERR, EventsError, type Subscription } from './catalog.js';
import { isPriority } from './engine.js';
import type { Hub } from './hub.js';
import { matches } from './match.js';
import type { HomeEvent } from './types.js';

export const CALLBACK_ENDPOINT_ERROR = -32027;

export type FailureReason = 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed';

/** A delivery failure reduced to a category, so a callback URL can never be used as a response oracle. */
export class DeliveryError extends Error {
  /** True when the failure happened after the connection was established, so the request may have been received. */
  afterConnect = false;
  constructor(public readonly reason: FailureReason) {
    super(reason);
  }
}

/** A host with many addresses must not turn one delivery into many connection attempts. */
const MAX_ADDRESSES_TRIED = 3;

export interface PostResult {
  status: number;
  body: string;
}

export type Post = (url: string, headers: Record<string, string>, body: string) => Promise<PostResult>;

/* ------------------------------------------------------------------ */
/* Callback URL safety                                                 */
/* ------------------------------------------------------------------ */

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

const V4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
];

/** True only for addresses that are routable on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4ToInt(ip);
    return !V4_BLOCKED.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      const start = v4ToInt(base);
      return n >= start && n < start + size;
    });
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (lower === '::' || lower === '::1') return false;
    const [first, second] = hextets(lower);
    // Only global unicast (2000::/3) can be public; that already excludes fc00::/7, fe80::/10, ff00::/8, 64:ff9b::/96 and the rest.
    if (first < 0x2000 || first > 0x3fff) return false;
    // Within it: IETF special purpose 2001::/23 (Teredo, benchmarking, ORCHID…), documentation, 6to4 (embeds an IPv4 address) and 3fff::/20.
    if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false;
    if (first === 0x2002) return false;
    if (first === 0x3fff && second < 0x1000) return false;
    return true;
  }
  return false;
}

/** The first two 16-bit groups of an IPv6 address, with `::` expanded. */
function hextets(ip: string): [number, number] {
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return [parseInt(groups[0] ?? '0', 16) || 0, parseInt(groups[1] ?? '0', 16) || 0];
}

/** A callback URL must be plain https on the standard port with no credentials. Throws EventsError(InvalidParams). */
export function parseCallbackUrl(raw: unknown, anyPort = false): URL {
  let url: URL;
  try {
    if (typeof raw !== 'string') throw new Error('not a string');
    url = new URL(raw);
  } catch {
    throw new EventsError(ERR.InvalidParams, 'delivery.url must be a valid https URL.');
  }
  if (url.protocol !== 'https:') throw new EventsError(ERR.InvalidParams, 'delivery.url must use https.');
  if (url.username || url.password) throw new EventsError(ERR.InvalidParams, 'delivery.url must not contain credentials.');
  // Other ports would let a subscriber probe which services a host runs.
  if (!anyPort && url.port !== '') throw new EventsError(ERR.InvalidParams, 'delivery.url must use the standard https port (443).');
  return url;
}

/** Decodes a Standard Webhooks secret: `whsec_` + base64 of 24 to 64 bytes. Throws EventsError(InvalidParams). */
export function parseSecret(raw: unknown): Buffer {
  const bad = () => new EventsError(ERR.InvalidParams, 'delivery.secret must be "whsec_" followed by the base64 encoding of 24 to 64 random bytes.');
  if (typeof raw !== 'string' || !raw.startsWith('whsec_')) throw bad();
  const encoded = raw.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw bad();
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64) throw bad();
  return key;
}

export function sign(key: Buffer, id: string, timestampSeconds: number, body: string): string {
  return `v1,${createHmac('sha256', key).update(`${id}.${timestampSeconds}.${body}`).digest('base64')}`;
}

export interface SafePostOptions {
  timeoutMs?: number;
  /** Tests only: deliver to loopback on any port and trust a test certificate. Never set from configuration. */
  unsafeForTests?: { allowPrivateAddresses: boolean; ca?: string; lookup?: (host: string) => Promise<Array<{ address: string; family: number }>> };
}

/**
 * POSTs to a callback URL without letting it reach into the local network:
 * the hostname is resolved first, every address must be public, the request
 * connects to exactly the address that was checked, and redirects are never
 * followed.
 */
/**
 * The few addresses of a host worth trying, in the resolver's order but with
 * the two families taking turns: a name with several IPv6 addresses ahead of
 * its IPv4 one must still be reachable from a home without IPv6.
 */
export function addressesToTry<T extends { family: number }>(addresses: T[]): T[] {
  const first = addresses[0]?.family;
  const same = addresses.filter((a) => a.family === first);
  const other = addresses.filter((a) => a.family !== first);
  const order: T[] = [];
  while (order.length < MAX_ADDRESSES_TRIED && (same.length || other.length)) {
    const next = order.length % 2 === 0 ? (same.shift() ?? other.shift()) : (other.shift() ?? same.shift());
    if (next) order.push(next);
  }
  return order;
}

export function createSafePost(opts: SafePostOptions = {}): Post {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const allowPrivate = opts.unsafeForTests?.allowPrivateAddresses === true;
  return async (rawUrl, headers, body) => {
    const url = parseCallbackUrl(rawUrl, allowPrivate);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: Array<{ address: string; family: number }>;
    try {
      const resolve = opts.unsafeForTests?.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
      addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
    } catch {
      throw new DeliveryError('connection_refused');
    }
    if (addresses.length === 0 || (!allowPrivate && addresses.some((a) => !isPublicAddress(a.address)))) {
      throw new DeliveryError('connection_refused');
    }
    // A host can have several addresses (IPv4 and IPv6). All were checked above; try them in order,
    // and move to the next only when nothing answered, so a response is never requested twice.
    let unreachable: DeliveryError | undefined;
    for (const target of addressesToTry(addresses)) {
      try {
        return await connect(target);
      } catch (e) {
        // Only when the connection was never established: once the request may have been sent, it must not be sent again elsewhere.
        if (!(e instanceof DeliveryError) || e.reason !== 'connection_refused' || e.afterConnect) throw e;
        unreachable = e;
      }
    }
    throw unreachable ?? new DeliveryError('connection_refused');

    function connect(target: { address: string; family: number }): Promise<PostResult> {
     return new Promise<PostResult>((resolve, reject) => {
      // An absolute deadline: the socket timeout alone lets a receiver trickle bytes forever.
      const deadline = setTimeout(() => req.destroy(new DeliveryError('timeout')), timeoutMs);
      const done = <T>(fn: (v: T) => void) => (v: T) => {
        clearTimeout(deadline);
        fn(v);
      };
      const ok = done(resolve);
      const fail = done(reject);
      const req = request(
        {
          host: target.address,
          servername: isIP(host) ? undefined : host,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: { ...headers, host: url.host, 'content-length': Buffer.byteLength(body) },
          timeout: timeoutMs,
          // A connection of its own for every delivery: nothing is shared between receivers, and
          // "was the connection established" below has one meaning.
          agent: false,
          ...(opts.unsafeForTests?.ca ? { ca: opts.unsafeForTests.ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const finish = () => ok({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > 64 * 1024) {
              // Nothing we need is this large; stop reading rather than buffer or wait.
              finish();
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          res.on('end', finish);
          res.on('error', () => {
            // The receiver had started to answer, so it has the request: never to be sent elsewhere.
            const broken = new DeliveryError('connection_refused');
            broken.afterConnect = true;
            fail(broken);
          });
        },
      );
      let established = false;
      req.on('socket', (socket) => {
        // A socket that is not connecting any more already carried the handshake.
        if (!socket.connecting && (socket as { secureConnecting?: boolean }).secureConnecting === false) established = true;
        else socket.once('secureConnect', () => (established = true));
      });
      req.on('timeout', () => req.destroy(new DeliveryError('timeout')));
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (e instanceof DeliveryError) return fail(e);
        const code = e.code ?? '';
        if (/CERT|TLS|SSL|ERR_TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return fail(new DeliveryError('tls_error'));
        if (code === 'ETIMEDOUT') return fail(new DeliveryError('timeout'));
        const refused = new DeliveryError('connection_refused');
        refused.afterConnect = established;
        fail(refused);
      });
      req.end(body);
     });
    }
  };
}

/* ------------------------------------------------------------------ */
/* Subscriptions                                                       */
/* ------------------------------------------------------------------ */

type Timer = ReturnType<typeof setTimeout>;

interface WebhookSub {
  id: string;
  agent: string;
  url: string;
  sub: Subscription;
  key: Buffer;
  expiresAt: number;
  active: boolean;
  lastDeliveryAt?: number;
  lastError?: FailureReason;
  failedSince?: number;
  consecutiveFailures: number;
  inflight: Set<number>;
  sent: number[];
  prioritySent: Map<string, number[]>;
  /** How many times events were lost to this subscriber (rate limit, retries exhausted, suspension)... */
  lost: number;
  /** ...and the value of `lost` the receiver has been told about, by a gap envelope or a refresh. */
  lostReported: number;
  /** The earliest event lost and not yet reported: a replay from before it brings everything back. */
  lostFrom?: number;
  announcing: boolean;
  /** Bumped when deliveries are suspended, so that attempts scheduled before it do nothing afterwards. */
  epoch: number;
  /** Whether deliveries carry the event id as their `webhook-id`, for a receiver that expects it. */
  eventIdAsMessageId: boolean;
  stop: () => void;
  expiry?: Timer;
}

export interface WebhookOptions {
  post: Post;
  now?: () => number;
  /** Waits before the 2nd, 3rd… attempt of one event. */
  retryDelaysMs?: number[];
  defaultTtlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
  maxPerAgent?: number;
  /** Ordinary events per rolling minute per subscription; the rest are dropped and announced with a `gap` envelope. */
  limitPerMinute?: number;
  priorityPerAccessoryPerMinute?: number;
  /** Failed events in a row before delivery is suspended until the next refresh. */
  suspendAfter?: number;
  /** Tests only: accept callback URLs on any port. */
  unsafeAllowAnyPort?: boolean;
  /** Hostnames a callback URL may use, when the owner has set an allowlist. Empty means no allowlist. */
  allowedCallbackHosts?: readonly string[];
  setTimer?: (cb: () => void, ms: number) => Timer;
  clearTimer?: (t: Timer) => void;
  log?: (message: string) => void;
}

export interface SubscribeParams {
  name: string;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown };
  cursor?: string | null;
  maxAgeMs?: number;
  ttlMs?: number | null;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

const WINDOW_MS = 60_000;

/**
 * Webhook delivery for the MCP Events extension: the mode cloud-hosted
 * clients (ChatGPT) use. Subscriptions are soft state with a TTL; a client
 * that is still interested refreshes them.
 */
export class WebhookManager {
  private subs = new Map<string, WebhookSub>();
  /** Subscriptions whose endpoint is still being verified: id → who asked, and the outcome. */
  private pending = new Map<string, { agent: string; done: Promise<void> }>();
  private readonly anyPort: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly post: Post;
  private readonly now: () => number;
  private readonly retryDelays: number[];
  private readonly defaultTtl: number;
  private readonly minTtl: number;
  private readonly maxTtl: number;
  private readonly maxPerAgent: number;
  private readonly limit: number;
  private readonly priorityLimit: number;
  private readonly suspendAfter: number;
  private readonly setTimer: (cb: () => void, ms: number) => Timer;
  private readonly clearTimer: (t: Timer) => void;
  private readonly log: (message: string) => void;

  constructor(
    private readonly hub: Hub,
    opts: WebhookOptions,
  ) {
    this.post = opts.post;
    this.now = opts.now ?? Date.now;
    this.retryDelays = opts.retryDelaysMs ?? [5_000, 30_000, 120_000];
    this.defaultTtl = opts.defaultTtlMs ?? 60 * 60_000;
    this.minTtl = opts.minTtlMs ?? 5 * 60_000;
    this.maxTtl = opts.maxTtlMs ?? 24 * 60 * 60_000;
    this.maxPerAgent = opts.maxPerAgent ?? 20;
    this.limit = opts.limitPerMinute ?? 6;
    this.priorityLimit = opts.priorityPerAccessoryPerMinute ?? 3;
    this.suspendAfter = opts.suspendAfter ?? 10;
    this.anyPort = opts.unsafeAllowAnyPort === true;
    this.allowedHosts = opts.allowedCallbackHosts ?? [];
    this.setTimer = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t));
    this.log = opts.log ?? (() => {});
  }

  get size(): number {
    return this.subs.size;
  }

  async subscribe(agent: Agent, params: SubscribeParams): Promise<Record<string, unknown>> {
    const delivery = params.delivery ?? {};
    if (delivery.mode !== undefined && delivery.mode !== 'webhook') {
      throw new EventsError(ERR.Unsupported, 'events/subscribe is only for webhook delivery.', { feature: 'deliveryMode', value: String(delivery.mode) });
    }
    const parsed = parseCallbackUrl(delivery.url, this.anyPort);
    assertCallbackHostAllowed(parsed, this.allowedHosts);
    const url = parsed.toString();
    const key = parseSecret(delivery.secret);
    const sub = this.hub.subscription(params.name, params.arguments);
    const id = `sub_${createHash('sha256')
      .update(canonical([accountOf(agent), url, params.name, params.arguments ?? {}]))
      .digest('hex')
      .slice(0, 16)}`;

    const requested = params.ttlMs === undefined || params.ttlMs === null ? this.defaultTtl : params.ttlMs;
    if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
      throw new EventsError(ERR.InvalidParams, 'ttlMs must be a positive number of milliseconds, null or omitted.');
    }
    // Subscriptions are kept in memory, so a no-expiry request is answered with the longest finite grant.
    const ttl = Math.min(Math.max(requested, this.minTtl), this.maxTtl);
    const expiresAt = this.now() + ttl;

    // The same subscription is already being verified: wait for that one and then treat this call as its refresh.
    const inFlight = this.pending.get(id);
    if (inFlight) {
      await inFlight.done.catch(() => {});
      if (!this.subs.has(id)) throw new EventsError(CALLBACK_ENDPOINT_ERROR, 'The callback endpoint could not be verified.', { reason: 'challenge_failed' });
    }

    const existing = this.subs.get(id);
    if (existing) {
      const status = this.status(existing);
      const suspended = !existing.active;
      existing.key = key;
      existing.active = true;
      existing.consecutiveFailures = 0;
      existing.failedSince = undefined;
      this.setExpiry(existing, expiresAt);
      // A refresh is where the client learns of events it was never sent and never told about.
      let truncated = existing.lost !== existing.lostReported;
      const lostFrom = existing.lostFrom;
      existing.lostReported = existing.lost;
      existing.lostFrom = undefined;
      if (suspended && params.cursor != null) {
        // Deliveries had stopped: what was in flight was abandoned and what happened since was never tried.
        // The client kept its cursor for exactly this, so start again from there.
        existing.sent = [];
        const backlog = this.hub.log.read(params.cursor, {
          filter: (e) => matches(e, existing.sub),
          maxEvents: Number.POSITIVE_INFINITY,
          ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
        });
        // What was lost after the client's cursor is sent again by this replay; a loss at or before it is
        // still a loss, and so is anything the log no longer holds.
        const from = Number(params.cursor.slice(params.cursor.lastIndexOf(':') + 1));
        truncated = backlog.truncated || (truncated && !(lostFrom !== undefined && lostFrom > from));
        for (const e of backlog.events) this.enqueue(existing, e);
        // The replay goes through the same limit as live events, and may itself have left some out.
        if (existing.lost !== existing.lostReported) {
          truncated = true;
          existing.lostReported = existing.lost;
          existing.lostFrom = undefined;
        }
        const cursor = backlog.events.length ? this.hub.log.cursorFor(backlog.events[0]!.seq - 1) : backlog.cursor;
        return { resultType: 'complete', id, refreshBefore: new Date(expiresAt).toISOString(), cursor, truncated, deliveryStatus: status };
      }
      return { resultType: 'complete', id, refreshBefore: new Date(expiresAt).toISOString(), cursor: this.watermark(existing), truncated, deliveryStatus: status };
    }

    // Count the ones still being verified too, and reserve this slot before waiting on the network.
    const held = [...this.subs.values()].filter((s) => s.agent === accountOf(agent)).length + [...this.pending.values()].filter((p) => p.agent === accountOf(agent)).length;
    if (held >= this.maxPerAgent) {
      throw new EventsError(ERR.ResourceExhausted, `Agent "${agent.name}" already has ${this.maxPerAgent} webhook subscriptions.`, { limit: 'subscriptions', max: this.maxPerAgent });
    }
    // Take the held watch first: if the quota is full there is no point contacting the endpoint.
    const release = sub.name === 'state.held' ? this.hub.held.acquire(sub, accountOf(agent)) : undefined;
    const verification = this.verify(id, url, key);
    this.pending.set(id, { agent: accountOf(agent), done: verification });
    try {
      await verification;
    } catch (e) {
      release?.();
      throw e;
    } finally {
      this.pending.delete(id);
    }

    const entry: WebhookSub = {
      id,
      agent: accountOf(agent),
      url,
      sub,
      key,
      expiresAt,
      active: true,
      consecutiveFailures: 0,
      inflight: new Set(),
      sent: [],
      prioritySent: new Map(),
      lost: 0,
      lostReported: 0,
      announcing: false,
      epoch: 0,
      eventIdAsMessageId: agent.webhookId === 'event',
      stop: () => {},
    };
    // Listen before reading the backlog, in the same tick, so nothing falls in between.
    const off = this.hub.log.onAppend((e) => {
      if (matches(e, sub)) this.enqueue(entry, e);
    });
    entry.stop = () => {
      off();
      release?.();
    };
    const backlog = this.hub.log.read(params.cursor ?? null, {
      filter: (e) => matches(e, sub),
      maxEvents: Number.POSITIVE_INFINITY,
      ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
    });
    this.subs.set(id, entry);
    this.setExpiry(entry, expiresAt);
    for (const e of backlog.events) this.enqueue(entry, e);
    return {
      resultType: 'complete',
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      cursor: backlog.events.length ? this.hub.log.cursorFor(backlog.events[0]!.seq - 1) : backlog.cursor,
      truncated: backlog.truncated,
    };
  }

  unsubscribe(agent: Agent, params: { name: string; arguments?: unknown; delivery?: { url?: unknown } }): Record<string, unknown> {
    const url = parseCallbackUrl(params.delivery?.url, this.anyPort).toString();
    const id = `sub_${createHash('sha256')
      .update(canonical([accountOf(agent), url, params.name, params.arguments ?? {}]))
      .digest('hex')
      .slice(0, 16)}`;
    if (!this.subs.has(id)) throw new EventsError(ERR.NotFound, 'No such webhook subscription for this agent.', { kind: 'subscription' });
    this.remove(id);
    return { resultType: 'complete' };
  }

  stop(): void {
    for (const id of [...this.subs.keys()]) this.remove(id);
  }

  private remove(id: string): void {
    const s = this.subs.get(id);
    if (!s) return;
    s.stop();
    if (s.expiry) this.clearTimer(s.expiry);
    this.subs.delete(id);
  }

  private setExpiry(s: WebhookSub, expiresAt: number): void {
    s.expiresAt = expiresAt;
    if (s.expiry) this.clearTimer(s.expiry);
    s.expiry = this.setTimer(() => this.remove(s.id), Math.max(0, expiresAt - this.now()));
    s.expiry.unref?.();
  }

  private status(s: WebhookSub): Record<string, unknown> {
    return {
      active: s.active,
      lastDeliveryAt: s.lastDeliveryAt ? new Date(s.lastDeliveryAt).toISOString() : null,
      lastError: s.lastError ?? null,
      ...(s.failedSince ? { failedSince: new Date(s.failedSince).toISOString() } : {}),
    };
  }

  /** A position at or before which every event has been acknowledged or given up on. */
  private watermark(s: WebhookSub, excluding?: number): string {
    const pending = [...s.inflight].filter((seq) => seq !== excluding);
    if (pending.length === 0) return excluding !== undefined ? this.hub.log.cursorFor(excluding) : this.hub.log.cursorNow();
    const oldest = Math.min(...pending);
    return this.hub.log.cursorFor(excluding !== undefined && excluding < oldest ? excluding : oldest - 1);
  }

  private headers(s: Pick<WebhookSub, 'id' | 'key'>, messageId: string, body: string): Record<string, string> {
    const timestamp = Math.floor(this.now() / 1000);
    return {
      'content-type': 'application/json',
      'webhook-id': messageId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': sign(s.key, messageId, timestamp, body),
      'x-mcp-subscription-id': s.id,
    };
  }

  /** Confirms the endpoint wants these deliveries before sending it anything real. */
  private async verify(id: string, url: string, key: Buffer): Promise<void> {
    const challenge = randomBytes(24).toString('base64url');
    const body = JSON.stringify({ type: 'verification', challenge });
    const fail = (reason: FailureReason) =>
      new EventsError(CALLBACK_ENDPOINT_ERROR, `The callback endpoint could not be verified (${reason}).`, { reason });
    let res: PostResult;
    try {
      res = await this.post(url, this.headers({ id, key }, `msg_verification_${randomBytes(9).toString('base64url')}`, body), body);
    } catch (e) {
      throw fail(e instanceof DeliveryError ? e.reason : 'connection_refused');
    }
    if (res.status < 200 || res.status >= 300) throw fail(res.status >= 500 ? 'http_5xx' : 'http_4xx');
    let echoed: unknown;
    try {
      echoed = (JSON.parse(res.body) as { challenge?: unknown }).challenge;
    } catch {
      throw fail('challenge_failed');
    }
    const a = Buffer.from(typeof echoed === 'string' ? echoed : '');
    const b = Buffer.from(challenge);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw fail('challenge_failed');
  }

  private slot(times: number[], limit: number): { ok: boolean; times: number[] } {
    const cutoff = this.now() - WINDOW_MS;
    const recent = times.filter((t) => t > cutoff);
    if (recent.length >= limit) return { ok: false, times: recent };
    recent.push(this.now());
    return { ok: true, times: recent };
  }

  private enqueue(s: WebhookSub, e: HomeEvent): void {
    // Compare the object, not the id: a replaced subscription has the same id.
    if (this.subs.get(s.id) !== s) return;
    if (!s.active) {
      // Nothing is attempted while deliveries are suspended; the next refresh replays it or says it was missed.
      this.lose(s, e.seq);
      return;
    }
    let allowed = false;
    if (isPriority(e)) {
      const r = this.slot(s.prioritySent.get(e.data.accessoryId) ?? [], this.priorityLimit);
      s.prioritySent.set(e.data.accessoryId, r.times);
      allowed = r.ok;
    }
    if (!allowed) {
      const r = this.slot(s.sent, this.limit);
      s.sent = r.times;
      allowed = r.ok;
    }
    if (!allowed) {
      // Skipped events are a gap, and the receiver is told so once delivery resumes.
      this.lose(s, e.seq);
      return;
    }
    if (s.lost !== s.lostReported && !s.announcing) {
      const upTo = s.lost;
      s.announcing = true;
      void this.sendControl(s, { type: 'gap', cursor: this.hub.log.cursorFor(e.seq - 1) }, 'gap').then((received) => {
        s.announcing = false;
        // Only what the receiver actually got is taken off the record; otherwise the next refresh says it.
        if (received) s.lostReported = Math.max(s.lostReported, upTo);
        if (s.lostReported === s.lost) s.lostFrom = undefined;
      });
    }
    s.inflight.add(e.seq);
    // The id of this message: one event on one subscription, kept across its retries. The specification
    // forbids deriving it from the event id, which every subscription that matches the event shares; the
    // exception is a receiver the owner declared to expect exactly that.
    void this.deliver(s, e, 0, s.eventIdAsMessageId ? e.eventId : `msg_${randomBytes(15).toString('base64url')}`, s.epoch);
  }

  /** Records that an event will not reach this subscriber, to be said by a gap envelope or the next refresh. */
  private lose(s: WebhookSub, seq: number): void {
    s.lost++;
    s.lostFrom = Math.min(s.lostFrom ?? seq, seq);
  }

  /** Sends a control envelope once. Resolves to whether the receiver accepted it. */
  private async sendControl(s: WebhookSub, envelope: Record<string, unknown>, kind: string): Promise<boolean> {
    const body = JSON.stringify(envelope);
    try {
      const res = await this.post(s.url, this.headers(s, `msg_${kind}_${randomBytes(9).toString('base64url')}`, body), body);
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  private async deliver(s: WebhookSub, e: HomeEvent, attempt: number, messageId: string, epoch: number): Promise<void> {
    // A replaced subscription, or one suspended since this attempt was scheduled, sends nothing.
    if (this.subs.get(s.id) !== s || s.epoch !== epoch) return;
    const body = JSON.stringify({ eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: e.data, cursor: this.watermark(s, e.seq) });
    let failure: FailureReason | undefined;
    let giveUp = false;
    try {
      const res = await this.post(s.url, this.headers(s, messageId, body), body);
      if (this.subs.get(s.id) !== s || s.epoch !== epoch) return;
      if (res.status === 410) {
        // The receiver does not want this event (stale, or already handled). That is an answer, not a
        // failure: it is not retried and says nothing against the endpoint or the subscription.
        s.inflight.delete(e.seq);
        return;
      }
      if (res.status === 413) giveUp = true;
      if (res.status < 200 || res.status >= 300) failure = res.status >= 500 ? 'http_5xx' : 'http_4xx';
    } catch (err) {
      if (this.subs.get(s.id) !== s || s.epoch !== epoch) return;
      failure = err instanceof DeliveryError ? err.reason : 'connection_refused';
    }
    if (!failure) {
      s.inflight.delete(e.seq);
      s.lastDeliveryAt = this.now();
      s.lastError = undefined;
      s.failedSince = undefined;
      s.consecutiveFailures = 0;
      return;
    }
    s.lastError = failure;
    s.failedSince ??= this.now();
    const delay = this.retryDelays[attempt];
    if (!giveUp && delay !== undefined) {
      const t = this.setTimer(() => void this.deliver(s, e, attempt + 1, messageId, epoch), delay);
      t.unref?.();
      return;
    }
    // Given up on: the receiver never got it, which a later gap or refresh has to say.
    s.inflight.delete(e.seq);
    this.lose(s, e.seq);
    s.consecutiveFailures++;
    if (s.consecutiveFailures >= this.suspendAfter) {
      s.active = false;
      // Whatever else was waiting to be retried is abandoned with it, and must not fire later by itself.
      s.epoch++;
      for (const seq of s.inflight) this.lose(s, seq);
      s.inflight.clear();
      this.log(`webhook deliveries for ${s.id} suspended after repeated failures; a refresh reactivates them`);
    }
  }
}
