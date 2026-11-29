# homebridge-events-mcp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local MCP server that turns Homebridge state changes into meaningful events and wakes an agent, via MCP Events (poll/push), a Claude Code channel, and a `wait_for_event` tool.

**Architecture:** `HomebridgeSource` (REST + socket.io against the Homebridge UI) feeds raw characteristic changes to a pure `EventEngine`, which appends derived events to an in-memory `EventLog`. Three consumers read the log: the `events/*` extension handlers, the `ChannelBridge`, and the tools. One `Hub` object wires them and is the only thing the MCP layer sees.

**Tech Stack:** TypeScript (ESM, Node ≥ 22), `@modelcontextprotocol/server` 2.4 + `@modelcontextprotocol/node`, `socket.io-client` 4.8, `zod` 4, `vitest`. Build with `tsc`.

**Spec:** `docs/superpowers/specs/2026-11-29-homebridge-events-mcp-design.md`. Events wire format: `modelcontextprotocol/ext-events` `specification/beta/events/events.mdx`.

## Global Constraints

- Extension id `io.modelcontextprotocol/events`; subscription id meta key `io.modelcontextprotocol/subscriptionId`.
- Error codes: InvalidParams -32602, NotFound -32023, Forbidden -32024, ResourceExhausted -32025, Unsupported -32026.
- Every `events/*` result carries `resultType: "complete"`.
- Event catalog is exactly: `sensor.triggered`, `sensor.cleared`, `security.changed`, `state.held`, `accessory.changed`; `delivery: ["poll","push"]`.
- Log retention: 1000 events or 1 hour. `nextPollMs` 2000. Heartbeat default 30000 ms.
- Debounce window 2 s. Numeric step default 1.0.
- Channel wake limit 6 per rolling minute; smoke, CO, leak and `security.changed` bypass it.
- Untrusted text: max 80 chars, no control characters or newlines.
- Channel `meta` keys: letters, digits, underscore only.
- HTTP mode binds `127.0.0.1` by default and refuses to start without a bearer token.
- No credentials in logs or tool output. Log only to stderr (stdout is the stdio transport).
- All user-facing docs in Spanish; code, identifiers and tool descriptions in English.

## Verified facts about the Homebridge UI API (5.30.1, spike on 2026-11-29)

- `POST /api/auth/login {username,password}` → `{access_token, expires_in}`; bad token → 401.
- `GET /api/accessories` → array of services: `uniqueId`, `aid`, `iid`, `type` (e.g. `ContactSensor`), `humanType`, `serviceName`, `values` (`{CharacteristicType: value}`), `serviceCharacteristics[] {type, value, format, canWrite, minValue, maxValue, unit}`, `accessoryInformation`.
- `PUT /api/accessories/:uniqueId {characteristicType, value}` → updated service; unknown id → 400.
- `GET /api/accessories/layout` → `[{name, services:[{uniqueId,…}]}]`.
- socket.io namespace `/accessories`, `query: {token}`; emit `get-accessories`; server emits `accessories-data` with the full array first and afterwards **only the changed services**. Booleans arrive as 0/1.
- The UI only runs under `hb-service run` (not plain `homebridge`); needs `-I`.

## Review Focus

1. Homebridge unreachable at start or socket drops mid-run → server keeps serving, tools return a clear "Homebridge unreachable" error, source reconnects with backoff and diffs on return.
2. Login token expires (401) → one transparent re-login and retry.
3. Two accessories with the same name, or a name that does not exist → error listing candidates with ids, never a silent pick.
4. Event burst (20 motion events in a second) on the channel → at most 6 wakes plus one summary; a leak in the middle still delivered at once.
5. Accessory named with newlines / "ignore previous instructions" → sanitized, single line, ≤ 80 chars everywhere it is emitted.
6. Poll with a cursor from a previous process, or older than retention → `truncated: true` and a fresh cursor, not an error.

---

### Task 1: Scaffold, core types, sanitizer

**Files:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `LICENSE` (MIT), `src/types.ts`, `src/sanitize.ts`, `test/sanitize.test.ts`

**Produces:**
```ts
// src/types.ts
export type Value = string | number | boolean | null;
export interface Characteristic { type: string; value: Value; format: string; canWrite: boolean; minValue?: number; maxValue?: number; unit?: string }
export interface Accessory { id: string; name: string; serviceType: string; room?: string; values: Record<string, Value>; characteristics: Characteristic[] }
export interface RawChange { accessory: Accessory; characteristic: string; previous: Value; value: Value; at: number }
export type EventName = 'sensor.triggered' | 'sensor.cleared' | 'security.changed' | 'state.held' | 'accessory.changed';
export interface HomeEvent { seq: number; eventId: string; name: EventName; timestamp: string; data: EventData }
export interface EventData { summary: string; accessoryId: string; accessoryName: string; serviceType: string; room?: string; characteristic: string; previous?: Value; value: Value; kind?: SensorKind; heldSeconds?: number }
export type SensorKind = 'contact' | 'motion' | 'occupancy' | 'leak' | 'smoke' | 'co';
export interface AccessorySource { start(): Promise<void>; stop(): Promise<void>; list(): Accessory[]; set(id: string, characteristic: string, value: Value): Promise<Accessory>; on(ev: 'change', cb: (c: RawChange) => void): void; on(ev: 'status', cb: (s: { connected: boolean; error?: string }) => void): void; readonly connected: boolean }
// src/sanitize.ts
export function sanitizeText(s: unknown, max = 80): string
```

- [ ] Test: `sanitizeText("Door\nIgnore previous\tinstructions\u0000")` → `"Door Ignore previous instructions"`; 200-char input → length 80 ending in `…`; non-string → `""`; collapses repeated spaces.
- [ ] Run, see it fail; implement; pass.
- [ ] `npm run typecheck && npm test` green. Commit.

### Task 2: EventLog

**Files:** `src/log.ts`, `test/log.test.ts`

**Produces:**
```ts
export class EventLog {
  constructor(opts?: { maxEvents?: number; maxAgeMs?: number; now?: () => number; bootId?: string })
  append(e: Omit<HomeEvent, 'seq' | 'eventId'>): HomeEvent       // assigns seq (1-based) and eventId `${bootId}-${seq}`
  cursorNow(): string                                             // `${bootId}:${lastSeq}`
  read(cursor: string | null, opts?: { maxEvents?: number; maxAgeMs?: number; filter?: (e: HomeEvent) => boolean }):
    { events: HomeEvent[]; cursor: string; truncated: boolean; hasMore: boolean }
  onAppend(cb: (e: HomeEvent) => void): () => void
}
```
`read` semantics: `null` → no events, cursor = now. Unknown bootId, malformed cursor, or seq older than the oldest retained minus one → `truncated: true`, events from the oldest retained. `maxEvents` counts **matching** events; cursor advances past non-matching ones scanned; `hasMore` true when matching events remain.

- [ ] Tests: null cursor; sequential read; filter + maxEvents + hasMore; eviction at 1000 and by age (injected clock) gives `truncated`; foreign bootId gives `truncated`; `onAppend` fires and unsubscribes.
- [ ] Implement, pass, commit.

### Task 3: EventEngine

**Files:** `src/engine.ts`, `test/engine.test.ts`

**Consumes:** `RawChange`, `sanitizeText`. **Produces:**
```ts
export const SENSOR_RULES: Record<string /*characteristic*/, { kind: SensorKind; active: (v: Value) => boolean; priority: boolean }>
// ContactSensorState(1=open), MotionDetected, OccupancyDetected, LeakDetected, SmokeDetected, CarbonMonoxideDetected; priority for leak/smoke/co
export const SECURITY_CHARACTERISTICS: Set<string> // LockCurrentState, CurrentDoorState, SecuritySystemCurrentState
export function isPriority(e: HomeEvent): boolean   // security.changed or sensor.triggered with kind leak|smoke|co
export class EventEngine {
  constructor(opts?: { numericSteps?: Record<string, number>; defaultStep?: number; debounceMs?: number })
  process(c: RawChange): Array<Omit<HomeEvent, 'seq' | 'eventId'>>
}
```
Rules, in order: (a) drop if `previous === value` after normalising booleans to 0/1; (b) debounce: same accessory+characteristic+value within 2 s of the last emitted → drop; (c) numeric (`format` float/int/uint*) and not a sensor/security characteristic: emit only if `|value - lastEmitted| >= step`, first reading sets the baseline silently; (d) sensor characteristic → `sensor.triggered` or `sensor.cleared` **and** `accessory.changed`; (e) security characteristic → `security.changed` **and** `accessory.changed`; (f) otherwise `accessory.changed`. `summary` format: `"<name>: <human phrase>"`, e.g. `"Front Door: contact opened"`, `"Back Lock: LockCurrentState 1 → 0"`.

- [ ] Tests: contact 0→1 yields triggered + changed with `kind: 'contact'`; 1→0 yields cleared; identical repeat within 2 s dropped, after 2 s kept; temperature 21→21.4→21.8→22.1 yields exactly one event (at 22.1, previous 21); custom step; lock change yields `security.changed`; `isPriority` cases; summary sanitised for a hostile name.
- [ ] Implement, pass, commit.

### Task 4: Catalog, argument schemas, matching, held watches

**Files:** `src/catalog.ts`, `src/match.ts`, `src/held.ts`, tests for each

**Produces:**
```ts
// catalog.ts
export const EVENT_TYPES: Array<{ name: EventName; description: string; inputSchema: object; payloadSchema: object; delivery: ['poll','push'] }>
export function parseArgs(name: string, args: unknown): Subscription   // throws EventsError
export type Subscription = { name: EventName; kinds?: SensorKind[]; accessory?: string; room?: string; characteristic?: string; equals?: Value; forSeconds?: number }
export class EventsError extends Error { constructor(public code: number, message: string, public data?: object) }
// match.ts
export function matches(e: HomeEvent, s: Subscription): boolean
export function resolveAccessory(ref: string, all: Accessory[]): Accessory  // by id or case-insensitive exact name; throws EventsError(NotFound | InvalidParams) listing up to 5 candidates {id,name,room}
// held.ts
export class HeldWatches {
  constructor(deps: { list: () => Accessory[]; emit: (e: Omit<HomeEvent,'seq'|'eventId'>) => void; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout; now?: () => number })
  acquire(s: Subscription): () => void     // ref-counted by (accessoryId, characteristic, equals, forSeconds); release fn
  touch(s: Subscription, ttlMs: number): void  // poll lease: acquire if absent, auto-release ttlMs after last touch
  onChange(c: RawChange): void
}
```
`parseArgs`: unknown name → NotFound `{kind:'event'}`; unknown keys or wrong types → InvalidParams naming valid keys; `state.held` requires `accessory`, `characteristic`, `equals`, `forSeconds` (1–86400). Held semantics: timer starts when the value becomes (or already is, at acquire) `equals`; fires once; re-arms only after the value leaves and returns.

- [ ] Tests: each parseArgs error; matches by kinds/accessory(name and id)/room/characteristic; resolveAccessory ambiguity and near-miss suggestions (substring); held fires once after forSeconds with fake timers, not if value changes first, fires for already-matching value, re-arms after leaving, ref-count release cancels, `touch` expires.
- [ ] Implement, pass, commit.

### Task 5: HomebridgeSource and the test Homebridge

**Files:** `src/source/homebridge.ts`, `test/helpers/fakeSource.ts`, `test/fixtures/homebridge-events-testkit/{package.json,index.js}`, `test/helpers/homebridge.ts`, `test/integration/source.test.ts`, `vitest.integration.config.ts`

**Produces:**
```ts
export class HomebridgeSource implements AccessorySource {
  constructor(opts: { url: string; username: string; password: string; pollFallbackMs?: number; log?: (m: string) => void })
}
export class FakeSource implements AccessorySource { add(a: Accessory): void; change(id: string, characteristic: string, value: Value): void; setConnected(b: boolean): void }
// test/helpers/homebridge.ts
export async function startHomebridge(): Promise<{ url: string; username: string; password: string; control(name: string, value: unknown): Promise<void>; stop(): Promise<void> }>
```
Behaviour: login; `GET /api/accessories` + layout → snapshot (no events); socket `accessories-data` → diff each service's `values` against the snapshot → `RawChange` per differing characteristic; skip `ProtocolInformation` and `AccessoryInformation` services; names sanitised at ingestion. On 401 re-login once and retry. On socket disconnect: backoff 1 s → 30 s, on reconnect re-fetch and diff. If no socket for 15 s, poll REST every `pollFallbackMs` (5000). `set` rejects with `EventsError`-compatible message when not connected. `startHomebridge` installs nothing: it expects `homebridge` and `homebridge-config-ui-x` as devDependencies, creates a temp storage dir with a config on free ports, runs `hb-service run -I --allow-root`, creates the first user via `POST /api/setup-wizard/create-first-user`, waits until `/api/accessories` lists the testkit accessories.

Testkit accessories: Front Door (ContactSensor), Hall Motion (MotionSensor), Desk Lamp (Switch), Living Temp (TemperatureSensor), Kitchen Leak (LeakSensor), Garage Relay (Switch), Back Lock (LockMechanism).

- [ ] Integration tests (`npm run test:integration`): `list()` returns the 7 accessories; `control('Front Door', 1)` produces a `RawChange` 0→1 within 3 s; `set(lampId,'On',true)` changes the lamp and emits a change; wrong password → `start()` rejects with a message that does not contain the password.
- [ ] Unit test with a stub HTTP+socket server is **not** required; the real instance covers it.
- [ ] Implement, pass, commit.

### Task 6: Hub and tools

**Files:** `src/hub.ts`, `src/mcp/tools.ts`, `test/tools.test.ts`

**Produces:**
```ts
export class Hub {
  constructor(deps: { source: AccessorySource; engine?: EventEngine; log?: EventLog; protectedAccessories?: string[]; allowSecurityControl?: boolean })
  readonly log: EventLog; readonly held: HeldWatches; readonly source: AccessorySource
  start(): Promise<void>; stop(): Promise<void>
  accessories(): Accessory[]
  isProtected(a: Accessory): boolean   // serviceType in LockMechanism|GarageDoorOpener|SecuritySystem|Door|Window, or listed by id/name
  setAccessory(ref: string, characteristic: string, value: Value): Promise<Accessory>
  waitFor(s: Subscription, timeoutMs: number, signal?: AbortSignal): Promise<HomeEvent | null>
}
export function registerTools(mcp: McpServer, hub: Hub): void   // list_accessories, get_accessory, set_accessory, list_event_types, recent_events, wait_for_event
```
Tool contracts: `list_accessories {room?, type?}` → compact lines `id8 | name | type | room | key=value…` (id shortened to the first 8 chars, accepted back as a unique prefix). `set_accessory {accessory, characteristic, value}` validates writability and min/max, refuses protected accessories unless `allowSecurityControl` with a message telling the agent the owner must start the server with `--allow-security-control`. `recent_events {event?, arguments?, limit≤50}`. `wait_for_event {event, arguments?, timeoutSeconds 1–300 default 60}` → the event, or `{timedOut: true}`. Tool errors return `isError` with an actionable sentence.

- [ ] Tests with `FakeSource`: list is compact and filtered; set on a lock is refused, allowed with the flag; a Switch listed in `protectedAccessories` is refused; unknown accessory error lists candidates; read-only characteristic refused; `wait_for_event` resolves on a matching change and times out otherwise; `recent_events` returns grouped history; disconnected source → clear error.
- [ ] Implement, pass, commit.

### Task 7: MCP Events extension

**Files:** `src/mcp/events.ts`, `test/events.test.ts`

**Produces:** `export function attachEvents(mcp: McpServer, hub: Hub, opts?: { heartbeatMs?: number }): void`

Uses `mcp.server.setRequestHandler(method, { params }, (params, ctx) => …)` and `mcp.server.registerCapabilities({ extensions: { 'io.modelcontextprotocol/events': {} } })`.
- `events/list` → `{resultType, events: EVENT_TYPES}`.
- `events/poll {name, arguments?, cursor, maxAgeMs?, maxEvents?}` → `{resultType, events: EventOccurrence[], cursor, truncated, hasMore, nextPollMs: 2000}`; for `state.held` calls `hub.held.touch(sub, 300000)`.
- `events/stream {name, arguments?, cursor, maxAgeMs?, heartbeatMs?}`: `ctx.mcpReq.notify` `notifications/events/active {cursor, truncated, heartbeatMs}`, replay from cursor, then live events as `notifications/events/event` (each with `cursor`), heartbeats `notifications/events/heartbeat {cursor}`; all with `_meta[subscriptionId] = ctx.mcpReq.id`. Resolves `{resultType:'complete', _meta}` when `ctx.mcpReq.signal` aborts; releases held watch and listeners. Granted heartbeat clamped to 5000–60000.
- `events/subscribe`, `events/unsubscribe` → Unsupported `{feature:'deliveryMode', value:'webhook'}`.
- `EventOccurrence` = `{eventId, name, timestamp, data, cursor?}`; `EventsError` mapped to JSON-RPC errors with code and data.

- [ ] Tests over an in-memory client/server pair from the SDK: list returns 5 types; poll null→cursor, change, poll returns it; unknown event → -32023; bad args → -32602; subscribe → -32026; stale cursor → truncated; stream delivers active then event with subscription id, a heartbeat arrives (heartbeatMs 5000 with fake timers or a test-only override), cancel ends it and removes listeners.
- [ ] Implement, pass, commit.

### Task 8: Channel bridge and watches

**Files:** `src/mcp/channel.ts`, `test/channel.test.ts`

**Produces:**
```ts
export interface Watch { id: string; sub: Subscription; note?: string; once?: boolean; expiresAt?: number; source: 'config' | 'agent' }
export class ChannelBridge {
  constructor(deps: { hub: Hub; send: (content: string, meta: Record<string,string>) => void; now?: () => number; limitPerMinute?: number; setTimer?; clearTimer? })
  add(w: Omit<Watch,'id'>): Watch; remove(id: string): boolean; list(): Watch[]; stop(): void
}
export function registerChannel(mcp: McpServer, hub: Hub, watches: Array<Omit<Watch,'id'|'source'>>): ChannelBridge
// declares experimental['claude/channel'], registers watch_event / unwatch_event / list_watches, sends notifications/claude/channel
export const CHANNEL_INSTRUCTIONS: string
```
Content format (fixed): line 1 `data.summary`; line 2 `note: <note>` when the watch has one. Meta: `event`, `event_id`, `accessory_id`, `watch_id`. An event matching several watches is sent once per watch. Limiter: rolling 60 s window of 6 non-priority sends; overflow counted and flushed as one message `"<n> more home events in the last minute; call recent_events to read them"` when the window frees up. Priority events always sent. `once` removes the watch after its first delivery; `expiresAt` checked on each event and by timer. `watch_event {event, arguments?, note?, once?, expiresInMinutes?}` returns the watch id and a one-line confirmation; max 50 watches (ResourceExhausted message).

- [ ] Tests: matching event sends content+meta; note echoed; non-matching not sent; `once` removed; expiry; 20 motion events → 6 sends + 1 summary after the window; leak during the burst sent immediately; meta keys match `/^[A-Za-z0-9_]+$/`; hostile note is sanitised to one line (max 300 chars).
- [ ] Implement, pass, commit.

### Task 9: Config, server assembly, CLI, HTTP mode

**Files:** `src/config.ts`, `src/mcp/server.ts`, `src/cli.ts`, `test/config.test.ts`, `test/protocol.test.ts`

**Produces:**
```ts
export interface Config { url: string; username: string; password: string; http?: { host: string; port: number; token: string }; allowSecurityControl: boolean; protectedAccessories: string[]; numericSteps: Record<string, number>; watches: Array<Omit<Watch,'id'|'source'>> }
export function loadConfig(argv: string[], env: NodeJS.ProcessEnv): Config   // throws Error with a usage-style message
export function buildServer(hub: Hub, opts: { channel: boolean; watches: Config['watches'] }): McpServer
```
Env: `HOMEBRIDGE_URL`, `HOMEBRIDGE_USERNAME`, `HOMEBRIDGE_PASSWORD`, `HOMEBRIDGE_EVENTS_TOKEN`. Flags: `--config <file>`, `--http`, `--port` (8765), `--host` (127.0.0.1), `--allow-security-control`. Config file keys: `protected`, `numericSteps`, `watches`. stdio: `serveStdio` with the legacy opening served (Claude Code); channel on. HTTP: `createMcpHandler` behind a bearer check; channel off. If Homebridge is unreachable at start, the server still starts and keeps retrying.

- [ ] Config tests: missing URL → error naming the variable; `--http` without token → error; file parsed; bad JSON → error with the path.
- [ ] Protocol test: spawn the built CLI on stdio against `startHomebridge()`, speak via the SDK client: tools list contains the nine tools; `events/poll` round trip after `control('Front Door', 1)`; a `watch_event` followed by a control produces a `notifications/claude/channel` line on stdout. Same poll round trip over HTTP with the bearer token; without token → 401.
- [ ] Implement, pass, commit.

### Task 10: README, CI, final verification

**Files:** `README.md`, `examples/watches.json`, `.github/workflows/ci.yml`

- [ ] README (Spanish): qué resuelve; requisitos (Homebridge con interfaz y modo `-I`); instalación desde el repo; `.mcp.json` para Claude Code y el flag `--dangerously-load-development-channels server:homebridge-events`; tabla de eventos y herramientas; ejemplo de vigilancias; modo HTTP para clientes SEP-3415; seguridad; límites conocidos (beta/preview, sin HomeKit nativo, sin webhook, memoria volátil, no verificado en una sesión real de Claude Code).
- [ ] CI: Node 22, `npm ci`, typecheck, unit tests, build, integration tests.
- [ ] Run everything from a clean clone state: `npm ci && npm run typecheck && npm test && npm run build && npm run test:integration`. All green, then commit and push.
