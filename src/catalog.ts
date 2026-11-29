import type { EventName, SensorKind, Value } from './types.js';

export const ERR = {
  InvalidParams: -32602,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
} as const;

/** An error with an MCP Events error code; also used for actionable tool errors. */
export class EventsError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EventsError';
  }
}

export interface Subscription {
  name: EventName;
  kinds?: SensorKind[];
  accessory?: string;
  room?: string;
  characteristic?: string;
  equals?: Value;
  forSeconds?: number;
  /** Also deliver ordinary changes that another agent caused. Off by default to avoid agents waking each other in loops. */
  includeAgentCaused?: boolean;
}

const SENSOR_KINDS: SensorKind[] = ['contact', 'motion', 'occupancy', 'leak', 'smoke', 'co'];

const accessoryArg = { type: 'string', description: 'Accessory name (case-insensitive, exact) or id from list_accessories.' };
const roomArg = { type: 'string', description: 'Room name as shown in the Homebridge UI layout.' };
const valueSchema = { type: ['string', 'number', 'boolean', 'null'] };
const agentCausedArg = {
  type: 'boolean',
  description:
    'Also deliver ordinary changes caused by an agent through set_accessory. Default false, so agents do not wake each other in loops. Security, leak, smoke and CO events are always delivered.',
};

const payloadSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One-line description of what happened.' },
    accessoryId: { type: 'string', description: 'Pass this to get_accessory or set_accessory.' },
    accessoryName: { type: 'string' },
    serviceType: { type: 'string' },
    room: { type: 'string' },
    characteristic: { type: 'string' },
    previous: valueSchema,
    value: valueSchema,
    kind: { type: 'string', enum: SENSOR_KINDS },
    heldSeconds: { type: 'number' },
    causedBy: { type: 'string', description: 'Agent whose set_accessory call caused this change. Absent for physical changes.' },
  },
  required: ['summary', 'accessoryId', 'accessoryName', 'serviceType', 'characteristic', 'value'],
};

const sensorInput = {
  type: 'object',
  properties: {
    kinds: { type: 'array', items: { type: 'string', enum: SENSOR_KINDS }, description: 'Only these sensor kinds. Omit for all.' },
    accessory: accessoryArg,
    room: roomArg,
    includeAgentCaused: agentCausedArg,
  },
  additionalProperties: false,
};

export interface EventType {
  name: EventName;
  description: string;
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
  delivery: Array<'poll' | 'push' | 'webhook'>;
}

export const EVENT_TYPES: EventType[] = [
  {
    name: 'sensor.triggered',
    description:
      'A sensor became active: a door or window opened (contact), motion or occupancy detected, or a leak, smoke or carbon monoxide alarm. Example arguments: {"kinds":["contact"],"accessory":"Front Door"}.',
    inputSchema: sensorInput,
    payloadSchema,
    delivery: ['poll', 'push'],
  },
  {
    name: 'sensor.cleared',
    description: 'A sensor returned to rest: contact closed, motion stopped, leak or smoke cleared. Same arguments as sensor.triggered.',
    inputSchema: sensorInput,
    payloadSchema,
    delivery: ['poll', 'push'],
  },
  {
    name: 'security.changed',
    description: 'A lock, garage door or alarm system changed state (locked, unlocked, opened, armed, triggered).',
    inputSchema: { type: 'object', properties: { accessory: accessoryArg, includeAgentCaused: agentCausedArg }, additionalProperties: false },
    payloadSchema,
    delivery: ['poll', 'push'],
  },
  {
    name: 'state.held',
    description:
      'A characteristic has stayed at one value for a continuous period, e.g. a door left open for 10 minutes: {"accessory":"Front Door","characteristic":"ContactSensorState","equals":1,"forSeconds":600}. Fires once per continuous period.',
    inputSchema: {
      type: 'object',
      properties: {
        accessory: accessoryArg,
        characteristic: { type: 'string', description: 'Characteristic type, e.g. ContactSensorState, On, LockCurrentState.' },
        equals: { ...valueSchema, description: 'Value to hold. Booleans and 0/1 are interchangeable.' },
        forSeconds: { type: 'integer', minimum: 1, maximum: 86400 },
      },
      required: ['accessory', 'characteristic', 'equals', 'forSeconds'],
      additionalProperties: false,
    },
    payloadSchema,
    delivery: ['poll', 'push'],
  },
  {
    name: 'accessory.changed',
    description:
      'Any characteristic change (lights, switches, thermostats, sensor readings). Numeric readings only fire after drifting a full step. Prefer the specific event types; use this with an accessory filter for everything else.',
    inputSchema: {
      type: 'object',
      properties: { accessory: accessoryArg, room: roomArg, characteristic: { type: 'string' }, includeAgentCaused: agentCausedArg },
      additionalProperties: false,
    },
    payloadSchema,
    delivery: ['poll', 'push'],
  },
];

/** The catalog as advertised to a client; webhook delivery is only offered when the server is set up for it. */
export function eventTypes(webhook: boolean): EventType[] {
  return webhook ? EVENT_TYPES.map((t) => ({ ...t, delivery: ['poll', 'push', 'webhook'] })) : EVENT_TYPES;
}

const ALLOWED: Record<EventName, string[]> = {
  'sensor.triggered': ['kinds', 'accessory', 'room', 'includeAgentCaused'],
  'sensor.cleared': ['kinds', 'accessory', 'room', 'includeAgentCaused'],
  'security.changed': ['accessory', 'includeAgentCaused'],
  'state.held': ['accessory', 'characteristic', 'equals', 'forSeconds'],
  'accessory.changed': ['accessory', 'room', 'characteristic', 'includeAgentCaused'],
};

function invalid(message: string): EventsError {
  return new EventsError(ERR.InvalidParams, message);
}

/** Validates subscription arguments against the event type. Throws EventsError. */
export function parseArgs(name: string, args: unknown): Subscription {
  if (!Object.hasOwn(ALLOWED, name)) {
    throw new EventsError(ERR.NotFound, `Unknown event type "${name}". Valid types: ${Object.keys(ALLOWED).join(', ')}.`, { kind: 'event' });
  }
  const eventName = name as EventName;
  const allowed = ALLOWED[eventName];
  const raw = args ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`Arguments for ${name} must be an object.`);
  const a = raw as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    if (!allowed.includes(key)) throw invalid(`Unknown argument "${key}" for ${name}. Valid arguments: ${allowed.join(', ')}.`);
  }
  const sub: Subscription = { name: eventName };
  for (const key of ['accessory', 'room', 'characteristic'] as const) {
    const v = a[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.trim() === '') throw invalid(`"${key}" must be a non-empty string.`);
    sub[key] = v.trim();
  }
  if (a.includeAgentCaused !== undefined) {
    if (typeof a.includeAgentCaused !== 'boolean') throw invalid('"includeAgentCaused" must be true or false.');
    if (a.includeAgentCaused) sub.includeAgentCaused = true;
  }
  if (a.kinds !== undefined) {
    const kinds = a.kinds;
    if (!Array.isArray(kinds) || kinds.length === 0 || kinds.some((k) => !SENSOR_KINDS.includes(k as SensorKind))) {
      throw invalid(`"kinds" must be a non-empty array of: ${SENSOR_KINDS.join(', ')}.`);
    }
    sub.kinds = kinds as SensorKind[];
  }
  if (eventName === 'state.held') {
    for (const key of allowed) {
      if (a[key] === undefined) throw invalid(`state.held requires "${key}". Required: ${allowed.join(', ')}.`);
    }
    const eq = a.equals;
    if (eq !== null && !['string', 'number', 'boolean'].includes(typeof eq)) throw invalid('"equals" must be a string, number, boolean or null.');
    const secs = a.forSeconds;
    if (typeof secs !== 'number' || !Number.isInteger(secs) || secs < 1 || secs > 86400) {
      throw invalid('"forSeconds" must be an integer between 1 and 86400.');
    }
    sub.equals = typeof eq === 'boolean' ? (eq ? 1 : 0) : (eq as Value);
    sub.forSeconds = secs;
  }
  return sub;
}
