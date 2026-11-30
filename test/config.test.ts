import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const env = { HOMEBRIDGE_URL: 'http://127.0.0.1:8581', HOMEBRIDGE_USERNAME: 'admin', HOMEBRIDGE_PASSWORD: 'pw' };
const file = (content: string) => () => content;
const messageOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('expected a ConfigError');
};

describe('loadConfig', () => {
  it('reads the environment with safe defaults', () => {
    expect(loadConfig([], env)).toEqual({ url: 'http://127.0.0.1:8581', username: 'admin', password: 'pw', agent: { name: 'local', role: 'control' }, channel: true, protectedAccessories: [], numericSteps: {}, watches: [], allowedCallbackHosts: [] });
  });
  it('names the missing variable', () => {
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_URL: '' }))).toMatch(/^HOMEBRIDGE_URL is not set/);
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_PASSWORD: undefined }))).toMatch(/^HOMEBRIDGE_PASSWORD is not set/);
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_URL: 'hb:8581' }))).toMatch(/must start with http/);
  });
  it('refuses HTTP mode without a real token', () => {
    expect(messageOf(() => loadConfig(['--http'], env))).toMatch(/HOMEBRIDGE_EVENTS_TOKEN/);
    expect(messageOf(() => loadConfig(['--http'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'short' }))).toMatch(/at least 16/);
    expect(loadConfig(['--http', '--port', '9000'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) }).http).toEqual({ host: '127.0.0.1', port: 9000, publicHosts: [], urlTokens: new Map(), wake: new Map(), agents: new Map([['x'.repeat(24), { name: 'default', role: 'control' }]]) });
  });
  it('reads comments and quotes in an env file the way people write them', () => {
    const text = ['HOMEBRIDGE_URL=http://127.0.0.1:8581 # the UI', 'HOMEBRIDGE_USERNAME= # filled in below', 'HOMEBRIDGE_USERNAME=admin', 'HOMEBRIDGE_PASSWORD="my pass #1" # quoted, so kept whole', 'EMPTY=# nothing', "SINGLE='a # b'"].join('\n');
    const c = loadConfig(['--env-file', 'x.env'], {}, () => text);
    expect(c.url).toBe('http://127.0.0.1:8581');
    expect(c.username).toBe('admin');
    expect(c.password).toBe('my pass #1');
    // A value that is only a comment is empty, not the comment.
    expect(messageOf(() => loadConfig(['--env-file', 'x.env'], {}, () => 'HOMEBRIDGE_URL= # todo\nHOMEBRIDGE_USERNAME=a\nHOMEBRIDGE_PASSWORD=b'))).toMatch(/HOMEBRIDGE_URL is not set/);
  });
  describe('credentials over plain HTTP to another machine', () => {
    const lan = { ...env, HOMEBRIDGE_URL: 'http://192.168.1.10:8581' };
    const allow = { HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP: '1' };
    const wakeFile = (wake: unknown) => file(JSON.stringify({ agents: [{ name: 'claw', tokenEnv: 'T', role: 'control', wake }] }));
    const secrets = { T: 't'.repeat(20), HOOK: 'hook-token', SIGN: 'whsec_abc' };

    it('are refused unless the owner allows them, naming what would be exposed', () => {
      const message = messageOf(() => loadConfig([], lan));
      expect(message).toMatch(/the Homebridge password would travel unencrypted to http:\/\/192\.168\.1\.10:8581/);
      expect(message).toMatch(/--allow-plain-http/);
      expect(message).toMatch(/HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1/);
      expect(loadConfig(['--allow-plain-http'], lan).url).toBe('http://192.168.1.10:8581');
      expect(loadConfig([], { ...lan, ...allow }).url).toBe('http://192.168.1.10:8581');
      // The choice can live in the env file, next to the address it is about.
      expect(loadConfig(['--env-file', 'e'], {}, () => 'HOMEBRIDGE_URL=http://192.168.1.10:8581\nHOMEBRIDGE_USERNAME=a\nHOMEBRIDGE_PASSWORD=b\nHOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1').url).toBe('http://192.168.1.10:8581');
    });

    it('are not in question on this machine, nor over https', () => {
      for (const url of ['http://127.0.0.1:8581', 'http://127.0.0.2:8581', 'http://127.255.255.254:8581', 'http://localhost:8581', 'http://[::1]:8581', 'https://homebridge.example.com']) {
        expect(loadConfig([], { ...env, HOMEBRIDGE_URL: url }).url, url).toBe(url);
      }
      // A name or address that only looks like it is still another machine.
      for (const url of ['http://127.0.0.1.example.com:8581', 'http://128.0.0.1:8581']) {
        expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_URL: url })), url).toMatch(/would travel unencrypted/);
      }
    });

    it('cover the token of a wake-up target, but not a target that is only signed', () => {
      const load = (wake: unknown, extra: Record<string, string> = {}) => loadConfig(['--http', '--config', 'c.json'], { ...env, ...secrets, ...extra }, wakeFile(wake));
      const openclaw = { type: 'openclaw', url: 'http://192.168.1.20:18789/hooks/wake', tokenEnv: 'HOOK' };
      expect(messageOf(() => load(openclaw))).toMatch(/the wake-up token of agent "claw" would travel unencrypted to http:\/\/192\.168\.1\.20:18789/);
      expect(load(openclaw, allow).http!.wake.get('claw')!.target.url).toBe(openclaw.url);
      expect(messageOf(() => load({ type: 'webhook', url: 'http://192.168.1.20:9000/hook', tokenEnv: 'HOOK' }))).toMatch(/would travel unencrypted/);
      // Nothing secret is sent to these.
      expect(load({ type: 'hermes', url: 'http://192.168.1.20:8644/webhooks/casa', secretEnv: 'SIGN' }).http!.wake.size).toBe(1);
      expect(load({ type: 'webhook', url: 'http://192.168.1.20:9000/hook' }).http!.wake.size).toBe(1);
      expect(load({ ...openclaw, url: 'http://127.0.0.1:18789/hooks/wake' }).http!.wake.size).toBe(1);
    });

    it('cover the token a bridge sends to the shared server', () => {
      const token = { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) };
      expect(messageOf(() => loadConfig(['--connect', 'http://192.168.1.5:8765/mcp'], token))).toMatch(/this agent's token would travel unencrypted to http:\/\/192\.168\.1\.5:8765/);
      expect(loadConfig(['--connect', 'http://192.168.1.5:8765/mcp', '--allow-plain-http'], token).bridge!.url).toBe('http://192.168.1.5:8765/mcp');
      expect(loadConfig(['--connect', 'http://127.0.0.1:8765/mcp'], token).bridge!.url).toBe('http://127.0.0.1:8765/mcp');
      expect(loadConfig(['--connect', 'https://casa.example.com/mcp'], token).bridge!.url).toBe('https://casa.example.com/mcp');
    });
  });

  it('lets the owner say which delivery id a cloud agent expects', () => {
    const agents = (extra: Record<string, unknown>) => file(JSON.stringify({ agents: [{ name: 'gpt', tokenEnv: 'T', role: 'read', ...extra }] }));
    const load = (extra: Record<string, unknown>, argv: string[] = []) => loadConfig(['--http', '--config', 'c.json', ...argv], { ...env, T: 't'.repeat(20) }, agents(extra));
    expect([...load({ webhookId: 'event' }).http!.agents.values()][0]).toEqual({ name: 'gpt', role: 'read', webhookId: 'event' });
    expect([...load({ webhookId: 'message' }).http!.agents.values()][0]).toEqual({ name: 'gpt', role: 'read' });
    expect(messageOf(() => load({ webhookId: 'uuid' }))).toMatch(/webhookId must be "message" or "event"/);
    // With a single agent and no file, a flag says the same.
    const single = loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--webhook-id', 'event'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(40) });
    expect([...single.http!.agents.values()][0]).toMatchObject({ name: 'default', webhookId: 'event' });
    expect(messageOf(() => loadConfig(['--http', '--webhook-id', 'nope'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(40) }))).toMatch(/--webhook-id must be "message" or "event"/);
  });

  it('keeps watches in a state file only when asked', () => {
    expect(loadConfig(['--state', '/var/lib/hbe/state.json'], env).statePath).toBe('/var/lib/hbe/state.json');
    expect(loadConfig([], env)).not.toHaveProperty('statePath');
    expect(loadConfig(['--connect', 'http://127.0.0.1:8765/mcp', '--state', 's.json'], { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) }).statePath).toBe('s.json');
    expect(messageOf(() => loadConfig(['--state'], env))).toMatch(/--state needs a value/);
    expect(messageOf(() => loadConfig(['--state', 's.json', '--no-channel'], env))).toMatch(/--state keeps watches, and --no-channel means there are none/);
  });
  it('reads flags', () => {
    expect(loadConfig(['--allow-security-control', '--agent', 'salon'], env).agent).toEqual({ name: 'salon', role: 'security' });
    expect(messageOf(() => loadConfig(['--agent', 'not valid!'], env))).toMatch(/--agent must be/);
    expect(messageOf(() => loadConfig(['--frobnicate'], env))).toMatch(/Unknown option --frobnicate/);
    expect(messageOf(() => loadConfig(['--port', 'abc'], env))).toMatch(/--port must be/);
    expect(messageOf(() => loadConfig(['--config'], env))).toMatch(/--config needs a value/);
  });
  it('reads the config file', () => {
    const c = loadConfig(
      ['--config', 'c.json'],
      env,
      file(JSON.stringify({ protected: ['Garage Relay'], numericSteps: { CurrentTemperature: 0.5 }, watches: [{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'call me' }] })),
    );
    expect(c.protectedAccessories).toEqual(['Garage Relay']);
    expect(c.numericSteps).toEqual({ CurrentTemperature: 0.5 });
    expect(c.watches).toEqual([{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'call me' }]);
  });
  it('reports config file problems with the path and the reason', () => {
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{nope')))).toMatch(/Could not read config file c\.json/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"wathces":[]}')))).toMatch(/unknown key "wathces".*Valid keys/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"watches":[{"event":"door.opened"}]}')))).toMatch(/watches\[0\]: Unknown event type/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"numericSteps":{"X":0}}')))).toMatch(/positive numbers/);
  });

  it('reads named agents with their own tokens and roles for the shared server', () => {
    const agents = [
      { name: 'salon', tokenEnv: 'T_SALON', role: 'control' },
      { name: 'guardia', tokenEnv: 'T_GUARDIA', role: 'security' },
      { name: 'informes', tokenEnv: 'T_INFORMES', role: 'read' },
    ];
    const tokens = { T_SALON: 'salon-secret-0123456', T_GUARDIA: 'guardia-secret-01234', T_INFORMES: 'informes-secret-0123' };
    const c = loadConfig(['--http', '--config', 'c.json'], { ...env, ...tokens }, file(JSON.stringify({ agents })));
    expect([...c.http!.agents.entries()]).toEqual([
      ['salon-secret-0123456', { name: 'salon', role: 'control' }],
      ['guardia-secret-01234', { name: 'guardia', role: 'security' }],
      ['informes-secret-0123', { name: 'informes', role: 'read' }],
    ]);
    const bad = (list: unknown, extra: Record<string, string> = tokens) => messageOf(() => loadConfig(['--http', '--config', 'c.json'], { ...env, ...extra }, file(JSON.stringify({ agents: list }))));
    expect(bad([{ name: 'salon', tokenEnv: 'T_SALON', role: 'admin' }])).toMatch(/role must be one of: read, control, security/);
    expect(bad([agents[0], { ...agents[1], name: 'salon' }])).toMatch(/used twice/);
    expect(bad([agents[0], { ...agents[1], tokenEnv: 'T_SALON' }])).toMatch(/same token as another agent/);
    expect(bad([{ name: 'x', tokenEnv: 'T_MISSING', role: 'read' }])).toMatch(/T_MISSING must hold a secret/);
    expect(bad([{ name: 'x', tokenEnv: 'literal token value', role: 'read' }])).toMatch(/NAME of an environment variable/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], { ...env, ...tokens }, file(JSON.stringify({ agents }))))).toMatch(/start it with --http/);
  });
  it('opens to the internet only when asked, and keeps cloud agents read-only unless told otherwise', () => {
    const token = { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(40) };
    expect(loadConfig(['--http'], token).http!.publicHosts).toEqual([]);
    const open = loadConfig(['--http', '--public-host', 'Casa.Example.com', '--allowed-callback-host', 'hooks.example.com'], token).http!;
    expect(open.publicHosts).toEqual(['casa.example.com']);
    expect([...open.agents.values()][0]).toEqual({ name: 'default', role: 'control' });
    expect([...loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--allow-cloud-control'], token).http!.agents.values()][0]).toEqual({ name: 'default', role: 'control', cloudControl: true });
    expect(messageOf(() => loadConfig(['--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com'], token))).toMatch(/add --http/);
    expect(messageOf(() => loadConfig(['--http', '--allow-cloud-control'], token))).toMatch(/together with --public-host/);
    expect(messageOf(() => loadConfig(['--http', '--public-host', 'https://casa.example.com/mcp'], token))).toMatch(/bare hostname/);
    const agents = [{ name: 'gpt', tokenEnv: 'T_GPT', urlTokenEnv: 'U_GPT', role: 'control', cloudControl: true }];
    const both = { ...env, T_GPT: 'g'.repeat(40), U_GPT: 'u'.repeat(40) };
    const c = loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--config', 'c.json'], both, file(JSON.stringify({ agents })));
    expect([...c.http!.agents.values()]).toEqual([{ name: 'gpt', role: 'control', cloudControl: true }]);
    expect([...c.http!.urlTokens.entries()]).toEqual([['u'.repeat(40), { name: 'gpt', role: 'control', cloudControl: true }]]);
    const sameSecret = () => loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--config', 'c.json'], { ...both, U_GPT: 'g'.repeat(40) }, file(JSON.stringify({ agents })));
    expect(messageOf(sameSecret)).toMatch(/different secret from every bearer token/);
    const shortUrl = () => loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--config', 'c.json'], { ...both, U_GPT: 'short' }, file(JSON.stringify({ agents })));
    expect(messageOf(shortUrl)).toMatch(/at least 32 characters/);
    const single = { ...token, HOMEBRIDGE_EVENTS_URL_TOKEN: 'z'.repeat(40) };
    expect([...loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com'], single).http!.urlTokens.keys()]).toEqual(['z'.repeat(40)]);
    expect(messageOf(() => loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com'], { ...token, HOMEBRIDGE_EVENTS_URL_TOKEN: 'x'.repeat(40) }))).toMatch(/different secret/);
    expect(messageOf(() => loadConfig(['--http'], single))).toMatch(/only applies together with --public-host/);
    const ignored = () => loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'hooks.example.com', '--config', 'c.json'], { ...both, HOMEBRIDGE_EVENTS_URL_TOKEN: 'z'.repeat(40) }, file(JSON.stringify({ agents })));
    expect(messageOf(ignored)).toMatch(/HOMEBRIDGE_EVENTS_URL_TOKEN is for the single default agent/);
  });
  it('reads how to wake each agent, with secrets taken from the environment', () => {
    const agents = [
      { name: 'claw', tokenEnv: 'T_CLAW', role: 'control', wake: { type: 'openclaw', url: 'http://127.0.0.1:18789/hooks/wake', tokenEnv: 'CLAW_HOOK', agentId: 'main', watches: [{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'alert' }] } },
      { name: 'hermes', tokenEnv: 'T_HERMES', role: 'read', wake: { type: 'hermes', url: 'http://127.0.0.1:8644/webhooks/casa', secretEnv: 'HERMES_ROUTE' } },
      { name: 'other', tokenEnv: 'T_OTHER', role: 'read', wake: { type: 'webhook', url: 'http://127.0.0.1:9000/hook' } },
    ];
    const secrets = { T_CLAW: 'c'.repeat(20), T_HERMES: 'h'.repeat(20), T_OTHER: 'o'.repeat(20), CLAW_HOOK: 'hook-token', HERMES_ROUTE: 'whsec_abc' };
    const load = (list: unknown, extra: Record<string, string | undefined> = {}) => loadConfig(['--http', '--config', 'c.json'], { ...env, ...secrets, ...extra }, file(JSON.stringify({ agents: list })));
    const wake = load(agents).http!.wake;
    expect(wake.get('claw')).toEqual({
      target: { type: 'openclaw', url: 'http://127.0.0.1:18789/hooks/wake', token: 'hook-token', agentId: 'main' },
      watches: [{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'alert' }],
      secretEnv: 'CLAW_HOOK',
    });
    expect(wake.get('hermes')).toEqual({ target: { type: 'hermes', url: 'http://127.0.0.1:8644/webhooks/casa', secret: 'whsec_abc' }, watches: [], secretEnv: 'HERMES_ROUTE' });
    expect(wake.get('other')).toEqual({ target: { type: 'webhook', url: 'http://127.0.0.1:9000/hook' }, watches: [] });
    const bad = (w: unknown, extra?: Record<string, string | undefined>) => messageOf(() => load([{ ...agents[0], wake: w }], extra));
    expect(bad({ type: 'telegram', url: 'http://x' })).toMatch(/type must be one of: openclaw, hermes, webhook/);
    expect(bad({ type: 'openclaw', url: 'http://x' })).toMatch(/needs "tokenEnv"/);
    expect(bad({ type: 'hermes', url: 'http://x' })).toMatch(/needs "secretEnv"/);
    expect(bad({ type: 'openclaw', url: 'ftp://x', tokenEnv: 'CLAW_HOOK' })).toMatch(/url must be an http/);
    expect(bad({ type: 'openclaw', url: 'http://[', tokenEnv: 'CLAW_HOOK' })).toMatch(/url must be an http/);
    expect(bad({ type: 'openclaw', url: 'http://x', tokenEnv: 'the actual token' })).toMatch(/NAME of an environment variable/);
    expect(bad({ type: 'openclaw', url: 'http://x', tokenEnv: 'CLAW_HOOK' }, { CLAW_HOOK: undefined })).toMatch(/CLAW_HOOK is not set/);
    expect(bad({ type: 'openclaw', url: 'http://x', tokenEnv: 'CLAW_HOOK', token: 'inline' })).toMatch(/unknown key "token"/);
    expect(bad({ type: 'openclaw', url: 'http://x', tokenEnv: 'CLAW_HOOK', watches: [{ event: 'door.opened' }] })).toMatch(/watches\[0\]: Unknown event type/);
  });
  it('reads settings from an env file, for hosts that cannot pass environment variables', () => {
    const files: Record<string, string> = {
      'casa.env': ['# Homebridge', 'HOMEBRIDGE_URL=http://127.0.0.1:8581', 'export HOMEBRIDGE_USERNAME="admin"', "HOMEBRIDGE_PASSWORD='p=w #1'", '', 'IGNORED LINE'].join('\n'),
    };
    const read = (p: string) => files[p] ?? (() => { throw new Error('ENOENT'); })();
    const c = loadConfig(['--env-file', 'casa.env'], {}, read);
    expect(c).toMatchObject({ url: 'http://127.0.0.1:8581', username: 'admin', password: 'p=w #1' });
    // The real environment wins over the file.
    expect(loadConfig(['--env-file', 'casa.env'], { HOMEBRIDGE_USERNAME: 'other' }, read).username).toBe('other');
    expect(messageOf(() => loadConfig(['--env-file', 'nope.env'], {}, read))).toMatch(/Could not read env file nope\.env/);
    // Comments after a value, a variable that is set but empty, and a second file.
    files['b.env'] = ['HOMEBRIDGE_URL=https://second.example:8581   # the one upstairs', 'HOMEBRIDGE_USERNAME="quoted" # trailing', "HOMEBRIDGE_PASSWORD=has#hash"].join('\n');
    const b = loadConfig(['--env-file', 'casa.env', '--env-file', 'b.env'], { HOMEBRIDGE_USERNAME: '' }, read);
    expect(b).toMatchObject({ url: 'https://second.example:8581', username: 'quoted', password: 'has#hash' });
    expect(messageOf(() => loadConfig(['--env-file'], {}, read))).toMatch(/--env-file needs a value/);
  });
  it('can turn the channel off for hosts that would never deliver its events', () => {
    expect(loadConfig([], env).channel).toBe(true);
    expect(loadConfig(['--no-channel'], env).channel).toBe(false);
    expect(messageOf(() => loadConfig(['--no-channel', '--config', 'c.json'], env, file('{"watches":[{"event":"sensor.triggered"}]}')))).toMatch(/"watches" need the channel/);
  });
  it('reads bridge mode, which needs no Homebridge credentials', () => {
    const c = loadConfig(['--connect', 'http://127.0.0.1:8765/mcp', '--agent', 'salon'], { HOMEBRIDGE_EVENTS_TOKEN: 'salon-secret-0123456' });
    expect(c.bridge).toEqual({ url: 'http://127.0.0.1:8765/mcp', token: 'salon-secret-0123456' });
    expect(messageOf(() => loadConfig(['--connect', 'http://x/mcp'], {}))).toMatch(/needs HOMEBRIDGE_EVENTS_TOKEN/);
    expect(messageOf(() => loadConfig(['--connect', 'localhost:8765'], { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(20) }))).toMatch(/must be an http/);
    expect(messageOf(() => loadConfig(['--connect', 'http://x/mcp', '--http'], { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(20) }))).toMatch(/cannot be combined/);
    expect(messageOf(() => loadConfig(['--connect', 'http://x/mcp', '--no-channel'], { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(20) }))).toMatch(/--no-channel does not apply to --connect/);
  });
});

describe('callback host allowlist (Finding 3)', () => {
  const hosts = { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) };
  it('refuses --public-host without an allowlist (fail-closed)', () => {
    expect(messageOf(() => loadConfig(['--http', '--public-host', 'casa.example.com'], hosts))).toMatch(/needs an allowlist/);
  });
  it('treats a blank environment allowlist as no allowlist', () => {
    expect(messageOf(() => loadConfig(['--http', '--public-host', 'casa.example.com'], { ...hosts, HOMEBRIDGE_EVENTS_ALLOWED_CALLBACK_HOSTS: ' , ' }))).toMatch(/needs an allowlist/);
  });
  it('reads the allowlist from the flag and from the environment, lowercased', () => {
    expect(loadConfig(['--http', '--public-host', 'casa.example.com', '--allowed-callback-host', 'Hooks.Example.com'], hosts).allowedCallbackHosts).toEqual(['hooks.example.com']);
    expect(loadConfig(['--http', '--public-host', 'casa.example.com'], { ...hosts, HOMEBRIDGE_EVENTS_ALLOWED_CALLBACK_HOSTS: 'a.example.com, B.example.com' }).allowedCallbackHosts).toEqual(['a.example.com', 'b.example.com']);
  });
  it('rejects a malformed --allowed-callback-host', () => {
    expect(messageOf(() => loadConfig(['--http', '--allowed-callback-host', 'https://x.example.com'], hosts))).toMatch(/--allowed-callback-host must be a bare hostname/);
  });
  it('needs no allowlist without --public-host', () => {
    expect(loadConfig(['--http'], hosts).allowedCallbackHosts).toEqual([]);
  });
});

describe('debounce configuration', () => {
  it('reads --debounce-ms', () => {
    expect(loadConfig(['--debounce-ms', '750'], env).debounceMs).toBe(750);
  });
  it('reads HOMEBRIDGE_EVENTS_DEBOUNCE_MS', () => {
    expect(loadConfig([], { ...env, HOMEBRIDGE_EVENTS_DEBOUNCE_MS: '0' }).debounceMs).toBe(0);
  });
  it('lets the flag override the environment', () => {
    expect(loadConfig(['--debounce-ms', '300'], { ...env, HOMEBRIDGE_EVENTS_DEBOUNCE_MS: '900' }).debounceMs).toBe(300);
  });
  it('leaves debounceMs unset when neither is given, so the engine default applies', () => {
    expect(loadConfig([], env).debounceMs).toBeUndefined();
  });
  it('rejects a negative or non-numeric value', () => {
    expect(() => loadConfig(['--debounce-ms', '-1'], env)).toThrow(/--debounce-ms must be/);
    expect(() => loadConfig(['--debounce-ms', 'soon'], env)).toThrow(/--debounce-ms must be/);
    expect(() => loadConfig([], { ...env, HOMEBRIDGE_EVENTS_DEBOUNCE_MS: 'x' })).toThrow(/HOMEBRIDGE_EVENTS_DEBOUNCE_MS must be/);
  });
});
