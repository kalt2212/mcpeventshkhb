import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.js';
import { ERR, EventsError } from '../src/catalog.js';
import { Hub } from '../src/hub.js';
import { EventLog } from '../src/log.js';
import type { Accessory } from '../src/types.js';
import { CALLBACK_ENDPOINT_ERROR, DeliveryError, isPublicAddress, parseCallbackUrl, parseSecret, sign, WebhookManager, type PostResult } from '../src/webhook.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

const SECRET_BYTES = Buffer.alloc(32, 7);
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;
const URL_OK = 'https://receiver.example.com/hooks/abc';
const alice: Agent = { name: 'alice', role: 'read' };
const bob: Agent = { name: 'bob', role: 'read' };

const codeOf = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return { code: (e as EventsError).code, data: (e as EventsError).data };
  }
  return undefined;
};

describe('callback URL and secret validation', () => {
  it('accepts only https URLs without credentials', async () => {
    expect(parseCallbackUrl(URL_OK).hostname).toBe('receiver.example.com');
    for (const bad of ['http://receiver.example.com/x', 'ftp://x', 'not a url', 'https://user:pw@receiver.example.com/', 'https://receiver.example.com:8443/x', 'https://receiver.example.com:22/', 42]) {
      expect((await codeOf(() => parseCallbackUrl(bad)))?.code, String(bad)).toBe(ERR.InvalidParams);
    }
  });
  it('accepts only Standard Webhooks secrets of 24 to 64 bytes', async () => {
    expect(parseSecret(SECRET)).toEqual(SECRET_BYTES);
    const b64 = (n: number) => `whsec_${Buffer.alloc(n, 1).toString('base64')}`;
    for (const bad of ['secret', b64(23), b64(65), 'whsec_!!!', undefined]) {
      expect((await codeOf(() => parseSecret(bad)))?.code, String(bad)).toBe(ERR.InvalidParams);
    }
    expect(parseSecret(b64(24))).toHaveLength(24);
    expect(parseSecret(b64(64))).toHaveLength(64);
  });
  it('signs the way Standard Webhooks specifies', () => {
    const expected = createHmac('sha256', SECRET_BYTES).update('msg_1.1700000000.{"a":1}').digest('base64');
    expect(sign(SECRET_BYTES, 'msg_1', 1700000000, '{"a":1}')).toBe(`v1,${expected}`);
  });
});

describe('isPublicAddress', () => {
  it('rejects loopback, private, link-local, CGNAT and other special ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.18.0.1']) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:192.168.1.1', '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::', '2001::1', '2001:0:4136:e378::1', '2001:10::1', '2001:20::1', '2001:2::1', '3fff::1', '64:ff9b::7f00:1']) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });
  it('accepts ordinary public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
    expect(isPublicAddress('not-an-ip')).toBe(false);
  });
});

describe('WebhookManager', () => {
  let source: FakeSource;
  let hub: Hub;
  let door: Accessory;
  let motion: Accessory;
  let leak: Accessory;
  let posts: Array<{ url: string; headers: Record<string, string>; body: any; raw: string }>;
  let respond: (body: any, n: number) => PostResult | Promise<PostResult>;
  let manager: WebhookManager;

  const echo = (body: any): PostResult => (body.type === 'verification' ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) } : { status: 200, body: '' });
  const events = () => posts.filter((p) => !p.body.type);
  const subscribe = (agent = alice, extra: Record<string, unknown> = {}) =>
    manager.subscribe(agent, { name: 'sensor.triggered', delivery: { mode: 'webhook', url: URL_OK, secret: SECRET }, cursor: null, ...extra });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
    source = new FakeSource();
    door = source.add(fakeAccessory('Front Door', 'ContactSensor', 'ContactSensorState', 0));
    motion = source.add(fakeAccessory('Hall Motion', 'MotionSensor', 'MotionDetected', 0));
    leak = source.add(fakeAccessory('Kitchen Leak', 'LeakSensor', 'LeakDetected', 0));
    hub = new Hub({ source, log: new EventLog({ bootId: 'boot' }) });
    posts = [];
    respond = echo;
    manager = new WebhookManager(hub, {
      post: async (url, headers, raw) => {
        const body = JSON.parse(raw);
        posts.push({ url, headers, body, raw });
        return respond(body, posts.length);
      },
      retryDelaysMs: [1000, 2000],
      suspendAfter: 3,
    });
  });
  afterEach(() => {
    manager.stop();
    vi.useRealTimers();
  });

  it('verifies the endpoint with a signed challenge before subscribing', async () => {
    const r = await subscribe();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ type: 'verification' });
    expect(posts[0]!.headers['webhook-id']).toMatch(/^msg_verification_/);
    expect(posts[0]!.headers['x-mcp-subscription-id']).toBe(r.id);
    expect(r.id).toMatch(/^sub_[0-9a-f]{16}$/);
    expect(r).toMatchObject({ resultType: 'complete', truncated: false, cursor: 'boot:0', refreshBefore: '2026-11-29T13:00:00.000Z' });
  });

  it('refuses to subscribe an endpoint that does not echo the challenge or is unreachable', async () => {
    respond = () => ({ status: 200, body: JSON.stringify({ challenge: 'wrong' }) });
    expect(await codeOf(subscribe())).toEqual({ code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'challenge_failed' } });
    respond = () => ({ status: 404, body: 'secret internal page' });
    expect(await codeOf(subscribe())).toEqual({ code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_4xx' } });
    respond = () => {
      throw new DeliveryError('timeout');
    };
    expect(await codeOf(subscribe())).toEqual({ code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'timeout' } });
    expect(manager.size).toBe(0);
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events()).toEqual([]);
  });

  it('delivers a matching event as a signed POST', async () => {
    const r = await subscribe();
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    const [delivery] = events();
    expect(delivery!.url).toBe(URL_OK);
    expect(delivery!.body).toMatchObject({ name: 'sensor.triggered', cursor: 'boot:1', data: { summary: 'Front Door: contact opened' } });
    expect(delivery!.headers).toMatchObject({ 'content-type': 'application/json', 'x-mcp-subscription-id': r.id });
    const messageId = delivery!.headers['webhook-id']!;
    expect(messageId).toMatch(/^msg_[A-Za-z0-9_-]{16,}$/);
    const ts = Number(delivery!.headers['webhook-timestamp']);
    expect(ts).toBe(Math.floor(Date.parse('2026-11-29T12:00:00Z') / 1000));
    expect(delivery!.headers['webhook-signature']).toBe(sign(SECRET_BYTES, messageId, ts, delivery!.raw));
  });

  it('retries with backoff, re-signing each attempt, then gives up', async () => {
    await subscribe();
    respond = (body) => (body.type ? echo(body) : { status: 503, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(events()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(events()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events()).toHaveLength(3);
    const stamps = events().map((p) => p.headers['webhook-timestamp']);
    expect(new Set(stamps).size).toBe(3);
    expect(new Set(events().map((p) => p.headers['webhook-id'])).size).toBe(1);
  });

  it('stops retrying once the endpoint accepts', async () => {
    await subscribe();
    let failures = 1;
    respond = (body) => (body.type ? echo(body) : failures-- > 0 ? { status: 500, body: '' } : { status: 204, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events()).toHaveLength(2);
  });

  it('for an agent whose host expects it, sends the event id as the delivery id', async () => {
    // ChatGPT documents `webhook-id` as "the same value as the body's eventId"; the specification says otherwise.
    const gpt = { name: 'gpt', role: 'read' as const, webhookId: 'event' as const };
    await subscribe(gpt);
    await subscribe(alice);
    let failures = 1;
    respond = (body, n) => (body.type ? echo(body) : failures-- > 0 ? { status: 500, body: '' } : { status: 204, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    const sent = events();
    const eventId = sent[0]!.body.eventId;
    const ids = new Set(sent.map((p) => p.headers['webhook-id']));
    // One of the two subscriptions uses the event id, kept across its retry; the other its own message id.
    expect(ids.has(eventId)).toBe(true);
    expect([...ids].filter((id) => id !== eventId)).toHaveLength(1);
    expect([...ids].find((id) => id !== eventId)).toMatch(/^msg_/);
    // Control envelopes keep ids of their own either way.
    expect(posts.filter((p) => p.body.type === 'verification').every((p) => /^msg_verification_/.test(p.headers['webhook-id']!))).toBe(true);
  });

  it('takes 410 Gone as "not this event again", and keeps the subscription', async () => {
    await subscribe();
    respond = (body) => (body.type ? echo(body) : { status: 410, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    // Not retried, not counted as the endpoint failing, and the subscription is still there.
    expect(events()).toHaveLength(1);
    expect(manager.size).toBe(1);
    respond = echo;
    source.change(motion.id, 'MotionDetected', 1);
    await settle();
    expect(events()).toHaveLength(2);
    const refreshed = await subscribe();
    expect(refreshed.deliveryStatus).toMatchObject({ active: true });
    expect((refreshed.deliveryStatus as { lastError?: unknown }).lastError ?? null).toBeNull();
  });

  it('gives every delivered message its own id, kept across retries and never derived from the event id', async () => {
    await subscribe();
    await subscribe(alice, { name: 'sensor.triggered', arguments: { kinds: ['contact'] } });
    let failures = 2;
    respond = (body) => (body.type ? echo(body) : failures-- > 0 ? { status: 500, body: '' } : { status: 204, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    const sent = events();
    // One event on two subscriptions: two messages, each retried once.
    expect(sent).toHaveLength(4);
    const bySub = new Map<string, Set<string>>();
    for (const p of sent) {
      const ids = bySub.get(p.headers['x-mcp-subscription-id']!) ?? new Set<string>();
      ids.add(p.headers['webhook-id']!);
      bySub.set(p.headers['x-mcp-subscription-id']!, ids);
      expect(p.headers['webhook-id']).toMatch(/^msg_[A-Za-z0-9_-]{16,}$/);
      expect(p.headers['webhook-id']).not.toContain(p.body.eventId);
    }
    expect(bySub.size).toBe(2);
    const [a, b] = [...bySub.values()];
    expect(a!.size).toBe(1);
    expect(b!.size).toBe(1);
    expect([...a!][0]).not.toBe([...b!][0]);
    // The event itself is the same on both.
    expect(new Set(sent.map((p) => p.body.eventId)).size).toBe(1);
  });

  it('suspends after repeated failures and reports it on refresh, which reactivates delivery', async () => {
    const first = await subscribe(alice, { name: 'accessory.changed' });
    respond = (body) => (body.type ? echo(body) : { status: 500, body: 'do not leak this' });
    for (let i = 0; i < 3; i++) {
      source.change(door.id, 'ContactSensorState', i % 2 ? 0 : 1);
      await vi.advanceTimersByTimeAsync(5000);
    }
    const before = events().length;
    source.change(motion.id, 'MotionDetected', 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events()).toHaveLength(before);

    respond = echo;
    // The client refreshes without a cursor: it starts from now, and is told events were missed.
    const refreshed = await subscribe(alice, { name: 'accessory.changed' });
    expect(refreshed.deliveryStatus).toMatchObject({ active: false, lastError: 'http_5xx' });
    expect(refreshed.truncated).toBe(true);
    expect(JSON.stringify(refreshed)).not.toContain('do not leak');
    await settle();
    expect(events().length).toBe(before);
    source.change(motion.id, 'MotionDetected', 0);
    await settle();
    expect(events().length).toBe(before + 1);
    expect(first.id).toBe(refreshed.id);
  });

  it('on a refresh after a suspension, replays from the cursor the client kept, so nothing is lost', async () => {
    const first = await subscribe(alice, { name: 'accessory.changed' });
    respond = (body) => (body.type ? echo(body) : { status: 500, body: '' });
    for (let i = 0; i < 3; i++) {
      source.change(door.id, 'ContactSensorState', i % 2 ? 0 : 1);
      await vi.advanceTimersByTimeAsync(5000);
    }
    // While suspended: this one is never attempted.
    source.change(motion.id, 'MotionDetected', 1);
    await vi.advanceTimersByTimeAsync(5000);
    const attempted = events().length;

    respond = echo;
    const refreshed = await subscribe(alice, { name: 'accessory.changed', cursor: first.cursor });
    expect(refreshed.truncated).toBe(false);
    await settle();
    // Everything since that cursor arrives: the three that failed and the one that was never tried.
    const delivered = events().slice(attempted);
    expect(delivered).toHaveLength(4);
    expect(new Set(delivered.map((p) => p.body.eventId)).size).toBe(4);
    expect(delivered.map((p) => p.body.data.accessoryName)).toEqual(['Front Door', 'Front Door', 'Front Door', 'Hall Motion']);
  });

  it('a refresh after a suspension still reports a loss from before the cursor, and one made by the replay itself', async () => {
    const first = await subscribe(alice, { name: 'accessory.changed' });
    // Seven in a minute: the seventh is lost to the limit, before anything fails.
    for (let i = 0; i < 7; i++) {
      source.change(door.id, 'ContactSensorState', i % 2 ? 0 : 1);
      vi.advanceTimersByTime(2100);
      await settle();
    }
    const afterBurst = hub.log.cursorNow();
    vi.advanceTimersByTime(60_000);
    // The endpoint goes down altogether: the gap that would have announced that loss is refused too.
    respond = () => ({ status: 500, body: '' });
    for (let i = 0; i < 3; i++) {
      source.change(motion.id, 'MotionDetected', i % 2 ? 0 : 1);
      await vi.advanceTimersByTimeAsync(5000);
    }
    respond = echo;
    // The client's cursor is past the event the limit dropped, so the replay cannot bring it back.
    const refreshed = await subscribe(alice, { name: 'accessory.changed', cursor: afterBurst });
    expect(refreshed.truncated).toBe(true);
    expect(first.id).toBe(refreshed.id);

    // And a replay longer than the limit allows says so in the same answer.
    vi.advanceTimersByTime(120_000);
    respond = (body) => (body.type ? echo(body) : { status: 500, body: '' });
    for (let i = 0; i < 3; i++) {
      source.change(leak.id, 'StatusActive', i);
      await vi.advanceTimersByTimeAsync(5000);
    }
    const from = hub.log.cursorNow();
    for (let i = 0; i < 9; i++) {
      source.change(door.id, 'ContactSensorState', i % 2 ? 0 : 1);
      vi.advanceTimersByTime(2100);
    }
    respond = echo;
    const replayed = await subscribe(alice, { name: 'accessory.changed', cursor: from });
    expect(replayed.deliveryStatus).toMatchObject({ active: false });
    expect(replayed.truncated).toBe(true);
    // What the limit kept out of the replay is not pushed later. It is still there to be fetched: the
    // cursor in the answer is where the replay started, and reading from it (events/poll) returns every
    // one of them: eight, two more than the limit let through (the first of the nine writes set the value
    // the door already had).
    const all = hub.log.read(replayed.cursor as string, { filter: (e) => e.name === 'accessory.changed' && e.data.accessoryId === door.id, maxEvents: 50 });
    expect(all.truncated).toBe(false);
    expect(all.events).toHaveLength(8);
  });

  it('a retry that was waiting when deliveries were suspended does not fire later on its own', async () => {
    await subscribe(alice, { name: 'accessory.changed' });
    respond = (body) => (body.type ? echo(body) : { status: 500, body: '' });
    // Three events close together: the third exhausts its retries while the others are still backing off.
    source.change(door.id, 'ContactSensorState', 1);
    await vi.advanceTimersByTimeAsync(2500);
    source.change(door.id, 'ContactSensorState', 0);
    await vi.advanceTimersByTimeAsync(2500);
    source.change(door.id, 'ContactSensorState', 1);
    await vi.advanceTimersByTimeAsync(5000);
    source.change(motion.id, 'MotionDetected', 1);
    await vi.advanceTimersByTimeAsync(600);
    // Suspended by now. The endpoint recovers, but nobody has refreshed.
    const before = events().length;
    respond = echo;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events()).toHaveLength(before);
  });

  it('is idempotent: refreshing keeps one subscription, extends it and can rotate the secret', async () => {
    const first = await subscribe();
    vi.advanceTimersByTime(30 * 60_000);
    const rotated = Buffer.alloc(32, 9);
    const second = await subscribe(alice, { delivery: { mode: 'webhook', url: URL_OK, secret: `whsec_${rotated.toString('base64')}` }, ttlMs: 600_000 });
    expect(second.id).toBe(first.id);
    expect(manager.size).toBe(1);
    expect(second.refreshBefore).toBe('2026-11-29T12:40:00.000Z');
    expect(posts.filter((p) => p.body.type === 'verification')).toHaveLength(1);
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    const d = events()[0]!;
    expect(d.headers['webhook-signature']).toBe(sign(rotated, d.headers['webhook-id']!, Number(d.headers['webhook-timestamp']), d.raw));
  });

  it('keeps agents apart: the same URL and event for two agents are two subscriptions', async () => {
    const a = await subscribe(alice);
    const b = await subscribe(bob);
    expect(a.id).not.toBe(b.id);
    expect(manager.size).toBe(2);
    expect((await codeOf(() => manager.unsubscribe({ name: 'carol', role: 'read' }, { name: 'sensor.triggered', delivery: { url: URL_OK } })))?.code).toBe(ERR.NotFound);
    expect(manager.unsubscribe(alice, { name: 'sensor.triggered', delivery: { url: URL_OK } })).toEqual({ resultType: 'complete' });
    expect(manager.size).toBe(1);
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events().map((p) => p.headers['x-mcp-subscription-id'])).toEqual([b.id]);
  });

  it('expires a subscription that is not refreshed', async () => {
    await subscribe(alice, { ttlMs: 600_000 });
    vi.advanceTimersByTime(600_001);
    expect(manager.size).toBe(0);
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events()).toEqual([]);
  });

  it('clamps the lifetime and never grants no-expiry, because subscriptions live in memory', async () => {
    expect((await subscribe(alice, { ttlMs: 1000 })).refreshBefore).toBe('2026-11-29T12:05:00.000Z');
    manager.stop();
    expect((await subscribe(alice, { ttlMs: null })).refreshBefore).toBe('2026-11-29T13:00:00.000Z');
    manager.stop();
    expect((await subscribe(alice, { ttlMs: 7 * 24 * 3600_000 })).refreshBefore).toBe('2026-11-30T12:00:00.000Z');
  });

  it('validates the request before contacting anything', async () => {
    expect((await codeOf(subscribe(alice, { delivery: { url: 'http://receiver.example.com/x', secret: SECRET } })))?.code).toBe(ERR.InvalidParams);
    expect((await codeOf(subscribe(alice, { delivery: { url: URL_OK, secret: 'hunter2' } })))?.code).toBe(ERR.InvalidParams);
    expect((await codeOf(subscribe(alice, { name: 'door.opened' })))?.code).toBe(ERR.NotFound);
    expect((await codeOf(subscribe(alice, { arguments: { accessory: 'Frnt Door' } })))?.code).toBe(ERR.NotFound);
    expect((await codeOf(subscribe(alice, { delivery: { mode: 'push', url: URL_OK, secret: SECRET } })))?.code).toBe(ERR.Unsupported);
    expect(posts).toEqual([]);
  });

  it('limits subscriptions per agent', async () => {
    const small = new WebhookManager(hub, { post: async (_u, _h, raw) => echo(JSON.parse(raw)), maxPerAgent: 2 });
    const sub = (n: number) => small.subscribe(alice, { name: 'sensor.triggered', delivery: { url: `${URL_OK}/${n}`, secret: SECRET } });
    await sub(1);
    await sub(2);
    expect((await codeOf(sub(3)))?.code).toBe(ERR.ResourceExhausted);
    small.stop();
  });

  it('counts subscriptions that are still being verified, so a burst cannot exceed the limit', async () => {
    const small = new WebhookManager(hub, { post: async (_u, _h, raw) => { await new Promise((r) => setTimeout(r, 50)); return echo(JSON.parse(raw)); }, maxPerAgent: 3 });
    const attempts = Array.from({ length: 10 }, (_, n) =>
      small.subscribe(alice, { name: 'sensor.triggered', delivery: { url: `${URL_OK}/${n}`, secret: SECRET } }).then(() => 'ok', (e: EventsError) => e.code),
    );
    await vi.advanceTimersByTimeAsync(100);
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r === 'ok')).toHaveLength(3);
    expect(results.filter((r) => r === ERR.ResourceExhausted)).toHaveLength(7);
    expect(small.size).toBe(3);
    small.stop();
  });

  it('treats concurrent identical subscribes as one subscription with one listener', async () => {
    const before = hub.log.listenerCount;
    const slow = new WebhookManager(hub, {
      post: async (url, headers, raw) => {
        const body = JSON.parse(raw);
        posts.push({ url, headers, body, raw });
        if (body.type === 'verification') await new Promise((r) => setTimeout(r, 50));
        return echo(body);
      },
    });
    const three = [1, 2, 3].map(() => slow.subscribe(alice, { name: 'sensor.triggered', delivery: { url: URL_OK, secret: SECRET } }));
    await vi.advanceTimersByTimeAsync(100);
    const ids = (await Promise.all(three)).map((r) => r.id);
    expect(new Set(ids).size).toBe(1);
    expect(slow.size).toBe(1);
    expect(hub.log.listenerCount).toBe(before + 1);
    expect(posts.filter((p) => p.body.type === 'verification')).toHaveLength(1);
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events()).toHaveLength(1);
    slow.unsubscribe(alice, { name: 'sensor.triggered', delivery: { url: URL_OK } });
    expect(hub.log.listenerCount).toBe(before);
    slow.stop();
  });

  it('does not let an old retry fire after the subscription was replaced', async () => {
    await subscribe();
    respond = (body) => (body.type ? echo(body) : { status: 503, body: '' });
    source.change(door.id, 'ContactSensorState', 1);
    await settle();
    expect(events()).toHaveLength(1);
    manager.unsubscribe(alice, { name: 'sensor.triggered', delivery: { url: URL_OK } });
    respond = echo;
    await subscribe();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events()).toHaveLength(1);
  });

  it('replays from a cursor when asked', async () => {
    source.change(door.id, 'ContactSensorState', 1);
    const r = await subscribe(alice, { cursor: 'boot:0' });
    await settle();
    expect(events()).toHaveLength(1);
    expect(r.cursor).toBe('boot:0');
  });

  it('limits a burst, announces the gap, and still delivers a leak at once', async () => {
    await subscribe();
    for (let i = 0; i < 10; i++) {
      source.change(motion.id, 'MotionDetected', 1);
      source.change(motion.id, 'MotionDetected', 0);
      vi.advanceTimersByTime(2100);
      await settle();
    }
    expect(events()).toHaveLength(6);
    source.change(leak.id, 'LeakDetected', 1);
    await settle();
    expect(events()).toHaveLength(7);
    expect(events()[6]!.body.data.summary).toBe('Kitchen Leak: leak detected');
    expect(posts.filter((p) => p.body.type === 'gap')).toHaveLength(1);
  });

  it('tells a refresh about events the limit dropped when no gap could be announced', async () => {
    await subscribe();
    // Seven in a minute: the seventh is dropped, and nothing follows that could carry the gap.
    for (let i = 0; i < 7; i++) {
      source.change(motion.id, 'MotionDetected', 1);
      source.change(motion.id, 'MotionDetected', 0);
      vi.advanceTimersByTime(2100);
      await settle();
    }
    expect(events()).toHaveLength(6);
    expect(posts.filter((p) => p.body.type === 'gap')).toHaveLength(0);
    expect((await subscribe()).truncated).toBe(true);
    // Said once.
    expect((await subscribe()).truncated).toBe(false);
  });

  it('keeps the loss on record when the gap announcement itself does not get through', async () => {
    await subscribe();
    respond = (body) => (body.type === 'gap' ? { status: 500, body: '' } : echo(body));
    for (let i = 0; i < 7; i++) {
      source.change(motion.id, 'MotionDetected', 1);
      source.change(motion.id, 'MotionDetected', 0);
      vi.advanceTimersByTime(2100);
      await settle();
    }
    // A leak gets through the limit and would carry the gap, which the receiver refuses.
    source.change(leak.id, 'LeakDetected', 1);
    await settle();
    expect(posts.filter((p) => p.body.type === 'gap')).toHaveLength(1);
    expect((await subscribe()).truncated).toBe(true);
  });

  it('does not keep a state.held watch for a subscription whose callback could not be verified', async () => {
    respond = () => ({ status: 500, body: '' });
    await expect(
      manager.subscribe(alice, {
        name: 'state.held',
        arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 600 },
        delivery: { mode: 'webhook', url: URL_OK, secret: SECRET },
        cursor: null,
      }),
    ).rejects.toThrow();
    expect(hub.held.size).toBe(0);
    // And the failed attempt does not count against the agent's subscriptions.
    respond = echo;
    for (let i = 0; i < 20; i++) await manager.subscribe(alice, { name: 'sensor.triggered', arguments: { kinds: ['contact'] }, delivery: { mode: 'webhook', url: `${URL_OK}/${i}`, secret: SECRET }, cursor: null });
  });

  it('releases a state.held watch when the subscription ends', async () => {
    await manager.subscribe(alice, {
      name: 'state.held',
      arguments: { accessory: 'Front Door', characteristic: 'ContactSensorState', equals: 1, forSeconds: 60 },
      delivery: { url: URL_OK, secret: SECRET },
    });
    expect(hub.held.size).toBe(1);
    source.change(door.id, 'ContactSensorState', 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events()[0]!.body.data).toMatchObject({ heldSeconds: 60 });
    manager.stop();
    expect(hub.held.size).toBe(0);
  });
});

describe('WebhookManager callback host allowlist (Finding 3)', () => {
  const make = (allowedCallbackHosts?: string[]) => {
    const hub = new Hub({ source: new FakeSource(), log: new EventLog({ bootId: 'boot' }) });
    return new WebhookManager(hub, {
      post: async (_u, _h, raw) => { const b = JSON.parse(raw); return { status: 200, body: b.type === 'verification' ? JSON.stringify({ challenge: b.challenge }) : '' }; },
      ...(allowedCallbackHosts ? { allowedCallbackHosts } : {}),
    });
  };
  const sub = (m: WebhookManager, url: string) => m.subscribe(alice, { name: 'sensor.triggered', delivery: { mode: 'webhook', url, secret: SECRET }, cursor: null });
  it('subscribes when the callback host is on the allowlist', async () => {
    await expect(sub(make(['receiver.example.com']), URL_OK)).resolves.toMatchObject({ resultType: 'complete' });
  });
  it('refuses a callback host that is not on the allowlist', async () => {
    await expect(sub(make(['hooks.example.com']), URL_OK)).rejects.toMatchObject({ code: ERR.InvalidParams });
  });
  it('keeps the existing behaviour when no allowlist is configured', async () => {
    await expect(sub(make(), URL_OK)).resolves.toMatchObject({ resultType: 'complete' });
  });
});
