export type Value = string | number | boolean | null;

export interface Characteristic {
  type: string;
  value: Value;
  format: string;
  canWrite: boolean;
  minValue?: number;
  maxValue?: number;
  /** Smallest allowed change, counted from minValue (HAP minStep). */
  step?: number;
  /** Exact allowed values when the characteristic has an enumerated set (HAP valid-values). */
  validValues?: number[];
  unit?: string;
}

/** One HomeKit service as Homebridge exposes it (a lamp, a sensor, a lock). */
export interface Accessory {
  id: string;
  name: string;
  serviceType: string;
  room?: string;
  values: Record<string, Value>;
  characteristics: Characteristic[];
}

export interface RawChange {
  accessory: Accessory;
  characteristic: string;
  previous: Value;
  value: Value;
  /** Epoch milliseconds. */
  at: number;
}

export type EventName =
  | 'sensor.triggered'
  | 'sensor.cleared'
  | 'security.changed'
  | 'state.held'
  | 'accessory.changed';

export type SensorKind = 'contact' | 'motion' | 'occupancy' | 'leak' | 'smoke' | 'co';

export interface EventData {
  summary: string;
  accessoryId: string;
  accessoryName: string;
  serviceType: string;
  room?: string;
  characteristic: string;
  previous?: Value;
  value: Value;
  kind?: SensorKind;
  heldSeconds?: number;
  /** Name of the agent whose set_accessory call caused this change, when known. */
  causedBy?: string;
  /** Set on a threshold-crossing event: the bound that was crossed. */
  threshold?: { above?: number; below?: number };
}

export interface HomeEvent {
  seq: number;
  eventId: string;
  name: EventName;
  timestamp: string;
  data: EventData;
}

export type NewEvent = Omit<HomeEvent, 'seq' | 'eventId'>;

export interface SourceStatus {
  connected: boolean;
  error?: string;
}

export interface AccessorySource {
  start(): Promise<void>;
  stop(): Promise<void>;
  list(): Accessory[];
  set(id: string, characteristic: string, value: Value): Promise<Accessory>;
  on(ev: 'change', cb: (c: RawChange) => void): void;
  on(ev: 'status', cb: (s: SourceStatus) => void): void;
  readonly connected: boolean;
}
