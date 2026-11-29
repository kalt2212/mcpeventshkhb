import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames } from '@modelcontextprotocol/server';
import type { Agent } from './agents.js';
import type { Hub } from './hub.js';
import { buildServer } from './mcp/server.js';

export interface HttpOptions {
  host: string;
  port: number;
  /** Bearer token → the agent it identifies. */
  agents: Map<string, Agent>;
  version: string;
  log?: (message: string) => void;
}

const MAX_BODY_BYTES = 1024 * 1024;

/** Finds the agent for a bearer token without leaking, through timing, how close a wrong token was. */
function authenticate(header: string | undefined, agents: Map<string, Agent>): Agent | undefined {
  const given = Buffer.from(header ?? '');
  let found: Agent | undefined;
  for (const [token, agent] of agents) {
    const expected = Buffer.from(`Bearer ${token}`);
    if (given.length === expected.length && timingSafeEqual(given, expected)) found = agent;
  }
  return found;
}

/**
 * Serves MCP over HTTP to any number of agents at once. Every request is
 * authenticated and handled as the agent its token names; all agents share
 * the same hub, so they see the same events, claims and authorship.
 */
export async function startHttpServer(hub: Hub, opts: HttpOptions): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(opts.host);
  const handler = createMcpHandler((ctx) => {
    const agent = (ctx.authInfo?.extra as { agent?: Agent } | undefined)?.agent;
    if (!agent) throw new Error('request reached the MCP handler without an authenticated agent');
    return buildServer(hub, { version: opts.version, agent });
  });

  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const agent = authenticate(req.headers.authorization, opts.agents);
    if (!agent) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Missing or wrong bearer token.' }));
      return;
    }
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
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const hasBody = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(`http://${req.headers.host ?? `${opts.host}:${opts.port}`}${req.url ?? '/'}`, {
      method: req.method ?? 'GET',
      headers,
      ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
      signal: abort.signal,
    });
    // Guards against DNS rebinding when listening on loopback.
    const rejected = loopback ? hostHeaderValidationResponse(request, localhostAllowedHostnames()) : undefined;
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
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
