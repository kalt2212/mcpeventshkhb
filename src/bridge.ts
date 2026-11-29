import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ERR, EventsError, parseArgs } from './catalog.js';
import { CHANNEL_INSTRUCTIONS, type ChannelBridge, type Subscribe } from './channel.js';
import { WATCH_TOOL_DEFS } from './mcp/watchTools.js';
import type { EventData, EventName } from './types.js';

const Any = z.any();
/** The longest delay a timer accepts; streams are meant to stay open. */
const NO_TIMEOUT = 2 ** 31 - 1;
/** Errors that mean "this subscription is wrong", as opposed to "the server is away". */
const FATAL = new Set<number>([ERR.InvalidParams, ERR.NotFound, ERR.Forbidden, ERR.ResourceExhausted, ERR.Unsupported]);

/** How long a tool listing waits for the shared server before answering with the local tools alone. */
const LIST_DEADLINE_MS = 3000;
/** How often the shared server is asked to show that a quiet stream is still alive. */
const HEARTBEAT_MS = 15_000;
/** What an agent is told when something unexpected goes wrong. The detail goes to the server log, never to the agent. */
const INTERNAL_ERROR_TEXT = 'The home server hit an unexpected error handling that request. The details were written to the server log; try again, and ask the owner to check the log if it persists.';

export interface BridgeOptions {
  url: string;
  token: string;
  version: string;
  log?: (message: string) => void;
  /** Bounds for the wait before reopening a dropped stream. */
  reconnectMs?: [number, number];
  /** Heartbeat to ask of the shared server; a stream silent for two and a half of them is reopened. */
  heartbeatMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the shared server is, without the path: a `/mcp/<credential>` URL must never be echoed to the agent or the logs. */
export function redact(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'the configured URL';
  }
}

function unreachable(url: string): EventsError {
  return new EventsError(-32603, `The shared home server at ${redact(url)} is not reachable right now. It may be starting or stopped; try again shortly.`);
}

/**
 * A client of a shared homebridge-events server. It lets a stdio-only agent
 * (Claude Code) take part in the same home as every other agent: tools are
 * forwarded, and each watch is a standard MCP Events stream whose events are
 * turned into channel messages.
 */
export class RemoteHome {
  private client?: Client;
  private connecting?: Promise<Client>;
  /** Gives up the connection for tool calls while it is still being opened. */
  private abandonOpening?: () => void;
  private readonly log: (message: string) => void;
  private readonly reconnectMs: [number, number];
  private readonly heartbeatMs: number;
  instructions = '';

  constructor(private readonly opts: BridgeOptions) {
    this.log = opts.log ?? (() => {});
    this.reconnectMs = opts.reconnectMs ?? [1000, 3000];
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  }

  /** Opens a connection. `onStart` receives a way to give it up before the server has answered. */
  private async open(onStart?: (abandon: () => void) => void): Promise<Client> {
    const client = new Client({ name: 'homebridge-events-bridge', version: this.opts.version });
    const transport = new StreamableHTTPClientTransport(new URL(this.opts.url), {
      requestInit: { headers: { authorization: `Bearer ${this.opts.token}` } },
    });
    onStart?.(() => void transport.close().catch(() => {}));
    try {
      await client.connect(transport);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      // The SDK reports the HTTP status on the error; its message is the body, which need not mention it.
      const status = (e as { status?: unknown }).status;
      if (status === 401 || status === 403 || /401|unauthori[sz]ed|wrong bearer token/i.test(text)) {
        throw new EventsError(ERR.Forbidden, `The shared home server at ${redact(this.opts.url)} rejected this agent's token. Tell the user to check HOMEBRIDGE_EVENTS_TOKEN.`);
      }
      throw unreachable(this.opts.url);
    }
    return client;
  }

  /** The long-lived connection used for tool calls; reopened on demand after a failure. */
  private async main(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    let abandoned = false;
    let abandon: (() => void) | undefined;
    const opening: Promise<Client> = this.open((stop) => {
      abandon = stop;
    })
      .then((client) => {
        if (abandoned) {
          // close() was called while this was opening: nobody is waiting for it any more.
          void client.close().catch(() => {});
          throw unreachable(this.opts.url);
        }
        client.onclose = () => {
          if (this.client === client) this.client = undefined;
        };
        this.client = client;
        this.instructions = client.getInstructions() ?? '';
        return client;
      })
      .finally(() => {
        if (this.connecting === opening) {
          this.connecting = undefined;
          this.abandonOpening = undefined;
        }
      });
    this.connecting = opening;
    this.abandonOpening = () => {
      abandoned = true;
      abandon?.();
    };
    return opening;
  }

  private drop(): void {
    const client = this.client;
    this.client = undefined;
    void client?.close().catch(() => {});
  }

  async connect(): Promise<void> {
    await this.main();
  }

  /** Closes the connection used for tool calls, also one that is still being opened. It is reopened on demand. */
  close(): void {
    this.abandonOpening?.();
    this.abandonOpening = undefined;
    this.connecting = undefined;
    this.drop();
  }

  async listTools(): Promise<Array<Record<string, unknown>>> {
    try {
      const { tools } = await (await this.main()).listTools();
      return tools as unknown as Array<Record<string, unknown>>;
    } catch (e) {
      this.drop();
      throw e instanceof EventsError ? e : unreachable(this.opts.url);
    }
  }

  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    let client: Client;
    try {
      client = await this.main();
    } catch (e) {
      throw e instanceof EventsError ? e : unreachable(this.opts.url);
    }
    try {
      // wait_for_event can legitimately block for five minutes.
      return await client.callTool({ name, arguments: (args ?? {}) as Record<string, unknown> }, { timeout: 330_000, ...(signal ? { signal } : {}) });
    } catch (e) {
      if (signal?.aborted) throw e;
      const code = (e as { code?: unknown }).code;
      if (typeof code === 'number' && code <= -32000) throw e; // a protocol-level answer from the server
      this.drop();
      throw unreachable(this.opts.url);
    }
  }

  /** Each subscription is one standard `events/stream` against the shared server, reopened from its cursor if it drops. */
  readonly subscribe: Subscribe = (event, args, onEvent, onLost) =>
    new Promise((resolve, reject) => {
      try {
        parseArgs(event, args);
      } catch (e) {
        reject(e);
        return;
      }
      let stopped = false;
      let confirmed = false;
      let cursor: string | null = null;
      let current: Client | undefined;
      const stop = () => {
        stopped = true;
        void current?.close().catch(() => {});
      };

      const run = async () => {
        while (!stopped) {
          let failure: unknown;
          let watchdog: ReturnType<typeof setInterval> | undefined;
          try {
            const client = await this.open();
            current = client;
            if (stopped) {
              await client.close().catch(() => {});
              return;
            }
            // A stream that ends without an answer does not settle the request by itself, and a connection
            // can also die without a word. Either way this watch would wait for ever: so the request is
            // abandoned when the connection reports a problem, or when the server's heartbeat stops.
            const dead = new AbortController();
            let lastHeard = Date.now();
            let beatMs = HEARTBEAT_MS;
            const heard = () => {
              lastHeard = Date.now();
            };
            client.onclose = () => dead.abort();
            client.onerror = () => dead.abort();
            watchdog = setInterval(() => {
              if (Date.now() - lastHeard > beatMs * 2.5) dead.abort();
            }, Math.min(1000, HEARTBEAT_MS));
            watchdog.unref?.();
            client.setNotificationHandler('notifications/events/active', { params: Any }, (p: { cursor?: string | null; truncated?: boolean; heartbeatMs?: number }) => {
              heard();
              if (typeof p.heartbeatMs === 'number' && p.heartbeatMs > 0) beatMs = p.heartbeatMs;
              if (cursor === null || p.truncated) cursor = p.cursor ?? cursor;
              if (!confirmed) {
                confirmed = true;
                resolve(stop);
              }
            });
            client.setNotificationHandler('notifications/events/heartbeat', { params: Any }, (p: { cursor?: string | null }) => {
              heard();
              cursor = p.cursor ?? cursor;
            });
            client.setNotificationHandler('notifications/events/event', { params: Any }, (p: { eventId: string; name: EventName; data: EventData; cursor?: string | null }) => {
              heard();
              cursor = p.cursor ?? cursor;
              if (!stopped) onEvent({ eventId: p.eventId, name: p.name, data: p.data });
            });
            await client.request({ method: 'events/stream', params: { name: event, arguments: args ?? {}, cursor, heartbeatMs: this.heartbeatMs } }, Any, { timeout: NO_TIMEOUT, signal: dead.signal });
          } catch (e) {
            failure = e;
          } finally {
            if (watchdog) clearInterval(watchdog);
            const client = current;
            current = undefined;
            await client?.close().catch(() => {});
          }
          if (stopped) return;
          if (!confirmed) {
            const code = (failure as { code?: unknown } | undefined)?.code;
            const text = failure instanceof Error ? failure.message : 'the stream closed before it was confirmed';
            reject(failure instanceof EventsError ? failure : typeof code === 'number' && FATAL.has(code) ? new EventsError(code, text) : unreachable(this.opts.url));
            return;
          }
          // Only a rejection that will not change by itself (bad token, subscription no longer valid) ends the
          // watch. "Not reachable" is an error too, but it is exactly what a restart of the shared server looks
          // like, and the watch must still be there when it comes back.
          const code = (failure as { code?: unknown } | undefined)?.code;
          if (typeof code === 'number' && FATAL.has(code)) {
            stopped = true;
            const why = failure instanceof Error ? failure.message : 'the shared server rejected the subscription';
            this.log(`event stream for ${event} ended for good: ${why}`);
            onLost?.(why);
            return;
          }
          const [min, max] = this.reconnectMs;
          this.log(`event stream for ${event} dropped; reopening`);
          await sleep(min + Math.random() * (max - min));
        }
      };
      void run();
    });
}

/**
 * The MCP server the stdio client talks to in bridge mode: the shared server's
 * tools, forwarded under this agent's identity, plus the local watch tools.
 */
export function buildBridgeServer(remote: RemoteHome, channel: ChannelBridge, version: string, log: (message: string) => void = (m) => process.stderr.write(`[homebridge-events] ${m}\n`)): Server {
  const server = new Server(
    { name: 'homebridge-events', version },
    {
      capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
      instructions: [CHANNEL_INSTRUCTIONS, remote.instructions.split('\n').at(-1) ?? ''].filter(Boolean).join('\n'),
    },
  );
  const local = new Map(WATCH_TOOL_DEFS.map((d) => [d.name, d]));
  const text = (message: string, isError = false) => ({ content: [{ type: 'text' as const, text: message }], ...(isError ? { isError: true } : {}) });

  server.setRequestHandler('tools/list', async () => {
    const mine = WATCH_TOOL_DEFS.map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: z.toJSONSchema(d.schema) as { type: 'object' },
      annotations: { readOnlyHint: d.readOnly },
    }));
    let shared: Array<Record<string, unknown>> = [];
    try {
      // A shared server that accepts the connection and then says nothing must not keep the agent's host
      // from learning the tools that live here. If it answers later, the next listing has them all.
      shared = await Promise.race([remote.listTools(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no answer')), LIST_DEADLINE_MS).unref?.())]);
    } catch {
      // Still offer the local tools; calls will explain that the shared server is away.
    }
    return { tools: [...shared.filter((t) => !local.has(String(t.name))), ...mine] } as never;
  });

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params;
    try {
      const def = local.get(name);
      if (def) {
        const parsed = def.schema.safeParse(args ?? {});
        if (!parsed.success) return text(`Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ')}`, true) as never;
        return text(await def.run(channel, parsed.data as never)) as never;
      }
      return (await remote.callTool(name, args, ctx.mcpReq.signal)) as never;
    } catch (e) {
      // An EventsError is written for the agent. Anything else (a stack, a path, an SDK message) stays in the log.
      if (e instanceof EventsError) return text(e.message, true) as never;
      log(`tool ${name} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      return text(INTERNAL_ERROR_TEXT, true) as never;
    }
  });

  return server;
}
