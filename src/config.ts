import { readFileSync } from 'node:fs';
import { parseAllowedCallbackHosts } from './callback-allowlist.js';
import { AGENT_NAME, ROLES, type Agent, type Role } from './agents.js';
import { parseArgs as parseEventArgs } from './catalog.js';
import type { WatchInput } from './channel.js';
import { WAKE_TYPES, type WakeTarget } from './wake.js';

export interface Config {
  url: string;
  username: string;
  password: string;
  /** Shared server: bearer token → agent. */
  http?: { host: string; port: number; agents: Map<string, Agent>; urlTokens: Map<string, Agent>; publicHosts: string[]; wake: Map<string, AgentWake> };
  /** Bridge mode: this process is a client of a shared server instead of talking to Homebridge. */
  bridge?: { url: string; token: string };
  /** Who a direct stdio connection is. */
  agent: Agent;
  /**
   * Whether a stdio connection acts as a Claude Code channel and offers the
   * watch tools. Other hosts ignore channel messages, so for them a watch
   * would never wake anyone.
   */
  channel: boolean;
  protectedAccessories: string[];
  /** Hostnames a webhook callback URL may use. Empty means none is set; with --public-host that is refused. */
  allowedCallbackHosts: string[];
  numericSteps: Record<string, number>;
  watches: WatchInput[];
  /** File where the watches agents create are kept, so they survive a restart. */
  statePath?: string;
  /** Window in ms in which an identical repeat of a change is dropped. 0 turns the debounce off. Unset keeps the engine default. */
  debounceMs?: number;
  /** SQLite file that keeps the event history across restarts. Unset means no history. */
  dbPath?: string;
}

/** How to wake one agent of the shared server, and the watches it always has. */
export interface AgentWake {
  target: WakeTarget;
  watches: WatchInput[];
  /** Name of the environment variable that holds the target's token or secret, for messages about it. */
  secretEnv?: string;
}

export const USAGE = `homebridge-events-mcp — wakes AI agents when something happens at home (via Homebridge)

Getting started:
  homebridge-events-mcp init --for <openclaw|hermes|claude-code|webhook>
                     writes the configuration and prints the exact next steps
  homebridge-events-mcp doctor [the options you run the server with]
                     checks Homebridge, the configuration and the wake-up targets

Three ways to run it:
  (default)          one agent over stdio, talking to Homebridge directly
  --http             a shared server for several agents, each with its own token
  --connect <url>    a stdio bridge (e.g. for Claude Code) into a shared server

Environment:
  HOMEBRIDGE_URL            e.g. http://192.168.1.10:8581 (the Homebridge web UI)
  HOMEBRIDGE_USERNAME       a Homebridge UI user
  HOMEBRIDGE_PASSWORD       its password
  HOMEBRIDGE_EVENTS_TOKEN   bearer token: the single agent's with --http, or yours with --connect
  HOMEBRIDGE_EVENTS_URL_TOKEN  with --public-host: the single agent's URL credential (a different secret)

Options:
  --config <file>            JSON file with "watches", "protected", "numericSteps" and "agents"
  --env-file <file>          read KEY=VALUE settings from a file, for hosts that cannot set
                             environment variables for the server they launch
  --debounce-ms <n>          drop an identical repeat of a change within this many ms (0 turns it off;
                             default 2000). Also: HOMEBRIDGE_EVENTS_DEBOUNCE_MS
  --db-path <file>           keep an event history in this SQLite file, so an agent can ask
                             "when did the door last open?" Also: HOMEBRIDGE_EVENTS_DB_PATH
  --state <file>             keep the watches agents create in this file, so they survive
                             a restart (without it they last while the server runs)
  --allow-plain-http         accept that a password or token travels unencrypted to another
                             machine on your network (a Homebridge, a wake-up target or a shared
                             server reached over http://). Refused without it. Also:
                             HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1
  --agent <name>             name of the agent on a direct stdio connection (default "local")
  --no-channel               stdio only: do not offer the watch tools. Use it with hosts other than
                             Claude Code, which would never deliver a channel message
  --allow-security-control   let the agent operate locks, garage doors and alarms
                             (with "agents" in the config file, use the "security" role instead)
  --http                     serve MCP over HTTP to several agents
  --host <addr>              HTTP bind address (default 127.0.0.1)
  --port <n>                 HTTP port (default 8765)
  --connect <url>            bridge into a shared server, e.g. http://127.0.0.1:8765/mcp

Opening the shared server to cloud-hosted agents (ChatGPT, Grok). OFF by default:
  --public-host <hostname>   the public hostname your HTTPS tunnel gives this server (repeatable).
                             Enables webhook event delivery and access by URL credential
                             (/mcp/<credential>, a separate secret from the bearer token).
                             Anything arriving from the internet is read-only unless allowed below.
  --allow-cloud-control      let the single default agent keep its role when it arrives by URL
                             (with "agents" in the config file, set "cloudControl": true per agent)
  --webhook-id <message|event>  the id each webhook delivery carries for the single default agent:
                             its own (default, as the events specification says) or the event id,
                             which ChatGPT expects (with "agents", set "webhookId": "event")
  --help
`;

export class ConfigError extends Error {}

/**
 * Where a URL leads, if what is sent to it crosses the network unencrypted:
 * plain HTTP to anything but this machine. Undefined otherwise.
 */
export function plainHttpTo(url: string): string | undefined {
  try {
    const u = new URL(url);
    // The whole of 127.0.0.0/8 is this machine, not only 127.0.0.1.
    const local = u.hostname === 'localhost' || u.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(u.hostname);
    return u.protocol === 'http:' && !local ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a bind address only accepts connections from this machine. Accepts the bare IPv6 form
 * (`::1`) and the bracketed one (`[::1]`) that a URL uses.
 */
export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** A credential that would cross the network unencrypted, and where to. */
export interface Exposure {
  what: string;
  where: string;
}

/** Every credential this configuration would send over plain HTTP to another machine. */
export function exposures(config: Config): Exposure[] {
  const out: Exposure[] = [];
  if (config.bridge) {
    const where = plainHttpTo(config.bridge.url);
    if (where) out.push({ what: "this agent's token", where });
    return out;
  }
  const hb = plainHttpTo(config.url);
  if (hb) out.push({ what: 'the Homebridge password', where: hb });
  for (const [agent, wake] of config.http?.wake ?? []) {
    const where = plainHttpTo(wake.target.url);
    // A target that is only signed (Hermes, or a webhook with just a secret) is sent nothing secret.
    if (where && 'token' in wake.target && wake.target.token) out.push({ what: `the wake-up token of agent "${agent}"`, where });
  }
  return out;
}

/** What to log at start-up about those credentials, once the owner has allowed them. */
export function cleartextWarnings(config: Config): string[] {
  return exposures(config).map((e) => `${e.what[0]!.toUpperCase()}${e.what.slice(1)} travels unencrypted to ${e.where}, as you allowed. Never do this across the internet.`);
}

/** Parses a debounce window in milliseconds. Undefined when unset. */
function parseDebounce(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw.trim()) || !Number.isFinite(n)) fail(`${name} must be a number of milliseconds, 0 or more.`);
  return n;
}

function fail(message: string): never {
  throw new ConfigError(message);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads settings from flags, environment and the optional config file. Throws ConfigError with a message meant for the terminal. */
export function loadConfig(argv: string[], processEnv: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): Config {
  // An env file fills in what the real environment does not set.
  let fromFiles: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--env-file') continue;
    const file = argv[i + 1] ?? fail('--env-file needs a value.');
    let text: string;
    try {
      text = readFile(file);
    } catch (e) {
      fail(`Could not read env file ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
    // A later file overrides an earlier one; the real environment overrides them all, unless a variable is set but empty.
    fromFiles = { ...fromFiles, ...parseEnvFile(text) };
  }
  const real = Object.fromEntries(Object.entries(processEnv).filter(([, v]) => v !== undefined && v !== ''));
  const env: NodeJS.ProcessEnv = { ...fromFiles, ...real };
  let configPath: string | undefined;
  let http = false;
  let host = '127.0.0.1';
  let port = 8765;
  let allowSecurityControl = false;
  let agentName = 'local';
  let channel = true;
  let connect: string | undefined;
  const publicHosts: string[] = [];
  const allowedCallbackHosts: string[] = parseAllowedCallbackHosts(env.HOMEBRIDGE_EVENTS_ALLOWED_CALLBACK_HOSTS);
  let allowCloudControl = false;
  let statePath: string | undefined;
  let allowPlainHttp = ['1', 'true', 'yes'].includes((env.HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP ?? '').trim().toLowerCase());
  let webhookIdEvent = false;
  let dbPath: string | undefined = env.HOMEBRIDGE_EVENTS_DB_PATH?.trim() || undefined;
  let debounceMs: number | undefined = parseDebounce(env.HOMEBRIDGE_EVENTS_DEBOUNCE_MS, 'HOMEBRIDGE_EVENTS_DEBOUNCE_MS');

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => argv[++i] ?? fail(`${flag} needs a value.`);
    if (flag === '--config') configPath = value();
    else if (flag === '--env-file') value();
    else if (flag === '--state') statePath = value();
    else if (flag === '--db-path') dbPath = value();
    else if (flag === '--debounce-ms') debounceMs = parseDebounce(value(), '--debounce-ms');
    else if (flag === '--allow-plain-http') allowPlainHttp = true;
    else if (flag === '--webhook-id') {
      const v = value();
      if (v !== 'message' && v !== 'event') fail('--webhook-id must be "message" or "event".');
      webhookIdEvent = v === 'event';
    }
    else if (flag === '--no-channel') channel = false;
    else if (flag === '--http') http = true;
    else if (flag === '--host') host = value();
    else if (flag === '--port') {
      port = Number(value());
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be a number between 1 and 65535.');
    } else if (flag === '--allow-security-control') allowSecurityControl = true;
    else if (flag === '--agent') {
      agentName = value();
      if (!AGENT_NAME.test(agentName)) fail('--agent must be 1-32 letters, digits, "-" or "_".');
    } else if (flag === '--allow-cloud-control') allowCloudControl = true;
    else if (flag === '--public-host') {
      const h = value().toLowerCase();
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h) || !h.includes('.')) {
        fail('--public-host must be a bare hostname such as casa.example.com (no scheme, port or path).');
      }
      publicHosts.push(h);
    } else if (flag === '--allowed-callback-host') {
      const h = value().trim().toLowerCase();
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h) || !h.includes('.')) {
        fail('--allowed-callback-host must be a bare hostname such as hooks.example.com (no scheme, port or path).');
      }
      allowedCallbackHosts.push(h);
    } else if (flag === '--connect') {
      connect = value();
      if (!/^https?:\/\//.test(connect)) fail('--connect must be an http:// or https:// URL, e.g. http://127.0.0.1:8765/mcp.');
    }
    else fail(`Unknown option ${flag}.\n\n${USAGE}`);
  }

  // The shared server speaks plain HTTP. Bound to anything but this machine, every token that reaches it crosses the
  // network unencrypted, so that needs the same explicit permission as sending one out.
  if (http && !isLoopbackBind(host) && !allowPlainHttp) {
    fail(
      `Refusing to start: --host ${host} would serve plain HTTP to other machines, so the tokens sent to it would travel unencrypted.\n\n` +
        'Keep the default (--host 127.0.0.1) and reach the server through a local TLS tunnel or reverse proxy. If the network is your own and you accept that, allow it explicitly: add --allow-plain-http, or HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1 to the environment or the env file.',
    );
  }

  const role: Role = allowSecurityControl ? 'security' : 'control';
  const token = env.HOMEBRIDGE_EVENTS_TOKEN?.trim();
  const tokenHelp = 'a secret of at least 16 characters (for example: openssl rand -base64 24)';

  if (connect) {
    if (http) fail('--connect and --http cannot be combined: a bridge is a client of a shared server.');
    if (!channel) fail('--no-channel does not apply to --connect: the bridge exists to deliver channel messages. Use the HTTP URL directly instead.');
    if (!token) fail(`--connect needs HOMEBRIDGE_EVENTS_TOKEN: the token the shared server gave this agent.`);
    const config: Config = { url: '', username: '', password: '', bridge: { url: connect, token }, agent: { name: agentName, role }, channel, protectedAccessories: [], numericSteps: {}, watches: [], allowedCallbackHosts: [], ...(statePath ? { statePath } : {}) };
    if (configPath) readConfigFile(configPath, readFile, config, env, false);
    return checked(config, allowPlainHttp);
  }

  const need = (name: string): string => env[name]?.trim() || fail(`${name} is not set.\n\n${USAGE}`);
  const url = need('HOMEBRIDGE_URL');
  if (!/^https?:\/\//.test(url)) fail('HOMEBRIDGE_URL must start with http:// or https://.');
  const username = need('HOMEBRIDGE_USERNAME');
  const password = env.HOMEBRIDGE_PASSWORD || fail(`HOMEBRIDGE_PASSWORD is not set.\n\n${USAGE}`);

  const config: Config = { url, username, password, agent: { name: agentName, role }, channel, protectedAccessories: [], numericSteps: {}, watches: [], allowedCallbackHosts: [], ...(statePath ? { statePath } : {}) };
  if (statePath && !http && !channel) fail('--state keeps watches, and --no-channel means there are none: remove one of the two.');
  if (publicHosts.length && !http) fail('--public-host only applies to the shared server; add --http.');
  if (allowCloudControl && !publicHosts.length) fail('--allow-cloud-control only applies together with --public-host.');
  if (publicHosts.length && !allowedCallbackHosts.length) fail('--public-host enables webhook delivery, so it needs an allowlist of the hosts callbacks may reach: add --allowed-callback-host <hostname> (repeatable), or set HOMEBRIDGE_EVENTS_ALLOWED_CALLBACK_HOSTS.');
  config.allowedCallbackHosts = allowedCallbackHosts;
  if (debounceMs !== undefined) config.debounceMs = debounceMs;
  if (dbPath !== undefined) config.dbPath = dbPath;
  if (http) config.http = { host, port, agents: new Map(), urlTokens: new Map(), publicHosts, wake: new Map() };
  if (configPath) readConfigFile(configPath, readFile, config, env, http);

  if (!channel && config.watches.length) fail('"watches" need the channel: remove --no-channel, or remove them from the config file.');
  if (config.http && config.http.agents.size > 0 && env.HOMEBRIDGE_EVENTS_URL_TOKEN?.trim()) {
    fail('HOMEBRIDGE_EVENTS_URL_TOKEN is for the single default agent. With an "agents" list, give each agent its own "urlTokenEnv".');
  }
  if (config.http && config.http.agents.size === 0) {
    if (!token || token.length < 16) {
      fail(`--http needs HOMEBRIDGE_EVENTS_TOKEN set to ${tokenHelp}, or an "agents" list in the config file.`);
    }
    const agent: Agent = { name: 'default', role, ...(allowCloudControl ? { cloudControl: true } : {}), ...(webhookIdEvent ? { webhookId: 'event' as const } : {}) };
    config.http.agents.set(token, agent);
    const urlToken = env.HOMEBRIDGE_EVENTS_URL_TOKEN?.trim();
    if (urlToken !== undefined && urlToken !== '') {
      if (!publicHosts.length) fail('HOMEBRIDGE_EVENTS_URL_TOKEN only applies together with --public-host.');
      if (urlToken.length < 32) fail('HOMEBRIDGE_EVENTS_URL_TOKEN must be at least 32 characters (for example: openssl rand -hex 32).');
      if (urlToken === token) fail('HOMEBRIDGE_EVENTS_URL_TOKEN must be a different secret from HOMEBRIDGE_EVENTS_TOKEN: a URL leaks more easily than a header.');
      config.http.urlTokens.set(urlToken, agent);
    }
  }
  return checked(config, allowPlainHttp);
}

/** Refuses a configuration that would send a credential unencrypted to another machine, unless the owner allowed it. */
function checked(config: Config, allowPlainHttp: boolean): Config {
  const [first] = exposures(config);
  if (first && !allowPlainHttp) {
    fail(
      `Refusing to start: ${first.what} would travel unencrypted to ${first.where}, which is plain HTTP to another machine.\n\n` +
        'If that is your own network, allow it explicitly: add --allow-plain-http, or HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1 to the environment or the env file. Otherwise use an https:// address, or run this next to what it talks to.',
    );
  }
  return config;
}

function readConfigFile(configPath: string, readFile: (path: string) => string, config: Config, env: NodeJS.ProcessEnv, http: boolean): void {
  {

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFile(configPath));
    } catch (e) {
      fail(`Could not read config file ${configPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!isRecord(parsed)) fail(`Config file ${configPath} must contain a JSON object.`);
    const { protected: prot, numericSteps, watches, agents, ...rest } = parsed;
    const unknown = Object.keys(rest);
    if (unknown.length) fail(`Config file ${configPath}: unknown key "${unknown[0]}". Valid keys: watches, protected, numericSteps, agents.`);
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
    if (agents !== undefined) {
      if (!Array.isArray(agents) || agents.length === 0) fail(`Config file ${configPath}: "agents" must be a non-empty list.`);
      if (!http || !config.http) fail(`Config file ${configPath}: "agents" only applies to the shared server; start it with --http.`);
      const names = new Set<string>();
      agents.forEach((a, i) => {
        const where = `Config file ${configPath}: agents[${i}]`;
        if (!isRecord(a)) fail(`${where} must be an object with "name", "tokenEnv" and "role".`);
        const { name, tokenEnv, role, cloudControl, urlTokenEnv, wake, webhookId, exposed, readOnly } = a;
        if (readOnly !== undefined && typeof readOnly !== 'boolean') fail(`${where}.readOnly must be true or false.`);
        if (exposed !== undefined && (!Array.isArray(exposed) || !exposed.every((e) => typeof e === 'string' && e.trim() !== ''))) fail(`${where}.exposed must be a list of accessory names or ids.`);
        if (cloudControl !== undefined && typeof cloudControl !== 'boolean') fail(`${where}.cloudControl must be true or false.`);
        if (webhookId !== undefined && webhookId !== 'message' && webhookId !== 'event') fail(`${where}.webhookId must be "message" or "event".`);
        if (typeof name !== 'string' || !AGENT_NAME.test(name)) fail(`${where}.name must be 1-32 letters, digits, "-" or "_".`);
        if (names.has(name)) fail(`${where}: the name "${name}" is used twice.`);
        if (!ROLES.includes(role as Role)) fail(`${where}.role must be one of: ${ROLES.join(', ')}.`);
        if (typeof tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
          fail(`${where}.tokenEnv must be the NAME of an environment variable holding this agent's token (tokens never go in the file).`);
        }
        const secret = env[tokenEnv]?.trim();
        if (!secret || secret.length < 16) fail(`${where}: environment variable ${tokenEnv} must hold a secret of at least 16 characters.`);
        if (config.http!.agents.has(secret) || config.http!.urlTokens.has(secret)) fail(`${where}: ${tokenEnv} holds the same token as another agent; every agent needs its own.`);
        names.add(name);
        const agent: Agent = {
          name,
          role: role as Role,
          ...(cloudControl ? { cloudControl: true } : {}),
          ...(webhookId === 'event' ? { webhookId: 'event' as const } : {}),
          ...(readOnly === true ? { readOnly: true } : {}),
          ...(exposed !== undefined ? { exposed: [...exposed] } : {}),
        };
        config.http!.agents.set(secret, agent);
        if (urlTokenEnv !== undefined) {
          if (typeof urlTokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(urlTokenEnv)) fail(`${where}.urlTokenEnv must be the NAME of an environment variable.`);
          const urlSecret = env[urlTokenEnv]?.trim();
          if (!urlSecret || urlSecret.length < 32) fail(`${where}: environment variable ${urlTokenEnv} must hold a URL credential of at least 32 characters.`);
          if (config.http!.agents.has(urlSecret) || config.http!.urlTokens.has(urlSecret)) {
            fail(`${where}: ${urlTokenEnv} must be a different secret from every bearer token and every other URL credential.`);
          }
          config.http!.urlTokens.set(urlSecret, agent);
        }
        if (wake !== undefined) config.http!.wake.set(name, parseWake(wake, `${where}.wake`, env, configPath));
      });
    }
  }
}

function parseWatches(watches: unknown, where: string): WatchInput[] {
  if (watches === undefined) return [];
  if (!Array.isArray(watches)) fail(`${where} must be a list.`);
  return watches.map((w, i) => {
    if (!isRecord(w) || typeof w.event !== 'string') fail(`${where}[${i}] needs an "event".`);
    try {
      parseEventArgs(w.event, w.arguments);
    } catch (e) {
      fail(`${where}[${i}]: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (w.note !== undefined && typeof w.note !== 'string') fail(`${where}[${i}].note must be text.`);
    return { event: w.event, arguments: w.arguments, ...(typeof w.note === 'string' ? { note: w.note } : {}) };
  });
}

/** Reads an agent's wake target. Secrets are named by environment variable, never written in the file. */
function parseWake(raw: unknown, where: string, env: NodeJS.ProcessEnv, configPath: string): AgentWake {
  const at = `Config file ${configPath}: ${where.replace(`Config file ${configPath}: `, '')}`;
  if (!isRecord(raw)) fail(`${at} must be an object with "type" and "url".`);
  const { type, url, tokenEnv, secretEnv, agentId, sessionKey, watches, ...rest } = raw;
  const unknown = Object.keys(rest);
  if (unknown.length) fail(`${at}: unknown key "${unknown[0]}". Valid keys: type, url, tokenEnv, secretEnv, agentId, sessionKey, watches.`);
  if (!WAKE_TYPES.includes(type as (typeof WAKE_TYPES)[number])) fail(`${at}.type must be one of: ${WAKE_TYPES.join(', ')}.`);
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url) || !URL.canParse(url)) fail(`${at}.url must be an http:// or https:// URL.`);
  const secretFrom = (name: unknown, key: string): string | undefined => {
    if (name === undefined) return undefined;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${at}.${key} must be the NAME of an environment variable (secrets never go in the file).`);
    const value = env[name]?.trim();
    if (!value) fail(`${at}: environment variable ${name} is not set.`);
    return value;
  };
  const token = secretFrom(tokenEnv, 'tokenEnv');
  const secret = secretFrom(secretEnv, 'secretEnv');
  const fixed = parseWatches(watches, `${at}.watches`);
  for (const [key, value] of [['agentId', agentId], ['sessionKey', sessionKey]] as const) {
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) fail(`${at}.${key} must be text.`);
  }
  if (type === 'openclaw') {
    if (!token) fail(`${at}: an "openclaw" target needs "tokenEnv": the variable holding OpenClaw's hooks.token.`);
    return { target: { type, url, token, ...(typeof agentId === 'string' ? { agentId } : {}), ...(typeof sessionKey === 'string' ? { sessionKey } : {}) }, watches: fixed, secretEnv: tokenEnv as string };
  }
  if (type === 'hermes') {
    if (!secret) fail(`${at}: a "hermes" target needs "secretEnv": the variable holding the secret of the Hermes webhook route.`);
    return { target: { type, url, secret }, watches: fixed, secretEnv: secretEnv as string };
  }
  const named = (tokenEnv ?? secretEnv) as string | undefined;
  return { target: { type: 'webhook', url, ...(token ? { token } : {}), ...(secret ? { secret } : {}) }, watches: fixed, ...(named ? { secretEnv: named } : {}) };
}

/** KEY=VALUE lines; `#` comments (whole-line or after a value), blank lines and an optional `export ` prefix are allowed, and values may be quoted. */
function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    // A quoted value may be followed by a comment; an unquoted one ends at " #".
    const quoted = /^(['"])(.*?)\1\s*(?:#.*)?$/.exec(value);
    if (quoted) value = quoted[2]!;
    else value = value.replace(/(^|\s+)#.*$/, '');
    out[m[1]!] = value;
  }
  return out;
}
