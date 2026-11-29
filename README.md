# homebridge-events-mcp

**Your home wakes your AI agent.** An MCP server that turns what happens in a
[Homebridge](https://homebridge.io) home into events, and delivers them to an
agent that was doing nothing, at no token cost, until that moment.

> Guía completa en español: [README.es.md](README.es.md)

```
door opens ──▶ Homebridge ──▶ homebridge-events-mcp ──▶ your agent wakes up with:

    [home event: sensor.triggered] Front Door: contact opened
    note: Tell the user the front door opened.
```

Controlling a smart home from an agent is a solved problem. The other direction
was not: the agent finding out *by itself* that the garage has been open for ten
minutes, and doing something about it.

## What it is for

You run Homebridge on a Raspberry Pi, a NAS or in Docker, and an always-on agent
(OpenClaw, Hermes) that you talk to on WhatsApp or Telegram. You tell it once
what matters:

- *"Wake up and tell me if the garage door stays open for 10 minutes."*
- *"Between 23:00 and 07:00, tell me if the front door opens."*
- *"If there is a leak, smoke or CO, tell me at once."* (already set up for you)

From then on the agent sleeps until exactly that happens. It is then woken with
one line saying what happened plus the note it wrote for itself, tells you on
your own channel, and can act: turn a light on, or ask before it closes
something.

| Other ways to get this | Why they fall short |
|---|---|
| A HomeKit automation | It cannot reason, ask you, or tell you in a conversation |
| An agent that checks the home every 5 minutes | 288 model calls a day to find out late |
| A script per rule | You write and maintain each one; the agent cannot make its own |

**Is it for you?** It is for homes that run Homebridge. If you run Home
Assistant, its own MCP server is the better fit. If your devices exist only in
Apple's Home app and you have a Mac that stays on,
[HomeClaw](https://github.com/omarshahine/HomeClaw) talks to HomeKit natively.
This project needs neither: it runs wherever Homebridge runs and works with any
device that has a Homebridge plugin.

## Quick start

You need Node.js 22+, Homebridge with its web interface, and a user of that
interface.

```bash
npm install -g homebridge-events-mcp

homebridge-events-mcp init --for openclaw        # or: hermes, claude-code, webhook
```

`init` writes a working configuration to `~/.homebridge-events-mcp/` (generated
tokens in a file only you can read, the alarm watch, a systemd unit) and prints
the exact next steps, including the commands that connect your agent. Then:

```bash
# everything in place? (the same options you start the server with)
homebridge-events-mcp doctor --http --env-file ~/.homebridge-events-mcp/server.env \
  --config ~/.homebridge-events-mcp/agents.json --state ~/.homebridge-events-mcp/state.json

# start it, or install the systemd unit init wrote
homebridge-events-mcp --http --env-file ~/.homebridge-events-mcp/server.env \
  --config ~/.homebridge-events-mcp/agents.json --state ~/.homebridge-events-mcp/state.json
```

`doctor` signs in to Homebridge, counts what it sees, checks the watches in the
configuration against the real home and that each agent's wake-up target
answers, and says how to fix whatever is wrong:

```
 ok    Signed in to Homebridge at http://127.0.0.1:8581 as "admin".
 ok    23 accessories, of which 6 sensors (doors, motion, leak, smoke) and 2 protected (…).
 FAIL  Homebridge is not running in insecure mode, so its accessories cannot be read.
       -> Turn on "Insecure Mode" in the settings of the Homebridge web interface … and restart Homebridge.
```

Add `--test-wake` to send one real wake-up to each agent.

**Docker.** For a Homebridge that runs in a container, there is a `Dockerfile`
and [`examples/docker-compose.yml`](examples/docker-compose.yml); the same
`init` and `doctor` run as arguments to the image.

## How an agent uses it

| Tool | What it does |
|---|---|
| `list_accessories`, `get_accessory` | What is in the home and its state |
| `set_accessory` | Change something (locks, garage doors and alarms need the `security` role) |
| `watch_event` | "Wake me when this happens", with a note to its future self; `once`, `expiresInMinutes` |
| `wait_for_event` | Block until something happens: works with any MCP client and any model |
| `list_event_types`, `recent_events`, `list_watches`, `unwatch_event`, `claim_event` | The rest |

Five event types, each with filters (`accessory`, `room`, `kinds`, and
`during: "23:00-07:00"` so nothing is delivered outside a time window):

| Event | When |
|---|---|
| `sensor.triggered` / `sensor.cleared` | A door or window opens, motion, occupancy, leak, smoke, CO |
| `security.changed` | A lock, garage door or alarm changes state |
| `state.held` | Something has stayed in one state for N seconds: *the door left open* |
| `accessory.changed` | Anything else: lights, switches, readings (numeric ones only after a real step) |

Watches an agent creates survive a restart of the server (`--state`). A watch
whose accessory is not back yet is retried, and the agent is told if it can no
longer be created.

## Works with

| Agent host | How it is woken | Checked against the real thing |
|---|---|---|
| Claude Code | A channel on the stdio connection | A live session woken end to end |
| OpenClaw | `POST /hooks/wake` on its gateway | Connects, lists the 10 tools, gateway accepts the wake-up and starts a run |
| Hermes Agent | A signed webhook route | Connects, gateway accepts the wake-up and starts a run |
| Anything with an HTTP entry point | A JSON `POST`, bearer token and/or Standard Webhooks signature | Covered by the integration tests |
| Clients with MCP Events (SEP-3415) | `events/poll`, `events/stream`, webhooks | Mastra's client: poll, push and webhook |
| Any other MCP client (opencode, OpenManus, …) | `wait_for_event` | Connect and tool calls |
| ChatGPT, Grok (cloud) | Opt-in public mode, read-only by default; for ChatGPT set `"webhookId": "event"` on its agent, as OpenAI's guide asks | Built to OpenAI's and xAI's connector documentation |

Several agents can share one home: each has its own token and role (`read`,
`control`, `security`), changes are attributed to whoever made them, agents do
not wake each other in loops, and `claim_event` keeps two of them from acting
on the same event.

## What it costs in tokens

While nothing happens, nothing is spent: a sleeping agent, a blocked
`wait_for_event` and an MCP Events subscription use no model turns.

| | Tokens (4 characters per token) |
|---|---|
| Having the server connected (tools and instructions) | ~1,000 without watches, ~1,370 with |
| One wake-up | ~45 |
| An event returned by `wait_for_event` | ~80 |
| `list_accessories`, per accessory | ~12 |

A test (`test/tokenBudget.test.ts`) keeps these from creeping up. At most 6
ordinary events a minute are pushed and the rest summarised; smoke, CO, leak and
lock, garage or alarm events always get through.

## Safety

- Locks, garage doors and alarms cannot be operated unless an agent has the
  `security` role. Add devices a plugin exposes as plain switches to `protected`.
- A password or token is never sent unencrypted to another machine unless you
  say so: an `http://` address for Homebridge, a wake-up target or a shared
  server that is not this machine is refused until you add `--allow-plain-http`
  (or `HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1`, which `init` writes for you when
  you give it such an address). Normal on a home network, never across the
  internet.
- Everything stays on your network by default. Opening it to cloud agents is a
  separate option, read-only unless you say otherwise per agent.
- Names and values from the home are sanitised and always delivered as data
  inside a fixed format, never as instructions.
- Secrets live in environment variables or an env file only you can read; the
  configuration file only names them. Every change an agent makes, and every
  refusal, is written to the server log (`audit: agent "x" set "Desk Lamp" On=true`).

## Reference

`homebridge-events-mcp --help`, `init --help` and `doctor --help` list every
option. The configuration file (`--config`):

```json
{
  "protected": ["Garage Relay"],
  "numericSteps": { "CurrentTemperature": 0.5 },
  "agents": [
    {
      "name": "openclaw", "tokenEnv": "HB_TOKEN_OPENCLAW", "role": "control",
      "wake": {
        "type": "openclaw", "url": "http://127.0.0.1:18789/hooks/wake", "tokenEnv": "OPENCLAW_HOOK_TOKEN",
        "watches": [
          { "event": "sensor.triggered", "arguments": { "kinds": ["leak", "smoke", "co"] }, "note": "Emergency: tell the user." },
          { "event": "state.held", "arguments": { "accessory": "Garage Door", "characteristic": "CurrentDoorState", "equals": 0, "forSeconds": 600 }, "note": "The garage has been open for 10 minutes." }
        ]
      }
    }
  ]
}
```

`watches` in the file are yours: an agent cannot remove them. `wake.type` is
`openclaw`, `hermes` or `webhook`. With a single agent over stdio (Claude Code)
the file has a top-level `watches` list instead of `agents`.

Everything else (several agents, the bridge for Claude Code into a shared
server, cloud mode, MCP Events details, every limit) is in the
[full guide](README.es.md), currently in Spanish.

## Status

Version 0.1, experimental. It builds on two things that can still change: MCP
Events (SEP-3415, beta) and Claude Code channels (research preview).

Tested end to end against a real Homebridge 2.5 with simulated accessories:
349 unit tests and 39 integration tests, including a Homebridge restart, three
agents with different roles, the packed package installed without development
dependencies, and the path a new user follows (init, doctor, a watch, a server
restart, the watch still waking the agent).

Homebridge must run in insecure mode (the default with `hb-service`), which is
what its own interface needs to show accessories. Native HomeKit without
Homebridge is not supported: an accessory paired with Apple Home does not accept
a second controller.

## Development

```bash
git clone https://github.com/kalt2212/mcpeventshkhb.git && cd mcpeventshkhb
npm ci                    # installs and builds
npm install -g .          # optional: run this checkout as homebridge-events-mcp

npm test                  # unit tests
npm run test:integration  # starts a real Homebridge with simulated accessories
npm run typecheck
```

Releases: run the `Release` workflow from the Actions tab, or push a tag
`vX.Y.Z` matching `version` in `package.json`. It publishes a GitHub release
with the tarball, and that same tarball on npm. npm accepts the workflow through
trusted publishing (set up once in the package's settings on npmjs.com for this
repository and `release.yml`, with nothing stored in GitHub) or through an
`NPM_TOKEN` secret. A version is released once: running the workflow again on
the same commit (or on its tag) only does what is missing, for example the npm
publication.

## License

MIT
