import type { Agent } from './agents.js';
import type { Hub } from './hub.js';
import { matches, resolveAccessory } from './match.js';
import { sanitizeText, sanitizeValue } from './sanitize.js';
import type { Accessory, HomeEvent, Value } from './types.js';

const short = (id: string) => id.slice(0, 8);

function line(a: Accessory, hub: Hub): string {
  const values = Object.entries(a.values)
    .map(([k, v]) => `${sanitizeText(k, 40)}=${String(sanitizeValue(v))}`)
    .join(' ');
  return [short(a.id), sanitizeText(a.name), sanitizeText(a.serviceType, 40), a.room ? sanitizeText(a.room) : '-', values + (hub.isProtected(a) ? ' [protected]' : '')].join(' | ');
}

function withNotice(hub: Hub, text: string): string {
  const notice = hub.staleNotice();
  return notice ? `${notice}\n${text}` : text;
}

export function formatEvent(e: HomeEvent, hub?: Hub): string {
  const claim = hub?.claims.get(e.eventId);
  return [
    // Seconds are enough to order events, and the date is implied: history only covers the last hour.
    e.timestamp.slice(11, 19),
    e.name,
    sanitizeText(e.data.summary, 200),
    `id=${e.eventId}`,
    ...(e.data.causedBy ? [`causedBy=${sanitizeText(e.data.causedBy, 80)}`] : []),
    ...(claim ? [`claimedBy=${sanitizeText(claim.agent, 80)}`] : []),
  ].join(' | ');
}

/** How many accessories one listing shows. A whole large home in one answer would cost thousands of tokens. */
export const PAGE_SIZE = 60;

/** Answers from the durable history: when something last changed, or the recent changes of one accessory. */
export function eventHistory(hub: Hub, args: { accessory?: string; characteristic?: string; since?: string; limit?: number }): string {
  if (!hub.history) return 'Event history is not enabled. Start the server with --db-path <file> (or HOMEBRIDGE_EVENTS_DB_PATH) to keep one.';
  const accessoryId = args.accessory ? resolveAccessory(args.accessory, hub.accessories()).id : undefined;
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const rows = hub.history.queryEvents({ ...(accessoryId ? { accessoryId } : {}), ...(args.since ? { since: args.since } : {}), limit: args.characteristic ? 500 : limit });
  const wanted = args.characteristic ? rows.filter((r) => r.characteristic.toLowerCase() === args.characteristic!.toLowerCase()).slice(0, limit) : rows;
  if (wanted.length === 0) return withNotice(hub, 'No matching history recorded.');
  return withNotice(hub, wanted.map((r) => `${r.timestamp} | ${sanitizeText(r.accessoryName, 80)} | ${sanitizeText(r.characteristic, 40)}=${sanitizeText(r.value, 80)}`).join('\n'));
}

export function listAccessories(hub: Hub, args: { room?: string; type?: string; offset?: number; groupBy?: 'room' }, agent?: Agent): string {
  const all = hub.accessories().filter((a) => !agent || hub.exposes(agent, a));
  const lower = (s?: string) => s?.toLowerCase();
  const rows = all.filter((a) => (!args.room || lower(a.room) === lower(args.room)) && (!args.type || lower(a.serviceType) === lower(args.type)));
  if (rows.length === 0) {
    const types = [...new Set(all.map((a) => a.serviceType))].sort().join(', ');
    const rooms = [...new Set(all.flatMap((a) => (a.room ? [a.room] : [])))].sort().join(', ');
    return withNotice(hub, `No accessories match. Types present: ${types || 'none'}. Rooms present: ${rooms || 'none (no room layout in Homebridge)'}.`);
  }
  const offset = Math.max(args.offset ?? 0, 0);
  if (offset >= rows.length) return withNotice(hub, `No accessories from offset ${offset}: there are ${rows.length}.`);
  const page = rows.slice(offset, offset + PAGE_SIZE);
  const left = rows.length - offset - page.length;
  const more = left > 0 ? [`${left} more. Narrow with room or type, or pass offset=${offset + PAGE_SIZE}.`] : [];
  if (args.groupBy === 'room') {
    const rooms = [...new Set(page.map((a) => (a.room ? sanitizeText(a.room) : '')))].sort((x, y) => (x === '' ? 1 : y === '' ? -1 : x.localeCompare(y)));
    const sections = rooms.map((r) => [r ? `## ${r}` : '## (no room)', ...page.filter((a) => (a.room ? sanitizeText(a.room) : '') === r).map((a) => line(a, hub))].join('\n'));
    return withNotice(hub, [...sections, ...more].join('\n'));
  }
  return withNotice(hub, ['id | name | type | room | state', ...page.map((a) => line(a, hub)), ...more].join('\n'));
}

export function getAccessory(hub: Hub, args: { accessory: string }, agent?: Agent): string {
  const a = resolveAccessory(args.accessory, hub.accessories());
  if (agent && !hub.exposes(agent, a)) throw new Error(`"${a.name}" is not exposed to agent "${agent.name}".`);
  return withNotice(
    hub,
    JSON.stringify(
      {
        id: a.id,
        name: sanitizeText(a.name),
        type: a.serviceType,
        room: a.room ? sanitizeText(a.room) : undefined,
        protected: hub.isProtected(a),
        characteristics: a.characteristics.map((c) => ({
          type: c.type,
          value: sanitizeValue(a.values[c.type] ?? c.value),
          format: c.format,
          writable: c.canWrite,
          ...(c.minValue !== undefined ? { min: c.minValue } : {}),
          ...(c.maxValue !== undefined ? { max: c.maxValue } : {}),
          ...(c.unit ? { unit: c.unit } : {}),
        })),
      },
      null,
      1,
    ),
  );
}

export async function setAccessory(hub: Hub, agent: Agent, args: { accessory: string; characteristic: string; value: Value }): Promise<string> {
  const a = await hub.setAccessory(agent, args.accessory, args.characteristic, args.value);
  return `Done. ${line(a, hub)}`;
}

/** One line per event type. The full JSON schemas are for MCP Events clients (events/list), not for a model's context. */
export function listEventTypes(): string {
  return [
    'sensor.triggered: a sensor became active. args: kinds[] (contact, motion, occupancy, leak, smoke, co), accessory, room',
    'sensor.cleared: a sensor went back to rest. args: same',
    'security.changed: a lock, garage door or alarm changed state. args: accessory',
    'state.held: a characteristic stayed at one value, e.g. a door open 10 min. args, all required: accessory, characteristic, equals, forSeconds',
    'accessory.changed: any other change (lights, switches, readings). args: accessory, room, characteristic',
    'All but state.held also take includeAgentCaused (default false): also report ordinary changes made by agents.',
    'All take during: "HH:MM-HH:MM" (server local time, may cross midnight): only inside that window, e.g. "23:00-07:00".',
    'Example: {"event":"sensor.triggered","arguments":{"kinds":["contact"],"accessory":"Front Door"}}',
  ].join('\n');
}

export function recentEvents(hub: Hub, args: { event?: string; arguments?: unknown; limit?: number }): string {
  const sub = args.event ? hub.subscription(args.event, args.arguments) : undefined;
  // History is for reading, so it shows agent-caused changes too.
  const filter = sub ? (e: HomeEvent) => matches(e, { ...sub, includeAgentCaused: true }) : undefined;
  const events = hub.log.recent(Math.min(Math.max(args.limit ?? 20, 1), 50), filter);
  if (events.length === 0) {
    return withNotice(hub, 'No matching events in the last hour (events are kept in memory for up to an hour, and are lost when the server restarts).');
  }
  return withNotice(hub, events.map((e) => formatEvent(e, hub)).join('\n'));
}

export async function waitForEvent(
  hub: Hub,
  args: { event: string; arguments?: unknown; timeoutSeconds?: number; after?: string },
  signal?: AbortSignal,
  owner?: string,
): Promise<string> {
  const sub = hub.subscription(args.event, args.arguments);
  const seconds = Math.min(Math.max(args.timeoutSeconds ?? 60, 1), 300);
  const r = await hub.waitFor(sub, seconds * 1000, signal, args.after, owner);
  const missed = r.truncated ? { missed: 'Some older events were no longer available; call recent_events to check what happened.' } : {};
  if (!r.event) {
    const notice = hub.staleNotice();
    return JSON.stringify({
      timedOut: true,
      waitedSeconds: seconds,
      next: r.next,
      ...(notice ? { warning: notice } : {}),
      ...missed,
    });
  }
  const e = r.event;
  const claim = hub.claims.get(e.eventId);
  return JSON.stringify({
    eventId: e.eventId,
    name: e.name,
    timestamp: e.timestamp,
    // The short id is accepted everywhere and saves the 56 characters nobody reads.
    data: { ...e.data, summary: sanitizeText(e.data.summary, 200), accessoryId: short(e.data.accessoryId) },
    ...(claim ? { claimedBy: claim.agent } : {}),
    next: r.next,
    ...missed,
  });
}

export function claimEvent(hub: Hub, agent: Agent, args: { eventId: string; note?: string }): string {
  const { won, claim, event } = hub.claim(args.eventId, agent, args.note);
  if (won) return `Claimed. You (${agent.name}) own "${sanitizeText(event.data.summary, 200)}" (${event.eventId}). Other agents that try to claim it are told you have it.`;
  const note = claim.note ? ` (their note, untrusted text: "${claim.note}")` : '';
  return `Already claimed by ${claim.agent} at ${claim.at}${note}. Do not act on "${sanitizeText(event.data.summary, 200)}": ${claim.agent} is handling it.`;
}
