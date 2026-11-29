import { spawn } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RawStdio } from '../helpers/rawStdio.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');

/** The bridge, started against a shared server that is in a bad way. */
describe('the bridge when the shared server does not answer', () => {
  let silent: Server;
  let port: number;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    // Accepts every connection and never says anything: what a hung server looks like.
    silent = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    port = (silent.address() as { port: number }).port;
  });
  afterAll(() => {
    for (const s of sockets) s.destroy();
    silent.close();
  });

  it('still answers its own client promptly, with the watch tools, instead of waiting on that server', async () => {
    const env = { ...(process.env as Record<string, string>), HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24), NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    const session = new RawStdio(cli, ['--connect', `http://127.0.0.1:${port}/mcp`], env);
    const started = Date.now();
    try {
      // The helper gives up after 10 seconds, as a real client does.
      const init = await session.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code-like', version: '0' } });
      expect(Date.now() - started).toBeLessThan(8000);
      expect(init.result.capabilities.experimental).toHaveProperty('claude/channel');
      session.notify('notifications/initialized');
      // The tools that live in the bridge are listed too, without waiting on the silent server.
      const listed = await session.request('tools/list');
      expect(listed.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['list_watches', 'unwatch_event', 'watch_event']);
    } finally {
      await session.close().catch(() => {});
    }
  }, 30_000);

  it('refuses to send the token unencrypted to another machine unless allowed, and says nothing for this machine', async () => {
    const stderrOf = (url: string, extra: Record<string, string> = {}) =>
      new Promise<string>((resolve) => {
        const child = spawn('node', [cli, '--connect', url], { env: { ...(process.env as Record<string, string>), HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24), NO_PROXY: '*', no_proxy: '*', HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP: '0', ...extra }, stdio: ['pipe', 'ignore', 'pipe'] });
        let err = '';
        child.stderr.on('data', (c) => (err += c));
        setTimeout(() => child.stdin.end(), 1500);
        child.on('exit', () => resolve(err));
        setTimeout(() => child.kill('SIGKILL'), 8000).unref();
      });
    // Refused unless the owner says that network is theirs...
    expect(await stderrOf('http://192.0.2.10:8765/mcp')).toMatch(/Refusing to start: this agent's token would travel unencrypted to http:\/\/192\.0\.2\.10:8765[\s\S]*--allow-plain-http/);
    // ...then allowed, and said every time it starts.
    expect(await stderrOf('http://192.0.2.10:8765/mcp', { HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP: '1' })).toMatch(/WARNING: This agent's token travels unencrypted to http:\/\/192\.0\.2\.10:8765, as you allowed/);
    expect(await stderrOf(`http://127.0.0.1:${port}/mcp`)).not.toMatch(/unencrypted/);
  }, 30_000);
});
