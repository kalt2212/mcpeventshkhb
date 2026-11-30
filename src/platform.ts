import type { API, Logging, PlatformConfig, PlatformName, PluginIdentifier } from 'homebridge';
import { EventEngine } from './engine.js';
import { EventHistory } from './history.js';
import { Hub } from './hub.js';
import { HomebridgeSource } from './source/homebridge.js';

/** npm package name. */
export const PLUGIN_NAME: PluginIdentifier = 'homebridge-events-mcp';
/** Must match "pluginAlias" in config.schema.json. */
export const PLATFORM_ALIAS: PlatformName = 'HomebridgeEventsMCP';

/** The settings a platform block in config.json can hold, validated. */
export interface PlatformSettings {
  url: string;
  username: string;
  password: string;
  debounceMs?: number;
  dbPath?: string;
  statePath?: string;
  protectedAccessories: string[];
  numericSteps: Record<string, number>;
  logLevel: 'error' | 'warn' | 'info' | 'debug';
}

/** Anything with start and stop. The real runner wraps the Hub; tests pass a double. */
export interface Runner {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface PlatformOptions {
  /** Builds the runner from validated settings. Tests inject a double; production uses defaultRunner. */
  createRunner?: (settings: PlatformSettings, log: (message: string) => void) => Runner;
}

const KNOWN_KEYS = new Set(['platform', 'name', 'url', 'username', 'password', 'debounceMs', 'dbPath', 'statePath', 'protected', 'numericSteps', 'logLevel']);
const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const;

/** Thrown for a platform block that cannot be used. The message is written to the Homebridge log. */
export class PlatformConfigError extends Error {}

function fail(message: string): never {
  throw new PlatformConfigError(message);
}

/**
 * Validates the platform block from config.json. Returns settings or throws
 * PlatformConfigError. Does not read process.env: Homebridge supplies the block.
 */
export function validatePlatformConfig(raw: unknown): PlatformSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('The HomebridgeEventsMCP platform block is missing. Add one to the "platforms" list in config.json.');
  }
  const block = raw as Record<string, unknown>;
  const unknown = Object.keys(block).find((k) => !KNOWN_KEYS.has(k));
  if (unknown !== undefined) fail(`HomebridgeEventsMCP: unknown setting "${unknown}".`);

  const text = (key: string, required: boolean): string => {
    const v = block[key];
    if (v === undefined || v === '') {
      if (required) fail(`HomebridgeEventsMCP: "${key}" is required.`);
      return '';
    }
    if (typeof v !== 'string') fail(`HomebridgeEventsMCP: "${key}" must be text.`);
    return v.trim();
  };

  const url = text('url', true);
  if (!/^https?:\/\//.test(url)) fail('HomebridgeEventsMCP: "url" must start with http:// or https://.');
  const username = text('username', true);
  const password = text('password', true);

  let debounceMs: number | undefined;
  if (block.debounceMs !== undefined) {
    const n = block.debounceMs;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) fail('HomebridgeEventsMCP: "debounceMs" must be a number of milliseconds, 0 or more.');
    debounceMs = n;
  }

  let protectedAccessories: string[] = [];
  if (block.protected !== undefined) {
    if (!Array.isArray(block.protected) || block.protected.some((p) => typeof p !== 'string')) {
      fail('HomebridgeEventsMCP: "protected" must be a list of accessory names or ids.');
    }
    protectedAccessories = block.protected as string[];
  }

  let numericSteps: Record<string, number> = {};
  if (block.numericSteps !== undefined) {
    const s = block.numericSteps;
    if (!s || typeof s !== 'object' || Array.isArray(s) || Object.values(s).some((n) => typeof n !== 'number' || !(n > 0))) {
      fail('HomebridgeEventsMCP: "numericSteps" must map characteristic names to positive numbers.');
    }
    numericSteps = s as Record<string, number>;
  }

  const logLevel = (block.logLevel ?? 'info') as string;
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) fail('HomebridgeEventsMCP: "logLevel" must be one of error, warn, info, debug.');

  const dbPath = text('dbPath', false) || undefined;
  const statePath = text('statePath', false) || undefined;

  return {
    url,
    username,
    password,
    ...(debounceMs !== undefined ? { debounceMs } : {}),
    ...(dbPath ? { dbPath } : {}),
    ...(statePath ? { statePath } : {}),
    protectedAccessories,
    numericSteps,
    logLevel: logLevel as PlatformSettings['logLevel'],
  };
}

/** Builds the real runner: the same Hub wiring the CLI uses, without its stdio or HTTP servers. */
export function defaultRunner(settings: PlatformSettings, log: (message: string) => void): Runner {
  const source = new HomebridgeSource({ url: settings.url, username: settings.username, password: settings.password, log });
  const history = settings.dbPath ? new EventHistory(settings.dbPath) : undefined;
  const hub = new Hub({
    source,
    engine: new EventEngine({ numericSteps: settings.numericSteps, ...(settings.debounceMs !== undefined ? { debounceMs: settings.debounceMs } : {}) }),
    protectedAccessories: settings.protectedAccessories,
    logger: log,
    ...(history ? { history } : {}),
  });
  return {
    async start() {
      await hub.start();
    },
    async stop() {
      await hub.stop();
      history?.close();
    },
  };
}

/**
 * The Homebridge platform. Homebridge calls the constructor with the logger,
 * the platform block, and the API. Startup and shutdown are tied to the
 * API's lifecycle events, so nothing runs before Homebridge is up.
 */
export class HomebridgeEventsPlatform {
  private runner?: Runner;
  private running = false;

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    api: API,
    private readonly options: PlatformOptions = {},
  ) {
    api.on('didFinishLaunching', () => void this.launch());
    api.on('shutdown', () => void this.halt());
  }

  private say = (message: string) => this.log.info(message);

  private async launch(): Promise<void> {
    let settings: PlatformSettings;
    try {
      settings = validatePlatformConfig(this.config);
    } catch (e) {
      this.log.error(e instanceof Error ? e.message : String(e));
      return;
    }
    try {
      this.runner = (this.options.createRunner ?? defaultRunner)(settings, this.say);
      await this.runner.start();
      this.running = true;
      this.log.info('homebridge-events-mcp is running.');
    } catch (e) {
      this.log.error(`Failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async halt(): Promise<void> {
    if (!this.running || !this.runner) return;
    this.running = false;
    try {
      await this.runner.stop();
    } catch (e) {
      this.log.error(`Error while stopping: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Homebridge entry point: registers the platform under its plugin name and alias. */
export function register(api: API): void {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_ALIAS, HomebridgeEventsPlatform);
}
