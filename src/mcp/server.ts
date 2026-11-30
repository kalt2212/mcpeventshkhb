import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { accountOf, type Agent } from '../agents.js';
import { HOME_RULES, watchInstructions, type ChannelBridge } from '../channel.js';
import type { Hub } from '../hub.js';
import { claimEvent, eventHistory, getAccessory, listAccessories, listEventTypes, recentEvents, setAccessory, waitForEvent } from '../tools.js';
import type { WebhookManager } from '../webhook.js';
import { attachEvents } from './events.js';
import { eventArgs, WATCH_TOOL_DEFS } from './watchTools.js';

export const SERVER_NAME = 'homebridge-events';

// Every session pays for these texts and for the tool list below whether or not it ever touches the
// home, so they are kept terse on purpose. test/tokenBudget.test.ts enforces the budget.
const BASE_INSTRUCTIONS = [
  'A home, through Homebridge: read it, control it, and react to what happens in it. Start with list_accessories; list_event_types names the events.',
  'To react, call wait_for_event: it blocks, at no token cost, until something matches. Pass its "next" as "after" on the following call so nothing in between is missed. Clients with MCP Events can use events/poll or events/stream instead.',
  HOME_RULES,
].join('\n');

export const SHARED_TOOLS = ['list_accessories', 'get_accessory', 'set_accessory', 'list_event_types', 'recent_events', 'wait_for_event', 'claim_event'];

export interface BuildOptions {
  version: string;
  /** Who is on the other end of this connection. */
  agent: Agent;
  /** Webhook delivery, when the server is open to the internet. */
  webhooks?: WebhookManager;
  /** Present when this agent can be woken: the server then offers the watch tools. */
  channel?: ChannelBridge;
  /**
   * How a wake-up reaches the agent. 'channel' is a Claude Code channel on this
   * same stdio connection; 'message' is a message its host delivers on its own
   * (OpenClaw, Hermes or any webhook target).
   */
  wakeStyle?: 'channel' | 'message';
}

/** Builds one MCP server instance over the shared hub. Cheap: the SDK calls this per connection or per request. */
export function buildServer(hub: Hub, opts: BuildOptions): McpServer {
  const { channel, agent } = opts;
  const style = opts.wakeStyle ?? 'channel';
  const identity = `You are agent "${agent.name}" with role "${agent.role}".`;
  const mcp = new McpServer(
    { name: SERVER_NAME, version: opts.version },
    {
      instructions: `${channel ? watchInstructions(style, channel.persistent) : BASE_INSTRUCTIONS}\n${identity}`,
      ...(channel && style === 'channel' ? { capabilities: { experimental: { 'claude/channel': {} } } } : {}),
    },
  );

  const tool = <Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    run: (args: z.infer<z.ZodObject<Shape>>, signal: AbortSignal) => string | Promise<string>,
    readOnly = true,
  ) => {
    mcp.registerTool(name, { description, inputSchema: z.object(shape), annotations: { readOnlyHint: readOnly } }, async (args, ctx) => {
      const started = Date.now();
      const record = (status: 'ok' | 'error') => hub.history?.recordToolCall({ timestamp: new Date(started).toISOString(), agent: agent.name, action: name, status, durationMs: Date.now() - started });
      try {
        const text = await run(args as z.infer<z.ZodObject<Shape>>, ctx.mcpReq.signal);
        record('ok');
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        record('error');
        return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
      }
    });
  };

  tool(
    'list_accessories',
    'Accessories and their current state, one line each. Use the id or the exact name in other tools.',
    {
      room: z.string().optional(),
      type: z.string().optional().describe('Service type, e.g. Lightbulb, ContactSensor.'),
      offset: z.number().int().min(0).optional().describe('Skip this many, for homes with more than 60.'),
    },
    (args) => listAccessories(hub, args, agent),
  );
  tool('get_accessory', 'Every characteristic of one accessory: value, writable, range.', { accessory: z.string().describe('Id or exact name.') }, (args) => getAccessory(hub, args, agent));
  tool(
    'set_accessory',
    'Change one characteristic, e.g. {"accessory":"Desk Lamp","characteristic":"On","value":true}. Locks, garage doors, alarms and protected devices need the security role.',
    {
      accessory: z.string().describe('Id or exact name.'),
      characteristic: z.string().describe('As shown by get_accessory, e.g. On, Brightness.'),
      value: z.union([z.string(), z.number(), z.boolean()]),
    },
    (args) => setAccessory(hub, agent, args),
    false,
  );
  tool('list_event_types', 'The home events you can wait for or watch, with their filters.', {}, () => listEventTypes());
  tool(
    'recent_events',
    'Home events from the last hour, newest last.',
    { event: eventArgs.event.optional(), arguments: eventArgs.arguments, limit: z.number().int().min(1).max(50).optional().describe('Default 20.') },
    (args) => recentEvents(hub, args),
  );
  tool(
    'wait_for_event',
    'Block until a matching home event happens and return it, or {"timedOut":true}. Costs no tokens while waiting.',
    {
      ...eventArgs,
      timeoutSeconds: z.number().int().min(1).max(300).optional().describe('Default 60.'),
      after: z.string().optional().describe('"next" from your previous result, so nothing in between is missed.'),
    },
    (args, signal) => waitForEvent(hub, args, signal, accountOf(agent)),
  );
  tool(
    'claim_event',
    'Claim an event before acting on it. The first agent to claim owns it; if another agent has it, do not act.',
    { eventId: z.string(), note: z.string().optional().describe('What you will do, shown to other agents.') },
    (args) => claimEvent(hub, agent, args),
    false,
  );

  if (hub.history) {
    tool(
      'get_event_history',
      'Past home events from the durable history, newest first: when a door opened, when a light last changed. Filter by accessory name or id, characteristic, and since (ISO time).',
      {
        accessory: z.string().optional().describe('Id or exact name.'),
        characteristic: z.string().optional().describe('e.g. ContactSensorState, On.'),
        since: z.string().optional().describe('ISO 8601 time, e.g. 2026-11-30T00:00:00Z.'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
      },
      (args) => eventHistory(hub, args),
    );
  }
  if (channel) {
    for (const def of WATCH_TOOL_DEFS) {
      mcp.registerTool(def.name, { description: def.description, inputSchema: def.schema, annotations: { readOnlyHint: def.readOnly } }, async (args) => {
        try {
          return { content: [{ type: 'text' as const, text: await def.run(channel, args as never) }] };
        } catch (e) {
          return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
        }
      });
    }
  }

  attachEvents(mcp, hub, { agent, ...(opts.webhooks ? { webhooks: opts.webhooks } : {}) });
  return mcp;
}
