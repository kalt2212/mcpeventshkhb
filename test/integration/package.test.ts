import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env } as Record<string, string>, maxBuffer: 16 * 1024 * 1024 }, (error, out, err) => {
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err });
    });
  });
}

/**
 * The package the way a user gets it: packed, and installed somewhere else
 * without development dependencies. Everything else in the suite runs from the
 * repository, where a missing run-time dependency would never show.
 */
describe('the packed package, installed elsewhere without development dependencies', () => {
  let dir: string;
  let bin: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'hb-pack-'));
    const packed = await run('npm', ['pack', '--pack-destination', dir, '--silent']);
    expect(packed.code, packed.err).toBe(0);
    const tarball = (await readdir(dir)).find((f) => f.endsWith('.tgz'))!;
    const listing = await run('tar', ['-tzf', path.join(dir, tarball)]);
    const files = listing.out.trim().split('\n');
    expect(files).toContain('package/dist/cli.js');
    expect(files).toContain('package/README.md');
    expect(files.filter((f) => /^package\/(src|test|docs|node_modules)\//.test(f))).toEqual([]);
    const installed = await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefix', path.join(dir, 'app'), path.join(dir, tarball)]);
    expect(installed.code, installed.err).toBe(0);
    bin = path.join(dir, 'app', 'node_modules', '.bin', 'homebridge-events-mcp');
  }, 300_000);
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('starts and explains itself', async () => {
    const help = await run(bin, ['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/homebridge-events-mcp init --for/);
    expect((await run(bin, ['init', '--help'])).out).toMatch(/writes a working configuration/);
    expect((await run(bin, ['doctor', '--help'])).out).toMatch(/checks that everything the server needs is in place/);
  });

  it('runs init and doctor end to end, loading every part of the program', async () => {
    const conf = path.join(dir, 'conf');
    const init = await run(bin, ['init', '--for', 'openclaw', '--dir', conf, '--homebridge-url', 'http://127.0.0.1:9'], { env: { HOMEBRIDGE_PASSWORD: 'pw' } });
    expect(init.code, init.err).toBe(0);
    // Installed for good, so init offers the service.
    expect(init.out).toMatch(/sudo systemctl enable --now homebridge-events-mcp/);
    const args = ['--http', '--env-file', path.join(conf, 'server.env'), '--config', path.join(conf, 'agents.json'), '--state', path.join(conf, 'state.json')];
    const doctor = await run(bin, ['doctor', ...args], { env: { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
    expect(doctor.code).toBe(1);
    expect(doctor.out).toMatch(/FAIL {2}Homebridge is unreachable at http:\/\/127\.0\.0\.1:9/);
    expect(doctor.out).toMatch(/-> Check HOMEBRIDGE_URL/);
    expect(doctor.err).toBe('');
    // The bridge is the part that needs the MCP client library at run time.
    const bridge = await run(bin, ['doctor', '--connect', 'http://127.0.0.1:9/mcp'], { env: { HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24), NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
    expect(bridge.out).toMatch(/FAIL {2}The shared home server at http:\/\/127\.0\.0\.1:9 is not reachable/);
    expect(bridge.code).toBe(1);
  });
});
