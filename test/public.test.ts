import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Agent } from '../src/agents.js';
import { plainHost, PROXY_HEADERS, startHttpServer } from '../src/http.js';
import { Hub } from '../src/hub.js';
import type { Accessory } from '../src/types.js';
import { addressesToTry, createSafePost, DeliveryError, sign, WebhookManager } from '../src/webhook.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';
import { rawPost } from './helpers/rawHttp.js';

const Any = z.any();
const TOKENS = { gpt: 'gpt-'.padEnd(40, 'a'), grok: 'grok-'.padEnd(40, 'b'), short: 'short-token-01234567' };
/** URL credentials are separate secrets: a leaked URL must never work as a bearer token. */
const URLS = { gpt: 'gpt-url-'.padEnd(40, 'c'), grok: 'grok-url-'.padEnd(40, 'd'), short: 'short-url-0123456789' };
const SECRET_BYTES = Buffer.alloc(32, 5);
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;

const until = async (check: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A stand-in for a cloud client's webhook endpoint: verifies every signature and echoes the challenge. */
let receiver: HttpsServer;
let receiverUrl: string;
let cert: string;
let certDir: string;
const received: Array<{ headers: Record<string, string>; body: any; signatureOk: boolean }> = [];

beforeAll(async () => {
  certDir = mkdtempSync(path.join(tmpdir(), 'hb-cert-'));
  const key = path.join(certDir, 'key.pem');
  const crt = path.join(certDir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  cert = readFileSync(crt, 'utf8');
  receiver = createHttpsServer({ key: readFileSync(key), cert }, (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const headers = req.headers as Record<string, string>;
      const body = JSON.parse(raw);
      const expected = sign(SECRET_BYTES, headers['webhook-id']!, Number(headers['webhook-timestamp']), raw);
      received.push({ headers, body, signatureOk: headers['webhook-signature'] === expected });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '{}');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  receiverUrl = `https://localhost:${(receiver.address() as { port: number }).port}/hook`;
});

afterAll(() => {
  receiver?.close();
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

describe('public mode: reachable by cloud-hosted agents', () => {
  let source: FakeSource;
  let hub: Hub;
  let door: Accessory;
  let lamp: Accessory;
  let base: string;
  let close: () => Promise<void>;
  const clients: Client[] = [];

  const connect = async (url: string, headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'cloud', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    clients.push(client);
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: Boolean(r.isError) };
  };
  const post = (url: string, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

  beforeEach(async () => {
    received.length = 0;
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    lamp = source.add(fakeAccessory('Desk Lamp', 'Switch', 'On', 0, { format: 'bool', canWrite: true }));
    hub = new Hub({ source });
    const agents = new Map<string, Agent>([
      [TOKENS.gpt, { name: 'gpt', role: 'control' }],
      [TOKENS.grok, { name: 'grok', role: 'control', cloudControl: true }],
      [TOKENS.short, { name: 'short', role: 'control', cloudControl: true }],
    ]);
    const webhooks = new WebhookManager(hub, { post: createSafePost({ unsafeForTests: { allowPrivateAddresses: true, ca: cert } }), unsafeAllowAnyPort: true });
    const byName = new Map([...agents.values()].map((a) => [a.name, a]));
    const urlTokens = new Map<string, Agent>([
      [URLS.gpt, byName.get('gpt')!],
      [URLS.grok, byName.get('grok')!],
      [URLS.short, byName.get('short')!],
    ]);
    const started = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, urlTokens, version: '0', publicHosts: ['casa.example.com'], webhooks });
    base = `http://127.0.0.1:${started.port}`;
    close = started.close;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    await close();
  });

  it('accepts a token in the URL path, for clients that cannot send a header', async () => {
    const gpt = await connect(`${base}/mcp/${URLS.gpt}`);
    expect((await tool(gpt, 'list_accessories')).text).toMatch(/Front Door/);
  });

  it('makes an agent that arrives by URL read-only unless its owner allowed cloud control', async () => {
    const gpt = await connect(`${base}/mcp/${URLS.gpt}`);
    expect(gpt.getInstructions()).toMatch(/agent "gpt" with role "read"/);
    const refused = await tool(gpt, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true });
    expect(refused.isError).toBe(true);
    // The refusal says why, so that the owner of a proxied LAN set-up is not left guessing.
    expect(refused.text).toMatch(/read-only on connections that come from the internet or through a proxy.*"cloudControl"/);
    expect(lamp.values.On).toBe(0);

    const grok = await connect(`${base}/mcp/${URLS.grok}`);
    expect(grok.getInstructions()).toMatch(/agent "grok" with role "control"/);
    expect((await tool(grok, 'set_accessory', { accessory: 'Desk Lamp', characteristic: 'On', value: true })).isError).toBe(false);
  });

  it('keeps the full role for the same agent when it authenticates locally with its bearer token', async () => {
    const gpt = await connect(`${base}/mcp`, { authorization: `Bearer ${TOKENS.gpt}` });
    expect(gpt.getInstructions()).toMatch(/agent "gpt" with role "control"/);
  });

  it('a leaked URL is not a bearer token, and a bearer token is not a URL', async () => {
    expect((await post(`${base}/mcp`, { authorization: `Bearer ${URLS.gpt}` })).status).toBe(401);
    expect((await post(`${base}/mcp/${TOKENS.gpt}`)).status).toBe(401);
    expect((await post(`${base}/mcp/${URLS.gpt}`)).status).not.toBe(401);
  });

  it('caps anything that arrives under the public hostname, whatever the credential', async () => {
    const call = async (host: string) =>
      (
        await rawPost(
          `${base}/mcp`,
          { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${TOKENS.gpt}`, host },
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_accessory', arguments: { accessory: 'Desk Lamp', characteristic: 'On', value: true } } }),
        )
      ).body;
    expect(await call('casa.example.com')).toMatch(/read-only/);
    expect(lamp.values.On).toBe(0);
    expect(await call('CASA.example.com:443')).toMatch(/read-only/);
    expect(lamp.values.On).toBe(0);
    expect(await call('localhost')).toMatch(/Done\./);
    expect(lamp.values.On).toBe(true);
  });

  it('does not let a Host header dressed up with a path, query or encoding dodge the read-only cap', async () => {
    const call = async (host: string) =>
      rawPost(
        `${base}/mcp`,
        { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${TOKENS.gpt}`, host },
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_accessory', arguments: { accessory: 'Desk Lamp', characteristic: 'On', value: true } } }),
      );
    // Anything that is not a plain host and port is refused outright...
    for (const host of ['c%61sa.example.com', 'casa.example.com/x', 'casa.example.com?x', 'casa.example.com#x', 'casa.example.com\\x', 'x@casa.example.com', 'casa.example.com:x', 'casa.example.com:123456']) {
      const res = await call(host);
      expect(res.status, host).toBe(400);
      expect(res.body, host).toMatch(/Malformed Host header/);
      expect(lamp.values.On, host).toBe(0);
    }
    // ...and the spellings that do name the public host are capped like it.
    for (const host of ['casa.example.com:', 'CASA.EXAMPLE.COM']) {
      const res = await call(host);
      expect(res.body, host).toMatch(/read-only/);
      expect(lamp.values.On, host).toBe(0);
    }
    // A trailing dot names the same host: it is capped too, and then not served at all under that spelling.
    for (const host of ['casa.example.com.', 'casa.example.com.:443']) {
      const res = await call(host);
      expect(res.status, host).toBe(403);
      expect(lamp.values.On, host).toBe(0);
    }
  });

  it('reads plain hosts, including names with an underscore as container networks give them', () => {
    expect(plainHost('hb_events:8765')).toBe('hb_events');
    expect(plainHost('Casa.Example.com.:443')).toBe('casa.example.com');
    expect(plainHost('[::1]:8765')).toBe('[::1]');
    expect(plainHost('127.0.0.1')).toBe('127.0.0.1');
    for (const bad of [undefined, '', 'a b', 'a/b', 'a?b', 'a@b', 'a:b', 'a:99999999', '%61']) expect(plainHost(bad), String(bad)).toBeUndefined();
  });

  it('treats a request that came through a proxy as coming from the internet, whatever Host it carries', async () => {
    expect(PROXY_HEADERS).toHaveLength(9);
    for (const header of PROXY_HEADERS) {
      const res = await rawPost(
        `${base}/mcp`,
        { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${TOKENS.gpt}`, host: 'localhost', [header]: '203.0.113.9' },
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_accessory', arguments: { accessory: 'Desk Lamp', characteristic: 'On', value: true } } }),
      );
      expect(res.body, header).toMatch(/read-only/);
    }
    expect(lamp.values.On).toBe(0);
  });

  it('answers malformed paths with a client error, not a crash', async () => {
    expect((await post(`${base}/mcp/%E0%A4%A`)).status).toBe(401);
    expect((await post(`${base}/mcp/%%%`)).status).toBe(401);
  });

  it('rejects wrong, short and misplaced tokens in the URL', async () => {
    expect((await post(`${base}/mcp/${'x'.repeat(40)}`)).status).toBe(401);
    expect((await post(`${base}/mcp/${URLS.short}`)).status).toBe(401);
    expect((await post(`${base}/other/${URLS.gpt}`)).status).toBe(401);
    expect((await post(`${base}/mcp/${URLS.gpt}/extra`)).status).toBe(401);
    expect((await post(`${base}/mcp?token=${URLS.gpt}`)).status).toBe(401);
  });

  it('only answers to its own hostnames', async () => {
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
    const evil = await rawPost(`${base}/mcp/${URLS.gpt}`, { ...headers, host: 'evil.example' }, init);
    expect(evil.status).toBe(403);
    const dotted = await rawPost(`${base}/mcp/${URLS.gpt}`, { ...headers, host: 'casa.example.com.evil.example' }, init);
    expect(dotted.status).toBe(403);
    const ok = await rawPost(`${base}/mcp/${URLS.gpt}`, { ...headers, host: 'casa.example.com' }, init);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatch(/list_accessories/);
  });

  it('offers webhook delivery and delivers a signed event to the subscriber', async () => {
    const gpt = await connect(`${base}/mcp/${URLS.gpt}`);
    const list = (await gpt.request({ method: 'events/list' }, Any)) as any;
    expect(list.events[0].delivery).toEqual(['poll', 'push', 'webhook']);

    const sub = (await gpt.request(
      { method: 'events/subscribe', params: { name: 'sensor.triggered', arguments: { accessory: 'Front Door' }, delivery: { mode: 'webhook', url: receiverUrl, secret: SECRET }, cursor: null } },
      Any,
    )) as any;
    expect(sub.id).toMatch(/^sub_/);
    expect(received[0]!.body.type).toBe('verification');

    source.change(door.id, 'ContactSensorState', 1);
    await until(() => received.some((r) => !r.body.type));
    const delivery = received.find((r) => !r.body.type)!;
    expect(delivery.signatureOk).toBe(true);
    expect(delivery.headers['x-mcp-subscription-id']).toBe(sub.id);
    // The message id is the delivery's own; the event is identified in the body.
    expect(delivery.headers['webhook-id']).toMatch(/^msg_[A-Za-z0-9_-]{16,}$/);
    expect(delivery.body.eventId).toMatch(/-\d+$/);
    expect(delivery.body).toMatchObject({ name: 'sensor.triggered', data: { summary: 'Front Door: contact opened' } });

    await gpt.request({ method: 'events/unsubscribe', params: { name: 'sensor.triggered', arguments: { accessory: 'Front Door' }, delivery: { url: receiverUrl } } }, Any);
    const before = received.length;
    source.change(door.id, 'ContactSensorState', 0);
    source.change(door.id, 'ContactSensorState', 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(received.length).toBe(before);
  });

  it('reports a callback that cannot be verified as a callback error, not a crash', async () => {
    const gpt = await connect(`${base}/mcp/${URLS.gpt}`);
    const err = await gpt
      .request({ method: 'events/subscribe', params: { name: 'sensor.triggered', delivery: { url: 'https://localhost:1/hook', secret: SECRET } } }, Any)
      .then(() => null, (e: { code: number; data?: any }) => e);
    expect(err).toMatchObject({ code: -32027, data: { reason: 'connection_refused' } });
  });
});

describe('a server that was not opened stays closed', () => {
  it('does not accept a token in the URL', async () => {
    const hub = new Hub({ source: new FakeSource() });
    const agents = new Map<string, Agent>([[TOKENS.gpt, { name: 'gpt', role: 'control' }]]);
    const urlTokens = new Map<string, Agent>([[URLS.gpt, { name: 'gpt', role: 'control' }]]);
    const started = await startHttpServer(hub, { host: '127.0.0.1', port: 0, agents, urlTokens, version: '0' });
    try {
      const res = await fetch(`http://127.0.0.1:${started.port}/mcp/${URLS.gpt}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(401);
    } finally {
      await started.close();
    }
  });
});

describe('the real callback sender', () => {
  it('refuses to deliver into the local network', async () => {
    const send = createSafePost();
    for (const url of ['https://localhost/hook', 'https://127.0.0.1/x', 'https://192.168.1.10/x', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x', 'https://[2002:7f00:1::]/x']) {
      await expect(send(url, {}, '{}'), url).rejects.toBeInstanceOf(DeliveryError);
    }
    await expect(send(receiverUrl, {}, '{}')).rejects.toMatchObject({ code: -32602 });
    expect(received.filter((r) => r.body.probe)).toEqual([]);
  });
  it('refuses plain http', async () => {
    await expect(createSafePost()('http://example.com/x', {}, '{}')).rejects.toMatchObject({ code: -32602 });
  });
  it('tries the next address of a host when the first one does not answer', async () => {
    // What a dual-stack name looks like when the service only listens on IPv4.
    const lookup = async () => [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ];
    const send = createSafePost({ unsafeForTests: { allowPrivateAddresses: true, ca: cert, lookup } });
    const before = received.length;
    const res = await send(receiverUrl, { 'webhook-id': 'x', 'webhook-timestamp': '0', 'webhook-signature': 'v1,x' }, '{"type":"probe"}');
    expect(res.status).toBe(200);
    expect(received.length).toBe(before + 1);
    const untrusted = createSafePost({ unsafeForTests: { allowPrivateAddresses: true, lookup } });
    await expect(untrusted(receiverUrl, { 'webhook-id': 'x', 'webhook-timestamp': '0' }, '{"probe":true}')).rejects.toMatchObject({ reason: 'tls_error' });
  });

  it('never sends a request again elsewhere once the receiver has it, also on a connection that was reused', async () => {
    // A receiver that answers the first request and, having read the second one whole, drops the connection.
    let seen = 0;
    const { createServer } = await import('node:https');
    const flaky = createServer({ key: readFileSync(path.join(certDir, 'key.pem')), cert }, (req, res) => {
      req.resume();
      req.on('end', () => {
        seen++;
        if (seen === 1) res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        else req.socket.destroy();
      });
    });
    await new Promise<void>((r) => flaky.listen(0, '127.0.0.1', () => r()));
    try {
      const lookup = async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ];
      const send = createSafePost({ unsafeForTests: { allowPrivateAddresses: true, ca: cert, lookup } });
      const url = `https://localhost:${(flaky.address() as { port: number }).port}/hook`;
      expect((await send(url, {}, '{"n":1}')).status).toBe(200);
      await expect(send(url, {}, '{"n":2}')).rejects.toMatchObject({ reason: 'connection_refused', afterConnect: true });
      // Once for each request: the second was not offered to the "next address".
      expect(seen).toBe(2);
    } finally {
      flaky.closeAllConnections();
      await new Promise((r) => flaky.close(r));
    }
  });

  it('gives each address family a turn, so a name with many IPv6 addresses is still reachable over IPv4', () => {
    const v6 = (n: number) => ({ address: `2001:db8::${n}`, family: 6 });
    const v4 = (n: number) => ({ address: `203.0.113.${n}`, family: 4 });
    expect(addressesToTry([v6(1), v6(2), v6(3), v4(1)]).map((a) => a.address)).toEqual(['2001:db8::1', '203.0.113.1', '2001:db8::2']);
    expect(addressesToTry([v4(1), v4(2), v4(3), v4(4)]).map((a) => a.address)).toEqual(['203.0.113.1', '203.0.113.2', '203.0.113.3']);
    expect(addressesToTry([v4(1), v6(1)]).map((a) => a.address)).toEqual(['203.0.113.1', '2001:db8::1']);
    expect(addressesToTry([])).toEqual([]);
  });

  it('does not trust an unknown certificate', async () => {
    const send = createSafePost({ unsafeForTests: { allowPrivateAddresses: true } });
    await expect(send(receiverUrl, { 'webhook-id': 'x', 'webhook-timestamp': '0' }, '{"probe":true}')).rejects.toMatchObject({ reason: 'tls_error' });
  });
});
