import { EventEmitter } from 'node:events';
import type { Accessory, AccessorySource, RawChange, SourceStatus, Value } from '../../src/types.js';

/** In-memory stand-in for Homebridge. */
export class FakeSource implements AccessorySource {
  private emitter = new EventEmitter();
  private accessories = new Map<string, Accessory>();
  connected = true;
  now: () => number = Date.now;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  on(ev: 'change', cb: (c: RawChange) => void): void;
  on(ev: 'status', cb: (s: SourceStatus) => void): void;
  on(ev: string, cb: (arg: never) => void): void {
    this.emitter.on(ev, cb as (...args: unknown[]) => void);
  }

  list(): Accessory[] {
    return [...this.accessories.values()];
  }

  add(a: Accessory): Accessory {
    this.accessories.set(a.id, a);
    return a;
  }

  /** Simulates the physical device changing. */
  change(id: string, characteristic: string, value: Value): void {
    const a = this.accessories.get(id);
    if (!a) throw new Error(`no fake accessory ${id}`);
    const previous = a.values[characteristic] ?? null;
    a.values[characteristic] = value;
    this.emitter.emit('change', { accessory: a, characteristic, previous, value, at: this.now() } satisfies RawChange);
  }

  async set(id: string, characteristic: string, value: Value): Promise<Accessory> {
    if (!this.connected) throw new Error('Homebridge is unreachable at http://fake.');
    this.change(id, characteristic, value);
    return this.accessories.get(id)!;
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.emitter.emit('status', { connected });
  }
}

export function fakeAccessory(name: string, serviceType: string, characteristic: string, value: Value, opts: { format?: string; canWrite?: boolean; room?: string; min?: number; max?: number } = {}): Accessory {
  return {
    id: `${name.toLowerCase().replace(/\W/g, '')}-0123456789abcdef`,
    name,
    serviceType,
    ...(opts.room ? { room: opts.room } : {}),
    values: { [characteristic]: value },
    characteristics: [
      {
        type: characteristic,
        value,
        format: opts.format ?? 'uint8',
        canWrite: opts.canWrite ?? false,
        ...(opts.min !== undefined ? { minValue: opts.min } : {}),
        ...(opts.max !== undefined ? { maxValue: opts.max } : {}),
      },
    ],
  };
}
