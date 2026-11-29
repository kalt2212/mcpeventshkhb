import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { init, INIT_USAGE } from '../src/setup.js';

describe('init', () => {
  let dir: string;
  const run = (argv: string[], env: Record<string, string> = {}, cliPath = '/usr/lib/node_modules/homebridge-events-mcp/dist/cli.js') =>
    init(['--dir', dir, ...argv], { env, homedir: '/home/pi', cliPath, nodePath: '/usr/bin/node', user: 'pi' });
  const read = (name: string) => readFileSync(path.join(dir, name), 'utf8');
  const envOf = (name = 'server.env') => Object.fromEntries(read(name).split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  /** Loads what init wrote exactly as the server would. */
  const load = (extra: string[] = []) =>
    loadConfig(['--http', '--env-file', path.join(dir, 'server.env'), '--config', path.join(dir, 'agents.json'), '--state', path.join(dir, 'state.json'), ...extra], {}, (p) => readFileSync(p, 'utf8'));

  beforeEach(() => {
    dir = path.join(mkdtempSync(path.join(tmpdir(), 'hbe-init-')), 'conf');
  });
  afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

  it('sets up OpenClaw: files the server accepts as they are, with secrets only the owner can read', () => {
    const { text, files } = run(['--for', 'openclaw'], { HOMEBRIDGE_PASSWORD: 'hunter2-pw' });
    expect(files.map((f) => path.basename(f)).sort()).toEqual(['agents.json', 'homebridge-events-mcp.service', 'server.env']);
    expect(statSync(path.join(dir, 'server.env')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    const config = load();
    expect(config.url).toBe('http://127.0.0.1:8581');
    expect(config.username).toBe('admin');
    expect(config.password).toBe('hunter2-pw');
    expect(config.statePath).toBe(path.join(dir, 'state.json'));
    const env = envOf();
    expect([...config.http!.agents.entries()]).toEqual([[env.HB_TOKEN_OPENCLAW, { name: 'openclaw', role: 'control' }]]);
    const wake = config.http!.wake.get('openclaw')!;
    expect(wake.target).toEqual({ type: 'openclaw', url: 'http://127.0.0.1:18789/hooks/wake', token: env.OPENCLAW_HOOK_TOKEN });
    // The alarms nobody should have to remember to ask for.
    expect(wake.watches).toEqual([{ event: 'sensor.triggered', arguments: { kinds: ['leak', 'smoke', 'co'] }, note: expect.stringMatching(/tell the user right away/i) }]);

    expect(env.HB_TOKEN_OPENCLAW!.length).toBeGreaterThanOrEqual(32);
    expect(env.OPENCLAW_HOOK_TOKEN!.length).toBeGreaterThanOrEqual(32);
    expect(env.HB_TOKEN_OPENCLAW).not.toBe(env.OPENCLAW_HOOK_TOKEN);

    // The instructions never show a secret, and say exactly what to run.
    for (const secret of [env.HB_TOKEN_OPENCLAW!, env.OPENCLAW_HOOK_TOKEN!, 'hunter2-pw']) expect(text).not.toContain(secret);
    expect(text).toContain(`homebridge-events-mcp doctor --http --env-file ${dir}/server.env --config ${dir}/agents.json --state ${dir}/state.json`);
    expect(text).toMatch(/openclaw config set hooks\.token "\$OPENCLAW_HOOK_TOKEN"/);
    expect(text).toMatch(/openclaw mcp add home --url http:\/\/127\.0\.0\.1:8765\/mcp --transport streamable-http --header "Authorization=Bearer \$HB_TOKEN_OPENCLAW"/);
    // Only the two tokens are read out of the file; it is never sourced, so the shell never gets to
    // interpret the password in it.
    expect(text).toContain(`OPENCLAW_HOOK_TOKEN=$(sed -n 's/^OPENCLAW_HOOK_TOKEN=//p' ${dir}/server.env)`);
    expect(text).toContain(`HB_TOKEN_OPENCLAW=$(sed -n 's/^HB_TOKEN_OPENCLAW=//p' ${dir}/server.env)`);
    expect(text).not.toMatch(/set -a|\. \//);
    expect(text).not.toMatch(/HOMEBRIDGE_PASSWORD=/);
  });

  it('leaves the password for the owner to fill in when it is not in the environment, and says so first', () => {
    const { text } = run(['--for', 'openclaw', '--homebridge-url', 'http://192.168.1.10:8581/', '--homebridge-user', 'adri']);
    expect(envOf()).toMatchObject({ HOMEBRIDGE_URL: 'http://192.168.1.10:8581', HOMEBRIDGE_USERNAME: 'adri', HOMEBRIDGE_PASSWORD: '' });
    expect(text).toMatch(/1\. Put the password of the Homebridge user "adri" in .*server\.env \(HOMEBRIDGE_PASSWORD=\)/);
    expect(() => load()).toThrow(/HOMEBRIDGE_PASSWORD is not set/);
  });

  it('records the owner\'s consent when the address given means a password crosses the home network unencrypted', () => {
    const { text } = run(['--for', 'openclaw', '--homebridge-url', 'http://192.168.1.10:8581'], { HOMEBRIDGE_PASSWORD: 'pw' });
    expect(envOf().HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP).toBe('1');
    expect(text).toMatch(/travels unencrypted.*192\.168\.1\.10.*HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1/s);
    // What init wrote starts as it is.
    expect(load().url).toBe('http://192.168.1.10:8581');
    rmSync(dir, { recursive: true, force: true });
    // On the same machine there is nothing to consent to.
    const local = run(['--for', 'openclaw'], { HOMEBRIDGE_PASSWORD: 'pw' });
    expect(envOf().HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP).toBeUndefined();
    expect(local.text).not.toMatch(/unencrypted/);
    rmSync(dir, { recursive: true, force: true });
    // The same for a wake-up address on another machine.
    run(['--for', 'webhook', '--wake-url', 'http://192.168.1.30:9000/wake'], { HOMEBRIDGE_PASSWORD: 'pw' });
    expect(envOf().HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP).toBe('1');
    expect(load().http!.wake.size).toBe(1);
  });

  it('writes a systemd unit that runs the installed program as the current user and may only write its own folder', () => {
    run(['--for', 'openclaw']);
    const unit = read('homebridge-events-mcp.service');
    expect(unit).toContain(`ExecStart=/usr/bin/node /usr/lib/node_modules/homebridge-events-mcp/dist/cli.js --http --env-file ${dir}/server.env --config ${dir}/agents.json --state ${dir}/state.json`);
    expect(unit).toMatch(/^User=pi$/m);
    expect(unit).toMatch(/^Restart=always$/m);
    expect(unit).toContain(`ReadWritePaths=${dir}`);
    expect(unit).toMatch(/^WantedBy=multi-user\.target$/m);
  });

  it('does not write a service that would point into the npx cache', () => {
    const { text, files } = run(['--for', 'openclaw'], {}, '/home/pi/.npm/_npx/abc123/node_modules/homebridge-events-mcp/dist/cli.js');
    expect(files.map((f) => path.basename(f))).not.toContain('homebridge-events-mcp.service');
    expect(text).toMatch(/npm install -g/);
  });

  it('inside a container, leaves systemd out and says how to run the next commands', () => {
    const { text, files } = init(['--dir', dir, '--for', 'openclaw'], { env: {}, homedir: '/home/node', cliPath: '/app/dist/cli.js', nodePath: '/usr/local/bin/node', user: 'node', container: true });
    expect(files.map((f) => path.basename(f)).sort()).toEqual(['agents.json', 'server.env']);
    expect(text).not.toMatch(/systemctl|\.service/);
    expect(text).toMatch(/This is a container: run the commands below with the same image and the same \/data volume/);
    expect(text).toMatch(/start the container/i);
  });

  it('sets up Hermes with a signing secret in the form Hermes expects', () => {
    const { text } = run(['--for', 'hermes', '--agent', 'casa'], { HOMEBRIDGE_PASSWORD: 'pw with spaces #1' });
    const env = envOf();
    expect(env.HERMES_ROUTE_SECRET).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const loaded = load(['--port', '9000']);
    // A password with spaces and a "#" comes back whole.
    expect(loaded.password).toBe('pw with spaces #1');
    const wake = loaded.http!.wake.get('casa')!;
    expect(wake.target).toEqual({ type: 'hermes', url: 'http://127.0.0.1:8644/webhooks/home', secret: env.HERMES_ROUTE_SECRET });
    expect(text).toMatch(/mcp_servers:\n\s+home:\n\s+url: "http:\/\/127\.0\.0\.1:8765\/mcp"/);
    expect(text).toMatch(/Authorization: "Bearer \$\{HB_TOKEN_CASA\}"/);
    expect(text).toMatch(/routes:\n\s+home:/);
    expect(text).not.toContain(env.HERMES_ROUTE_SECRET);
  });

  it('sets up any other agent host that can be woken with an HTTP request', () => {
    expect(() => run(['--for', 'webhook'])).toThrow(/--wake-url/);
    run(['--for', 'webhook', '--wake-url', 'http://127.0.0.1:9999/wake', '--role', 'read'], { HOMEBRIDGE_PASSWORD: 'pw' });
    const config = load();
    expect([...config.http!.agents.values()]).toEqual([{ name: 'agent', role: 'read' }]);
    expect(config.http!.wake.get('agent')!.target).toEqual({ type: 'webhook', url: 'http://127.0.0.1:9999/wake', token: envOf().WAKE_TOKEN });
  });

  it('keeps a folder with spaces in one piece, in the commands it prints and in the service', () => {
    const spaced = path.join(path.dirname(dir), 'Home Events');
    const { text } = init(['--dir', spaced, '--for', 'openclaw'], { env: { HOMEBRIDGE_PASSWORD: 'pw' }, homedir: '/home/pi', cliPath: '/opt/my apps/cli.js', nodePath: '/usr/bin/node', user: 'pi' });
    expect(text).toContain(`homebridge-events-mcp doctor --http --env-file '${spaced}/server.env' --config '${spaced}/agents.json' --state '${spaced}/state.json'`);
    expect(text).toContain(`sudo cp '${spaced}/homebridge-events-mcp.service' /etc/systemd/system/`);
    const unit = readFileSync(path.join(spaced, 'homebridge-events-mcp.service'), 'utf8');
    expect(unit).toContain(`ExecStart=/usr/bin/node "/opt/my apps/cli.js" --http --env-file "${spaced}/server.env" --config "${spaced}/agents.json" --state "${spaced}/state.json"`);
    expect(unit).toContain(`ReadWritePaths="${spaced}"`);
  });

  it('keeps a "$" in a path as it is in the service, where systemd would expand it on the command line', () => {
    const odd = path.join(path.dirname(dir), 'home ${MISSING} 100%');
    init(['--dir', odd, '--for', 'openclaw'], { env: { HOMEBRIDGE_PASSWORD: 'pw' }, homedir: '/home/pi', cliPath: '/opt/$apps/cli.js', nodePath: '/usr/bin/node', user: 'pi' });
    const unit = readFileSync(path.join(odd, 'homebridge-events-mcp.service'), 'utf8');
    // On the command line a literal "$" is written "$$", and "%" is written "%%".
    const onCommandLine = odd.replace('${MISSING}', () => '$${MISSING}').replace('100%', '100%%');
    expect(unit).toContain(`ExecStart=/usr/bin/node "/opt/$$apps/cli.js" --http --env-file "${onCommandLine}/server.env" --config "${onCommandLine}/agents.json" --state "${onCommandLine}/state.json"`);
    // A path setting expands "%" only.
    expect(unit).toContain(`ReadWritePaths="${odd.replace('100%', '100%%')}"`);
  });

  it('writes a password with shell characters so that every reader gets the same value', () => {
    for (const password of ['$HOME and `id`', 'it\'s "quoted" $x', 'a\\b #c']) {
      rmSync(dir, { recursive: true, force: true });
      run(['--for', 'openclaw'], { HOMEBRIDGE_PASSWORD: password });
      expect(load(['--port', '9000']).password, password).toBe(password);
    }
  });

  it('for Claude Code, grants exactly the role that was asked for, or refuses', () => {
    // A single stdio agent can be control (the default) or security; there is no read-only one to give.
    expect(() => run(['--for', 'claude-code', '--role', 'read'])).toThrow(/--role read is not available for claude-code/);
    expect(existsSync(dir)).toBe(false);
    const { text } = run(['--for', 'claude-code', '--role', 'security'], { HOMEBRIDGE_PASSWORD: 'pw' });
    const snippet = JSON.parse(/```json\n([\s\S]*?)```/.exec(text)![1]!);
    const args: string[] = snippet.mcpServers['homebridge-events'].args;
    expect(args).toContain('--allow-security-control');
    expect(loadConfig(args, {}, (p) => readFileSync(p, 'utf8')).agent.role).toBe('security');
  });

  it('sets up Claude Code without a shared server', () => {
    const { text, files } = run(['--for', 'claude-code'], { HOMEBRIDGE_PASSWORD: 'pw' });
    expect(files.map((f) => path.basename(f)).sort()).toEqual(['server.env', 'watches.json']);
    const config = loadConfig(['--env-file', path.join(dir, 'server.env'), '--config', path.join(dir, 'watches.json'), '--state', path.join(dir, 'state.json')], {}, (p) => readFileSync(p, 'utf8'));
    expect(config.watches).toHaveLength(1);
    expect(config.http).toBeUndefined();
    const snippet = JSON.parse(/```json\n([\s\S]*?)```/.exec(text)![1]!);
    expect(snippet.mcpServers['homebridge-events']).toEqual({
      command: 'homebridge-events-mcp',
      args: ['--env-file', `${dir}/server.env`, '--config', `${dir}/watches.json`, '--state', `${dir}/state.json`],
    });
    expect(text).toMatch(/claude --dangerously-load-development-channels server:homebridge-events/);
  });

  it('can leave the alarm watch out', () => {
    run(['--for', 'openclaw', '--no-safety-watches'], { HOMEBRIDGE_PASSWORD: 'pw' });
    expect(load(['--port', '9000']).http!.wake.get('openclaw')!.watches).toEqual([]);
  });

  it('never overwrites an existing setup unless told to', () => {
    run(['--for', 'openclaw']);
    const before = read('server.env');
    expect(() => run(['--for', 'openclaw'])).toThrow(/already exists.*--force/s);
    expect(read('server.env')).toBe(before);
    writeFileSync(path.join(dir, 'state.json'), '{"keep":"me"}');
    run(['--for', 'openclaw', '--force']);
    expect(read('server.env')).not.toBe(before);
    // Starting over does not throw away the watches the agents had.
    expect(read('state.json')).toBe('{"keep":"me"}');
  });

  it('rejects what it does not understand, saying what is valid', () => {
    const bad = (argv: string[]) => {
      try {
        run(argv);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as Error).message;
      }
      throw new Error('expected a ConfigError');
    };
    expect(bad([])).toMatch(/--for is required: openclaw, hermes, claude-code or webhook/);
    expect(bad(['--for', 'siri'])).toMatch(/--for must be one of: openclaw, hermes, claude-code, webhook/);
    expect(bad(['--for', 'openclaw', '--agent', 'no spaces'])).toMatch(/--agent must be/);
    expect(bad(['--for', 'openclaw', '--role', 'root'])).toMatch(/--role must be one of: read, control, security/);
    expect(bad(['--for', 'openclaw', '--homebridge-url', 'hb:8581'])).toMatch(/--homebridge-url must start with http/);
    expect(bad(['--for', 'openclaw', '--password', 'x'])).toMatch(/Unknown option --password/);
    expect(existsSync(dir)).toBe(false);
    expect(INIT_USAGE).toMatch(/--for <openclaw\|hermes\|claude-code\|webhook>/);
  });

  it('uses a folder in the home directory when none is given', () => {
    const home = path.dirname(dir);
    const { files } = init(['--for', 'openclaw'], { env: {}, homedir: home, cliPath: '/x/cli.js', nodePath: '/usr/bin/node', user: 'pi' });
    expect(files).toContain(path.join(home, '.homebridge-events-mcp', 'server.env'));
  });
});
