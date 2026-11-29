import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames } from '@modelcontextprotocol/server';
import type { Agent } from './agents.js';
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
}

const MAX_BODY_BYTES = 1024 * 1024;

/** Finds the agent for a credential without leaking, through timing, how close a wrong one was. */
function match(given: string, agents: Map<string, Agent>, prefix: string): Agent | undefined {
  const got = Buffer.from(given);
  let found: Agent | undefined;
  for (const [token, agent] of agents) {
    const expected = Buffer.from(`${prefix}${token}`);
    if (got.length === expected.length && timingSafeEqual(got, expected)) found = agent;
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

/**
 * Serves MCP over HTTP to any number of agents at once. Every request is
 * authenticated and handled as the agent its token names; all agents share
 * the same hub, so they see the same events, claims and authorship.
 */
export async function startHttpServer(hub: Hub, opts: HttpOptions): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(opts.host);
  const publicHosts = opts.publicHosts ?? [];
  const publicMode = publicHosts.length > 0;
  const allowedHosts = [...localhostAllowedHostnames(), ...publicHosts];
  const handler = createMcpHandler((ctx) => {
    const agent = (ctx.authInfo?.extra as { agent?: Agent } | undefined)?.agent;
    if (!agent) throw new Error('request reached the MCP handler without an authenticated agent');
    const channel = opts.channels?.get(agent.name);
    return buildServer(hub, { version: opts.version, agent, ...(opts.webhooks ? { webhooks: opts.webhooks } : {}), ...(channel ? { channel, wakeStyle: 'message' as const } : {}) });
  });

  /**
   * Requests in flight, by agent and JSON-RPC id. A client that cancels a
   * long-lived request without closing its connection sends
   * `notifications/cancelled` in a separate HTTP request; this is how that
   * finds the request it means.
   */
  const inflight = new Map<string, Set<AbortController>>();

  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const auth = authenticate(req, opts, publicMode);
    if (!auth) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Missing or wrong bearer token.' }));
      return;
    }
    // Anything that comes in from the internet is read-only unless the owner said otherwise for that agent:
    // by URL credential, or under one of the public hostnames whatever the credential.
    const hostname = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const fromInternet = auth.viaUrl || publicHosts.includes(hostname);
    const agent: Agent = fromInternet && !auth.agent.cloudControl ? { ...auth.agent, role: 'read' } : auth.agent;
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
    let message: { id?: unknown; method?: unknown; params?: { requestId?: unknown } } = {};
    try {
      const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) message = parsed;
    } catch {
      // Not JSON: the MCP layer answers that.
    }
    const key = (id: unknown) => `${agent.name}\u0000${JSON.stringify(id)}`;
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

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const hasBody = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD';
    // The token never reaches the MCP layer: a path-authenticated request is rewritten to plain /mcp.
    let request: Request;
    try {
      request = new Request(`http://${req.headers.host ?? `${opts.host}:${opts.port}`}${auth.path}`, {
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
        authInfo: { token: 'redacted', clientId: agent.name, scopes: [agent.role], extra: { agent } },
      }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    const out = Readable.fromWeb(response.body as ReadableStream);
    // When the client goes away, cancel the response stream so a long-lived
    // events/stream (and its listeners, heartbeat and held watch) is released.
    res.on('close', () => out.destroy());
    out.on('error', () => {});
    out.pipe(res);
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
