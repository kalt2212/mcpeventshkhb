import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

export interface TestHomebridge {
  url: string;
  username: string;
  password: string;
  /** Changes a fake accessory as if the physical device had changed. */
  control(name: string, value: unknown): Promise<void>;
  /** Kills Homebridge and its UI, as a crash or a host reboot would. */
  kill(): void;
  /** Starts it again on the same ports with the same storage. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export const TESTKIT_ACCESSORIES = ['Front Door', 'Hall Motion', 'Desk Lamp', 'Living Temp', 'Kitchen Leak', 'Garage Relay', 'Back Lock'];

/** Starts a real Homebridge with its web UI and the fake accessories from test/fixtures. */
export async function startHomebridge(): Promise<TestHomebridge> {
  const storage = await mkdtemp(path.join(tmpdir(), 'hb-events-'));
  const [uiPort, bridgePort, controlPort] = [await freePort(), await freePort(), await freePort()];
  const username = 'admin';
  const password = 'integration-test-pw';
  await writeFile(
    path.join(storage, 'config.json'),
    JSON.stringify({
      bridge: { name: 'Testkit', username: '0E:11:22:33:44:55', port: bridgePort, pin: '031-45-154', advertiser: 'ciao' },
      platforms: [
        { platform: 'config', name: 'Config', port: uiPort },
        { platform: 'EventsTestkit', name: 'Testkit', controlPort },
      ],
    }),
  );

  const bin = path.join(root, 'node_modules/.bin/hb-service');
  const launch = (): ChildProcess =>
    spawn(bin, ['run', '-I', '--allow-root', '-U', storage, '-P', path.join(root, 'test/fixtures')], {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
  let child = launch();

  const url = `http://127.0.0.1:${uiPort}`;
  const kill = () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  const stop = async () => {
    kill();
    await rm(storage, { recursive: true, force: true });
  };
  let token = '';
  const ready = async () => {
    await until(async () => (await fetch(`${url}/api/auth/settings`)).ok, 60_000, 'Homebridge UI to answer');
    const login = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (login.ok) token = ((await login.json()) as { access_token: string }).access_token;
    return login.ok;
  };
  const accessoriesUp = () =>
    until(
      async () => {
        const res = await fetch(`${url}/api/accessories`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) return false;
        const names = ((await res.json()) as Array<{ serviceName: string }>).map((s) => s.serviceName);
        return TESTKIT_ACCESSORIES.every((n) => names.includes(n));
      },
      60_000,
      'the fake accessories to appear',
    );

  try {
    await until(async () => (await fetch(`${url}/api/auth/settings`)).ok, 60_000, 'Homebridge UI to answer');
    const created = await fetch(`${url}/api/setup-wizard/create-first-user`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test', username, password, admin: true }),
    });
    if (!created.ok) throw new Error(`could not create the UI user: ${created.status}`);
    if (!(await ready())) throw new Error('could not log in to the Homebridge UI');
    await accessoriesUp();
  } catch (e) {
    await stop();
    throw e;
  }

  return {
    url,
    username,
    password,
    stop,
    kill,
    async restart() {
      kill();
      await new Promise((r) => setTimeout(r, 500));
      child = launch();
      await until(ready, 60_000, 'Homebridge to come back');
      await accessoriesUp();
    },
    async control(name, value) {
      const res = await fetch(`http://127.0.0.1:${controlPort}/?name=${encodeURIComponent(name)}&value=${encodeURIComponent(JSON.stringify(value))}`);
      if (!res.ok) throw new Error(`testkit refused ${name}: ${res.status}`);
    },
  };
}

export async function until(check: () => Promise<boolean> | boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not ready yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
