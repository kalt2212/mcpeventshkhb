import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { redact, RemoteHome } from './bridge.js';
import type { WatchInput } from './channel.js';
import { cleartextWarnings, ConfigError, loadConfig, type AgentWake, type Config } from './config.js';
import { SENSOR_RULES } from './engine.js';
import { Hub } from './hub.js';
import { HomebridgeSource } from './source/homebridge.js';
import type { AccessorySource } from './types.js';
import { sendWakeOnce } from './wake.js';

/** One line of the report. A `fail` is something that stops the server from doing its job. */
export interface Check {
  level: 'ok' | 'warn' | 'fail';
  text: string;
  /** What the owner can do about it. */
  fix?: string;
}

export interface DoctorDeps {
  env: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
  createSource?: (config: Config) => AccessorySource;
  fetch?: typeof fetch;
  now?: () => Date;
  timeZone?: string;
  /** Returns why a file cannot be written, or undefined when it can. */
  checkWritable?: (file: string) => string | undefined;
  /** Talks MCP to a shared server as this agent. Returns what went wrong, or undefined when it answered. */
  checkBridge?: (url: string, token: string) => Promise<string | undefined>;
}

/** A real MCP exchange with the shared server: connect with the token and list its tools. */
async function probeBridge(url: string, token: string): Promise<string | undefined> {
  const remote = new RemoteHome({ url, token, version: '0' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tools = await Promise.race([
      remote.listTools(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The shared home server at ${redact(url)} is not reachable right now: it accepted the connection and did not answer.`)), 8000);
      }),
    ]);
    return tools.length ? undefined : `The server at ${redact(url)} answered, but offers no tools: it does not look like a homebridge-events server.`;
  } catch (e) {
    return messageOf(e);
  } finally {
    if (timer) clearTimeout(timer);
    remote.close();
  }
}

export const DOCTOR_USAGE = `homebridge-events-mcp doctor — checks that everything the server needs is in place

Give it the same options and environment you run the server with, for example:
  homebridge-events-mcp doctor --http --env-file server.env --config agents.json --state state.json

It signs in to Homebridge, counts what it finds, validates the watches in the configuration
and checks that each agent's wake-up target answers. It changes nothing at home.

  --test-wake   also send one real wake-up to each target (this starts an agent run)
`;

const TEST_MESSAGE = 'Test from homebridge-events-mcp doctor: wake-ups from your home reach you. Nothing happened at home and nothing needs doing.';
const HOST_NAME = { openclaw: 'OpenClaw', hermes: 'Hermes', webhook: 'The wake-up target' } as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function writable(file: string): string | undefined {
  const probe = `${file}.${process.pid}.probe`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return undefined;
  } catch (e) {
    return messageOf(e);
  }
}

function describe(config: Config): string {
  if (config.bridge) return `a bridge into the shared server at ${redact(config.bridge.url)}`;
  if (!config.http) return `one agent over stdio ("${config.agent.name}", ${config.agent.role})${config.channel ? '' : ', without watches'}`;
  const agents = [...config.http.agents.values()].map((a) => {
    const wake = config.http!.wake.get(a.name);
    return `${a.name} (${a.role}${wake ? `, woken through ${wake.target.type}` : ''})`;
  });
  return `a shared server for ${plural(agents.length, 'agent')}: ${agents.join(', ')}`;
}

function homebridgeFix(problem: string): string | undefined {
  if (/insecure mode/i.test(problem)) {
    return 'Turn on "Insecure Mode" in the settings of the Homebridge web interface (it is what lets the interface itself show and control accessories) and restart Homebridge. If you start Homebridge by hand, add -I.';
  }
  if (/username or password/i.test(problem)) return 'HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD must be a user of the Homebridge web interface: the one you sign in to it with.';
  if (/unreachable/i.test(problem)) return 'Check HOMEBRIDGE_URL: it is the address of the Homebridge web interface, usually on port 8581, and Homebridge must be running.';
  return undefined;
}

function wakeFix(wake: AgentWake, rejected: boolean): string {
  const { type } = wake.target;
  if (!rejected) {
    if (type === 'openclaw') return 'Start the OpenClaw gateway, or correct "url" in this agent\'s "wake" settings.';
    if (type === 'hermes') return 'Start the Hermes gateway (hermes gateway run) with its webhook platform enabled, or correct "url" in this agent\'s "wake" settings.';
    return 'Start that service, or correct "url" in this agent\'s "wake" settings.';
  }
  const name = wake.secretEnv ?? 'The secret';
  if (type === 'openclaw') return `${name} must hold the same value as OpenClaw's hooks.token, and hooks.enabled must be true.`;
  if (type === 'hermes') return `${name} must hold the same secret as the webhook route in Hermes' configuration, and the URL must end in that route's name.`;
  return 'Check the URL, and the token or secret that receiver expects.';
}

/** Runs every check and returns them in the order they should be read. Never throws for something the owner can fix. */
export async function doctor(argv: string[], deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [];
  const doFetch = deps.fetch ?? fetch;
  const testWake = argv.includes('--test-wake');
  let config: Config;
  try {
    config = loadConfig(
      argv.filter((a) => a !== '--test-wake'),
      deps.env,
      deps.readFile,
    );
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    // The usage text that follows some configuration errors is noise here; an explanation of the way out is not.
    const [text, more] = e.message.split('\n\n');
    checks.push({ level: 'fail', text: text!, ...(more && !more.startsWith('homebridge-events-mcp') ? { fix: more } : {}) });
    return checks;
  }
  checks.push({ level: 'ok', text: `Configuration read: ${describe(config)}.` });

  const answers = async (url: string, init: RequestInit = {}): Promise<number | undefined> => {
    try {
      const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(4000), redirect: 'manual' });
      void res.body?.cancel().catch(() => {});
      return res.status;
    } catch {
      return undefined;
    }
  };

  if (config.bridge) {
    const where = redact(config.bridge.url);
    // Any HTTP answer is not enough: a 404 page or another service would pass for "token accepted".
    const problem = await (deps.checkBridge ?? probeBridge)(config.bridge.url, config.bridge.token);
    if (problem === undefined) checks.push({ level: 'ok', text: `The shared server at ${where} answers and accepts this agent's token.` });
    else if (/rejected this agent's token/.test(problem)) checks.push({ level: 'fail', text: `The shared server at ${where} rejected this agent's token.`, fix: 'HOMEBRIDGE_EVENTS_TOKEN must hold the token the shared server has for this agent.' });
    else checks.push({ level: 'fail', text: problem, fix: 'Start the shared server (homebridge-events-mcp --http …) or correct the --connect URL.' });
    for (const text of cleartextWarnings(config)) checks.push({ level: 'warn', text });
    return checks;
  }

  // Homebridge, and everything that can only be judged by looking at the home.
  const source = deps.createSource?.(config) ?? new HomebridgeSource({ url: config.url, username: config.username, password: config.password });
  const hub = new Hub({ source, protectedAccessories: config.protectedAccessories });
  try {
    await source.start();
    checks.push({ level: 'ok', text: `Signed in to Homebridge at ${config.url.replace(/\/+$/, '')} as "${config.username}".` });
    const all = source.list();
    if (all.length === 0) {
      checks.push({ level: 'warn', text: 'Homebridge has no accessories yet, so there is nothing to watch. Add a plugin and a device to Homebridge first.' });
    } else {
      const sensors = all.filter((a) => Object.keys(a.values).some((c) => Object.hasOwn(SENSOR_RULES, c))).length;
      const guarded = all.filter((a) => hub.isProtected(a)).length;
      checks.push({
        level: 'ok',
        text: `${plural(all.length, 'accessory', 'accessories')}, of which ${plural(sensors, 'sensor')} (doors, motion, leak, smoke) and ${guarded} protected (locks, garage doors, alarms and the ones you listed).`,
      });
      for (const ref of hub.unmatchedProtected()) {
        checks.push({ level: 'warn', text: `"protected" lists "${ref}", but no accessory has that name or id. If it is a typo, that device is NOT protected.` });
      }
      const fixed: Array<{ label: string; watch: WatchInput }> = config.watches.map((watch, i) => ({ label: `Watch ${i + 1}`, watch }));
      for (const [agent, wake] of config.http?.wake ?? []) wake.watches.forEach((watch, i) => fixed.push({ label: `Watch ${i + 1} of agent "${agent}"`, watch }));
      for (const { label, watch } of fixed) {
        try {
          hub.subscription(watch.event, watch.arguments);
        } catch (e) {
          checks.push({ level: 'fail', text: `${label} (${watch.event}) will never fire: ${messageOf(e)}`, fix: 'Correct it in the configuration file.' });
        }
      }
      if (fixed.length) checks.push({ level: 'ok', text: `${plural(fixed.length, 'fixed watch', 'fixed watches')} in the configuration checked against the home.` });
    }
  } catch (e) {
    const problem = messageOf(e);
    const fix = homebridgeFix(problem);
    checks.push({ level: 'fail', text: problem, ...(fix ? { fix } : {}) });
  } finally {
    await source.stop().catch(() => {});
  }

  if (config.http) {
    const { host, port, wake } = config.http;
    const local = ['0.0.0.0', '::', ''].includes(host) ? '127.0.0.1' : host;
    const server = `http://${local.includes(':') ? `[${local}]` : local}:${port}/mcp`;
    const status = await answers(server, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (status === 401) checks.push({ level: 'ok', text: `The shared server is running at ${server}.` });
    else if (status === undefined) checks.push({ level: 'warn', text: `The shared server is not running yet: nothing listens on port ${port}.` });
    else checks.push({ level: 'warn', text: `Something that is not this server answers on port ${port} (HTTP ${status}). Stop it, or choose another port with --port.` });

    for (const [agent, w] of wake) {
      const origin = new URL(w.target.url).origin;
      const who = HOST_NAME[w.target.type];
      if ((await answers(origin)) === undefined) {
        checks.push({ level: 'fail', text: `Nothing answers at ${origin}, where agent "${agent}" is woken.`, fix: wakeFix(w, false) });
        continue;
      }
      if (!testWake) {
        checks.push({ level: 'warn', text: `${who} answers at ${origin} for agent "${agent}", but the wake-up itself was not tried. Add --test-wake to send a real one (it starts an agent run).` });
        continue;
      }
      const outcome = await sendWakeOnce(w.target, TEST_MESSAGE, { event: 'test' }, { fetch: doFetch });
      if (outcome.ok) checks.push({ level: 'ok', text: `Test wake-up delivered to agent "${agent}" through ${w.target.type}. The agent should be answering it now.` });
      else if (outcome.rejected) checks.push({ level: 'fail', text: `${who} rejected the test wake-up for agent "${agent}" with ${outcome.problem}.`, fix: wakeFix(w, true) });
      else checks.push({ level: 'fail', text: `The test wake-up for agent "${agent}" failed: ${outcome.problem}.`, fix: wakeFix(w, false) });
    }
  }

  for (const text of cleartextWarnings(config)) checks.push({ level: 'warn', text });

  const watchers = config.http ? config.http.wake.size > 0 : config.channel;
  if (config.statePath) {
    const problem = (deps.checkWritable ?? writable)(config.statePath);
    if (problem) checks.push({ level: 'fail', text: `The state file ${config.statePath} cannot be written: ${problem}.`, fix: 'Point --state to a file in a folder this user can write to.' });
    else checks.push({ level: 'ok', text: `Watches created by agents survive restarts (${config.statePath}).` });
  } else if (watchers) {
    checks.push({ level: 'warn', text: 'Watches created by agents are lost when this server restarts. Add --state <file> to keep them.' });
  }

  const now = (deps.now ?? (() => new Date()))();
  const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  checks.push({ level: 'ok', text: `"during" time windows follow this machine's clock: ${clock} (${deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}).` });
  return checks;
}

/** The report as text for a terminal, and the exit code: 1 if anything must be fixed. */
export function report(checks: Check[]): { text: string; exitCode: number } {
  const label = { ok: ' ok    ', warn: ' warn  ', fail: ' FAIL  ' };
  const lines = checks.flatMap((c) => [`${label[c.level]}${c.text}`, ...(c.fix ? [`       -> ${c.fix}`] : [])]);
  const fails = checks.filter((c) => c.level === 'fail').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  const summary = fails ? `${plural(fails, 'problem')} to fix.` : `Everything needed is in place.${warns ? ` ${plural(warns, 'note')} above worth reading.` : ''}`;
  return { text: [...lines, '', summary, ''].join('\n'), exitCode: fails ? 1 : 0 };
}
