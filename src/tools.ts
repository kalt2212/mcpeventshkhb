import { EVENT_TYPES, parseArgs } from './catalog.js';
import type { Hub } from './hub.js';
import { matches, resolveAccessory } from './match.js';
import type { Accessory, HomeEvent, Value } from './types.js';

const short = (id: string) => id.slice(0, 8);

function line(a: Accessory, hub: Hub): string {
  const values = Object.entries(a.values)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' ');
  return [short(a.id), a.name, a.serviceType, a.room ?? '-', values + (hub.isProtected(a) ? ' [protected]' : '')].join(' | ');
}

export function formatEvent(e: HomeEvent): string {
  return `${e.timestamp} | ${e.name} | ${e.data.summary} | accessoryId=${short(e.data.accessoryId)} | eventId=${e.eventId}`;
}

export function listAccessories(hub: Hub, args: { room?: string; type?: string }): string {
  const all = hub.accessories();
  const lower = (s?: string) => s?.toLowerCase();
  const rows = all.filter((a) => (!args.room || lower(a.room) === lower(args.room)) && (!args.type || lower(a.serviceType) === lower(args.type)));
  if (rows.length === 0) {
    const types = [...new Set(all.map((a) => a.serviceType))].sort().join(', ');
    const rooms = [...new Set(all.flatMap((a) => (a.room ? [a.room] : [])))].sort().join(', ');
    return `No accessories match. Types present: ${types || 'none'}. Rooms present: ${rooms || 'none (no room layout in Homebridge)'}.`;
  }
  return ['id | name | type | room | state', ...rows.map((a) => line(a, hub))].join('\n');
}

export function getAccessory(hub: Hub, args: { accessory: string }): string {
  const a = resolveAccessory(args.accessory, hub.accessories());
  return JSON.stringify(
    {
      id: a.id,
      name: a.name,
      type: a.serviceType,
      room: a.room,
      protected: hub.isProtected(a),
      characteristics: a.characteristics.map((c) => ({
        type: c.type,
        value: a.values[c.type] ?? c.value,
        format: c.format,
        writable: c.canWrite,
        ...(c.minValue !== undefined ? { min: c.minValue } : {}),
        ...(c.maxValue !== undefined ? { max: c.maxValue } : {}),
        ...(c.unit ? { unit: c.unit } : {}),
      })),
    },
    null,
    1,
  );
}

export async function setAccessory(hub: Hub, args: { accessory: string; characteristic: string; value: Value }): Promise<string> {
  const a = await hub.setAccessory(args.accessory, args.characteristic, args.value);
  return `Done. ${line(a, hub)}`;
}

export function listEventTypes(): string {
  return EVENT_TYPES.map((t) => `${t.name}: ${t.description}\n  arguments: ${JSON.stringify((t.inputSchema as { properties: object }).properties)}`).join('\n');
}

export function recentEvents(hub: Hub, args: { event?: string; arguments?: unknown; limit?: number }): string {
  const sub = args.event ? parseArgs(args.event, args.arguments) : undefined;
  const events = hub.log.recent(Math.min(Math.max(args.limit ?? 20, 1), 50), sub ? (e) => matches(e, sub) : undefined);
  if (events.length === 0) return 'No matching events in the last hour (events are kept in memory for up to an hour, and are lost when the server restarts).';
  return events.map(formatEvent).join('\n');
}

export async function waitForEvent(hub: Hub, args: { event: string; arguments?: unknown; timeoutSeconds?: number }, signal?: AbortSignal): Promise<string> {
  const sub = parseArgs(args.event, args.arguments);
  const seconds = Math.min(Math.max(args.timeoutSeconds ?? 60, 1), 300);
  const e = await hub.waitFor(sub, seconds * 1000, signal);
  if (!e) return JSON.stringify({ timedOut: true, waitedSeconds: seconds, hint: 'Nothing matched. Call wait_for_event again to keep waiting.' });
  return JSON.stringify({ eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: e.data });
}
