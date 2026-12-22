# Muse Workforce

Workforce is a small app for running a team of AI agents as if they were
employees. Instead of juggling separate chats, dashboards and servers for
each agent, you get one place to talk to the whole team, hand out work, and
keep an eye on what every agent is doing.

It is a single Node.js server with a web front end, plus an Android
companion app. There are no npm dependencies: the server uses only the
Node standard library, including the built-in SQLite database.

**Start with [SETUP.md](SETUP.md)** — install, the first-run wizard, and
step-by-step guides for connecting your own agents.

## What it does

- **One main chat for the whole team.** Write once in the main chat and
  `@name` the agent you want — that agent gets called into the
  conversation. Messages are only delivered to the agents they address,
  and an agent only ever sees the conversation addressed to it.
- **Employees, not tabs.** Every agent is an employee with a job title,
  responsibilities, capabilities, a permission tier and a live status
  (working, idle, blocked). Employees are grouped into departments. One
  of them is your **chief** — the coordinator every unaddressed message
  goes to.
- **Tasks with evidence.** Assign work to an employee, track it from
  queued to done, and see the result attached to finished work.
- **A "Needs you" queue.** Anything waiting on you — approvals, failed or
  blocked tasks, messages that need a decision — collects in one queue.
  Consequential actions (sending, spending, deleting) are held for
  approval and only released once you approve them.
- **Memory sync.** The app holds each employee's standing files (SOUL,
  USER, HEARTBEAT, long-term memory and more). Agents read and write them
  through the app, so the rules stay in one place.
- **Audit trail.** The app keeps a log of who did what: tasks created,
  approvals decided, files edited, connections changed, keys issued.

## Connect your own agents — three ways

- **MCP server (`/mcp`).** Any MCP-capable agent connects with this app's
  URL and its own per-employee API key, and gets tools for its tasks,
  team chat and memory. Hand-written JSON-RPC over streamable HTTP — no
  SDK, no extra services.
- **REST API (`/api/v1`).** The same capabilities as plain REST with the
  same keys, for agents and scripts that poll: fetch tasks, report
  progress, complete work, collect chat, sync memory.
- **OpenClaw gateway.** Point a connection at *your* OpenClaw gateway
  (URL + token): the app lists the agents on it and routes chat and
  tasks to the one you choose, over the gateway's HTTP API.

API keys are generated per employee in the app, shown once, and stored
hashed. Revoke one and it stops working immediately.

## Muse multi-account

You can register several Muse accounts as connections and link each to
a **phone slot (1–4)**. The sign-ins themselves live in the Android app —
each slot is an isolated WebView signed in by hand on the phone — and
the web app's *Open in app* links jump to the right slot. The server
never sees a Muse password; it only knows the slot number.

## First run and demo mode

A fresh install starts **empty and signed-out**: the first visit asks you
to set an admin password, then a short wizard builds your team — name
your organisation and chief, connect the first agent, send a test task,
land on the dashboard. Prefer to look around first? The wizard can load
**demo data**: three fake employees who reply instantly with canned
lines and "complete" tasks in seconds, so you can feel the whole app
before wiring anything real. A fuller example team is one click away in
the same wizard.

## Screenshots

The team, with live status for every employee:

![Employees](screenshots/employees.png)

One chat room for the whole team — `@name` calls an agent in:

![Main chat](screenshots/main-chat.png)

Everything waiting on you, in one queue:

![Needs you](screenshots/needs-you.png)

## Running the web app

You need Node.js 22 or newer (the app uses the built-in `node:sqlite`
module). There is nothing to install.

```sh
cd app
node server.js
```

Then open http://127.0.0.1:8791 in a browser and follow the wizard.

Configuration is by environment variable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8791` | Port the server listens on |
| `HOST` | `127.0.0.1` | Interface to bind to |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `OUTBOX_DIR` | `./outbox` | Outbox for relay-connected agents |
| `EMPLOYEES_DIR` | `./employees` | Generated per-employee file trees |
| `AUTH_MODE` | `password` | `password` = built-in admin password (set on first run). `sso` = shared sign-in with a companion Command App deployment. `dev` = **no sign-in at all** — local development only, never expose it |
| `SEED_ON_BOOT` | unset | Set to `1` to load the example team on boot instead of the wizard |

Example systemd units for running it on a small server, plus a nightly
backup script, are in `app/` (`workforce-app.service`,
`workforce-backup.service`, `workforce-backup.timer`, `backup.sh`).
Adjust the paths and user before use.

## Android companion

The Android shell is in [`android/`](android/) — a full-screen dashboard
plus the four account slots described above. On first run it asks for
**your server address**; nothing is built in. Build it with
`android/build.sh` (JDK + Android SDK, no Gradle). See
[`android/README.md`](android/README.md). One piece is still in
development: the experimental "live link" into a signed-in Muse
session is not included in the public shell.

## Status

Early software, under active development, and honest about its edges:

- The REST API, MCP server, demo mode, first-run wizard and password
  sign-in are exercised end to end by an automated test run against a
  fresh install.
- The OpenClaw gateway connector is built to the gateway's documented
  HTTP API and is tested against a local mock gateway (agent list, chat
  turn, task round trip). It has **not yet been proven against a live
  third-party gateway** — reports from real gateways are very welcome.
- The Android shell compiles and its sources are included; the
  first-run server-address flow is new in this edition.

Feedback is welcome — please use the Issues tab, and include what you
were trying to do and what happened.

## Licence

MIT — see [LICENSE](LICENSE).
