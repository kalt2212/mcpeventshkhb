import { ProtocolError, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Agent } from '../agents.js';
import { ERR, eventTypes, EventsError, type Subscription } from '../catalog.js';
import type { Hub } from '../hub.js';
import { matches } from '../match.js';
import type { HomeEvent } from '../types.js';
import type { SubscribeParams, WebhookManager } from '../webhook.js';

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';
export const NEXT_POLL_MS = 2000;
const HELD_POLL_LEASE_MS = 5 * 60 * 1000;
/** Events waiting to be written to one stream. Beyond this the client is too slow: drop them and say so. */
const MAX_STREAM_QUEUE = 1000;

const subscriptionParams = {
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  cursor: z.string().nullish(),
  maxAgeMs: z.number().nonnegative().optional(),
};
const PollParams = z.looseObject({ ...subscriptionParams, maxEvents: z.number().int().positive().optional() });
const StreamParams = z.looseObject({ ...subscriptionParams, heartbeatMs: z.number().positive().optional() });
const AnyParams = z.looseObject({}).optional();

function toProtocolError(e: unknown): unknown {
  return e instanceof EventsError ? new ProtocolError(e.code, e.message, e.data) : e;
}

function occurrence(e: HomeEvent, cursor?: string) {
  return { eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: e.data, ...(cursor === undefined ? {} : { cursor }) };
}

export interface EventsOptions {
  /** Heartbeat used when the client does not suggest one. */
  heartbeatMs?: number;
  /** Bounds for a client-suggested heartbeat. */
  heartbeatBounds?: [number, number];
  /** Present when the server is reachable from the internet and offers webhook delivery. */
  webhooks?: WebhookManager;
  /** The authenticated caller; webhook subscriptions are scoped to it. */
  agent?: Agent;
}

/**
 * Serves the MCP Events extension (SEP-3415, beta): poll and push always, and
 * webhook delivery only when the owner has opened the server to the internet.
 */
export function attachEvents(mcp: McpServer, hub: Hub, opts: EventsOptions = {}): void {
  const server = mcp.server;
  const [minBeat, maxBeat] = opts.heartbeatBounds ?? [5000, 60_000];
  const defaultBeat = opts.heartbeatMs ?? 30_000;

  const subscribe = (params: { name: string; arguments?: Record<string, unknown> | null }): Subscription => {
    try {
      return hub.subscription(params.name, params.arguments ?? undefined);
    } catch (e) {
      throw toProtocolError(e);
    }
  };

  const { webhooks, agent } = opts;
  server.setRequestHandler('events/list', { params: AnyParams }, () => ({ resultType: 'complete', events: eventTypes(webhooks !== undefined) }));

  server.setRequestHandler('events/poll', { params: PollParams }, (params) => {
    const sub = subscribe(params);
    if (sub.name === 'state.held') {
      try {
        hub.held.touch(sub, HELD_POLL_LEASE_MS);
      } catch (e) {
        throw toProtocolError(e);
      }
    }
    const r = hub.log.read(params.cursor ?? null, {
      filter: (e) => matches(e, sub),
      ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
      ...(params.maxEvents === undefined ? {} : { maxEvents: params.maxEvents }),
    });
    return {
      resultType: 'complete',
      events: r.events.map((e) => occurrence(e)),
      cursor: r.cursor,
      truncated: r.truncated,
      hasMore: r.hasMore,
      nextPollMs: NEXT_POLL_MS,
    };
  });

  server.setRequestHandler('events/stream', { params: StreamParams }, async (params, ctx) => {
    const sub = subscribe(params);
    const { signal, notify, id } = ctx.mcpReq;
    const _meta = { [SUBSCRIPTION_ID_KEY]: id };
    let release: (() => void) | undefined;
    try {
      if (sub.name === 'state.held') release = hub.held.acquire(sub);
    } catch (e) {
      throw toProtocolError(e);
    }

    const heartbeatMs = Math.min(Math.max(params.heartbeatMs ?? defaultBeat, minBeat), maxBeat);
    const filter = (e: HomeEvent) => matches(e, sub);

    // Listen before reading the backlog, in the same tick, so nothing falls in between.
    const queue: HomeEvent[] = [];
    let draining = false;
    let closed = false;
    let overflowed = false;
    const send = (method: string, body: Record<string, unknown>) => notify({ method, params: { ...body, _meta } });
    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        while (queue.length && !closed) {
          const e = queue.shift()!;
          if (overflowed) {
            // Events were dropped: announce the gap before resuming, as the cursor lifecycle requires.
            overflowed = false;
            await send('notifications/events/active', { cursor: hub.log.cursorFor(e.seq - 1), truncated: true, heartbeatMs });
          }
          await send('notifications/events/event', occurrence(e, hub.log.cursorFor(e.seq)));
        }
      } catch {
        // The transport is gone; cancellation will clean up.
      } finally {
        draining = false;
      }
    };
    const off = hub.log.onAppend((e) => {
      if (!filter(e)) return;
      if (queue.length >= MAX_STREAM_QUEUE) {
        queue.length = 0;
        overflowed = true;
      }
      queue.push(e);
      void drain();
    });
    const backlog = hub.log.read(params.cursor ?? null, {
      filter,
      maxEvents: Number.POSITIVE_INFINITY,
      ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
    });
    const first = backlog.events[0];
    const startCursor = backlog.truncated || params.cursor == null ? (first ? hub.log.cursorFor(first.seq - 1) : backlog.cursor) : params.cursor;
    queue.unshift(...backlog.events);

    const beat = setInterval(() => {
      if (queue.length === 0 && !draining) void send('notifications/events/heartbeat', { cursor: hub.log.cursorNow() }).catch(() => {});
    }, heartbeatMs);
    beat.unref?.();

    try {
      await send('notifications/events/active', { cursor: startCursor, truncated: backlog.truncated, heartbeatMs });
      void drain();
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally {
      closed = true;
      clearInterval(beat);
      off();
      release?.();
    }
    return { resultType: 'complete', _meta };
  });

  const webhookUnsupported = (): never => {
    throw new ProtocolError(ERR.Unsupported, 'Webhook delivery is not enabled on this server (it is local-only unless started with --public-host). Use events/poll or events/stream.', {
      feature: 'deliveryMode',
      value: 'webhook',
    });
  };
  const withWebhooks = async <T>(run: (w: WebhookManager, a: Agent) => T | Promise<T>): Promise<T> => {
    if (!webhooks) return webhookUnsupported();
    if (!agent) throw new ProtocolError(ERR.Forbidden, 'Webhook subscriptions need an authenticated agent.');
    try {
      return await run(webhooks, agent);
    } catch (e) {
      throw toProtocolError(e);
    }
  };
  server.setRequestHandler('events/subscribe', { params: AnyParams }, (params) => withWebhooks((w, a) => w.subscribe(a, (params ?? {}) as unknown as SubscribeParams)));
  server.setRequestHandler('events/unsubscribe', { params: AnyParams }, (params) =>
    withWebhooks((w, a) => w.unsubscribe(a, (params ?? {}) as unknown as Parameters<WebhookManager['unsubscribe']>[1])),
  );

  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
}
