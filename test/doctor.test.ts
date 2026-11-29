import { describe, expect, it } from 'vitest';
import { doctor, report, type Check } from '../src/doctor.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const baseEnv = { HOMEBRIDGE_URL: 'http://127.0.0.1:8581', HOMEBRIDGE_USERNAME: 'admin', HOMEBRIDGE_PASSWORD: 'pw' };
const agentsEnv = { ...baseEnv, T_CLAW: 'claw-token-0123456789', HOOK: 'hook-token-0123456789' };

function home(): FakeSource {
  const source = new FakeSource();
  source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
  source.add(fakeAccessory('Kitchen Leak', 'LeakSensor', 'LeakDetected', 0));
  source.add(fakeAccessory('Desk Lamp', 'Lightbulb', 'On', 0, { canWrite: true }));
  source.add(fakeAccessory('Back Lock', 'LockMechanism', 'LockCurrentState', 1));
  return source;
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function setup(opts: { file?: unknown; source?: FakeSource; startError?: string; answers?: Record<string, number | 'down'>; unwritable?: string } = {}) {
  const source = opts.source ?? home();
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, ...(typeof init.body === 'string' ? { body: init.body } : {}) });
    const origin = new URL(url).origin;
    const answer = opts.answers?.[`${init.method ?? 'GET'} ${url}`] ?? opts.answers?.[origin] ?? 200;
    if (answer === 'down') throw new Error('ECONNREFUSED secret-in-error');
    return new Response('{}', { status: answer });
  }) as unknown as typeof fetch;
  const run = (argv: string[], env: Record<string, string> = opts.file ? agentsEnv : baseEnv) =>
    doctor(argv, {
      env,
      readFile: () => JSON.stringify(opts.file ?? {}),
      createSource: () => {
        if (opts.startError) {
          source.connected = false;
          source.start = async () => {
            throw new Error(opts.startError);
          };
        }
        return source;
      },
      fetch: fakeFetch,
      now: () => new Date(2026, 10, 29, 14, 5),
      timeZone: 'Europe/Madrid',
      checkWritable: (file) => (opts.unwritable && file.startsWith(opts.unwritable) ? 'EACCES: permission denied' : undefined),
    });
  return { run, calls, source };
}

const texts = (checks: Check[], level?: Check['level']) => checks.filter((c) => !level || c.level === level).map((c) => c.text);
const openclaw = { agents: [{ name: 'claw', tokenEnv: 'T_CLAW', role: 'control', wake: { type: 'openclaw', url: 'http://127.0.0.1:18789/hooks/wake', tokenEnv: 'HOOK' } }] };

describe('doctor', () => {
  it('stops at a configuration problem and repeats it as it is', async () => {
    const checks = await setup().run([], { ...baseEnv, HOMEBRIDGE_PASSWORD: '' });
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ level: 'fail' });
    expect(checks[0]!.text).toMatch(/HOMEBRIDGE_PASSWORD is not set/);
    expect(checks[0]!.text).not.toMatch(/Three ways to run it/);
    expect(report(checks).exitCode).toBe(1);
  });

  it('passes a healthy single-agent setup and says what it found', async () => {
    const checks = await setup().run([]);
    expect(texts(checks, 'fail')).toEqual([]);
    const all = texts(checks).join('\n');
    expect(all).toMatch(/one agent over stdio/);
    expect(all).toMatch(/Signed in to Homebridge at http:\/\/127\.0\.0\.1:8581 as "admin"/);
    expect(all).toMatch(/4 accessories, of which 2 sensors \(doors, motion, leak, smoke\) and 1 protected/);
    expect(all).toMatch(/14:05 \(Europe\/Madrid\)/);
    const { text, exitCode } = report(checks);
    expect(exitCode).toBe(0);
    expect(text).toMatch(/Everything needed is in place/);
  });

  it('explains an unreachable Homebridge and checks nothing that depends on it', async () => {
    const checks = await setup({ startError: 'Homebridge is unreachable at http://127.0.0.1:8581.' }).run([]);
    expect(texts(checks, 'fail')).toEqual(['Homebridge is unreachable at http://127.0.0.1:8581.']);
    expect(checks.find((c) => c.level === 'fail')!.fix).toMatch(/HOMEBRIDGE_URL.*web interface.*8581/);
    expect(texts(checks).join('\n')).not.toMatch(/accessor/);
  });

  it('says how to fix wrong credentials and a Homebridge without insecure mode', async () => {
    const wrong = await setup({ startError: 'Homebridge rejected the username or password.' }).run([]);
    expect(wrong.find((c) => c.level === 'fail')!.fix).toMatch(/HOMEBRIDGE_USERNAME and HOMEBRIDGE_PASSWORD.*user of the Homebridge web interface/);
    const secure = await setup({ startError: 'Homebridge is not running in insecure mode, so its accessories cannot be read.' }).run([]);
    expect(secure.find((c) => c.level === 'fail')!.fix).toMatch(/Insecure Mode.*restart Homebridge/);
  });

  it('warns about a home with nothing in it', async () => {
    const checks = await setup({ source: new FakeSource() }).run([]);
    expect(texts(checks, 'warn').join('\n')).toMatch(/Homebridge has no accessories yet/);
  });

  it('catches a watch that names an accessory that does not exist, with the candidates', async () => {
    const file = { watches: [{ event: 'sensor.triggered', arguments: { accessory: 'Front Dor' } }], protected: ['Garge Relay'] };
    const checks = await setup({ file }).run(['--config', 'c.json'], baseEnv);
    expect(texts(checks, 'fail').join('\n')).toMatch(/Watch 1 \(sensor\.triggered\) will never fire: No accessory called "Front Dor"\. Did you mean: "Front Door"/);
    expect(texts(checks, 'warn').join('\n')).toMatch(/"protected" lists "Garge Relay", but no accessory has that name/);
  });

  it('checks that each wake-up target answers, without waking anyone', async () => {
    const { run, calls } = setup({ file: openclaw });
    const checks = await run(['--http', '--config', 'c.json']);
    expect(texts(checks, 'fail')).toEqual([]);
    expect(texts(checks).join('\n')).toMatch(/a shared server for 1 agent: claw \(control, woken through openclaw\)/);
    expect(texts(checks, 'warn').join('\n')).toMatch(/OpenClaw answers at http:\/\/127\.0\.0\.1:18789 for agent "claw", but the wake-up itself was not tried/);
    expect(calls.filter((c) => c.method === 'POST' && c.url.includes('/hooks/wake'))).toEqual([]);
  });

  it('reports a wake-up target that is not running', async () => {
    const checks = await setup({ file: openclaw, answers: { 'http://127.0.0.1:18789': 'down' } }).run(['--http', '--config', 'c.json']);
    const fail = checks.find((c) => c.level === 'fail')!;
    expect(fail.text).toMatch(/Nothing answers at http:\/\/127\.0\.0\.1:18789, where agent "claw" is woken/);
    expect(fail.fix).toMatch(/OpenClaw gateway/);
    expect(JSON.stringify(checks)).not.toMatch(/secret-in-error|hook-token/);
  });

  it('sends a real wake-up when asked, and explains a rejected token', async () => {
    const ok = setup({ file: openclaw });
    const passed = await ok.run(['--http', '--config', 'c.json', '--test-wake']);
    expect(texts(passed, 'ok').join('\n')).toMatch(/Test wake-up delivered to agent "claw" through openclaw/);
    const post = ok.calls.find((c) => c.method === 'POST' && c.url === 'http://127.0.0.1:18789/hooks/wake')!;
    expect(post.headers.authorization).toBe('Bearer hook-token-0123456789');
    expect(JSON.parse(post.body!).text).toMatch(/^\[home\] Test from homebridge-events-mcp doctor/);

    const rejected = await setup({ file: openclaw, answers: { 'POST http://127.0.0.1:18789/hooks/wake': 401 } }).run(['--http', '--config', 'c.json', '--test-wake']);
    const fail = rejected.find((c) => c.level === 'fail')!;
    expect(fail.text).toMatch(/rejected the test wake-up for agent "claw" with HTTP 401/);
    expect(fail.fix).toMatch(/HOOK must hold the same value as OpenClaw's hooks\.token/);
  });

  it('tells whether the shared server is already running', async () => {
    const running = await setup({ file: openclaw, answers: { 'POST http://127.0.0.1:8765/mcp': 401 } }).run(['--http', '--config', 'c.json']);
    expect(texts(running, 'ok').join('\n')).toMatch(/The shared server is running at http:\/\/127\.0\.0\.1:8765\/mcp/);
    const stopped = await setup({ file: openclaw, answers: { 'http://127.0.0.1:8765': 'down' } }).run(['--http', '--config', 'c.json']);
    expect(texts(stopped, 'warn').join('\n')).toMatch(/The shared server is not running yet/);
    expect(report(stopped).exitCode).toBe(0);
  });

  it('checks that the state file can be written', async () => {
    const bad = await setup({ file: openclaw, unwritable: '/var/lib/hbe' }).run(['--http', '--config', 'c.json', '--state', '/var/lib/hbe/state.json']);
    expect(texts(bad, 'fail').join('\n')).toMatch(/The state file \/var\/lib\/hbe\/state\.json cannot be written: EACCES/);
    const good = await setup({ file: openclaw }).run(['--http', '--config', 'c.json', '--state', '/tmp/x/state.json']);
    expect(texts(good, 'ok').join('\n')).toMatch(/Watches created by agents survive restarts \(\/tmp\/x\/state\.json\)/);
    const none = await setup({ file: openclaw }).run(['--http', '--config', 'c.json']);
    expect(texts(none, 'warn').join('\n')).toMatch(/Watches created by agents are lost when this server restarts.*--state/);
  });

  it('for a bridge, only calls the shared server fine when it really answers as one', async () => {
    const env = { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) };
    const run = (outcome: string | undefined | Error) =>
      doctor(['--connect', 'http://127.0.0.1:8765/mcp'], {
        env,
        checkBridge: async (url, token) => {
          expect(url).toBe('http://127.0.0.1:8765/mcp');
          expect(token).toBe('x'.repeat(24));
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      });
    expect(texts(await run(undefined), 'ok').join('\n')).toMatch(/The shared server at http:\/\/127\.0\.0\.1:8765 answers and accepts this agent's token/);
    const rejected = await run("The shared home server at http://127.0.0.1:8765 rejected this agent's token. Tell the user to check HOMEBRIDGE_EVENTS_TOKEN.");
    expect(rejected.find((c) => c.level === 'fail')!.fix).toMatch(/HOMEBRIDGE_EVENTS_TOKEN must hold the token/);
    // Something answers there, but it is not this server: a 404 page must not pass for "token accepted".
    const other = await run('The shared home server at http://127.0.0.1:8765 is not reachable right now. It may be starting or stopped; try again shortly.');
    expect(texts(other, 'fail').join('\n')).toMatch(/not reachable/);
    expect(report(other).exitCode).toBe(1);
  });

  it('warns when a password or token would cross the network unencrypted, and not for this machine', async () => {
    const lanFile = { agents: [{ name: 'claw', tokenEnv: 'T_CLAW', role: 'control', wake: { type: 'openclaw', url: 'http://192.168.1.20:18789/hooks/wake', tokenEnv: 'HOOK' } }] };
    const lanEnv = { ...agentsEnv, HOMEBRIDGE_URL: 'http://192.168.1.10:8581' };
    // Not allowed: that is the one problem reported, with the way out.
    const refused = await setup({ file: lanFile }).run(['--http', '--config', 'c.json'], lanEnv);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ level: 'fail' });
    expect(refused[0]!.text).toMatch(/the Homebridge password would travel unencrypted to http:\/\/192\.168\.1\.10:8581/);
    expect(refused[0]!.fix).toMatch(/--allow-plain-http/);
    const lan = await setup({ file: lanFile }).run(['--http', '--config', 'c.json'], { ...lanEnv, HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP: '1' });
    const warnings = texts(lan, 'warn').join('\n');
    expect(warnings).toMatch(/The Homebridge password travels unencrypted to http:\/\/192\.168\.1\.10:8581/);
    expect(warnings).toMatch(/The wake-up token of agent "claw" travels unencrypted to http:\/\/192\.168\.1\.20:18789/);
    const local = await setup({ file: openclaw }).run(['--http', '--config', 'c.json'], { ...agentsEnv, HOMEBRIDGE_URL: 'http://127.0.0.1:8581' });
    expect(texts(local).join('\n')).not.toMatch(/unencrypted/);
  });

  it('formats one line per check, problems with their fix, and counts them', () => {
    const { text, exitCode } = report([
      { level: 'ok', text: 'Fine.' },
      { level: 'warn', text: 'Careful.' },
      { level: 'fail', text: 'Broken.', fix: 'Do this.' },
      { level: 'fail', text: 'Also broken.' },
    ]);
    expect(text).toBe([' ok    Fine.', ' warn  Careful.', ' FAIL  Broken.', '       -> Do this.', ' FAIL  Also broken.', '', '2 problems to fix.', ''].join('\n'));
    expect(exitCode).toBe(1);
  });
});
