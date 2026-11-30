import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SavedWatches, StoredWatch, WatchStore } from './channel.js';

interface Contents {
  version: 1;
  agents: Record<string, SavedWatches>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Keeps only what is really a saved watch; anything else in the file is ignored. */
function readWatch(raw: unknown): StoredWatch | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, event, arguments: args, note, once, expiresAt, lastSide } = raw;
  if (typeof id !== 'string' || !/^w[1-9]\d{0,8}$/.test(id) || typeof event !== 'string') return undefined;
  if (args !== undefined && !isRecord(args)) return undefined;
  if (note !== undefined && typeof note !== 'string') return undefined;
  if (once !== undefined && typeof once !== 'boolean') return undefined;
  if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) return undefined;
  const sides = ['above', 'below', 'inside', 'outside'];
  const side = typeof lastSide === 'string' && sides.includes(lastSide) ? (lastSide as StoredWatch['lastSide']) : undefined;
  return {
    ...(side !== undefined ? { lastSide: side } : {}),
    id,
    event,
    ...(args !== undefined ? { arguments: args } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(once ? { once: true } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * The small file that lets watches created by agents survive a restart of this
 * process. One file per server; each agent has its own section. It holds no
 * secrets, but it does hold what agents wrote in their notes, so only the owner
 * can read it.
 */
export class StateFile {
  private readonly agents = new Map<string, SavedWatches>();
  private warned = false;

  constructor(
    private readonly file: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.read();
  }

  /** The store for one agent's watches. */
  for(agent: string): WatchStore {
    return {
      load: () => structuredClone(this.agents.get(agent) ?? { nextId: 1, watches: [] }),
      save: (state) => {
        this.agents.set(agent, structuredClone(state));
        this.write();
      },
    };
  }

  private read(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`state file ${this.file} could not be read (${(e as Error).message}); starting without saved watches.`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
      if (!isRecord(parsed) || !isRecord(parsed.agents)) throw new Error('not a state file');
    } catch (e) {
      // Set it aside, so that the next save does not destroy whatever it was.
      let kept = '';
      try {
        renameSync(this.file, `${this.file}.corrupt`);
        kept = ` It is kept as ${this.file}.corrupt.`;
      } catch {
        // Nothing more to do; the next save replaces it.
      }
      this.log(`state file ${this.file} could not be read (${(e as Error).message}); starting without saved watches.${kept}`);
      return;
    }
    let dropped = 0;
    for (const [agent, raw] of Object.entries(parsed.agents as Record<string, unknown>)) {
      if (!isRecord(raw)) continue;
      const list = Array.isArray(raw.watches) ? raw.watches : [];
      const watches = list.map(readWatch).filter((w): w is StoredWatch => w !== undefined);
      dropped += list.length - watches.length;
      const highest = Math.max(0, ...watches.map((w) => Number(w.id.slice(1))));
      const nextId = typeof raw.nextId === 'number' && Number.isInteger(raw.nextId) && raw.nextId > highest ? raw.nextId : highest + 1;
      this.agents.set(agent, { nextId, watches });
    }
    if (dropped) this.log(`state file ${this.file}: ignored ${dropped} saved watch${dropped === 1 ? '' : 'es'} that could not be understood.`);
  }

  private write(): void {
    const contents: Contents = { version: 1, agents: Object.fromEntries(this.agents) };
    // The temp name is unpredictable, so another local user cannot pre-create or symlink it.
    const tmp = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      // Written whole and then renamed, so a crash never leaves half a file. The mode is set explicitly,
      // because the umask can only narrow the mode given at creation, and an existing file keeps its mode.
      writeFileSync(tmp, `${JSON.stringify(contents, null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
      this.warned = false;
    } catch (e) {
      // The watches keep working in memory; they just will not survive a restart.
      if (!this.warned) this.log(`state file ${this.file} could not be saved (${(e as Error).message}); watches will not survive a restart until this is fixed.`);
      this.warned = true;
    }
  }
}
