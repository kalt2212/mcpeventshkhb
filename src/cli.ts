#!/usr/bin/env node
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames, type McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ChannelBridge, type WatchInput } from './channel.js';
import { ConfigError, loadConfig, USAGE, type Config } from './config.js';
import { EventEngine } from './engine.js';
import { Hub } from './hub.js';
import { buildServer } from './mcp/server.js';
import { HomebridgeSource } from './source/homebridge.js';

const log = (message: string) => process.stderr.write(`[homebridge-events] ${message}\n`);

function version(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }
  let config: Config;
  try {
    config = loadConfig(argv, process.env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 2;
    return;
  }

  const source = new HomebridgeSource({ url: config.url, username: config.username, password: config.password, log });
  const hub = new Hub({
    source,
    engine: new EventEngine({ numericSteps: config.numericSteps }),
    protectedAccessories: config.protectedAccessories,
    allowSecurityControl: config.allowSecurityControl,
    logger: log,
  });

  // Give Homebridge a moment so the first tool call sees accessories, but never hold up the MCP handshake for long.
  await Promise.race([hub.start(), new Promise((r) => setTimeout(r, 3000))]);

  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (config.http) serveHttp(hub, config.http);
  else serveOverStdio(hub, source, config.watches, shutdown);
}

function serveOverStdio(hub: Hub, source: HomebridgeSource, watches: WatchInput[], shutdown: () => void): void {
  const servers = new Set<McpServer>();
  const channel = new ChannelBridge({
    hub,
    send: (content, meta) => {
      for (const mcp of servers) {
        if (!mcp.isConnected()) {
          servers.delete(mcp);
          continue;
        }
        mcp.server.notification({ method: 'notifications/claude/channel', params: { content, meta } }).catch(() => {});
      }
    },
  });

  // Watches from the config file need the accessories to exist, so retry them once Homebridge answers.
  let pending = [...watches];
  const addPending = () => {
    pending = pending.filter((w) => {
      try {
        channel.add(w, 'config');
        return false;
      } catch (e) {
        log(`watch not active yet (${w.event}): ${e instanceof Error ? e.message : String(e)}`);
        return true;
      }
    });
  };
  addPending();
  source.on('status', (s) => {
    if (s.connected && pending.length) addPending();
  });

  serveStdio(
    () => {
      const mcp = buildServer(hub, { version: version(), channel });
      servers.add(mcp);
      return mcp;
    },
    { onerror: (e) => log(e.message) },
  );
  process.stdin.on('close', shutdown);
  log('serving MCP over stdio');
}

function serveHttp(hub: Hub, http: NonNullable<Config['http']>): void {
  const handler = createMcpHandler(() => buildServer(hub, { version: version() }));
  const expected = Buffer.from(`Bearer ${http.token}`);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(http.host);

  const server = createServer((req, res) => {
    respond(req, res).catch((e) => {
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Missing or wrong bearer token.' }));
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://${req.headers.host ?? `${http.host}:${http.port}`}${req.url ?? '/'}`, {
      method: req.method ?? 'GET',
      headers,
      ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
      signal: abort.signal,
    });
    // Guards against DNS rebinding when listening on loopback.
    const rejected = loopback ? hostHeaderValidationResponse(request, localhostAllowedHostnames()) : undefined;
    const response = rejected ?? (await handler.fetch(request));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(res);
  };

  server.listen(http.port, http.host, () => log(`serving MCP over HTTP at http://${http.host}:${http.port}/mcp`));
}

main().catch((e) => {
  log(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
