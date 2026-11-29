import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Agent } from '../src/agents.js';
import { startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import { rawPost } from './helpers/rawHttp.js';

const Any = z.any();
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await tick(20);
  }
};

const TOKENS = { alice: 'alice-token-0123456789', bob: 'bob-token-0123456789ab', reader: 'reader-token-012345678' };

describe('HTTP server shared by several agents', () => {
  let source: FakeSource;
  let hub: Hub;
  let url: URL;
  let close: () => Promise<void>;
  let door: Accessory;
  let lamp: Accessory;
  const clients: Client[] = [];

  const connect = async (who: keyof typeof TOKENS) => {
    const client = new Client({ name: who, version: '0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKENS[who]}` } } }));
    clients.push(client);
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };

  beforeEach(async () => {
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    lamp = source.add(fakeAccessory('Desk Lamp', 'Switch', 'On', 0, { format: 'bool', canWrite: true }));
    hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [TOKENS.alice, { name: 'alice', role: 'control' }],
      [TOKENS.bob, { name: 'bob', role: 'control' }],
      [TOKENS.reader, { name: 'reader', role: 'read' }],
    ]);
    const started = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, version: '0' });
    url = new URL(`http://127.0.0.1:${started.port}/mcp`);
    close = started.close;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    await close();
  });

  it('rejects a missing or wrong token', async () => {
    const post = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: 'Bearer nope' })).status).toBe(401);
    expect((await post({ authorization: TOKENS.alice })).status).toBe(401);
  });

  it('rejects a request whose Host header is not local', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${TOKENS.alice}` };
    expect((await rawPost(url.toString(), { ...headers, host: 'evil.example' }, body)).status).toBe(403);
    expect((await rawPost(url.toString(), { ...headers, host: 'localhost' }, body)).status).toBe(200);
  });

  it('tells each agent who it is', async () => {
    const alice = await connect('alice');
    const reader = await connect('reader');
    expect(alice.getInstructions()).toMatch(/agent "alice" with role "control"/);
    expect(reader.getInstructions()).toMatch(/agent "reader" with role "read"/);
  });

  it('offers the shared tools but not the channel tools', async () => {
    const alice = await connect('alice');
    const names = (await alice.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(['claim_event', 'get_accessory', 'list_accessories', 'list_event_types', 'recent_events', 'set_accessory', 'wait_for_event']);
  });

  it('enforces each agent\'s role', async () => {
    const reader = await connect('reader');
    const refused = await tool(reader, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/read-only/);
    expect(lamp.values.On).toBe(0);
    const alice = await connect('alice');
    expect((await tool(alice, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true })).isError).toBe(false);
  });

  it('does not wake one agent for a change another agent made, and says who made it', async () => {
    const alice = await connect('alice');
    const bob = await connect('bob');
    const start = (await bob.request({ method: 'events/poll', params: { name: 'accessory.changed', cursor: null } }, Any)) as any;
    await tool(alice, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true });
    const quiet = (await bob.request({ method: 'events/poll', params: { name: 'accessory.changed', cursor: start.cursor } }, Any)) as any;
    expect(quiet.events).toEqual([]);
    const all = (await bob.request({ method: 'events/poll', params: { name: 'accessory.changed', arguments: { includeAgentCaused: true }, cursor: start.cursor } }, Any)) as any;
    expect(all.events[0].data).toMatchObject({ accessoryName: 'Desk Lamp', causedBy: 'alice' });
  });

  it('lets only one agent claim an event that both received', async () => {
    const alice = await connect('alice');
    const bob = await connect('bob');
    const waits = [alice, bob].map((c) => tool(c, 'wait_for_event', { event: 'sensor.triggered', timeoutSeconds: 5 }));
    await tick(100);
    source.change(door.id, 'ContactSensorState', 1);
    const [a, b] = (await Promise.all(waits)).map((r) => JSON.parse(r.text));
    expect(a.eventId).toBe(b.eventId);
    const claims = await Promise.all([tool(alice, 'claim_event', { eventId: a.eventId, note: 'on it' }), tool(bob, 'claim_event', { eventId: b.eventId })]);
    const texts = claims.map((c) => c.text);
    expect(texts.filter((t) => t.startsWith('Claimed.'))).toHaveLength(1);
    expect(texts.filter((t) => t.startsWith('Already claimed by'))).toHaveLength(1);
  });

  it('releases a stream and its held watch when the client closes', async () => {
    const before = hub.log.listenerCount;
    const alice = await connect('alice');
    const params = { name: 'state.held', arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 }, cursor: null };
    void alice.request({ method: 'events/stream', params }, Any, { timeout: 60_000 }).catch(() => undefined);
    await until(() => hub.log.listenerCount === before + 1);
    expect(hub.held.size).toBe(1);
    await alice.close();
    await until(() => hub.log.listenerCount === before);
    expect(hub.held.size).toBe(0);
  });

  it('releases everything a stream held when its client process is killed mid-stream', async () => {
    // The first review's finding, reproduced as reported: a streaming client is killed with SIGKILL and the
    // server must drop the log listener, the heartbeat and the held watch it kept for it.
    const { spawn } = await import('node:child_process');
    const before = hub.log.listenerCount;
    const script = `
      const res = await fetch(${JSON.stringify(url.toString())}, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: 'Bearer ${TOKENS.alice}' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'events/stream', params: { name: 'state.held', arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 }, cursor: null } }),
      });
      for await (const _ of res.body) {}
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
    try {
      await until(() => hub.log.listenerCount === before + 1, 8000);
      expect(hub.held.size).toBe(1);
      child.kill('SIGKILL');
      await until(() => hub.log.listenerCount === before, 8000);
      expect(hub.held.size).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  }, 20_000);

  it('releases a stream when the client cancels it but keeps its connection open', async () => {
    const before = hub.log.listenerCount;
    const alice = await connect('alice');
    const abort = new AbortController();
    const stream = alice.request({ method: 'events/stream', params: { name: 'sensor.triggered', cursor: null } }, Any, { signal: abort.signal, timeout: 60_000 }).catch(() => undefined);
    await until(() => hub.log.listenerCount === before + 1);
    abort.abort();
    await stream;
    await until(() => hub.log.listenerCount === before);
    // The client is still usable afterwards.
    expect((await tool(alice, 'list_event_types')).isError).toBe(false);
  });

  it('does not cancel anything when a cancellation could refer to two different requests', async () => {
    const before = hub.log.listenerCount;
    const open = async () => {
      const c = await connect('alice');
      const abort = new AbortController();
      const done = c.request({ method: 'events/stream', params: { name: 'sensor.triggered', cursor: null } }, Any, { signal: abort.signal, timeout: 60_000 }).catch(() => undefined);
      return { c, abort, done };
    };
    const one = await open();
    const two = await open();
    await until(() => hub.log.listenerCount === before + 2);
    // Both clients are the same agent and both streams have the same request id.
    one.abort.abort();
    await one.done;
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.log.listenerCount).toBe(before + 2);
    await one.c.close();
    await until(() => hub.log.listenerCount === before + 1);
    await two.c.close();
    await until(() => hub.log.listenerCount === before);
  });

  it('closes a stream whose client stopped reading instead of buffering for it without bound', async () => {
    const { connect: tcp } = await import('node:net');
    await close();
    const small = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents: new Map<string, Agent>([[TOKENS.alice, { name: 'alice', role: 'control' }]]), version: '0', maxStallMs: 300 });
    close = small.close;
    const before = hub.log.listenerCount;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'events/stream', params: { name: 'accessory.changed', cursor: null } });
    const socket = tcp(small.port, '127.0.0.1');
    await new Promise<void>((r) => socket.once('connect', () => r()));
    socket.write(
      `POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\nmcp-protocol-version: 2025-06-18\r\nauthorization: Bearer ${TOKENS.alice}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    socket.pause(); // never read the response
    await until(() => hub.log.listenerCount === before + 1);
    // Enough to fill the socket buffers, spread over ticks as real events are.
    for (let batch = 0; batch < 300 && hub.log.listenerCount > before; batch++) {
      for (let i = 0; i < 100; i++) source.change(lamp.id, 'On', (batch * 100 + i) % 2 ? 0 : 1);
      await new Promise((r) => setImmediate(r));
    }
    await until(() => hub.log.listenerCount === before, 8000);
    socket.destroy();
  }, 30_000);

  it('closes a stream whose client reads, but never catches up with what is being produced', async () => {
    const { connect: tcp } = await import('node:net');
    await close();
    const logs: string[] = [];
    const slow = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents: new Map<string, Agent>([[TOKENS.alice, { name: 'alice', role: 'control' }]]), version: '0', maxStallMs: 1000, log: (m) => logs.push(m) });
    close = slow.close;
    const before = hub.log.listenerCount;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'events/stream', params: { name: 'accessory.changed', cursor: null } });
    const socket = tcp(slow.port, '127.0.0.1');
    await new Promise<void>((r) => socket.once('connect', () => r()));
    socket.write(
      `POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\nmcp-protocol-version: 2025-06-18\r\nauthorization: Bearer ${TOKENS.alice}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    socket.pause();
    // The client keeps reading, a little at a time: it is slow, not stalled.
    let received = 0;
    const drip = setInterval(() => {
      const chunk = socket.read(300 * 1024) ?? socket.read();
      if (chunk) received += chunk.length;
    }, 100);
    try {
      await until(() => hub.log.listenerCount === before + 1);
      // Events keep coming far faster than that client takes them.
      const started = Date.now();
      while (Date.now() - started < 6000 && hub.log.listenerCount > before) {
        for (let i = 0; i < 400; i++) source.change(lamp.id, 'On', i % 2 ? 0 : 1);
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(hub.log.listenerCount).toBe(before);
      // It was reading right up to the end, so this is not the fully stalled case.
      expect(received).toBeGreaterThan(500_000);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(logs.join('\n')).toMatch(/closing a response for agent "alice": the client is not keeping up/);
    } finally {
      clearInterval(drip);
      socket.destroy();
    }
  }, 30_000);

  it('does not close a stream whose client is slow for a moment and then catches up', async () => {
    const { connect: tcp } = await import('node:net');
    await close();
    const logs: string[] = [];
    const srv = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents: new Map<string, Agent>([[TOKENS.alice, { name: 'alice', role: 'control' }]]), version: '0', maxStallMs: 800, log: (m) => logs.push(m) });
    close = srv.close;
    const before = hub.log.listenerCount;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'events/stream', params: { name: 'accessory.changed', cursor: null } });
    const socket = tcp(srv.port, '127.0.0.1');
    await new Promise<void>((r) => socket.once('connect', () => r()));
    socket.write(
      `POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\nmcp-protocol-version: 2025-06-18\r\nauthorization: Bearer ${TOKENS.alice}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    socket.pause();
    try {
      await until(() => hub.log.listenerCount === before + 1);
      // A burst the client does not read at first: the socket fills up.
      for (let batch = 0; batch < 60; batch++) {
        for (let i = 0; i < 100; i++) source.change(lamp.id, 'On', i % 2 ? 0 : 1);
        await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setTimeout(r, 300));
      // Then it reads everything, and from here on events are few.
      socket.resume();
      socket.on('data', () => {});
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 150));
        source.change(lamp.id, 'On', i % 2 ? 0 : 1);
      }
      expect(hub.log.listenerCount).toBe(before + 1);
      expect(logs).toEqual([]);
    } finally {
      socket.destroy();
    }
  }, 30_000);

  it('does not close a stream whose client is simply quiet', async () => {
    await close();
    const patient = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents: new Map<string, Agent>([[TOKENS.alice, { name: 'alice', role: 'control' }]]), version: '0', maxStallMs: 200 });
    close = patient.close;
    url = new URL(`http://127.0.0.1:${patient.port}/mcp`);
    const before = hub.log.listenerCount;
    const alice = await connect('alice');
    void alice.request({ method: 'events/stream', params: { name: 'accessory.changed', cursor: null } }, Any, { timeout: 60_000 }).catch(() => undefined);
    await until(() => hub.log.listenerCount === before + 1);
    await new Promise((r) => setTimeout(r, 700));
    expect(hub.log.listenerCount).toBe(before + 1);
  });

  for (const era of ['2025-06-18', '2026-07-28']) {
    it(`releases a stream when the connection is dropped without a clean cancel (${era})`, async () => {
      const before = hub.log.listenerCount;
      const abort = new AbortController();
      const modern = era === '2026-07-28';
      const meta = modern
        ? {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': era,
              'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }
        : {};
      const res = await fetch(url, {
        method: 'POST',
        signal: abort.signal,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKENS.alice}`, 'mcp-protocol-version': era, ...(modern ? { 'mcp-method': 'events/stream' } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'events/stream', params: { name: 'sensor.triggered', cursor: null, ...meta } }),
      });
      expect(res.status).toBe(200);
      await until(() => hub.log.listenerCount === before + 1);
      abort.abort();
      await until(() => hub.log.listenerCount === before);
    });
  }
});
