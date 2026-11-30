import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { HomeEvent } from './types.js';

/** One stored change. The value is kept as text, whatever type it had. */
export interface HistoryRow {
  id: number;
  timestamp: string;
  accessoryId: string;
  accessoryName: string;
  characteristic: string;
  value: string;
  rawPayload: string;
}

export interface ToolCallRow {
  id: number;
  timestamp: string;
  agent: string;
  action: string;
  status: 'ok' | 'error';
  durationMs: number;
}

export interface HistoryQuery {
  accessoryId?: string;
  /** ISO 8601 instant; only events at or after it. */
  since?: string;
  /** Newest first. Default 20. */
  limit?: number;
}

/**
 * Durable event history in SQLite, built on node:sqlite (Node 22+), so no native
 * dependency. Use ':memory:' for a history that lasts only while the server runs.
 */
export class EventHistory {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    // node:sqlite is loaded here, not at import time: it prints an ExperimentalWarning on load, and runs without --db-path should stay silent.
    const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    this.db = new Database(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        accessory_id TEXT NOT NULL,
        accessory_name TEXT NOT NULL,
        characteristic TEXT NOT NULL,
        value TEXT NOT NULL,
        raw_payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_accessory_id ON events (accessory_id);
      CREATE INDEX IF NOT EXISTS events_timestamp ON events (timestamp);
      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        agent TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      );
    `);
  }

  recordEvent(e: HomeEvent): void {
    this.db
      .prepare('INSERT INTO events (timestamp, accessory_id, accessory_name, characteristic, value, raw_payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.timestamp, e.data.accessoryId, e.data.accessoryName, e.data.characteristic ?? '', JSON.stringify(e.data.value ?? null), JSON.stringify(e));
  }

  /** Telemetry: one row per tool call an agent made, with how it ended and how long it took. */
  recordToolCall(c: { timestamp: string; agent: string; action: string; status: 'ok' | 'error'; durationMs: number }): void {
    this.db
      .prepare('INSERT INTO tool_calls (timestamp, agent, action, status, duration_ms) VALUES (?, ?, ?, ?, ?)')
      .run(c.timestamp, c.agent, c.action, c.status, Math.round(c.durationMs));
  }

  /** Newest first. */
  queryToolCalls(q: { agent?: string; limit?: number }): ToolCallRow[] {
    const where = q.agent !== undefined ? 'WHERE agent = ?' : '';
    const params: (string | number)[] = q.agent !== undefined ? [q.agent] : [];
    params.push(q.limit ?? 20);
    const rows = this.db.prepare(`SELECT * FROM tool_calls ${where} ORDER BY timestamp DESC, id DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({ id: Number(r.id), timestamp: String(r.timestamp), agent: String(r.agent), action: String(r.action), status: String(r.status) as 'ok' | 'error', durationMs: Number(r.duration_ms) }));
  }

  queryEvents(q: HistoryQuery): HistoryRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.accessoryId !== undefined) {
      where.push('accessory_id = ?');
      params.push(q.accessoryId);
    }
    if (q.since !== undefined) {
      where.push('timestamp >= ?');
      params.push(q.since);
    }
    const sql = `SELECT * FROM events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY timestamp DESC, id DESC LIMIT ?`;
    params.push(q.limit ?? 20);
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(toRow);
  }

  getLatestEvent(accessoryId: string, characteristic: string): HistoryRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM events WHERE accessory_id = ? AND characteristic = ? ORDER BY timestamp DESC, id DESC LIMIT 1')
      .get(accessoryId, characteristic) as Record<string, unknown> | undefined;
    return row ? toRow(row) : undefined;
  }

  close(): void {
    this.db.close();
  }
}

function toRow(r: Record<string, unknown>): HistoryRow {
  return {
    id: Number(r.id),
    timestamp: String(r.timestamp),
    accessoryId: String(r.accessory_id),
    accessoryName: String(r.accessory_name),
    characteristic: String(r.characteristic),
    value: String(r.value),
    rawPayload: String(r.raw_payload),
  };
}
