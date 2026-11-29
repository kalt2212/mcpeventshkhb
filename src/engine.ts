import { sanitizeText, sanitizeValue } from './sanitize.js';
import type { EventData, EventName, HomeEvent, NewEvent, RawChange, SensorKind, Value } from './types.js';

interface SensorRule {
  kind: SensorKind;
  active: (v: Value) => boolean;
  priority: boolean;
  on: string;
  off: string;
}

const truthy = (v: Value) => Number(v) >= 1;

/** Characteristics whose change means "a sensor went off" or "it went back to rest". */
export const SENSOR_RULES: Record<string, SensorRule> = {
  ContactSensorState: { kind: 'contact', active: truthy, priority: false, on: 'contact opened', off: 'contact closed' },
  MotionDetected: { kind: 'motion', active: truthy, priority: false, on: 'motion detected', off: 'motion stopped' },
  OccupancyDetected: { kind: 'occupancy', active: truthy, priority: false, on: 'occupancy detected', off: 'no longer occupied' },
  LeakDetected: { kind: 'leak', active: truthy, priority: true, on: 'leak detected', off: 'leak cleared' },
  SmokeDetected: { kind: 'smoke', active: truthy, priority: true, on: 'smoke detected', off: 'smoke cleared' },
  CarbonMonoxideDetected: { kind: 'co', active: truthy, priority: true, on: 'carbon monoxide detected', off: 'carbon monoxide cleared' },
};

const SECURITY_PHRASES: Record<string, Record<number, string>> = {
  LockCurrentState: { 0: 'unlocked', 1: 'locked', 2: 'lock jammed', 3: 'lock state unknown' },
  CurrentDoorState: { 0: 'garage door open', 1: 'garage door closed', 2: 'garage door opening', 3: 'garage door closing', 4: 'garage door stopped' },
  SecuritySystemCurrentState: { 0: 'alarm armed (home)', 1: 'alarm armed (away)', 2: 'alarm armed (night)', 3: 'alarm disarmed', 4: 'ALARM TRIGGERED' },
};

export const SECURITY_CHARACTERISTICS: ReadonlySet<string> = new Set(Object.keys(SECURITY_PHRASES));

/** What a value of a sensor or security characteristic means in words, if it is one we know. */
export function describeState(characteristic: string, value: unknown): string | undefined {
  const sensor = SENSOR_RULES[characteristic];
  if (sensor) return sensor.active(value as never) ? sensor.on : sensor.off;
  return typeof value === 'number' ? SECURITY_PHRASES[characteristic]?.[value] : undefined;
}

const PRIORITY_KINDS: ReadonlySet<SensorKind> = new Set(['leak', 'smoke', 'co']);

/** Events that must reach the agent immediately, whatever the wake limit says. */
export function isPriority(e: Pick<HomeEvent, 'name' | 'data'>): boolean {
  if (e.name === 'security.changed') return true;
  return e.name === 'sensor.triggered' && e.data.kind !== undefined && PRIORITY_KINDS.has(e.data.kind);
}

const NUMERIC_FORMATS = new Set(['float', 'int', 'uint8', 'uint16', 'uint32', 'uint64']);

function normalise(v: Value): Value {
  return typeof v === 'boolean' ? (v ? 1 : 0) : sanitizeValue(v);
}

export interface EngineOptions {
  numericSteps?: Record<string, number>;
  defaultStep?: number;
  debounceMs?: number;
}

/**
 * Turns raw characteristic changes into events worth an agent's attention.
 * Pure apart from its own memory of what it last emitted.
 */
export class EventEngine {
  private readonly steps: Record<string, number>;
  private readonly defaultStep: number;
  private readonly debounceMs: number;
  private lastEmitted = new Map<string, { value: Value; at: number }>();

  constructor(opts: EngineOptions = {}) {
    this.steps = opts.numericSteps ?? {};
    this.defaultStep = opts.defaultStep ?? 1;
    this.debounceMs = opts.debounceMs ?? 2000;
  }

  process(c: RawChange): NewEvent[] {
    const previous = normalise(c.previous);
    const value = normalise(c.value);
    if (previous === value) return [];

    const key = `${c.accessory.id}\u0000${c.characteristic}`;
    const last = this.lastEmitted.get(key);
    if (last && last.value === value && c.at - last.at < this.debounceMs) return [];

    const sensor = SENSOR_RULES[c.characteristic];
    const security = SECURITY_PHRASES[c.characteristic];
    const format = c.accessory.characteristics.find((x) => x.type === c.characteristic)?.format ?? '';
    let reportedPrevious = previous;

    if (!sensor && !security && NUMERIC_FORMATS.has(format) && typeof value === 'number') {
      // Measure drift against the last value we told anyone about, so a slow
      // drift eventually fires while sensor jitter never does.
      const baseline = typeof last?.value === 'number' ? last.value : typeof previous === 'number' ? previous : null;
      if (baseline === null) {
        this.lastEmitted.set(key, { value, at: c.at });
        return [];
      }
      if (!last) this.lastEmitted.set(key, { value: baseline, at: c.at - this.debounceMs });
      const step = this.steps[c.characteristic] ?? this.defaultStep;
      if (Math.abs(value - baseline) < step) return [];
      reportedPrevious = baseline;
    }

    this.lastEmitted.set(key, { value, at: c.at });

    const name = sanitizeText(c.accessory.name) || c.accessory.id;
    const base: Omit<EventData, 'summary'> = {
      accessoryId: c.accessory.id,
      accessoryName: name,
      serviceType: c.accessory.serviceType,
      ...(c.accessory.room ? { room: sanitizeText(c.accessory.room) } : {}),
      characteristic: c.characteristic,
      previous: reportedPrevious,
      value,
    };
    const timestamp = new Date(c.at).toISOString();
    const make = (eventName: EventName, phrase: string, extra: Partial<EventData> = {}): NewEvent => ({
      name: eventName,
      timestamp,
      data: { summary: `${name}: ${phrase}`, ...base, ...extra },
    });

    const generic = `${c.characteristic} ${String(reportedPrevious)} → ${String(value)}`;
    const out: NewEvent[] = [];
    if (sensor) {
      const active = sensor.active(value);
      out.push(make(active ? 'sensor.triggered' : 'sensor.cleared', active ? sensor.on : sensor.off, { kind: sensor.kind }));
    } else if (security) {
      out.push(make('security.changed', security[Number(value)] ?? generic));
    }
    out.push(make('accessory.changed', sensor || security ? out[0]!.data.summary.slice(name.length + 2) : generic));
    return out;
  }
}
