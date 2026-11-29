import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { ReadableStream } from 'node:stream/web';
import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames } from '@modelcontextprotocol/server';
import { accountOf, type Agent } from './agents.js';
import type { ChannelBridge } from './channel.js';
import type { Hub } from './hub.js';
import { buildServer } from './mcp/server.js';
import type { WebhookManager } from './webhook.js';

export interface HttpOptions {
  host: string;
  port: number;
  /** Bearer token → the agent it identifies. */
  agents: Map<string, Agent>;
  /**
   * URL credential → agent, for public mode. These are separate secrets from
   * the bearer tokens: a URL leaks more easily, so it must never be usable as
   * a bearer token, and a bearer token is never accepted in a URL.
   */
  urlTokens?: Map<string, Agent>;
  version: string;
  log?: (message: string) => void;
  /**
   * Opens the server to cloud-hosted clients. These are the public hostnames
   * it is reachable under (the tunnel's), used to validate the Host header.
   * In this mode a client may also authenticate with its URL credential in the
   * path (`/mcp/<credential>`), because some cloud clients cannot send a header.
   */
  publicHosts?: string[];
  webhooks?: WebhookManager;
  /** Agent name → the bridge that wakes that agent through its own host. Those agents get the watch tools. */
  channels?: Map<string, ChannelBridge>;
  /**
   * How long a response may wait for a client that is not reading. After that the connection is
   * closed, so events are not held in memory for it without limit; an events stream is resumed by
   * the client from its cursor.
   */
  maxStallMs?: number;
}

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_STALL_MS = 15_000;

/**
 * How many wait_for_event calls one account may hold open at once, and how many one remote address may.
 * Each holds a connection and a listener for up to five minutes, so without a cap a single client can
 * exhaust the server. Past the cap the call gets 429 and the client retries later.
 */
export const MAX_WAITS_PER_ACCOUNT = 4;
export const MAX_WAITS_PER_ADDRESS = 16;

/** Headers a reverse proxy or tunnel adds. A request carrying one did not originate on this machine. */
export const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'via'];

/**
 * The hostname of a Host header, or undefined when it is anything but a plain
 * host with an optional port. One parser decides both "is this host allowed"
 * and "is this the public hostname", so a header dressed up with a path, a
 * query or percent-encoding cannot be read differently by the two.
 */
export function plainHost(header: string | undefined): string | undefined {
  // An underscore is not valid in a DNS name, but container networks use it in service names (hb_events:8765).
  if (!header || !/^[A-Za-z0-9._-]+(:\d{0,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{0,5})?$/.test(header)) return undefined;
  try {
    const url = new URL(`http://${header}`);
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) return undefined;
    return url.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

/** SHA-256 digests have a fixed length, so comparing them with timingSafeEqual leaks nothing about a credential's length. */
const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Finds the agent for a credential without leaking, through timing, how close a wrong one was. */
function match(given: string, agents: Map<string, Agent>, prefix: string): Agent | undefined {
  const got = digest(given);
  let found: Agent | undefined;
  for (const [token, agent] of agents) {
    if (timingSafeEqual(got, digest(`${prefix}${token}`))) found = agent;
  }
  return found;
}

/** A credential must be this long before it may travel in a URL, where it is easier to leak. */
export const MIN_URL_TOKEN_LENGTH = 32;

interface Authenticated {
  agent: Agent;
  /** The path the MCP layer sees; never contains a credential. */
  path: string;
  viaUrl: boolean;
}

/**
 * Authenticates a request. A bearer header always works. In public mode a
 * separate URL credential may instead be the last path segment.
 */
function authenticate(req: IncomingMessage, opts: HttpOptions, publicMode: boolean): Authenticated | undefined {
  const path = (req.url ?? '/').split('?')[0] ?? '/';
  const byHeader = match(req.headers.authorization ?? '', opts.agents, 'Bearer ');
  if (byHeader) return { agent: byHeader, path, viaUrl: false };
  if (!publicMode || !opts.urlTokens) return undefined;
  const m = /^\/mcp\/([^/]+)\/?$/.exec(path);
  if (!m || m[1]!.length < MIN_URL_TOKEN_LENGTH) return undefined;
  let credential: string;
  try {
    credential = decodeURIComponent(m[1]!);
  } catch {
    return undefined;
  }
  const byPath = match(credential, opts.urlTokens, '');
  return byPath ? { agent: byPath, path: '/mcp', viaUrl: true } : undefined;
}

/** Adds `by` to a counter, and removes the key once it is back at zero so the map cannot grow without limit. */
function bump(counts: Map<string, number>, key: string, by: 1 | -1): void {
  const n = (counts.get(key) ?? 0) + by;
  if (n <= 0) counts.delete(key);
  else counts.set(key, n);
}

/**
 * Serves MCP over HTTP to any number of agents at once. Every request is
 * authenticated and handled as the agent its token names; all agents share
 * the same hub, so they see the same events, claims and authorship.
 */
export async function startHttpServer(hub: Hub, opts: HttpOptions): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(opts.host);
  const maxStallMs = opts.maxStallMs ?? DEFAULT_MAX_STALL_MS;
  const publicHosts = (opts.publicHosts ?? []).map((h) => h.toLowerCase());
  const publicMode = publicHosts.length > 0;
  const allowedHosts = [...localhostAllowedHostnames(), ...publicHosts];
  const handler = createMcpHandler((ctx) => {
    const extra = ctx.authInfo?.extra as { agent?: Agent; capped?: boolean } | undefined;
    const agent = extra?.agent;
    if (!agent) throw new Error('request reached the MCP handler without an authenticated agent');
    // A capped caller from the internet gets no watch tools: a note it wrote would later be shown to
    // the real agent as that agent's own reminder, and it could remove the watches the agent relies on.
    const channel = extra?.capped ? undefined : opts.channels?.get(agent.name);
    return buildServer(hub, { version: opts.version, agent, ...(opts.webhooks ? { webhooks: opts.webhooks } : {}), ...(channel ? { channel, wakeStyle: 'message' as const } : {}) });
  });

  /**
   * Requests in flight, by agent and JSON-RPC id. A client that cancels a
   * long-lived request without closing its connection sends
   * `notifications/cancelled` in a separate HTTP request; this is how that
   * finds the request it means.
   */
  const inflight = new Map<string, Set<AbortController>>();
  /** wait_for_event calls open now, by account and by remote address. */
  const waits = { byAccount: new Map<string, number>(), byAddress: new Map<string, number>() };

  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const auth = authenticate(req, opts, publicMode);
    if (!auth) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Missing or wrong bearer token.' }));
      return;
    }
    // Anything that comes in from the internet is read-only unless the owner said otherwise for that agent:
    // by URL credential, or under one of the public hostnames whatever the credential.
    const hostname = plainHost(req.headers.host);
    if (hostname === undefined) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed Host header.' }));
      return;
    }
    // A tunnel or proxy that rewrites Host would make internet traffic look local, so the headers such
    // proxies add count as external whether or not public mode is on: a request that went through one
    // did not originate on this machine.
    const proxied = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
    const fromInternet = auth.viaUrl || publicHosts.includes(hostname) || proxied;
    const capped = fromInternet && !auth.agent.cloudControl;
    // Capped, it is also a separate account: nothing it holds or cancels is the real agent's.
    const agent: Agent = capped ? { ...auth.agent, role: 'read', account: `${auth.agent.name}@internet` } : auth.agent;
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Request body too large.' }));
        return;
      }
      chunks.push(chunk as Buffer);
    }
    let message: { id?: unknown; method?: unknown; params?: { requestId?: unknown; name?: unknown } } = {};
    try {
      const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) message = parsed;
    } catch {
      // Not JSON: the MCP layer answers that.
    }
    const key = (id: unknown) => `${accountOf(agent)}\u0000${JSON.stringify(id)}`;
    if (message.method === 'notifications/cancelled' && message.params?.requestId !== undefined) {
      const targets = inflight.get(key(message.params.requestId));
      // Two clients of the same agent can use the same id. Cancel only when it is unambiguous;
      // otherwise the request ends when its connection closes.
      if (targets?.size === 1) for (const t of targets) t.abort();
    } else if (message.id !== undefined && typeof message.method === 'string') {
      const k = key(message.id);
      const set = inflight.get(k) ?? new Set<AbortController>();
      set.add(abort);
      inflight.set(k, set);
      res.on('close', () => {
        set.delete(abort);
        if (set.size === 0) inflight.delete(k);
      });
    }

    // A wait_for_event holds its connection for minutes. Past the cap, the call is refused now, so a client
    // that opens them without end cannot exhaust the server; the slot is freed when the response closes.
    if (message.method === 'tools/call' && message.params?.name === 'wait_for_event') {
      const account = accountOf(agent);
      const address = req.socket.remoteAddress ?? 'unknown';
      if ((waits.byAccount.get(account) ?? 0) >= MAX_WAITS_PER_ACCOUNT || (waits.byAddress.get(address) ?? 0) >= MAX_WAITS_PER_ADDRESS) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
        res.end(JSON.stringify({ error: 'Too many wait_for_event calls are open at once. Let one finish before starting another.' }));
        return;
      }
      bump(waits.byAccount, account, 1);
      bump(waits.byAddress, address, 1);
      res.on('close', () => {
        bump(waits.byAccount, account, -1);
        bump(waits.byAddress, address, -1);
      });
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const hasBody = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD';
    // The token never reaches the MCP layer: a path-authenticated request is rewritten to plain /mcp.
    let request: Request;
    try {
      request = new Request(`http://${req.headers.host}${auth.path}`, {
        method: req.method ?? 'GET',
        headers,
        ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
        signal: abort.signal,
      });
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed request.' }));
      return;
    }
    // Guards against DNS rebinding when listening on loopback.
    const rejected = loopback || publicMode ? hostHeaderValidationResponse(request, allowedHosts) : undefined;
    const response =
      rejected ??
      (await handler.fetch(request, {
        authInfo: { token: 'redacted', clientId: agent.name, scopes: [agent.role], extra: { agent, capped } },
      }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    // Copy the response to the socket by hand, because two things must hold that a plain pipe does not give:
    // when the client goes away the stream is cancelled, so a long-lived events/stream (its listeners,
    // heartbeat and held watch) is released; and a client that does not keep up cannot make the server
    // hold its events in memory without limit. The MCP layer queues whatever is produced, so the only
    // thing that bounds that queue is time: from the moment the socket first fills up, the client has
    // maxStallMs to take everything that is waiting. A client that stopped reading never does, and
    // neither does one that reads more slowly than events are produced.
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let behind: ReturnType<typeof setTimeout> | undefined;
    const caughtUp = () => {
      if (behind) clearTimeout(behind);
      behind = undefined;
    };
    res.on('close', () => {
      caughtUp();
      void reader.cancel().catch(() => {});
    });
    const room = () =>
      new Promise<void>((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.once('drain', done);
        res.once('close', done);
      });
    try {
      for (;;) {
        const next = reader.read();
        if (behind) {
          // Nothing waiting to be sent means the client has taken all there was.
          const waiting = await Promise.race([next.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
          if (!waiting) caughtUp();
        }
        const { done, value } = await next;
        if (done) break;
        if (res.write(value)) continue;
        behind ??= setTimeout(() => {
          log(`closing a response for agent "${agent.name}": the client is not keeping up`);
          res.destroy();
        }, maxStallMs);
        behind.unref?.();
        await room();
        if (res.destroyed) return;
      }
      res.end();
    } catch {
      // The stream was cancelled, or failed: either way there is nothing more to send.
      if (!res.destroyed) res.end();
    } finally {
      caughtUp();
    }
  };

  const server = createServer((req, res) => {
    respond(req, res).catch((e) => {
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    server,
    port,
    close: async () => {
      opts.webhooks?.stop();
      for (const c of opts.channels?.values() ?? []) c.stop();
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
