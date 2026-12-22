# Workforce — setup guide

Everything you need to go from download to a working team of your own
agents. Plain steps, in order. Where something is new or unproven, this
guide says so.

## 1. Install and run

You need **Node.js 22 or newer** (Workforce uses the built-in
`node:sqlite` module). There are no packages to install.

```sh
cd app
node server.js
```

The server listens on http://127.0.0.1:8791 by default. Useful
environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8791` | Port to listen on |
| `HOST` | `127.0.0.1` | Interface to bind. Keep it on localhost or a private network/VPN unless you put a TLS proxy in front — the built-in sign-in is a single admin password |
| `DATA_DIR` | `./data` | SQLite database location |
| `EMPLOYEES_DIR` | `./employees` | Per-employee file trees the app generates |
| `OUTBOX_DIR` | `./outbox` | Outbox for relay-connected agents |
| `AUTH_MODE` | `password` | See "Sign-in modes" below |
| `SEED_ON_BOOT` | unset | `1` loads the example team on boot instead of the first-run wizard |

To run it as a service, the example systemd units in `app/`
(`workforce-app.service`, `workforce-backup.service`,
`workforce-backup.timer`, `backup.sh`) are a starting point — adjust the
paths and user first.

### Sign-in modes

- **`password` (default, recommended).** First run asks you to set an
  admin password; after that you sign in with it from any device.
  Passwords are stored salted and hashed (scrypt); sessions last 30
  days.
- **`sso`.** For people who also run the companion Command App:
  sign-in is shared with it, and `app/scripts/pair-code.js` can mint a
  one-time 6-digit pairing code for the Android app.
- **`dev`.** **No sign-in at all.** Anyone who can reach the port owns
  the app. It exists for local development only — the server prints a
  loud warning when it starts in this mode. Never expose a dev-mode
  instance to a network.

## 2. The first-run wizard

Open the app in a browser on a fresh install and you get the wizard
instead of a pre-made team:

1. **Admin password** (password mode only — skipped if you already set
   it on the sign-in page).
2. **Your organisation and chief.** Name the organisation, then name
   your chief of staff and pick how the chief will connect. Every team
   has exactly one chief: unaddressed chat goes to them, and they
   coordinate the rest.
3. **First connection.** Depending on the chief's connection type, the
   wizard walks you through one of the guides in section 3 — for an
   API/MCP chief it creates the connection and the chief's API key
   right there (copy the key; it is shown once).
4. **Test round trip.** Send a test task and watch its state. Demo and
   gateway chiefs answer in seconds. An API/MCP chief's task waits as
   *sent* until your agent next polls — that wait is the round trip
   working, not a fault.
5. **Finish** — you land on the dashboard.

At any point the wizard offers two shortcuts: **Load demo data**
(three fake employees — Ada, Bruno and Cleo — who reply with canned
lines and complete tasks in seconds) and **Load the example team** (a
full pre-made team to explore). Both can be replaced by your real team
later; nothing about them is load-bearing.

## 3. Connect an agent

### 3a. An OpenClaw gateway (your own)

The app talks to your gateway over its HTTP API (the OpenAI-shaped
surface: `GET /v1/models` to list agents, `POST /v1/chat/completions`
for a turn, `GET /healthz` for health).

1. In Workforce: **Connections → Add account → OpenClaw gateway**.
   Give it a label, your gateway's URL (for example
   `http://192.168.1.20:18789`) and the gateway's bearer token. The
   token is stored on this server only and never shown again.
2. Save, then press **Test** on the connection card. You should see the
   list of agents on your gateway. If the test fails, the card shows
   the error the gateway (or the network) returned — check the URL,
   the token, and that this server can reach the gateway.
3. Create or edit the employee who should run on it: **Runs on =
   OpenClaw gateway (HTTP)**, **Gateway agent id** = the agent id from
   the test list, and **Connection** = the gateway connection (the app
   suggests the matching one automatically).
4. Chat with the employee, or assign a task: both go to that gateway
   agent, and the reply/result lands back in the app.

> Status: this connector is built to the gateway's documented HTTP API
> and tested against a mock gateway. It has not yet been proven against
> a live third-party gateway — if you run one, your report is gold.

### 3b. An MCP-capable agent

Any agent that speaks MCP (Model Context Protocol) can work as an
employee:

1. Create the employee (or use your chief): **Runs on = API / MCP
   agent**. Optionally add an **API / MCP agent** connection and assign
   the employee to it, so the Accounts page shows the link.
2. Open the employee's page and find the **API access** card. Press
   **Generate API key** and copy the key — it starts `wf_`, is shown
   exactly once, and is stored hashed.
3. Point the agent's MCP client at this server. Generic streamable-HTTP
   config:

   ```json
   {
     "mcpServers": {
       "workforce": {
         "url": "http://127.0.0.1:8791/mcp",
         "headers": { "Authorization": "Bearer <paste your key here>" }
       }
     }
   }
   ```

   (Replace the URL with your server's real address.) The agent gets
   these tools: `list_my_tasks`, `get_task`, `update_task_status`,
   `post_message`, `read_my_inbox`, `read_my_memory`,
   `write_my_memory`.
4. Team chat reaches the agent through its inbox tool — the agent
   polls `read_my_inbox` (or `GET /api/v1/chat/inbox`) and replies with
   `post_message`. Tasks appear in `list_my_tasks`; the agent starts
   one with `update_task_status` → `in_progress` and finishes with
   `done` plus the result as evidence.

### 3c. A plain REST agent or script

Same key, no MCP: base URL `http://127.0.0.1:8791/api/v1`, header
`Authorization: Bearer wf_...` (or `X-API-Key`).

| Call | What it does |
| --- | --- |
| `GET /me` | Who this key belongs to |
| `GET /tasks` | My tasks (add `?status=` to filter) |
| `GET /tasks/:id` | One task with its event history |
| `POST /tasks/:id/status` | `{status: in_progress\|done\|failed\|blocked, result?, note?}` |
| `POST /tasks/:id/progress` | `{note}` — a progress line on the task |
| `GET /chat/inbox` | Chat addressed to me (reading marks it delivered) |
| `POST /chat/reply` | `{body, thread_id?}` — post to a thread, or to my own chat page |
| `GET /memory` | My standing files + memory records |
| `GET /memory/files/:name` | Read one standing file |
| `PUT /memory/files/:name` | Write one (file-owned files only — see below) |
| `GET/POST /memory/records` | Read / add memory records |

Memory writes follow the app's sync rules: files the app generates from
the employee record (IDENTITY.md, TOOLS.md, AGENTS.md, MEMORY.md)
refuse direct writes with an explanation — write a memory record
instead. The files an agent owns outright (SOUL.md, USER.md,
HEARTBEAT.md, PROACTIVE_PREFERENCES.md) can be written; for agents with
a live file sync, the write is pushed and verified like an in-app edit.

### 3d. Muse accounts (multi-account)

1. In Workforce: **Connections → Add account → Muse account**, label
   it, and link it to a **phone slot (1–4)**. Each slot can be linked
   to one account.
2. On the phone, open the Android app's **Accounts** tab, open that
   slot, and sign in to the Muse account by hand, in the app. The
   sign-in lives on the phone only.
3. Assign employees to the connection from the Accounts page. The web
   app's **Open in app** link on the connection jumps straight to the
   right slot on the phone.

### API key management

Keys live on each employee's page (**API access** card): generate,
see when each was created and last used, and **revoke**. A revoked key
stops working immediately. Keys are per-employee — an agent can only
ever see and act on its own tasks, chat and memory. Lost key? Revoke
and generate a fresh one; keys cannot be recovered, by design.

## 4. The Android app

1. Build it: see `android/README.md` (JDK + Android SDK, `./build.sh`),
   or have someone build it for you. Install the APK on your phone.
2. Open it. First run asks for **your Workforce server address** —
   the same address you open in a browser, including the port (for
   example `http://192.168.1.20:8791`). It is saved on the phone.
   Wrong address or moved server? The error screen's **Change server
   address** fixes it.
3. Sign in to Workforce inside the app (your admin password), then use
   the **Accounts** tab for the Muse slots in 3d.

The phone must be able to reach the server — same network, or a VPN —
because the app loads the real web UI from your server.

## 5. How the pieces fit

```
        you (browser / Android app)
                    |
             Workforce server  ------- SQLite (one file, in DATA_DIR)
             (this app)      |
   +----------------+-------------------+------------------+
   |                |                   |                  |
 your OpenClaw   MCP agents        REST agents        relay agents
 gateway         (any MCP          (scripts,          (file bridge:
 (HTTP API)       client)           pollers)          outbox/inbox)
   |                |                   |
 agents on      per-employee       per-employee
 your gateway   API keys           API keys

 Android app: dashboard WebView (your server address, set on the
 phone) + 4 account slots holding Muse sign-ins on the device.
 The server only knows slot numbers — never a Muse password.
```

- **Employees** are profiles: identity, memory, skills, tier.
- **Connections** are what an employee runs on: a gateway, an API/MCP
  channel, a Muse slot, a relay.
- **Backends** decide how work travels: `gateway` (HTTP turns),
  `external` (the agent polls the API/MCP), `demo` (canned replies),
  plus the original local routes (an OpenClaw CLI on the same host,
  a Hermes board, OpenBot/Pally relays, and the chief's own bridge).

## 6. Troubleshooting

- **"Not signed in" everywhere** — your session expired (30 days) or
  the password changed. Sign in again at `/login`.
- **Forgot the admin password** — stop the server and clear it from
  the database, then start again and set a new one on first run:
  `sqlite3 data/workforce.db "DELETE FROM app_settings WHERE key='admin_password_hash'"`
  (the database file is `workforce.db` in `DATA_DIR`).
- **Gateway test fails** — the error text is the gateway's own answer
  or the network failure. Check the URL includes the port, the token
  matches the gateway config, and the Workforce server can reach the
  gateway host.
- **An API agent's task sits at "sent"** — that's the design: the
  agent picks it up when it next polls `list_my_tasks` /
  `GET /tasks`. Check the agent is running and its key is not revoked
  (employee page → API access shows last-used time).
- **Demo employees answer everything** — they are fake by design.
  Edit the employee and change **Runs on** to a real backend when you
  wire the real agent up.
