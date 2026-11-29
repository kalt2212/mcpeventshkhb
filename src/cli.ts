#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import type { McpServer, Server } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { buildBridgeServer, redact, RemoteHome } from './bridge.js';
import { ChannelBridge, hubSubscribe, type Subscribe, type WatchInput } from './channel.js';
import { ConfigError, loadConfig, USAGE, type Config } from './config.js';
import { EventEngine } from './engine.js';
import { startHttpServer } from './http.js';
import { Hub } from './hub.js';
import { buildServer } from './mcp/server.js';
import { HomebridgeSource } from './source/homebridge.js';
import { createWakeSender } from './wake.js';
import { createSafePost, WebhookManager } from './webhook.js';

const log = (message: string) => process.stderr.write(`[homebridge-events] ${message}\n`);

function version(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

/** Sends a channel message to whichever stdio connection is live. */
function channelSender(servers: Set<McpServer | Server>) {
  return (content: string, meta: Record<string, string>) => {
    for (const s of servers) {
      const low = 'server' in s ? s.server : s;
      if ('isConnected' in s && !s.isConnected()) {
        servers.delete(s);
        continue;
      }
      low.notification({ method: 'notifications/claude/channel', params: { content, meta } }).catch(() => {});
    }
  };
}

/**
 * Serves one stdio connection that can carry Claude Code channel messages.
 *
 * Claude Code only delivers channel messages on a connection opened the
 * 2025 way (`initialize`); on the 2026-07-28 revision it reports "this
 * connection's protocol version has no channel delivery path" and drops them.
 * `serveStdio` would accept the newer opening, so a channel connection is wired
 * by hand instead, which only speaks the 2025 era. The `events/*` methods are
 * plain request handlers and keep working on it.
 */
async function serveChannelStdio(server: McpServer | Server, onClose: () => void): Promise<void> {
  const transport = new StdioServerTransport();
  transport.onclose = onClose;
  await server.connect(transport);
}

/** Adds the watches from the config file, retrying the ones that cannot be validated yet. */
function configWatches(channel: ChannelBridge, watches: WatchInput[], onRetry: (retry: () => void) => void): void {
  let pending = [...watches];
  let running = false;
  const attempt = async () => {
    if (running) return;
    running = true;
    const failed: WatchInput[] = [];
    for (const w of pending) {
      try {
        await channel.add(w, 'config');
      } catch (e) {
        log(`watch not active yet (${w.event}): ${e instanceof Error ? e.message : String(e)}`);
        failed.push(w);
      }
    }
    pending = failed;
    running = false;
  };
  void attempt();
  onRetry(() => {
    if (pending.length) void attempt();
  });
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

  if (config.bridge) {
    await runBridge(config);
    return;
  }

  const source = new HomebridgeSource({ url: config.url, username: config.username, password: config.password, log });
  const hub = new Hub({
    source,
    engine: new EventEngine({ numericSteps: config.numericSteps }),
    protectedAccessories: config.protectedAccessories,
    logger: log,
  });

  // Give Homebridge a moment so the first tool call sees accessories, but never hold up the MCP handshake for long.
  await Promise.race([hub.start(), new Promise((r) => setTimeout(r, 3000))]);

  let warnedProtected = false;
  const checkProtected = () => {
    if (warnedProtected || !source.connected) return;
    warnedProtected = true;
    for (const ref of hub.unmatchedProtected()) {
      log(`WARNING: "protected" lists "${ref}", but no accessory has that name or id. If it is a typo, that device is NOT protected.`);
    }
  };
  checkProtected();
  source.on('status', checkProtected);

  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (config.http) {
    const { host, agents, urlTokens, publicHosts, wake } = config.http;
    const channels = new Map<string, ChannelBridge>();
    for (const [name, w] of wake) {
      const channel = new ChannelBridge({ subscribe: hubSubscribe(hub, name), send: createWakeSender(w.target, { log }) });
      channels.set(name, channel);
      configWatches(channel, w.watches, (retry) => source.on('status', (s) => s.connected && retry()));
    }
    const webhooks = publicHosts.length ? new WebhookManager(hub, { post: createSafePost(), log }) : undefined;
    const { port } = await startHttpServer(hub, { host, port: config.http.port, agents, version: version(), log, publicHosts, urlTokens, channels, ...(webhooks ? { webhooks } : {}) });
    for (const [name, w] of wake) log(`agent "${name}" is woken through ${w.target.type} at ${new URL(w.target.url).origin}`);
    log(`serving MCP over HTTP at http://${host}:${port}/mcp to ${agents.size} agent(s): ${[...agents.values()].map((a) => `${a.name} (${a.role})`).join(', ')}`);
    if (publicHosts.length) {
      log(`PUBLIC MODE: accepting requests for ${publicHosts.join(', ')}. Webhook delivery is enabled; ${urlTokens.size} agent(s) can connect by URL credential (/mcp/<credential>).`);
      log('Anyone who learns an agent URL can act as that agent from the internet. Serve it only through an HTTPS tunnel and treat the URLs as passwords.');
      const controllers = [...agents.values()].filter((a) => a.cloudControl && a.role !== 'read').map((a) => `${a.name} (${a.role})`);
      log(controllers.length ? `Agents that may CHANGE things from the internet: ${controllers.join(', ')}.` : 'Everything arriving from the internet is read-only.');
    }
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      log(`WARNING: listening on ${host} over plain HTTP. Tokens travel unencrypted; only do this on a network you trust, or put TLS in front.`);
    }
    return;
  }

  const servers = new Set<McpServer | Server>();
  const channel = config.channel ? new ChannelBridge({ subscribe: hubSubscribe(hub, config.agent.name), send: channelSender(servers) }) : undefined;
  if (channel) configWatches(channel, config.watches, (retry) => source.on('status', (s) => s.connected && retry()));
  if (channel) {
    const mcp = buildServer(hub, { version: version(), agent: config.agent, channel });
    servers.add(mcp);
    await serveChannelStdio(mcp, shutdown);
  } else {
    serveStdio(() => buildServer(hub, { version: version(), agent: config.agent }), { onerror: (e) => log(e.message) });
  }
  process.stdin.on('close', shutdown);
  log(`serving MCP over stdio as agent "${config.agent.name}" (${config.agent.role})`);
}

/** Bridge mode: a stdio server for one agent that is itself a client of the shared server. */
async function runBridge(config: Config): Promise<void> {
  const { url, token } = config.bridge!;
  const remote = new RemoteHome({ url, token, version: version(), log });
  try {
    await remote.connect();
  } catch (e) {
    log(`${e instanceof Error ? e.message : String(e)} Will keep trying when tools are used.`);
  }

  const servers = new Set<McpServer | Server>();
  const subscribe: Subscribe = remote.subscribe;
  const channel = new ChannelBridge({ subscribe, send: channelSender(servers) });
  const retryTimer = setInterval(() => retryWatches?.(), 15_000);
  retryTimer.unref();
  let retryWatches: (() => void) | undefined;
  configWatches(channel, config.watches, (retry) => {
    retryWatches = retry;
  });

  const shutdown = () => {
    channel.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const server = buildBridgeServer(remote, channel, version());
  servers.add(server);
  await serveChannelStdio(server, shutdown);
  process.stdin.on('close', shutdown);
  log(`bridging stdio to the shared server at ${redact(url)}`);
}

main().catch((e) => {
  log(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
