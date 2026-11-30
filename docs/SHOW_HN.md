# Show HN draft

Do not post until the repository has the demo, the topics and the banner set on
GitHub, and until you can answer questions for at least two hours after posting.

## Title (80 characters or fewer)

Show HN: Homebridge-events-mcp, a home that wakes your AI agent only when it matters

## URL

https://github.com/kalt2212/mcpeventshkhb

## Text

I run Homebridge at home and an always-on agent that I talk to from my phone. I
wanted the agent to find out by itself that the garage has been open for ten
minutes, without an agent that polls the house every few minutes. Polling costs
about 288 model calls a day for a question that is almost always "nothing".

homebridge-events-mcp is an MCP server that turns Homebridge changes into events.
You tell the agent once what to watch in plain words ("tell me if the garage stays
open for 10 minutes"). The server keeps those watches, and only when one matches
does it wake the agent with one line about what happened plus the note the agent
left for itself. While nothing happens the agent sleeps and uses no tokens.

What it does today:

- Five event types: door or window sensors, leak, smoke and CO, locks and
  garage doors, "state held for N seconds", and any other accessory change.
- Watches survive a restart of the server.
- Several agents can share one home, each with its own token and role (read,
  control, security). Locks, garage doors and alarms need the security role.
- Works with Claude Code, OpenClaw and Hermes Agent, plus a generic webhook.
- Sensor text from the house is sanitised and sent as data, never as instructions.
- Refuses to send a password or token unencrypted to another machine unless you
  explicitly allow plain HTTP.

What it does not do: it does not talk to HomeKit directly. Accessories paired with
Apple Home do not accept a second controller, so it needs Homebridge. It is
version 0.1 and experimental. It depends on two things that may still change:
MCP Events (SEP-3415, beta) and Claude Code channels (research preview).

- A native Homebridge platform plugin: it runs inside Homebridge, with no separate process to start.
- Event history in SQLite, so the watches and the history survive restarts.
- Integer HomeKit characteristics (int, uint8 to uint64) now reject fractional values such as 50.5, so an agent cannot send a bad value to Homebridge.
- An exposure allowlist per agent (`exposed`): an agent sees and changes only the accessories listed, and anything else is refused.
- A per-agent `readOnly` flag that refuses every change, whatever the role.
- Writes to the same accessory are serialized, so two agents cannot interleave on one device.
- Wake-ups have a size budget: long notes and summaries are cut and marked as truncated.
- Every tool call is recorded in SQLite (agent, action, status, duration) for review.
- Area context: list by room, and wake-ups name the room of the accessory that changed.
- Numeric threshold triggers fire on a real crossing only (edge-triggered). The side is saved, so a restart does not cause a spurious wake-up.
- Metadata checks refuse a value outside the characteristic's step or valid values, before it is written.
- Scene triggers: HomeKit scenes are not exposed by Homebridge, so expose a scene as a Switch and watch it.

Tests: 474 passing unit tests across 37 test files, plus 39 integration tests against a real Homebridge.

Try it:

    npm install -g homebridge-events-mcp
    homebridge-events-mcp init --for openclaw
    homebridge-events-mcp doctor --http --env-file ~/.homebridge-events-mcp/server.env

The test suite runs against a real Homebridge with simulated accessories:
npm run test:integration. I would like feedback on the safety model (who may
operate what) and on whether the watch format is easy to write.

## Likely questions (prepared answers)

- Why not Home Assistant? If you run Home Assistant, its own MCP server is the
  better fit. This is for homes that run Homebridge.
- Why not a HomeKit automation? It cannot reason, ask you, or tell you in a
  conversation.
- Can an agent turn off my alarm? Only if it has the security role, which you
  grant per agent in the configuration file.
- What does it cost? Nothing while idle. One wake-up is about 45 tokens.
