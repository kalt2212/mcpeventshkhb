# Running Hermes Agent as a 0-token ambient smart home controller

Hermes Agent can sit idle while your home runs, and wake up only when something
in the home actually matters. `homebridge-events-mcp` watches Homebridge for you,
and it wakes Hermes with a signed webhook. Between events the agent uses no model
turns, so an always-on home controller costs nothing while nothing happens.

## How it works

```
  Hermes Agent  --(MCP: create watch)-->  homebridge-events-mcp  --(reads)-->  Homebridge
       ^                                        |                                 |
       |                                        |   1. watch matches a change     |
       |                                        |<--------------------------------+
       |                                        |
       |  2. signed webhook (wake-up)           |   3. Hermes sleeps: 0 tokens
       +----------------------------------------+   until the wake-up arrives
       |
       v
  Hermes runs one turn, acts (for example set_accessory), and sleeps again
```

1. Hermes creates a watch once, in plain words, through the MCP server.
2. The server keeps the watch and waits. Hermes is asleep and uses no tokens.
3. A matching change in Homebridge produces one short wake-up. It is a signed
   webhook to the Hermes route, with one line about what happened and the note
   the agent left for itself.
4. Hermes runs one turn, acts if needed, and goes back to sleep.

## Setup

Requires Node.js 22 or later and a running Homebridge in insecure mode, which is
the default with `hb-service`.

1. Install the server:

   ```bash
   npm install -g homebridge-events-mcp
   ```

2. Create the configuration for Hermes:

   ```bash
   homebridge-events-mcp init --for hermes
   ```

   This writes the server configuration and an `server.env` file that holds the
   agent token and the Hermes route secret (`HERMES_ROUTE_SECRET`). The command
   prints the exact Hermes steps to follow.

3. Connect Hermes. Add this to `~/.hermes/config.yaml`, with the agent token
   available to Hermes as `HB_TOKEN_HERMES` (the agent is named `hermes`; the
   init step writes the exact variable name to the env file), and the route secret
   set to the value of `HERMES_ROUTE_SECRET`:

   ```yaml
   mcp_servers:
     home:
       url: "http://127.0.0.1:8765/mcp"
       headers:
         Authorization: "Bearer ${HB_TOKEN_HERMES}"

   platforms:
     webhook:
       enabled: true
       extra:
         port: 8644
         routes:
           home:
             secret: "<HERMES_ROUTE_SECRET>"
             prompt: "{text}"
   ```

   The route name `home` matches the default wake-up address
   `http://127.0.0.1:8644/webhooks/home` that the init step writes.

4. Check the connection, then start Hermes:

   ```bash
   hermes mcp test home
   hermes gateway run
   homebridge-events-mcp doctor --http --env-file ~/.homebridge-events-mcp/server.env
   ```

   `doctor` checks that Homebridge is reachable, that the watch path works, and
   that the Hermes route accepts a signed wake-up. Fix anything it reports before
   you rely on the setup.

## Real-world scenarios

These are the watches an agent creates. The wording is what you say to Hermes.
The server turns it into a watch with the arguments shown.

### Garage door open for 10 minutes

You say: "Tell me if the garage stays open for 10 minutes."

The watch uses the `state.held` event: the garage door's `CurrentDoorState`
must stay at 0 (open) for `forSeconds: 600`. The event fires once, when the state
has been held for the full 600 seconds, and it does not repeat for the same
open period. Garage doors are protected, so Hermes can read this watch with the
`control` role, but closing the door needs the `security` role (see below).

### Temperature crossing a threshold

You say: "Tell me when the living room goes above 26 degrees."

This is a numeric threshold on `accessory.changed`, with `threshold: { above: 26 }`.
The watch is edge-triggered: it fires once when the reading crosses 26, not on
every reading above it. The side the watch was on is saved, so after a restart
of the server, a reading on the same side does not wake Hermes again. A band works
the same way with both `above` and `below`, for example "tell me when it leaves the
18 to 24 degree band".

### Door locks need the security role

You say: "Lock the front door when I say goodnight."

Locks, garage doors, alarms and valves are protected. An agent with the `control`
role can read them and can operate ordinary accessories, but a write to a
protected device is refused unless the agent has the `security` role. The refusal
is explicit and tells the agent not to look for another way. To let Hermes lock the
door, give that agent the `security` role in the configuration, and keep it on
its own agent entry so other agents do not inherit it.

## Security and safety

- **Roles.** Each agent has one role: `read`, `control` or `security`. `read` can
  watch and list. `control` can operate everyday devices. Protected devices (locks,
  garage doors, alarms, valves, and anything the owner lists) need `security`.
  Unknown device types need `security`, so the allowlist fails closed.
- **Exposure allowlist.** An agent can be given an `exposed` list. It then sees and
  changes only the accessories on that list, and every other accessory is hidden
  from listings and refused on writes.
- **Read-only agents.** `readOnly: true` refuses every change the agent attempts,
  whatever its role.
- **Write serialization.** Writes to the same accessory run one after another, so
  two agents cannot interleave commands on one device.
- **Sensor text is data.** Names and text from the home are sanitised before they
  reach the agent: control and invisible format characters are removed, angle
  brackets are replaced, and long text is cut and marked as truncated. A sensor
  name cannot open a tag or give the agent an instruction.
- **Signed wake-ups.** The Hermes route is signed with a shared secret, so only the
  server can wake the agent.
- **Plain HTTP is refused** for a password or token sent to another machine, unless
  you explicitly allow it.

Homebridge runs in insecure mode for the local interface, so keep the server on the
local network, and do not expose the MCP port to the internet.

## Tests

The project is built test first. Every feature in this guide has tests that were
written before the code.

- 474 tests in total across 37 test files (`npm test`, which runs `vitest run`).
- 39 integration tests in `test/integration`. They start a real Homebridge with
  simulated accessories (`npm run test:integration`).
- `npx tsc --noEmit` checks the types and must exit with no errors.

The integration suite covers a Homebridge restart, three agents with different
roles, the packed package installed without development dependencies, and the
path a new user follows: init, doctor, a watch, a server restart, and the watch
still waking the agent.
