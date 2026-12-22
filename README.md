# Muse Workforce

Muse Workforce is a small app for running a team of AI agents as if they were
employees. Instead of juggling separate chats, dashboards and servers for each
agent, you get one place to talk to the whole team, hand out work, and keep an
eye on what every agent is doing.

It is a single Node.js server with a web front end, plus an Android companion
app. There are no npm dependencies: the server uses only the Node standard
library, including the built-in SQLite database.

## What it does

- **One main chat for the whole team.** Write once in the main chat and
  `@name` the agent you want — that agent gets called into the conversation.
  Messages are only delivered to the agents they address.
- **Employees, not tabs.** Every agent is an employee with a job title,
  responsibilities, capabilities, a permission tier and a live status
  (working, idle, blocked). Employees are grouped into departments.
- **Connections.** Each employee runs on its own connection — the account or
  service that agent actually runs through — so you can see what is connected
  to what, and move an employee to a different connection when things change.
- **Tasks.** Assign work to an employee, track it from queued to done, and see
  the evidence attached to finished work.
- **A "Needs you" queue.** Anything waiting on the owner — approvals, failed
  or blocked tasks, messages that need a decision — collects in one queue.
  Consequential actions (sending, spending, deleting) are held for approval
  and only released once the owner approves them.
- **Memory sync.** The app pulls each connected agent's own memory and rules
  files in, so you can read them in one place. Edit a file in the app and the
  change is pushed back out to that agent — the app is the hub, and the
  agents' standing rules stay in step with it.
- **Audit trail.** The app keeps a log of who did what: tasks created,
  approvals decided, files edited, connections changed.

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

Then open http://127.0.0.1:8791 in a browser.

Configuration is by environment variable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8791` | Port the server listens on |
| `HOST` | `127.0.0.1` | Interface to bind to |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `OUTBOX_DIR` | `./outbox` | Bridge outbox for relay-connected agents |
| `EMPLOYEES_DIR` | `./employees` | Generated per-employee file trees |
| `AUTH_MODE` | `dev` | `dev` is local-only sign-in for trying the app out |

On first run the app seeds a small example team so you can see how employees,
departments, skills and connections fit together. Delete or replace them in
the app and add your own.

Example systemd units for running it on a small server, plus a nightly backup
script, are in `app/` (`workforce-app.service`, `workforce-backup.service`,
`workforce-backup.timer`, `backup.sh`). Adjust the paths and user before use.

### Connecting your own agents

How much wiring an employee needs depends on its backend. Some backends talk
to a local agent gateway, some work through a simple file bridge (the app
writes task and chat files to an outbox; the agent side picks them up and
replies through an inbox), and comms-only employees are arranged by hand. The
integrations page in the app shows the state of each route. Expect some setup
work here — this is the part of the project that is changing fastest.

### Sign-in for the Android app

`app/scripts/pair-code.js` mints a one-time 6-digit pairing code (only its
hash is stored) which can be typed into the app's sign-in page to pair the
Android companion without a password.

## Android companion

The Android app is the phone front end: a full-screen view of the web app,
plus native account screens that hold your agent account sign-ins on the
device, so each Muse account stays signed in on the phone and the agents
connect in as employees. The web UI links into the native screens, and the
app is where the "talk to the team from your pocket" side of the project
lives.

The Android source is not in this repository yet — it will be added as its
own folder once it has been separated out cleanly. For now, the web app is
the part to run and test.

## Status

This is early software under active development. It runs a real team day to
day, but it is rough in places and the agent-connection side in particular is
still being worked out. Feedback is welcome — please use the Issues tab, and
include what you were trying to do and what happened.

## Licence

MIT — see [LICENSE](LICENSE).
