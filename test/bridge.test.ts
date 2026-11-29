import { describe, expect, it } from 'vitest';
import { redact } from '../src/bridge.js';

describe('redact', () => {
  it('never shows the path, where a URL credential would be', () => {
    expect(redact('https://casa.example.com/mcp/super-secret-credential-0123456789')).toBe('https://casa.example.com');
    expect(redact('http://127.0.0.1:8765/mcp')).toBe('http://127.0.0.1:8765');
    expect(redact('not a url')).toBe('the configured URL');
  });
});

import { createServer } from 'node:net';
import { afterEach, beforeEach } from 'vitest';
import type { Agent } from '../src/agents.js';
import { RemoteHome } from '../src/bridge.js';
import type { WakeEvent } from '../src/channel.js';
import { startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const TOKEN = 'alice-bearer-'.padEnd(40, 'a');
const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('a watch made through the bridge', () => {
  let source: FakeSource;
  let hub: Hub;
  let door: Accessory;
  let port: number;
  let close: (() => Promise<void>) | undefined;
  let remote: RemoteHome;
  let events: WakeEvent[];
  let lost: string[];
  let logs: string[];

  const serve = async (token = TOKEN) => {
    const srv = await startHttpServer(hub, { host: '127.0.0.1', port, agents: new Map<string, Agent>([[token, { name: 'alice', role: 'control' }]]), version: '0' });
    close = srv.close;
  };
  const stopServer = async () => {
    await close?.();
    close = undefined;
  };
  /** A change that is a new event each time: closed for longer than the debounce, then open. */
  const openDoor = async () => {
    source.change(door.id, 'ContactSensorState', 0);
    await new Promise((r) => setTimeout(r, 2100));
    source.change(door.id, 'ContactSensorState', 1);
  };

  beforeEach(async () => {
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    hub = new Hub({ source });
    port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    events = [];
    lost = [];
    logs = [];
    remote = new RemoteHome({ url: `http://127.0.0.1:${port}/mcp`, token: TOKEN, version: '0', reconnectMs: [40, 80], log: (m) => logs.push(m) });
    await serve();
  });
  afterEach(async () => {
    await stopServer();
  });

  it('outlives the shared server being away for a while, and fires again once it is back', async () => {
    const stop = await remote.subscribe('sensor.triggered', { accessory: 'Front Door' }, (e) => events.push(e), (why) => lost.push(why));
    source.change(door.id, 'ContactSensorState', 1);
    await until(() => events.length === 1);

    await stopServer();
    // Long enough for several attempts to reopen to fail.
    await new Promise((r) => setTimeout(r, 700));
    expect(lost).toEqual([]);
    await serve();
    // The stream has been reopened when the server is listening to the log for it again.
    await until(() => hub.log.listenerCount > 0, 8000);
    await openDoor();
    await until(() => events.length === 2, 8000);
    expect(lost).toEqual([]);
    stop();
  }, 30_000);

  it('ends, and says so, when the shared server no longer accepts the agent\'s token', async () => {
    const stop = await remote.subscribe('sensor.triggered', {}, (e) => events.push(e), (why) => lost.push(why));
    await stopServer();
    await serve('another-token-'.padEnd(40, 'z'));
    await until(() => lost.length === 1, 8000);
    expect(lost[0]).toMatch(/rejected this agent's token/);
    stop();
  }, 30_000);
});
