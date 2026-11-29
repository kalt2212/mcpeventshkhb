import type { Agent } from './agents.js';
import { EVENT_TYPES } from './catalog.js';
import type { Hub } from './hub.js';
import { matches, resolveAccessory } from './match.js';
import { sanitizeValue } from './sanitize.js';
import type { Accessory, HomeEvent, Value } from './types.js';

const short = (id: string) => id.slice(0, 8);

function line(a: Accessory, hub: Hub): string {
  const values = Object.entries(a.values)
    .map(([k, v]) => `${k}=${String(sanitizeValue(v))}`)
    .join(' ');
  return [short(a.id), a.name, a.serviceType, a.room ?? '-', values + (hub.isProtected(a) ? ' [protected]' : '')].join(' | ');
}

function withNotice(hub: Hub, text: string): string {
  const notice = hub.staleNotice();
  return notice ? `${notice}\n${text}` : text;
}

export function formatEvent(e: HomeEvent, hub?: Hub): string {
  const claim = hub?.claims.get(e.eventId);
  return [
    e.timestamp,
    e.name,
    e.data.summary,
    `accessoryId=${short(e.data.accessoryId)}`,
    `eventId=${e.eventId}`,
    ...(e.data.causedBy ? [`causedBy=${e.data.causedBy}`] : []),
    ...(claim ? [`claimedBy=${claim.agent}`] : []),
  ].join(' | ');
}

export function listAccessories(hub: Hub, args: { room?: string; type?: string }): string {
  const all = hub.accessories();
  const lower = (s?: string) => s?.toLowerCase();
  const rows = all.filter((a) => (!args.room || lower(a.room) === lower(args.room)) && (!args.type || lower(a.serviceType) === lower(args.type)));
  if (rows.length === 0) {
    const types = [...new Set(all.map((a) => a.serviceType))].sort().join(', ');
    const rooms = [...new Set(all.flatMap((a) => (a.room ? [a.room] : [])))].sort().join(', ');
    return withNotice(hub, `No accessories match. Types present: ${types || 'none'}. Rooms present: ${rooms || 'none (no room layout in Homebridge)'}.`);
  }
  return withNotice(hub, ['id | name | type | room | state', ...rows.map((a) => line(a, hub))].join('\n'));
}

export function getAccessory(hub: Hub, args: { accessory: string }): string {
  const a = resolveAccessory(args.accessory, hub.accessories());
  return withNotice(
    hub,
    JSON.stringify(
      {
        id: a.id,
        name: a.name,
        type: a.serviceType,
        room: a.room,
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

export function listEventTypes(): string {
  return EVENT_TYPES.map((t) => `${t.name}: ${t.description}\n  arguments: ${JSON.stringify((t.inputSchema as { properties: object }).properties)}`).join('\n');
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
): Promise<string> {
  const sub = hub.subscription(args.event, args.arguments);
  const seconds = Math.min(Math.max(args.timeoutSeconds ?? 60, 1), 300);
  const r = await hub.waitFor(sub, seconds * 1000, signal, args.after);
  const missed = r.truncated ? { missed: 'Some older events were no longer available; call recent_events to check what happened.' } : {};
  if (!r.event) {
    const notice = hub.staleNotice();
    return JSON.stringify({
      timedOut: true,
      waitedSeconds: seconds,
      next: r.next,
      hint: 'Nothing matched. Call wait_for_event again with "after" set to this "next" value to keep waiting without missing anything.',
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
    data: e.data,
    ...(claim ? { claimedBy: claim.agent } : {}),
    next: r.next,
    ...missed,
  });
}

export function claimEvent(hub: Hub, agent: Agent, args: { eventId: string; note?: string }): string {
  const { won, claim, event } = hub.claim(args.eventId, agent, args.note);
  if (won) return `Claimed. You (${agent.name}) own "${event.data.summary}" (${event.eventId}). Other agents that try to claim it are told you have it.`;
  const note = claim.note ? ` (their note, untrusted text: "${claim.note}")` : '';
  return `Already claimed by ${claim.agent} at ${claim.at}${note}. Do not act on "${event.data.summary}": ${claim.agent} is handling it.`;
}
