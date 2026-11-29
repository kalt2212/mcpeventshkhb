import { readFileSync } from 'node:fs';
import { parseArgs as parseEventArgs } from './catalog.js';
import type { WatchInput } from './channel.js';

export interface Config {
  url: string;
  username: string;
  password: string;
  http?: { host: string; port: number; token: string };
  allowSecurityControl: boolean;
  protectedAccessories: string[];
  numericSteps: Record<string, number>;
  watches: WatchInput[];
}

export const USAGE = `homebridge-events-mcp — wakes AI agents when something happens at home (via Homebridge)

Required environment:
  HOMEBRIDGE_URL        e.g. http://192.168.1.10:8581 (the Homebridge web UI)
  HOMEBRIDGE_USERNAME   a Homebridge UI user
  HOMEBRIDGE_PASSWORD   its password

Options:
  --config <file>            JSON file with "watches", "protected" and "numericSteps"
  --allow-security-control   let agents operate locks, garage doors and alarms
  --http                     serve MCP over HTTP instead of stdio (needs HOMEBRIDGE_EVENTS_TOKEN)
  --host <addr>              HTTP bind address (default 127.0.0.1)
  --port <n>                 HTTP port (default 8765)
  --help
`;

export class ConfigError extends Error {}

function fail(message: string): never {
  throw new ConfigError(message);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads settings from flags, environment and the optional config file. Throws ConfigError with a message meant for the terminal. */
export function loadConfig(argv: string[], env: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): Config {
  let configPath: string | undefined;
  let http = false;
  let host = '127.0.0.1';
  let port = 8765;
  let allowSecurityControl = false;

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => argv[++i] ?? fail(`${flag} needs a value.`);
    if (flag === '--config') configPath = value();
    else if (flag === '--http') http = true;
    else if (flag === '--host') host = value();
    else if (flag === '--port') {
      port = Number(value());
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be a number between 1 and 65535.');
    } else if (flag === '--allow-security-control') allowSecurityControl = true;
    else fail(`Unknown option ${flag}.\n\n${USAGE}`);
  }

  const need = (name: string): string => env[name]?.trim() || fail(`${name} is not set.\n\n${USAGE}`);
  const url = need('HOMEBRIDGE_URL');
  if (!/^https?:\/\//.test(url)) fail('HOMEBRIDGE_URL must start with http:// or https://.');
  const username = need('HOMEBRIDGE_USERNAME');
  const password = env.HOMEBRIDGE_PASSWORD || fail(`HOMEBRIDGE_PASSWORD is not set.\n\n${USAGE}`);

  const config: Config = { url, username, password, allowSecurityControl, protectedAccessories: [], numericSteps: {}, watches: [] };

  if (http) {
    const token = env.HOMEBRIDGE_EVENTS_TOKEN?.trim();
    if (!token || token.length < 16) {
      fail('--http needs HOMEBRIDGE_EVENTS_TOKEN set to a secret of at least 16 characters (for example: openssl rand -base64 24).');
    }
    config.http = { host, port, token };
  }

  if (configPath) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFile(configPath));
    } catch (e) {
      fail(`Could not read config file ${configPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!isRecord(parsed)) fail(`Config file ${configPath} must contain a JSON object.`);
    const { protected: prot, numericSteps, watches, ...rest } = parsed;
    const unknown = Object.keys(rest);
    if (unknown.length) fail(`Config file ${configPath}: unknown key "${unknown[0]}". Valid keys: watches, protected, numericSteps.`);
    if (prot !== undefined) {
      if (!Array.isArray(prot) || prot.some((p) => typeof p !== 'string')) fail(`Config file ${configPath}: "protected" must be a list of accessory names or ids.`);
      config.protectedAccessories = prot as string[];
    }
    if (numericSteps !== undefined) {
      if (!isRecord(numericSteps) || Object.values(numericSteps).some((n) => typeof n !== 'number' || !(n > 0))) {
        fail(`Config file ${configPath}: "numericSteps" must map characteristic names to positive numbers.`);
      }
      config.numericSteps = numericSteps as Record<string, number>;
    }
    if (watches !== undefined) {
      if (!Array.isArray(watches)) fail(`Config file ${configPath}: "watches" must be a list.`);
      watches.forEach((w, i) => {
        if (!isRecord(w) || typeof w.event !== 'string') fail(`Config file ${configPath}: watches[${i}] needs an "event".`);
        try {
          parseEventArgs(w.event, w.arguments);
        } catch (e) {
          fail(`Config file ${configPath}: watches[${i}]: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (w.note !== undefined && typeof w.note !== 'string') fail(`Config file ${configPath}: watches[${i}].note must be text.`);
        config.watches.push({ event: w.event, arguments: w.arguments, ...(typeof w.note === 'string' ? { note: w.note } : {}) });
      });
    }
  }
  return config;
}
