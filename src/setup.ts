import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_NAME, ROLES, type Role } from './agents.js';
import { ConfigError, plainHttpTo } from './config.js';

const HOSTS = ['openclaw', 'hermes', 'claude-code', 'webhook'] as const;
type Host = (typeof HOSTS)[number];

export const INIT_USAGE = `homebridge-events-mcp init — writes a working configuration and prints the next steps

  homebridge-events-mcp init --for <openclaw|hermes|claude-code|webhook> [options]

  --for <host>              the agent that should be woken by the home (required)
  --dir <folder>            where to write (default ~/.homebridge-events-mcp)
  --homebridge-url <url>    the Homebridge web interface (default http://127.0.0.1:8581)
  --homebridge-user <name>  a user of that interface (default admin)
  --agent <name>            name of the agent in the configuration (default: the host's name)
  --role <role>             read, control (default) or security (may operate locks and alarms)
  --wake-url <url>          where the agent's host listens for wake-ups, if not the default
  --no-safety-watches       do not add the watch for leak, smoke and carbon monoxide alarms
  --force                   replace an existing configuration (saved watches are kept)

The Homebridge password is never taken as an option. It is read from HOMEBRIDGE_PASSWORD if
that is set; otherwise fill it in afterwards in the server.env this command writes.
`;

export interface InitDeps {
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** Absolute path of this program's entry file, for the service unit. */
  cliPath: string;
  nodePath: string;
  user: string;
  /** Running inside a container, where there is no systemd and commands are arguments to the image. */
  container?: boolean;
}

export interface InitResult {
  files: string[];
  /** What to tell the person who ran it. Contains no secrets. */
  text: string;
}

function fail(message: string): never {
  throw new ConfigError(message);
}

const token = () => randomBytes(32).toString('base64url');

/** An argument as a POSIX shell takes it: untouched when plain, otherwise in single quotes. */
const sh = (v: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
/** An argument as systemd takes it in a unit file: `%` doubled, and in double quotes when it has spaces or quotes. */
const sd = (v: string) => {
  const escaped = v.replace(/%/g, '%%');
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? escaped : `"${escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};
/** The same for a command line (ExecStart), where systemd would also expand `$NAME` and `${NAME}`: a literal `$` is doubled. */
const sdExec = (v: string) => sd(v).replace(/\$/g, '$$$$');

const SAFETY_WATCH = {
  event: 'sensor.triggered',
  arguments: { kinds: ['leak', 'smoke', 'co'] },
  note: 'Emergency at home: tell the user right away which sensor went off and where.',
};

const EXAMPLES = [
  '"Wake up and tell me if the garage door stays open for 10 minutes."',
  '"Between 23:00 and 07:00, tell me if the front door opens."',
  '"If there is motion in the hall in the next hour, turn on the hall light." (it can act, not only tell)',
];

/** Writes the configuration for one agent host. Throws ConfigError, having written nothing, if the request is not valid. */
export function init(argv: string[], deps: InitDeps): InitResult {
  let host: Host | undefined;
  let dir = path.join(deps.homedir, '.homebridge-events-mcp');
  let url = 'http://127.0.0.1:8581';
  let user = 'admin';
  let agent: string | undefined;
  let role: Role = 'control';
  let wakeUrl: string | undefined;
  let safety = true;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = () => argv[++i] ?? fail(`${flag} needs a value.`);
    if (flag === '--for') {
      const v = value();
      if (!HOSTS.includes(v as Host)) fail(`--for must be one of: ${HOSTS.join(', ')}.`);
      host = v as Host;
    } else if (flag === '--dir') dir = path.resolve(value());
    else if (flag === '--homebridge-url') {
      url = value().replace(/\/+$/, '');
      if (!/^https?:\/\/\S+$/.test(url) || !URL.canParse(url)) fail('--homebridge-url must start with http:// or https://, e.g. http://192.168.1.10:8581.');
    } else if (flag === '--homebridge-user') user = value();
    else if (flag === '--agent') {
      agent = value();
      if (!AGENT_NAME.test(agent)) fail('--agent must be 1-32 letters, digits, "-" or "_".');
    } else if (flag === '--role') {
      const v = value();
      if (!ROLES.includes(v as Role)) fail(`--role must be one of: ${ROLES.join(', ')}.`);
      role = v as Role;
    } else if (flag === '--wake-url') {
      wakeUrl = value();
      if (!/^https?:\/\/\S+$/.test(wakeUrl) || !URL.canParse(wakeUrl)) fail('--wake-url must be an http:// or https:// URL.');
    } else if (flag === '--no-safety-watches') safety = false;
    else if (flag === '--force') force = true;
    else fail(`Unknown option ${flag}.\n\n${INIT_USAGE}`);
  }
  if (!host) fail(`--for is required: openclaw, hermes, claude-code or webhook.\n\n${INIT_USAGE}`);
  if (/[\r\n]/.test(user) || user.trim() === '') fail('--homebridge-user must be a user name.');
  if (host === 'webhook' && !wakeUrl) fail('--for webhook needs --wake-url: the address your agent\'s host accepts wake-ups on.');
  // A single agent over stdio is "control", or "security" with a flag; there is no read-only one to grant,
  // and silently giving more than was asked would be worse than saying so.
  if (host === 'claude-code' && role === 'read') {
    fail('--role read is not available for claude-code: an agent connected directly over stdio can change ordinary accessories. For a read-only agent, run the shared server (--for webhook, or an "agents" list) and connect Claude Code to it with --connect.');
  }

  const envFile = path.join(dir, 'server.env');
  const configFile = path.join(dir, host === 'claude-code' ? 'watches.json' : 'agents.json');
  const stateFile = path.join(dir, 'state.json');
  const unitFile = path.join(dir, 'homebridge-events-mcp.service');
  if (!force) {
    const existing = [envFile, configFile].find((f) => existsSync(f));
    if (existing) fail(`${existing} already exists. Edit it by hand, choose another folder with --dir, or pass --force to replace the configuration (saved watches are kept).`);
  }

  const password = deps.env.HOMEBRIDGE_PASSWORD ?? '';
  if (/[\r\n]/.test(password)) fail('HOMEBRIDGE_PASSWORD contains a line break and cannot be written to an env file.');
  // Quoted, so that a password with spaces or a "#" is read back whole.
  const quote = (v: string) => (/^[A-Za-z0-9_@%+=:,./-]*$/.test(v) ? v : v.includes('"') ? `'${v}'` : `"${v}"`);
  const env: string[] = [
    '# Settings and secrets of homebridge-events-mcp. Keep this file private.',
    `HOMEBRIDGE_URL=${url}`,
    `HOMEBRIDGE_USERNAME=${quote(user)}`,
    `HOMEBRIDGE_PASSWORD=${quote(password)}`,
  ];
  const name = agent ?? (host === 'claude-code' ? 'local' : host === 'webhook' ? 'agent' : host);
  const tokenEnv = `HB_TOKEN_${name.toUpperCase().replace(/-/g, '_')}`;
  const watches = safety ? [SAFETY_WATCH] : [];
  // Asking for an address on another machine over http:// is the owner saying that network is theirs.
  // The server refuses such addresses unless told so, and this is where that is written down.
  const exposed: string[] = [];
  const homebridgeAt = plainHttpTo(url);
  if (homebridgeAt) exposed.push(`the Homebridge password travels unencrypted to ${homebridgeAt}`);
  let config: Record<string, unknown>;
  const steps: string[] = [];
  const serverArgs =
    host === 'claude-code'
      ? ['--env-file', envFile, '--config', configFile, '--state', stateFile, ...(role === 'security' ? ['--allow-security-control'] : [])]
      : ['--http', '--env-file', envFile, '--config', configFile, '--state', stateFile];
  const shellArgs = serverArgs.map(sh).join(' ');
  const command = `homebridge-events-mcp ${shellArgs}`;
  // Reads one value out of the env file. The file is never sourced: a shell would expand what is in the
  // password, and then hand the commands below something different from what the server reads.
  const fromEnv = (name: string) => `${name}=$(sed -n 's/^${name}=//p' ${sh(envFile)})`;

  if (host === 'claude-code') {
    config = { watches };
  } else {
    env.push('', '# The token this agent presents to the server.', `${tokenEnv}=${token()}`);
    let wake: Record<string, unknown>;
    if (host === 'openclaw') {
      env.push('', "# Must equal OpenClaw's hooks.token.", `OPENCLAW_HOOK_TOKEN=${token()}`);
      wake = { type: 'openclaw', url: wakeUrl ?? 'http://127.0.0.1:18789/hooks/wake', tokenEnv: 'OPENCLAW_HOOK_TOKEN' };
    } else if (host === 'hermes') {
      env.push('', "# Must equal the secret of the webhook route in Hermes' config.yaml.", `HERMES_ROUTE_SECRET=whsec_${randomBytes(32).toString('base64')}`);
      wake = { type: 'hermes', url: wakeUrl ?? 'http://127.0.0.1:8644/webhooks/home', secretEnv: 'HERMES_ROUTE_SECRET' };
    } else {
      env.push('', '# Sent to the wake-up address as "Authorization: Bearer …".', `WAKE_TOKEN=${token()}`);
      wake = { type: 'webhook', url: wakeUrl!, tokenEnv: 'WAKE_TOKEN' };
    }
    config = { agents: [{ name, tokenEnv, role, wake: { ...wake, watches } }] };
    const wakeAt = plainHttpTo(String(wake.url));
    if (wakeAt && wake.tokenEnv) exposed.push(`the wake-up token travels unencrypted to ${wakeAt}`);
  }
  if (exposed.length) env.push('', '# You gave an http:// address on another machine. Remove this line if you move to https.', 'HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1');

  // A service needs a path that will still be there tomorrow, which the npx cache is not.
  const fromNpx = /[\\/]_npx[\\/]/.test(deps.cliPath);
  const service = host !== 'claude-code' && !fromNpx && !deps.container;
  const unit = `[Unit]
Description=homebridge-events-mcp: wakes AI agents when something happens at home
After=network-online.target homebridge.service
Wants=network-online.target

[Service]
ExecStart=${sdExec(deps.nodePath)} ${sdExec(deps.cliPath)} ${serverArgs.map(sdExec).join(' ')}
User=${deps.user}
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=${sd(dir)}

[Install]
WantedBy=multi-user.target
`;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(envFile, `${env.join('\n')}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const files = [envFile, configFile];
  if (service) {
    writeFileSync(unitFile, unit, { mode: 0o644 });
    files.push(unitFile);
  }

  if (!password) steps.push(`Put the password of the Homebridge user "${user}" in ${envFile} (HOMEBRIDGE_PASSWORD=).`);
  steps.push(`Check everything:\n     homebridge-events-mcp doctor ${shellArgs}`);

  if (host === 'claude-code') {
    const snippet = JSON.stringify({ mcpServers: { 'homebridge-events': { command: 'homebridge-events-mcp', args: serverArgs } } }, null, 2);
    steps.push(`Add the server to .mcp.json in your project:\n\`\`\`json\n${snippet}\n\`\`\``);
    steps.push('Start Claude Code with the server loaded as a channel, so the home can wake the session:\n     claude --dangerously-load-development-channels server:homebridge-events');
  } else {
    const start = [deps.container ? 'Start it: start the container without arguments; it runs the server with this configuration.' : `Start it:\n     ${command}`];
    if (service) {
      start.push(`   or as a service that starts with the machine:\n     sudo cp ${sh(unitFile)} /etc/systemd/system/\n     sudo systemctl enable --now homebridge-events-mcp`);
    } else if (fromNpx && !deps.container) {
      start.push('   To run it as a service, install it for good first (npm install -g homebridge-events-mcp) and run init again from there.');
    }
    steps.push(start.join('\n'));
    if (host === 'openclaw') {
      steps.push(
        [
          'Connect OpenClaw (once, on the machine where it runs):',
          `     ${fromEnv('OPENCLAW_HOOK_TOKEN')}`,
          `     ${fromEnv(tokenEnv)}`,
          '     openclaw config set hooks.enabled true',
          '     openclaw config set hooks.token "$OPENCLAW_HOOK_TOKEN"',
          `     openclaw mcp add home --url http://127.0.0.1:8765/mcp --transport streamable-http --header "Authorization=Bearer $${tokenEnv}"`,
          '     openclaw mcp probe',
          `   If OpenClaw already has a hooks.token, write that value in ${envFile} as OPENCLAW_HOOK_TOKEN instead of changing OpenClaw.`,
        ].join('\n'),
      );
    } else if (host === 'hermes') {
      steps.push(
        [
          `Connect Hermes: add this to ~/.hermes/config.yaml, with ${tokenEnv} in Hermes' environment`,
          `   and, as the route's secret, the value of HERMES_ROUTE_SECRET from ${envFile}:`,
          '     mcp_servers:',
          '       home:',
          '         url: "http://127.0.0.1:8765/mcp"',
          '         headers:',
          `           Authorization: "Bearer \${${tokenEnv}}"`,
          '     platforms:',
          '       webhook:',
          '         enabled: true',
          '         extra:',
          '           port: 8644',
          '           routes:',
          '             home:',
          '               secret: "<HERMES_ROUTE_SECRET>"',
          '               prompt: "{text}"',
          '   Then: hermes mcp test home, and hermes gateway run.',
        ].join('\n'),
      );
    } else {
      steps.push(
        [
          `Connect your agent to http://127.0.0.1:8765/mcp with the header "Authorization: Bearer <${tokenEnv} from ${envFile}>".`,
          `   Wake-ups are POSTed as JSON to ${wakeUrl} with "Authorization: Bearer <WAKE_TOKEN>"; the field "text" is what the agent should read.`,
        ].join('\n'),
      );
    }
    steps.push(`Confirm that a wake-up really reaches the agent (this starts one agent run):\n     homebridge-events-mcp doctor ${shellArgs} --test-wake`);
  }
  steps.push(
    [`Tell your agent what you care about. For example:`, ...EXAMPLES.map((e) => `     ${e}`), ...(safety ? [`   A leak, smoke or carbon monoxide alarm already wakes it: that watch is in ${path.basename(configFile)}.`] : [])].join('\n'),
  );

  const text = [
    'Wrote:',
    ...files.map((f) => `  ${f}`),
    '',
    ...(deps.container
      ? ['This is a container: run the commands below with the same image and the same /data volume,', 'for example: docker run --rm -v homebridge-events:/data <image> doctor …', '']
      : []),
    ...(exposed.length
      ? [`Note: with the addresses you gave, ${exposed.join(' and ')}. That is normal on a home network and never`, `acceptable across the internet. ${path.basename(envFile)} records that you accept it (HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1).`, '']
      : []),
    'Next:',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
  ].join('\n');
  return { files, text };
}
