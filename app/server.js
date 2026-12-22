'use strict';
// Workforce Manager — standalone PWA server (MUSE-WORKFORCE-ANDROID-001 / SRS v1.0)
// Node stdlib only: node:http + node:sqlite. Zero npm dependencies.
// Phase 3: departments, employee file trees (SRS §2.4), memory, skills, export/backup/restore, MW- task IDs.
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8791);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const OUTBOX_DIR = process.env.OUTBOX_DIR || path.join(ROOT, 'outbox');
const EMP_DIR = process.env.EMPLOYEES_DIR || path.join(ROOT, 'employees');
const AUTH_MODE = process.env.AUTH_MODE || 'dev'; // 'dev' = local only. 'sso' = production shared Command App sign-in.
// SSO: the Command App's sign-in cookie (cmd_session, host-wide, Path=/) is verified read-only
// against the Command App's own sessions table. No new credential. Fails closed.
const CMD_SESSIONS_DB = process.env.CMD_SESSIONS_DB || '';
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(OUTBOX_DIR, { recursive: true });
fs.mkdirSync(EMP_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'workforce.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '🤖',
  responsibilities TEXT NOT NULL DEFAULT '', backend TEXT NOT NULL, backend_ref TEXT NOT NULL DEFAULT '',
  capabilities TEXT NOT NULL DEFAULT '[]', permission_tier TEXT NOT NULL DEFAULT 'standard',
  instructions TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, employee_id TEXT NOT NULL REFERENCES employees(id), title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal', deadline TEXT,
  status TEXT NOT NULL DEFAULT 'queued', evidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, employee_id TEXT NOT NULL REFERENCES employees(id), task_id TEXT,
  direction TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, employee_id TEXT, task_id TEXT, action_type TEXT NOT NULL,
  summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL, decided_at TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
);
`);
// ---- Phase 3 migrations (idempotent) ----
db.exec(`
CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0', instructions TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'private', owner_employee_id TEXT, department_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS employee_skills (
  employee_id TEXT NOT NULL, skill_id TEXT NOT NULL, PRIMARY KEY (employee_id, skill_id)
);
CREATE TABLE IF NOT EXISTS memory_records (
  id TEXT PRIMARY KEY, employee_id TEXT NOT NULL REFERENCES employees(id),
  category TEXT NOT NULL DEFAULT 'long-term', title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL, body TEXT NOT NULL, saved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY, employee_id TEXT, kind TEXT NOT NULL, path TEXT NOT NULL,
  created_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS id_sequence (
  name TEXT PRIMARY KEY, value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, ts TEXT NOT NULL,
  actor TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, adapter TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  external_ref TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
  error TEXT NOT NULL DEFAULT '', result_preview TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL,
  path TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL
);
`);
// ---- Pairing codes: one-time sign-in for the Android app's Dashboard WebView ----
// Terry mints a 6-digit code (scripts/pair-code.js); only its sha256 is stored here.
// A failed /pair submission increments attempts on every live code; a code is burned
// at 5 attempts. Codes live 10 minutes and are single-use.
db.exec(`
CREATE TABLE IF NOT EXISTS pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  used_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_hash ON pairing_codes(code_hash);
`);
// ---- one-time page flags ----
db.exec(`
CREATE TABLE IF NOT EXISTS app_flags (
  key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', ts TEXT NOT NULL
);
`);

{
  const tcols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  const tadd = (name, ddl) => { if (!tcols.includes(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`); };
  const ecols = db.prepare('PRAGMA table_info(executions)').all().map((c) => c.name);
  if (!ecols.includes('input_tokens')) db.exec('ALTER TABLE executions ADD COLUMN input_tokens INTEGER');
  if (!ecols.includes('output_tokens')) db.exec('ALTER TABLE executions ADD COLUMN output_tokens INTEGER');
  tadd('parent_id', 'parent_id TEXT');
  tadd('idempotency_key', 'idempotency_key TEXT');
  tadd('retry_count', 'retry_count INTEGER NOT NULL DEFAULT 0');
  tadd('error', "error TEXT NOT NULL DEFAULT ''");
  tadd('requires_approval', 'requires_approval INTEGER NOT NULL DEFAULT 0');
  tadd('approved', 'approved INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idem ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL');
}
{
  const cols = db.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  const add = (name, ddl) => { if (!cols.includes(name)) db.exec(`ALTER TABLE employees ADD COLUMN ${ddl}`); };
  add('department_id', "department_id TEXT");
  add('handle', "handle TEXT NOT NULL DEFAULT ''");
  add('model', "model TEXT NOT NULL DEFAULT ''");
  add('provider', "provider TEXT NOT NULL DEFAULT ''");
  add('tools', "tools TEXT NOT NULL DEFAULT '[]'");
  add('personality', "personality TEXT NOT NULL DEFAULT ''");
}

const now = () => new Date().toISOString();
// Chat catch-up tracking: messages Terry has not yet distilled into memory.
try { db.prepare('ALTER TABLE messages ADD COLUMN distilled INTEGER NOT NULL DEFAULT 0').run(); } catch { /* column already exists */ }

// ---- connections (accounts layer): the accounts/services employees run on ----
db.exec(`
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL,
  ref TEXT, note TEXT, created_at TEXT NOT NULL
);
`);
// ---- team chat: one main thread + group threads (SW v21) ----
// Owner writes once; @mentions route the message. Addressed-only delivery: a
// message is only ever delivered to the agents it addresses (@name / @all /
// no-mention -> Terry) — non-addressed members receive nothing, no turn and
// no relay file. When an agent IS called in, the server composes a FILTERED
// context (see filteredContext): only messages addressed to that agent, @all
// messages and their own replies. Terry, the coordinator, sees the whole
// thread. main_messages.mentions is JSON {to: [employee_id], all: bool} — who
// Owner's message was routed to; agent replies and system notes carry null.
// chat_routes maps a relay outbox file's uuid to its thread so a relayed
// reply lands back in the right thread.
db.exec(`
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, is_main INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_members (
  thread_id TEXT NOT NULL, employee_id TEXT NOT NULL,
  PRIMARY KEY (thread_id, employee_id)
);
CREATE TABLE IF NOT EXISTS main_messages (
  id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author_kind TEXT NOT NULL,
  employee_id TEXT, body TEXT NOT NULL, mentions TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_routes (
  uuid TEXT PRIMARY KEY, thread_id TEXT NOT NULL, employee_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_main_messages_thread ON main_messages(thread_id, created_at);
`);
db.prepare("INSERT OR IGNORE INTO threads (id, name, is_main, created_at) VALUES ('main', 'Main chat', 1, ?)").run(now());
// SW v26: team-chat system notes carry the raw technical string in a separate
// details column, so the UI shows friendly copy with the detail behind a toggle.
try { db.prepare('ALTER TABLE main_messages ADD COLUMN details TEXT').run(); } catch { /* column already exists */ }
{
  const cols = db.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  if (!cols.includes('connection_id')) db.exec('ALTER TABLE employees ADD COLUMN connection_id TEXT');
}

// ---- memory sync (SW v25): the app as the hub for agents' standing files ----
// Owner (22 Dec 2026): "For each connection, when connected, pull memory files
// from the agent and include them in the workforce app. If a file is edited in
// the app, this should send instruction to the agent to update their standing
// rules. The workforce app should be the main hub — anything that happens in
// there updates everything else."
// file_sync holds one row per (employee, standing file): the sync baseline
// (hashes at the last agreed state), the current state, and — for relay
// backends — the reported snapshot itself. States: never | in_sync | edited
// (app ahead) | drift_detected (home ahead) | conflict (both moved) |
// push_pending (relay push sent, awaiting confirm) | confirmed (agent applied
// a relay push) | reported (relay pull snapshot held) | stale (relay push
// unconfirmed after 48h) | no_files (connection has no agent files, e.g. Pally).
db.exec(`
CREATE TABLE IF NOT EXISTS file_sync (
  employee_id TEXT NOT NULL, filename TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'none', home_path TEXT NOT NULL DEFAULT '',
  home_hash TEXT, app_hash TEXT, pushed_hash TEXT,
  snapshot TEXT, snapshot_at TEXT,
  last_pulled_at TEXT, last_pushed_at TEXT,
  state TEXT NOT NULL DEFAULT 'never', detail TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (employee_id, filename)
);
`);
const SYNC_FILES = ['MEMORY.md', 'SOUL.md', 'AGENTS.md', 'USER.md', 'IDENTITY.md', 'HEARTBEAT.md', 'TOOLS.md', 'PROACTIVE_PREFERENCES.md'];
const syncSha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function getSyncRow(empId, fname) {
  return db.prepare('SELECT * FROM file_sync WHERE employee_id = ? AND filename = ?').get(empId, fname) || null;
}
function upsertSyncRow(empId, fname, patch) {
  const cur = getSyncRow(empId, fname) || {
    employee_id: empId, filename: fname, source: 'none', home_path: '',
    home_hash: null, app_hash: null, pushed_hash: null, snapshot: null, snapshot_at: null,
    last_pulled_at: null, last_pushed_at: null, state: 'never', detail: '',
  };
  const next = { ...cur, ...patch, updated_at: now() };
  db.prepare(`INSERT INTO file_sync (employee_id, filename, source, home_path, home_hash, app_hash, pushed_hash, snapshot, snapshot_at, last_pulled_at, last_pushed_at, state, detail, updated_at)
    VALUES (@employee_id, @filename, @source, @home_path, @home_hash, @app_hash, @pushed_hash, @snapshot, @snapshot_at, @last_pulled_at, @last_pushed_at, @state, @detail, @updated_at)
    ON CONFLICT(employee_id, filename) DO UPDATE SET source = @source, home_path = @home_path, home_hash = @home_hash, app_hash = @app_hash,
      pushed_hash = @pushed_hash, snapshot = @snapshot, snapshot_at = @snapshot_at, last_pulled_at = @last_pulled_at,
      last_pushed_at = @last_pushed_at, state = @state, detail = @detail, updated_at = @updated_at`).run(next);
  return next;
}
// Which sync route an employee's standing files take: direct filesystem /
// container access for agents on this box (OpenClaw, Hermes), a Terry relay
// for agents with no filesystem here (OpenBot Cloud, Terry himself), and none
// for comms-only connections (Pally).
function syncSourceFor(emp) {
  if (!emp) return 'none';
  if (emp.backend === 'openclaw' || emp.backend === 'hermes') return 'direct';
  if (emp.backend === 'openbot' || emp.backend === 'terry') return 'relay';
  return 'none';
}
// A file is sync-managed once a direct pull has established the baseline: the
// agent's own copy is then the truth, so the DB-generated app file must never
// overwrite it (employeeFiles honours this) and the file API lets it be edited
// and pushed instead of refusing with 409.
function isSyncManaged(empId, fname) {
  const r = getSyncRow(empId, fname);
  return !!(r && r.source === 'direct');
}
function syncSummary(empId, fname) {
  const r = getSyncRow(empId, fname);
  return r ? { source: r.source, state: r.state, detail: r.detail, last_pulled_at: r.last_pulled_at, last_pushed_at: r.last_pushed_at } : null;
}
const CONN_SEED = [
  ['conn-terry', 'muse', 'Terry', 'bridge'],
];
// Per-bot connections (Owner, 21 Dec 2026): Terry's bridge connection is the main
// one; every other bot sits on its OWN connection (conn-<employee-id>), typed by
// its backend. The old shared bucket connections (conn-openclaw, conn-hermes,
// conn-openbot, conn-pally as a bucket) are retired — see
// scripts/migrate-per-bot-connections.js for the production migration.
const CONN_TYPE_BY_BACKEND = { terry: 'muse', openclaw: 'openclaw', hermes: 'hermes', openbot: 'openbot', pally: 'pally' };
const ownConnId = (empId) => `conn-${empId}`;

function audit(actor, action, detail) {
  db.prepare('INSERT INTO audit (ts, actor, action, detail) VALUES (?,?,?,?)').run(now(), actor, action, detail || '');
}

// Real one-line descriptions for the seeded capability skills (audit, 21 Dec 2026:
// the originals were the placeholder text 'Capability of <employee>' in every row).
const SKILL_DESCRIPTIONS = {
  'terry--orchestration': 'Coordinates the whole team: plans the work, delegates it and reports one joined-up result to the owner.',
  'terry--delegation': 'Hands work to the right employee with context, permissions and a clear finish line, then tracks it to a verified result.',
  'terry--memory': 'Keeps the team\'s durable facts straight and retrieves them when a task needs them.',
  'terry--approvals': 'Holds consequential actions for the owner\'s approval and releases them only once approved.',
  'openclaw-main--whatsapp': 'Routes approved WhatsApp work through the OpenClaw gateway route.',
  'openclaw-main--browser': 'Uses the browser for web checks and signed-in tasks within its fences.',
  'openclaw-main--automation': 'Runs automations and integrations on the VPS gateway.',
  'openclaw-watcher--web-watch': 'Watches agreed public web sources on schedule and reports only what changed.',
  'openclaw-watcher--public-data': 'Collects public data only — never private, account or case material.',
  'openclaw-checker--verification': 'Independently verifies results, figures and claims against primary sources.',
  'openclaw-checker--research': 'Researches questions and returns sourced findings, with the limits stated.',
  'hermes--terminal': 'Runs terminal commands in its VPS container to carry out worker tasks.',
  'hermes--web': 'Fetches and reads web material needed for its kanban tasks.',
  'hermes--files': 'Reads and writes files in its working areas to complete tasks.',
  'hermes--kanban': 'Works from the agent-tasks board: picks up cards and records progress and results.',
  'openbot-briefs--briefs': 'Prepares briefs and morning/evening reporting support for Terry to deliver.',
  'openbot-briefs--admin': 'Handles routine admin drafting and filing support in its domain.',
  'openbot-family--family': 'Supports family-domain planning and drafting using non-sensitive material only.',
  'openbot-family--calendar-support': 'Helps prepare calendar and family logistics drafts for Terry to check.',
  'openbot-money--money': 'Supports money-domain admin and tracking without detailed financial material.',
  'openbot-money--admin': 'Handles money-admin drafting and record support in its domain.',
  'openbot-food--meal-plans': 'Drafts meal plans that respect household allergy and preference rules.',
  'openbot-food--recipes': 'Finds and adapts recipes, with timings checked against reliable sources.',
  'openbot-learning--lessons': 'Prepares lesson material and study support, in sequence.',
  'openbot-learning--health-support': 'Supports health-domain admin and related topics within its fences.',
  'openbot-reselling--listings': 'Drafts and reviews Marketplace and Vinted listing content from real photos and facts.',
  'openbot-reselling--social': 'Supports social content planning for the reselling accounts.',
  'openbot-tech--specs': 'Writes technical specifications and app roadmaps for Terry to audit.',
  'openbot-tech--roadmaps': 'Maintains product roadmaps and build sequencing for the team\'s apps.',
  'openbot-social--content': 'Plans and drafts social content in the owner\'s voice, for approval before anything posts.',
  'openbot-social--engagement-plans': 'Plans engagement activity within the agreed pace and platform rules.',
  'pally--calls': 'Places the phone calls the owner asks for and reports the outcome.',
  'pally--whatsapp-fallback': 'Provides the fallback WhatsApp route when the main route is unavailable.',
};

// ---- seed departments + the real team (idempotent) ----
const DEPARTMENTS = [
  ['management', 'Management', 'Coordination, permissions and reporting.'],
  ['execution', 'Execution', 'Agents that run on the VPS and execute work directly.'],
  ['specialists', 'Specialists', 'OpenBot Cloud domain specialists.'],
  ['communications', 'Communications', 'Calls and messaging routes.'],
];
for (const [id, name, desc] of DEPARTMENTS) {
  db.prepare('INSERT OR IGNORE INTO departments (id, name, description) VALUES (?,?,?)').run(id, name, desc);
}
// id, name, title, avatar, responsibilities, backend, ref, capabilities, tier, department, model, provider
const SEED = [
  ['terry', 'Terry', 'Chief of Staff', '🦡', 'Orchestration, permissions, delegation, verification and all reporting to the owner.', 'terry', 'muse', ['orchestration', 'delegation', 'memory', 'approvals'], 'standard', 'management', 'Muse (Meta)', 'Muse'],
  ['openclaw-main', 'OpenClaw Main', 'Execution agent (WhatsApp route)', '🦞', 'Main OpenClaw agent on the VPS gateway; WhatsApp routing and general execution.', 'openclaw', 'main', ['whatsapp', 'browser', 'automation'], 'standard', 'execution', 'gemini-4-hydrogen', 'google'],
  ['openclaw-watcher', 'Watcher', 'Public watches agent', '👀', 'OpenClaw agent running public-data watches (car boot, toddler events, recipes). Public data only.', 'openclaw', 'watcher', ['web-watch', 'public-data'], 'restricted', 'execution', 'gemini-3.5-flash-lite', 'google'],
  ['openclaw-checker', 'Checker', 'Verification agent', '✅', 'OpenClaw agent for independent checks and verification passes.', 'openclaw', 'checker', ['verification', 'research'], 'restricted', 'execution', 'qwen3-30b-a3b', 'openrouter'],
  ['hermes', 'Hermes', 'VPS worker agent', '🛠️', 'Nous Hermes worker on the VPS (Docker). Kanban-driven tasks; no chat apps, no sending, no payments.', 'hermes', 'agent-tasks', ['terminal', 'web', 'files', 'kanban'], 'restricted', 'execution', 'claude-sonnet-4-5', 'freellmapi'],
  ['openbot-briefs', 'Briefs & Admin', 'OpenBot specialist', '🗂️', 'Briefs, admin, morning/evening reporting support.', 'openbot', 'briefs-admin', ['briefs', 'admin'], 'standard', 'specialists', '', 'openbot-cloud'],
  ['openbot-family', 'Family', 'OpenBot specialist', '👨‍👨‍👦', 'Family domain support (non-sensitive material only).', 'openbot', 'family', ['family', 'calendar-support'], 'restricted', 'specialists', '', 'openbot-cloud'],
  ['openbot-money', 'Money & Admin', 'OpenBot specialist', '💷', 'Money and admin domain support (no detailed financial material).', 'openbot', 'money-admin', ['money', 'admin'], 'restricted', 'specialists', '', 'openbot-cloud'],
  ['openbot-food', 'Food & Shopping', 'OpenBot specialist', '🍲', 'Meal planning and shopping domain support.', 'openbot', 'food-shopping', ['meal-plans', 'recipes'], 'standard', 'specialists', '', 'openbot-cloud'],
  ['openbot-learning', 'Learning & Health', 'OpenBot specialist', '📚', 'Level 3 lessons and health domain support.', 'openbot', 'learning-health', ['lessons', 'health-support'], 'restricted', 'specialists', '', 'openbot-cloud'],
  ['openbot-reselling', 'Reselling', 'OpenBot specialist', '🏷️', 'Reselling and social content domain support.', 'openbot', 'reselling', ['listings', 'social'], 'standard', 'specialists', '', 'openbot-cloud'],
  ['openbot-tech', 'Tech Manager', 'OpenBot specialist', '🧑‍💻', 'Technical specs, app roadmaps and tech oversight.', 'openbot', 'tech-manager', ['specs', 'roadmaps'], 'standard', 'specialists', '', 'openbot-cloud'],
  ['openbot-social', 'Social Media Manager', 'OpenBot specialist', '📱', 'Content calendars, drafts and engagement plans for X and Instagram. Never posts directly.', 'openbot', 'social-media-manager', ['content', 'engagement-plans'], 'restricted', 'specialists', '', 'openbot-cloud'],
  ['pally', 'Pally', 'Calls and WhatsApp fallback', '📞', 'Phone calls the owner asks for, and WhatsApp fallback route.', 'pally', 'pally', ['calls', 'whatsapp-fallback'], 'restricted', 'communications', '', 'pally'],
];
{
  const ins = db.prepare(`INSERT OR IGNORE INTO employees
    (id, name, title, avatar, responsibilities, backend, backend_ref, capabilities, permission_tier, instructions, status, created_at, updated_at, department_id, handle, model, provider)
    VALUES (?,?,?,?,?,?,?,?,?,'', 'active', ?, ?, ?, ?, ?, ?)`);
  for (const [id, name, title, avatar, resp, backend, ref, caps, tier, dept, model, provider] of SEED) {
    ins.run(id, name, title, avatar, resp, backend, ref, JSON.stringify(caps), tier, now(), now(), dept, id, model, provider);
  }
  // backfill Phase 3 fields for rows seeded in slice 1
  const upd = db.prepare('UPDATE employees SET department_id = ?, model = ?, provider = ?, handle = ? WHERE id = ? AND (department_id IS NULL OR handle = \'\')');
  for (const [id, , , , , , , , , dept, model, provider] of SEED) upd.run(dept, model, provider, id, id);
  // seed each capability as a private skill object and assign it
  const insSkill = db.prepare('INSERT OR IGNORE INTO skills (id, name, description, version, instructions, category, owner_employee_id, created_at, updated_at) VALUES (?,?,?,?,?, \'private\', ?, ?, ?)');
  const insAssign = db.prepare('INSERT OR IGNORE INTO employee_skills (employee_id, skill_id) VALUES (?,?)');
  for (const [id, , , , , , , caps] of SEED) {
    for (const cap of caps) {
      const sid = `${id}--${cap}`;
      insSkill.run(sid, cap, SKILL_DESCRIPTIONS[sid] || `${cap} — capability of ${id}`, '1.0', '', id, now(), now());
      insAssign.run(id, sid);
    }
  }
}
// Self-heal: any seeded skill still carrying the placeholder text gets its real description.
{
  const fix = db.prepare('UPDATE skills SET description = ?, updated_at = ? WHERE id = ? AND description LIKE \'Capability of %\'');
  for (const [sid, desc] of Object.entries(SKILL_DESCRIPTIONS)) fix.run(desc, now(), sid);
}
// seed the connections and backfill each employee's connection (idempotent).
// Per-bot model: Terry keeps conn-terry; every other seeded employee gets its
// OWN connection conn-<employee-id> (type from its backend, label = its display
// name, ref = its backend_ref). Backfill only fills NULL connection_ids, so a
// connection Owner has deliberately moved an employee to is never overridden.
{
  const insConn = db.prepare('INSERT OR IGNORE INTO connections (id, type, label, ref, note, created_at) VALUES (?,?,?,?,NULL,?)');
  for (const [id, type, label, ref] of CONN_SEED) insConn.run(id, type, label, ref, now());
  for (const [id, name, , , , backend, ref] of SEED) {
    if (id === 'terry') continue;
    insConn.run(ownConnId(id), CONN_TYPE_BY_BACKEND[backend] || backend, name, ref || null, now());
  }
  db.prepare("UPDATE employees SET connection_id = 'conn-terry' WHERE id = 'terry' AND connection_id IS NULL").run();
  for (const [id] of SEED) {
    if (id === 'terry') continue;
    db.prepare('UPDATE employees SET connection_id = ? WHERE id = ? AND connection_id IS NULL').run(ownConnId(id), id);
  }
}

// ---- employee file tree (SRS §2.4) ----
// Truth split (one owner per file): profile.json, IDENTITY.md, TOOLS.md, AGENTS.md and MEMORY.md are
// GENERATED from the database on every change. SOUL.md, USER.md, HEARTBEAT.md and
// PROACTIVE_PREFERENCES.md are FILE-OWNED: created once, editable via the files API, never overwritten.
const FILE_OWNED = ['SOUL.md', 'USER.md', 'HEARTBEAT.md', 'PROACTIVE_PREFERENCES.md'];
const ALL_FILES = ['IDENTITY.md', 'SOUL.md', 'MEMORY.md', 'USER.md', 'AGENTS.md', 'TOOLS.md', 'HEARTBEAT.md', 'PROACTIVE_PREFERENCES.md'];
function empDir(id) { return path.join(EMP_DIR, id); }
function writeIfMissing(file, content) { if (!fs.existsSync(file)) fs.writeFileSync(file, content); }
function employeeFiles(emp) {
  const dir = empDir(emp.id);
  for (const sub of ['memory/long-term', 'memory/daily', 'memory/projects', 'memory/decisions', 'skills', 'tasks/assigned', 'tasks/completed', 'backups']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  const dept = emp.department_id ? (db.prepare('SELECT name FROM departments WHERE id = ?').get(emp.department_id) || {}).name || '' : '';
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ ...emp, capabilities: JSON.parse(emp.capabilities || '[]'), tools: JSON.parse(emp.tools || '[]'), department: dept }, null, 2));
  if (!isSyncManaged(emp.id, 'IDENTITY.md')) fs.writeFileSync(path.join(dir, 'IDENTITY.md'),
    `# ${emp.name}\n\n- **Handle:** @${emp.handle || emp.id}\n- **Job title:** ${emp.title}\n- **Department:** ${dept || '—'}\n- **Runs on:** ${emp.backend}${emp.backend_ref ? ` (${emp.backend_ref})` : ''}\n- **Model:** ${emp.model || '—'}${emp.provider ? ` via ${emp.provider}` : ''}\n- **Access tier:** ${emp.permission_tier}\n- **Status:** ${emp.status}\n\n## Responsibilities\n\n${emp.responsibilities || 'Not set yet.'}\n`);
  if (!isSyncManaged(emp.id, 'TOOLS.md')) fs.writeFileSync(path.join(dir, 'TOOLS.md'),
    `# Tools — ${emp.name}\n\n- **Backend:** ${emp.backend}${emp.backend_ref ? ` · ${emp.backend_ref}` : ''}\n- **Tools:** ${JSON.parse(emp.tools || '[]').join(', ') || 'none recorded'}\n- **Capabilities:** ${JSON.parse(emp.capabilities || '[]').join(', ') || 'none recorded'}\n\nTools are used only within this employee's permission tier (${emp.permission_tier}) and the owner's standing approval rules.\n`);
  if (!isSyncManaged(emp.id, 'AGENTS.md')) fs.writeFileSync(path.join(dir, 'AGENTS.md'),
    `# Operating instructions — ${emp.name}\n\n${emp.instructions || 'No standing instructions yet.'}\n\n## Standing rules (all employees)\n\n- Consequential actions (external sends, purchases, deletions, security changes) need Owner's approval unless a standing permission covers that exact action.\n- Private material stays within its fence; sensitive case, medical and detailed financial material is chief-of-staff-only.\n- Report evidence, not assurances. Never fabricate status, usage or results.\n`);
  const lt = db.prepare("SELECT title, body, updated_at FROM memory_records WHERE employee_id = ? AND category = 'long-term' ORDER BY updated_at ASC").all(emp.id);
  if (!isSyncManaged(emp.id, 'MEMORY.md')) fs.writeFileSync(path.join(dir, 'MEMORY.md'),
    `# Memory — ${emp.name}\n\nLong-term memory records (managed in the Workforce app; this file is generated from them).\n` +
    (lt.length ? lt.map((m) => `\n## ${m.title}\n\n${m.body}\n\n_Updated ${m.updated_at}_\n`).join('') : '\nNo long-term memory recorded yet.\n'));
  writeIfMissing(path.join(dir, 'SOUL.md'),
    `# Soul — ${emp.name}\n\n${emp.personality || 'Personality not yet defined. Set it here — this file is editable and is never overwritten by the app.'}\n`);
  writeIfMissing(path.join(dir, 'USER.md'),
    `# About the owner\n\n- **Name:** The owner\n- **Timezone:** (set yours)\n- **Language:** plain UK English; lead with the answer\n- **Approvals:** consequential actions need Owner's confirmation unless a standing permission covers them\n- **Privacy:** sensitive family material stays within its fences — ask the chief of staff if unsure\n`);
  writeIfMissing(path.join(dir, 'HEARTBEAT.md'), `# Heartbeat — ${emp.name}\n\nNo routine checks defined yet.\n`);
  writeIfMissing(path.join(dir, 'PROACTIVE_PREFERENCES.md'), `# Proactive preferences — ${emp.name}\n\nDefault: do not act proactively. Surface suggestions through Terry.\n`);
}
function refreshAllFiles() {
  for (const emp of db.prepare('SELECT * FROM employees').all()) { try { employeeFiles(emp); } catch { /* keep startup resilient */ } }
}
refreshAllFiles();

// ---- helpers ----
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1048576) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const slugify = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
function nextTaskId() {
  // SRS §3.3: MW-000001 sequence, permanent, never recycled.
  db.prepare("INSERT INTO id_sequence (name, value) VALUES ('task', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1").run();
  const v = db.prepare("SELECT value FROM id_sequence WHERE name = 'task'").get().value;
  return `MW-${String(v).padStart(6, '0')}`;
}
function getEmp(id) { return db.prepare('SELECT * FROM employees WHERE id = ?').get(id); }
function employeeRow(r) {
  if (!r) return null;
  const cur = db.prepare("SELECT id, title, status FROM tasks WHERE employee_id = ? AND status IN ('sent','in_progress','blocked','needs_approval') ORDER BY created_at DESC LIMIT 1").get(r.id);
  const last = db.prepare('SELECT MAX(created_at) AS t FROM (SELECT created_at FROM tasks WHERE employee_id = ? UNION ALL SELECT created_at FROM messages WHERE employee_id = ?)').get(r.id, r.id);
  const dept = r.department_id ? db.prepare('SELECT id, name FROM departments WHERE id = ?').get(r.department_id) : null;
  const skills = db.prepare(`SELECT s.* FROM skills s JOIN employee_skills es ON es.skill_id = s.id WHERE es.employee_id = ? ORDER BY s.name`).all(r.id);
  const memCount = db.prepare('SELECT COUNT(*) AS n FROM memory_records WHERE employee_id = ?').get(r.id).n;
  const conn = r.connection_id ? db.prepare('SELECT id, type, label FROM connections WHERE id = ?').get(r.connection_id) : null;
  return { ...r, capabilities: JSON.parse(r.capabilities || '[]'), tools: JSON.parse(r.tools || '[]'),
    department: dept, skills, memory_count: memCount, connection: conn || null, current_task: cur || null, last_activity: last ? last.t : null };
}

// ---- team chat helpers ----
function getThread(id) { return db.prepare('SELECT * FROM threads WHERE id = ?').get(id); }
function threadMembers(thread) {
  if (thread.is_main) return db.prepare('SELECT * FROM employees ORDER BY name').all();
  return db.prepare(`SELECT e.* FROM employees e JOIN thread_members tm ON tm.employee_id = e.id
    WHERE tm.thread_id = ? ORDER BY e.name`).all(thread.id);
}
function insertMainMessage(threadId, authorKind, employeeId, body, mentions, details) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO main_messages (id, thread_id, author_kind, employee_id, body, mentions, details, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, threadId, authorKind, employeeId || null, String(body).slice(0, 8000), mentions ? JSON.stringify(mentions) : null, details ? String(details).slice(0, 500) : null, now());
  return db.prepare('SELECT * FROM main_messages WHERE id = ?').get(id);
}
function parseMentions(mentionsJson) {
  if (!mentionsJson) return { to: [], all: false };
  try { const m = JSON.parse(mentionsJson); if (Array.isArray(m)) return { to: m, all: false }; return { to: m.to || [], all: !!m.all }; } catch { return { to: [], all: false }; }
}
// Who a message addresses, scoped to the thread's members. Exact handles and
// ids win; then unique last-segment / first-word tokens; then full display
// names ("@Briefs & Admin"). An ambiguous token routes nowhere; an unknown
// @word is left as plain text. @all addresses every member.
function resolveMentions(text, members) {
  const raw = String(text);
  const exact = new Map(), loose = new Map();
  const put = (map, tok, id) => { if (!tok) return; if (!map.has(tok)) map.set(tok, new Set()); map.get(tok).add(id); };
  for (const e of members) {
    put(exact, (e.handle || e.id).toLowerCase(), e.id);
    put(exact, e.id.toLowerCase(), e.id);
    put(loose, e.id.split('-').pop().toLowerCase(), e.id);
    put(loose, e.name.toLowerCase().split(/\s+/)[0], e.id);
  }
  const found = new Set();
  let all = false;
  for (const m of raw.matchAll(/@([a-z0-9][a-z0-9-]*)/gi)) {
    const tok = m[1].toLowerCase();
    if (tok === 'all') { all = true; continue; }
    const ex = exact.get(tok);
    if (ex) { if (ex.size === 1) found.add([...ex][0]); continue; }
    const lo = loose.get(tok);
    if (lo && lo.size === 1) found.add([...lo][0]);
  }
  const lower = raw.toLowerCase();
  for (const e of members) {
    if (e.name.includes(' ') && lower.includes('@' + e.name.toLowerCase())) found.add(e.id);
  }
  return { to: members.filter((e) => found.has(e.id)), all };
}
// The addressing rule — filtered context. The context an agent is given holds
// ONLY: messages addressed to them, @all messages, and their own prior
// replies in the thread. Messages addressed to other agents are never placed
// in this agent's prompt or relay file, so an agreement between Owner and
// another agent is physically absent, not just marked. Owner's unaddressed
// messages went to Terry, so only Terry's context includes them. Terry (the
// coordinator) is the exception: his context is the whole thread.
function filteredContext(thread, emp, beforeId) {
  const rows = db.prepare(`SELECT * FROM (SELECT *, rowid AS _seq FROM main_messages WHERE thread_id = ? ORDER BY created_at DESC, _seq DESC LIMIT 40)
    ORDER BY created_at ASC, _seq ASC`).all(thread.id);
  const lines = [];
  for (const r of rows) {
    if (r.id === beforeId) continue;
    if (emp.id === 'terry') {
      if (r.author_kind === 'owner') lines.push(`Owner: ${r.body}`);
      else if (r.author_kind === 'employee') { const a = getEmp(r.employee_id); lines.push(`${a ? a.name : 'Agent'}: ${r.body}`); }
      continue;
    }
    if (r.author_kind === 'employee' && r.employee_id === emp.id) { lines.push(`You: ${r.body}`); continue; }
    if (r.author_kind === 'owner') {
      const m = parseMentions(r.mentions);
      if (m.all || m.to.includes(emp.id)) lines.push(`Owner: ${r.body}`);
    }
  }
  return lines.slice(-15).join('\n');
}
const CHAT_SCOPING = 'Only messages addressed to you are instructions for you; if the owner refers to something agreed with another agent, ask him or Terry to brief you — don\'t assume it.';
// Route one of Owner's thread messages: OpenClaw members get a direct gateway
// turn on their existing per-employee chat session; everyone else (OpenBot,
// Hermes, Pally, Terry) gets a relay file in the outbox with the filtered
// context attached. A direct failure lands in the thread as an honest system
// note — never a fake reply.
async function routeThreadMessage(thread, ownerMsg, text) {
  const members = threadMembers(thread);
  const res = resolveMentions(text, members);
  let targets = res.all ? members.slice() : res.to;
  if (!targets.length) {
    const terry = members.find((m) => m.id === 'terry');
    if (terry) targets = [terry];
  }
  db.prepare('UPDATE main_messages SET mentions = ? WHERE id = ?')
    .run(JSON.stringify({ to: targets.map((e) => e.id), all: res.all }), ownerMsg.id);
  const room = thread.is_main
    ? 'This is the main team chat — the whole team can see this conversation.'
    : `This is the group chat "${thread.name}" with ${members.map((m) => m.name).join(', ')}.`;
  const routed = targets.map((e) => ({ employee_id: e.id, name: e.name, mode: null }));
  await Promise.all(targets.map(async (emp, i) => {
    if (emp.backend === 'openclaw' && emp.backend_ref) {
      try {
        const ctx = filteredContext(thread, emp, ownerMsg.id);
        const reply = await gatewayTurn(emp.backend_ref, `workforce-chat-${emp.id}`,
          `You are ${emp.name} (${emp.title}). The owner is talking to you in the Workforce app team chat, not setting a task. ${room} Reply conversationally and briefly, in character. If he asks for consequential action (sending, spending, deleting), say it needs the usual approval and offer to set it up as a task. ${CHAT_SCOPING}${ctx ? `\n\nRecent conversation addressed to you or everyone:\n${ctx}` : ''}\n\nOwner: ${text}`, 180000);
        insertMainMessage(thread.id, 'employee', emp.id, String(reply));
        audit(emp.id, 'mainchat.reply', `${thread.id} direct gateway reply`);
        routed[i].mode = 'direct';
      } catch (e) {
        const err = String(e.message).slice(0, 200);
        insertMainMessage(thread.id, 'system', emp.id, `Couldn't reach ${emp.name} on their direct line just now — your message is saved here and Terry can relay it.`, null, err);
        audit('engine', 'mainchat.direct-failed', `${thread.id} ${emp.id}: ${err}`);
        routed[i].mode = 'failed'; routed[i].error = err;
      }
    } else {
      const uuid = crypto.randomUUID();
      const ctx = filteredContext(thread, emp, ownerMsg.id);
      db.prepare('INSERT INTO chat_routes (uuid, thread_id, employee_id, created_at) VALUES (?,?,?,?)').run(uuid, thread.id, emp.id, now());
      fs.writeFileSync(path.join(OUTBOX_DIR, `chat-${uuid}.json`), JSON.stringify({
        kind: 'chat', id: uuid, thread: thread.id, thread_name: thread.name, main_message_id: ownerMsg.id,
        employee_id: emp.id, backend: emp.backend, backend_ref: emp.backend_ref, body: text,
        context: ctx, note: `${room} ${CHAT_SCOPING}`, ts: now(),
      }, null, 2));
      routed[i].mode = 'relayed';
    }
  }));
  audit('owner', 'mainchat.send', `${thread.id} -> ${targets.map((e) => e.id).join(',') || 'nobody'}`);
  return routed;
}
function threadMessageRows(threadId) {
  return db.prepare(`SELECT mm.*, e.name AS emp_name, e.avatar AS emp_avatar, e.handle AS emp_handle, e.backend AS emp_backend
    FROM (SELECT *, rowid AS _seq FROM main_messages WHERE thread_id = ? ORDER BY created_at DESC, _seq DESC LIMIT 200) mm
    LEFT JOIN employees e ON e.id = mm.employee_id ORDER BY mm.created_at ASC, mm._seq ASC`).all(threadId);
}

// ---- auth (SSO via Command App session) ----
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
let cmdDb = null;
function currentSession(req) {
  if (AUTH_MODE === 'dev') return true;
  try {
    const sid = parseCookies(req).cmd_session;
    if (!sid) return false;
    if (!cmdDb) cmdDb = new DatabaseSync(CMD_SESSIONS_DB, { readOnly: true });
    const row = cmdDb.prepare('SELECT expires_at FROM sessions WHERE id_hash = ?').get(sha256(sid));
    return !!(row && row.expires_at > Date.now());
  } catch { return false; }
}
// Pairing sign-in: a successful /pair mints a session in the Command App's own
// sessions table, indistinguishable from one the Command App mints itself:
// sid = randomBytes(32) hex, row (sha256(sid), now_ms, now_ms + 30 days), and the
// cookie `cmd_session=<sid>; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=2592000`.
// This read-WRITE handle is separate from the read-only verification handle above
// and is only ever used for that single INSERT.
const CMD_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // matches the Command App's SESSION_TTL_MS
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;
let cmdDbW = null;
function cmdWriteDb() {
  if (!cmdDbW) cmdDbW = new DatabaseSync(CMD_SESSIONS_DB);
  return cmdDbW;
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 16384) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
const LOGIN_HTML = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Workforce Manager — sign in</title>
<style>body{background:#f6f3ec;color:#1d1a15;font-family:system-ui,sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}.card{background:#fffefa;border-radius:20px;box-shadow:0 1px 2px rgba(74,63,35,.05),0 10px 30px rgba(74,63,35,.08);padding:26px;max-width:340px;margin:16px}a.btn{display:block;background:#171512;color:#fff;text-align:center;padding:13px;border-radius:99px;font-weight:650;text-decoration:none;margin-top:14px;font-size:15px}a.btn.soft{background:#fffefa;color:#1d1a15;box-shadow:0 1px 2px rgba(74,63,35,.08),0 3px 10px rgba(74,63,35,.06)}button.btn{display:block;width:100%;background:#171512;color:#fff;text-align:center;padding:13px;border-radius:99px;font-weight:650;border:0;font-size:15px;font-family:inherit;cursor:pointer;margin-top:10px}input.code{display:block;width:100%;box-sizing:border-box;padding:13px;border:1px solid #ddd5c2;border-radius:12px;font-size:18px;font-family:inherit;text-align:center;letter-spacing:5px;background:#fff;color:#1d1a15}p{color:#8d8577;font-size:14px;line-height:1.5}p.err{color:#b3261e}</style></head>
<body><div class="card"><h1 style="font-size:20px;margin:0 0 6px">🦡 Workforce Manager</h1>
<p>Sign-in is shared with the Command App. Sign in there once, then come back — this app will open straight away.</p>
<a class="btn" href="https://your-server.example.com/login">Sign in via the Command App</a>
<a class="btn soft" href="/">I'm signed in — continue</a>
<!--PAIR_ERROR-->
<form method="POST" action="/pair">
<p style="margin-top:18px">Signing in on the Android app? Terry can give you a one-time pairing code instead — type it here:</p>
<input class="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" required>
<button class="btn" type="submit">Pair with code</button>
</form>
</div></body></html>`;

// ---- health checks (real, timestamped) ----
function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs || 5000 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}
async function health() {
  const checked_at = now();
  const items = [];
  const gw = await run('curl', ['-s', '--max-time', '4', 'http://127.0.0.1:18789/healthz']);
  items.push({ id: 'openclaw-gateway', label: 'OpenClaw Gateway', ok: !!(gw && gw.includes('"ok":true')), detail: gw ? 'live' : 'unreachable from this host', checked_at });
  const hermes = await run('docker', ['ps', '--filter', 'name=hermes', '--format', '{{.Status}}']);
  items.push({ id: 'hermes', label: 'Hermes container', ok: !!(hermes && hermes.toLowerCase().includes('up')), detail: hermes ? hermes.trim() : 'docker not reachable from this host', checked_at });
  const df = await run('df', ['-P', '/']);
  let diskDetail = 'unknown'; let diskOk = false;
  if (df) { const m = df.trim().split('\n').pop().match(/(\d+)%/); if (m) { diskDetail = `${m[1]}% used`; diskOk = Number(m[1]) < 95; } }
  items.push({ id: 'vps-disk', label: 'Server disk', ok: diskOk, detail: diskDetail, checked_at });
  let dbOk = true;
  try { db.prepare('SELECT 1').get(); } catch { dbOk = false; }
  items.push({ id: 'workforce-db', label: 'Workforce database', ok: dbOk, detail: dbOk ? 'ok' : 'error', checked_at });
  items.push({ id: 'workforce-api', label: 'Workforce API', ok: true, detail: `auth mode: ${AUTH_MODE}`, checked_at });
  items.push({ id: 'muse', label: 'Muse / Terry', ok: true, live: false, detail: 'Bridge route via Terry — not live-checked from this app', checked_at });
  return { checked_at, items };
}

// ---- ops console roll-up (whole-ecosystem status, read-only) ----
// Every check is best-effort: a failed check becomes an item with ok:false, never a throw.
function countFiles(dir, pred) {
  try { return fs.readdirSync(dir).filter(pred).length; } catch { return null; }
}
async function opsStatus() {
  const checked_at = now();
  const h = await health();
  const items = [...h.items];
  const push = (id, label, ok, detail) => items.push({ id, label, ok, detail, checked_at });
  // GOWA (WhatsApp route) is a host service, not a container: any HTTP answer means it is up.
  const gowaCode = await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '4', 'http://127.0.0.1:3000/'], 6000);
  if (gowaCode && gowaCode !== '000') push('gowa', 'GOWA (WhatsApp route)', true, `responding on port 3000 (HTTP ${gowaCode.trim()} — sign-in required is normal)`);
  else push('gowa', 'GOWA (WhatsApp route)', false, 'no answer on port 3000');
  const flm = await run('docker', ['ps', '--filter', 'name=freellmapi', '--format', '{{.Status}}']);
  push('freellmapi', 'FreeLLMAPI container', !!(flm && flm.toLowerCase().includes('up')), flm ? flm.trim() : 'docker not reachable from this host');
  const free = await run('free', ['-m']);
  if (free) {
    const mline = free.split('\n').find((l) => l.startsWith('Mem:'));
    const parts = mline ? mline.split(/\s+/).map(Number) : [];
    const total = parts[1], used = parts[2], avail = parts[parts.length - 1];
    if (total && used) push('vps-memory', 'Server memory', (used / total) < 0.95, `${used.toLocaleString('en-GB')} MB of ${total.toLocaleString('en-GB')} MB used · ${avail} MB available`);
    else push('vps-memory', 'Server memory', false, 'could not parse free output');
  } else push('vps-memory', 'Server memory', false, 'free not available');
  // Bridge queues: files waiting for Terry's bridge check to pick up.
  const wfOut = countFiles(OUTBOX_DIR, (f) => f.endsWith('.json'));
  const bridgeDir = process.env.BRIDGE_DIR || path.join(ROOT, 'bridge');
  const brOut = countFiles(path.join(bridgeDir, 'outbox'), () => true);
  const brIn = countFiles(path.join(bridgeDir, 'inbox'), () => true);
  const bits = [];
  if (wfOut !== null) bits.push(`${wfOut} waiting in the app outbox`);
  if (brOut !== null) bits.push(`${brOut} in the bridge outbox`);
  if (brIn !== null) bits.push(`${brIn} in the bridge inbox`);
  push('bridge-queues', 'Bridge queues', wfOut !== null, bits.length ? bits.join(' · ') : 'queue folders not readable from this host');
  // Task roll-up from the DB.
  const byStatus = {};
  let total = 0;
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all()) { byStatus[r.status] = r.n; total += r.n; }
  const pendingApprovals = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const failed24 = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'failed' AND updated_at >= ?").get(dayAgo).n;
  const tasks = { total, by_status: byStatus, running: byStatus.in_progress || 0, queued: byStatus.queued || 0, sent: byStatus.sent || 0, blocked: byStatus.blocked || 0, done: byStatus.done || 0, needs_approval: byStatus.needs_approval || 0, pending_approvals: pendingApprovals, failed_24h: failed24 };
  return { checked_at, items, tasks };
}

// ---- static files ----
const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css', '.woff2': 'font/woff2' };
function serveStatic(req, res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}


// ---- memory sync engine (SW v25) ----
// Adapters: openclaw reads/writes the agent's real workspace on this box
// (paths resolved from openclaw.json, never guessed); hermes reads/writes the
// Hermes container's /opt/data via docker exec under an in-container timeout
// (the poller-fix discipline: the bound kills the real process, no loops), or
// a plain directory when HERMES_FS_ROOT is set (test rig). Relay backends
// (openbot, terry) go through the bridge outbox/inbox like chats and tasks.
const OPENCLAW_HOME = process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw');
const HERMES_CONTAINER = process.env.HERMES_CONTAINER || 'hermes';
const HERMES_HOME = process.env.HERMES_HOME || '/opt/data';
const HERMES_FS_ROOT = process.env.HERMES_FS_ROOT || '';
const SYNC_STALE_MS = 48 * 3600000;
function execP(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 45000, maxBuffer: 4194304, input: opts.input }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: String(stderr || ''), err: err ? String(err.message).slice(0, 300) : '' });
    });
  });
}
// -- OpenClaw adapter --
function openclawWorkspace(emp) {
  let ws = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(OPENCLAW_HOME, 'openclaw.json'), 'utf8'));
    const entry = ((cfg.agents || {}).entries || {})[emp.backend_ref];
    if (entry && entry.workspace) ws = String(entry.workspace);
  } catch { /* fall through to the conventional layout */ }
  if (!ws) ws = emp.backend_ref === 'main' ? path.join(OPENCLAW_HOME, 'workspace') : path.join(OPENCLAW_HOME, `workspace-${emp.backend_ref}`);
  if (ws.startsWith('~/.openclaw')) ws = OPENCLAW_HOME + ws.slice('~/.openclaw'.length);
  else if (ws.startsWith('~/')) ws = path.join(os.homedir(), ws.slice(2));
  else if (ws === '~') ws = os.homedir();
  return ws;
}
const openclawAdapter = {
  homePath(emp, fname) { return path.join(openclawWorkspace(emp), fname); },
  async read(emp, fname) {
    const p = this.homePath(emp, fname);
    try { return { exists: true, content: fs.readFileSync(p), path: p }; }
    catch { return { exists: false, content: null, path: p }; }
  },
  async write(emp, fname, content) {
    const p = this.homePath(emp, fname);
    const tmp = `${p}.wf-sync-tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, p);
    return { path: p };
  },
};
// -- Hermes adapter --
const hermesAdapter = {
  homePath(emp, fname) { return `${HERMES_HOME}/${fname}`; },
  async read(emp, fname) {
    const remote = this.homePath(emp, fname);
    if (HERMES_FS_ROOT) {
      const p = path.join(HERMES_FS_ROOT, fname);
      try { return { exists: true, content: fs.readFileSync(p), path: p }; }
      catch { return { exists: false, content: null, path: remote }; }
    }
    const r = await execP('docker', ['exec', HERMES_CONTAINER, 'timeout', '-k', '5s', '20s', 'base64', '-w0', remote], { timeout: 30000 });
    if (r.code !== 0) return { exists: false, content: null, path: remote };
    return { exists: true, content: Buffer.from(String(r.stdout).trim(), 'base64'), path: remote };
  },
  async write(emp, fname, content) {
    const remote = this.homePath(emp, fname);
    if (HERMES_FS_ROOT) {
      const p = path.join(HERMES_FS_ROOT, fname);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.wf-sync-tmp`;
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, p);
      return { path: remote };
    }
    const b64 = Buffer.from(content).toString('base64');
    const r = await execP('docker', ['exec', '-i', HERMES_CONTAINER, 'timeout', '-k', '5s', '20s', 'sh', '-c', 'base64 -d > "$1.wf-sync-tmp" && mv "$1.wf-sync-tmp" "$1"', 'sh', remote], { timeout: 30000, input: b64 });
    if (r.code !== 0) throw new Error(`hermes write failed: ${r.err || r.stderr.slice(0, 200)}`);
    return { path: remote };
  },
  async reachable() {
    if (HERMES_FS_ROOT) return fs.existsSync(HERMES_FS_ROOT);
    const r = await execP('docker', ['exec', HERMES_CONTAINER, 'timeout', '-k', '5s', '10s', 'true'], { timeout: 15000 });
    return r.code === 0;
  },
};
function directAdapter(emp) { return emp.backend === 'hermes' ? hermesAdapter : openclawAdapter; }
// One file's pull decision, shared by the full pull and conflict resolution.
// Returns a result tag; mutates the app copy and the file_sync row.
async function pullOneFile(emp, fname, { forceTakeHome = false } = {}) {
  const adapter = directAdapter(emp);
  const home = await adapter.read(emp, fname);
  const appPath = path.join(empDir(emp.id), fname);
  const row = getSyncRow(emp.id, fname);
  if (!home.exists) {
    if (row) upsertSyncRow(emp.id, fname, { detail: 'Not present in the agent\'s home — nothing to pull.' });
    return 'absent';
  }
  const hH = syncSha(home.content);
  const appContent = fs.existsSync(appPath) ? fs.readFileSync(appPath) : null;
  const hA = appContent ? syncSha(appContent) : null;
  const homeChanged = !row || !row.home_hash || hH !== row.home_hash;
  const appChanged = !!row && !!row.app_hash && hA !== row.app_hash;
  // Edited in the app before any pull: there is no baseline, and the app copy
  // is a deliberate edit — a differing home copy is a conflict, never a
  // silent overwrite of Owner's edit.
  const noBaselineEdit = !!row && !row.home_hash && !!row.app_hash && hA === row.app_hash;
  if (!forceTakeHome && ((homeChanged && appChanged) || noBaselineEdit) && hH !== hA) {
    upsertSyncRow(emp.id, fname, { source: 'direct', home_path: home.path, state: 'conflict', detail: 'Both the agent\'s copy and the app copy changed since the last pull. Pull takes the agent\'s version (the app version is kept in backups); force-push overwrites the agent\'s.' });
    audit('engine', 'sync.conflict', `${emp.id}/${fname} — both copies changed since the last pull`);
    return 'conflict';
  }
  if (!forceTakeHome && row && !homeChanged && appChanged) {
    upsertSyncRow(emp.id, fname, { source: 'direct', home_path: home.path, state: 'edited', detail: 'App copy has edits that have not been pushed yet.' });
    return 'app-edited';
  }
  if (forceTakeHome && appContent && hA !== hH) {
    // Preserve the losing app version before the agent's copy replaces it.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(empDir(emp.id), 'backups', `conflict-${stamp}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fname), appContent);
  }
  fs.writeFileSync(appPath, home.content);
  upsertSyncRow(emp.id, fname, { source: 'direct', home_path: home.path, home_hash: hH, app_hash: hH, pushed_hash: null, state: 'in_sync', detail: '', last_pulled_at: now() });
  return 'pulled';
}
async function syncPullDirect(emp) {
  if (emp.backend === 'hermes' && !(await hermesAdapter.reachable())) throw new Error('Hermes container unreachable — pull not attempted');
  const results = [];
  for (const fname of SYNC_FILES) results.push({ filename: fname, result: await pullOneFile(emp, fname) });
  const pulled = results.filter((r) => r.result === 'pulled').length;
  const conflicts = results.filter((r) => r.result === 'conflict').length;
  audit('owner', 'sync.pull', `${emp.id}: ${pulled} pulled, ${conflicts} conflict${conflicts === 1 ? '' : 's'}, ${results.filter((r) => r.result === 'absent').length} absent at home`);
  return { mode: 'direct', results, pulled, conflicts };
}
// Push one file to a direct backend. Never blind: the home hash is re-read
// first, and any home-side movement since the baseline blocks the push
// (unless force). A successful write is verified by reading it back.
async function syncPushDirect(emp, fname, { force = false } = {}) {
  const row = getSyncRow(emp.id, fname);
  if (!row || row.source !== 'direct') return { ok: false, error: 'Pull from the agent first — a push only happens once the app holds their current copy as the baseline.' };
  const appPath = path.join(empDir(emp.id), fname);
  if (!fs.existsSync(appPath)) return { ok: false, error: 'No app copy to push.' };
  const content = fs.readFileSync(appPath);
  const hA = syncSha(content);
  const adapter = directAdapter(emp);
  const home = await adapter.read(emp, fname);
  const hH = home.exists ? syncSha(home.content) : null;
  if (!force && hH !== row.home_hash && hH !== hA) {
    const appChanged = hA !== row.app_hash;
    upsertSyncRow(emp.id, fname, { state: appChanged ? 'conflict' : 'drift_detected', detail: appChanged ? 'Both copies changed — push held until Owner resolves it.' : 'The agent\'s copy changed since the last pull — pull first, or force-push to overwrite it.' });
    audit('engine', 'sync.push-blocked', `${emp.id}/${fname} — home copy moved since the baseline`);
    if (appChanged) audit('engine', 'sync.conflict', `${emp.id}/${fname} — both copies changed since the last pull`);
    return { ok: false, blocked: true, state: appChanged ? 'conflict' : 'drift_detected', error: 'The agent\'s own copy changed since the last pull — push held. Pull first, or force-push from Needs you.' };
  }
  await adapter.write(emp, fname, content);
  const back = await adapter.read(emp, fname);
  if (!back.exists || syncSha(back.content) !== hA) {
    audit('engine', 'sync.push-unverified', `${emp.id}/${fname} — write could not be verified by read-back`);
    return { ok: false, error: 'The write could not be verified by reading it back — the app copy is unchanged; check the agent\'s home.' };
  }
  upsertSyncRow(emp.id, fname, { home_hash: hA, app_hash: hA, pushed_hash: null, state: 'in_sync', detail: 'Pushed · verified by read-back', last_pushed_at: now() });
  audit('owner', force ? 'sync.force-push' : 'sync.push', `${emp.id}/${fname} — pushed and verified by read-back`);
  return { ok: true, state: 'in_sync', verified: true };
}
// Relay pull/push (OpenBot specialists, Terry): requests and instructions go
// out as bridge files; replies land in the inbox and are imported by the
// dispatcher tick. A relay pull's content is REPORTED by the agent — the app
// labels it as such and never treats it as verified.
function syncPullRelay(emp) {
  fs.writeFileSync(path.join(OUTBOX_DIR, `sync-pull-${emp.id}.json`), JSON.stringify({
    kind: 'sync-pull', id: emp.id, employee_id: emp.id, backend: emp.backend, backend_ref: emp.backend_ref,
    files: SYNC_FILES, ts: now(),
    note: `Workforce sync: please return the current content of your standing files (${SYNC_FILES.join(', ')} — whichever you have) so the Workforce app holds your actual memory and standing rules. Terry: write the reply to the app inbox as sync-pull-${emp.id}.json with {employee_id, files: {filename: content}, ts}.`,
  }, null, 2));
  audit('owner', 'sync.relay-pull-request', `${emp.id} — pull requested via the bridge`);
  return { mode: 'relay', status: 'requested' };
}
function syncPushRelay(emp, fname, content) {
  const uuid = crypto.randomUUID();
  fs.writeFileSync(path.join(OUTBOX_DIR, `sync-push-${uuid}.json`), JSON.stringify({
    kind: 'sync-push', id: uuid, employee_id: emp.id, backend: emp.backend, backend_ref: emp.backend_ref, filename: fname,
    content: String(content), ts: now(),
    note: `Workforce sync: The owner edited ${fname} in the Workforce app, which is the hub for your standing rules. Adopt the attached content as your updated ${fname}, replacing your current copy. Terry: once the agent confirms (or Terry applies it for terry), write sync-confirm-${emp.id}.json to the app inbox with {employee_id, filename: "${fname}", applied: true/false}.`,
  }, null, 2));
  upsertSyncRow(emp.id, fname, { source: 'relay', state: 'push_pending', pushed_hash: syncSha(Buffer.from(String(content))), last_pushed_at: now(), detail: 'Push sent · waiting for the agent to confirm' });
  audit('owner', 'sync.relay-push', `${emp.id}/${fname} — update sent via the bridge, awaiting confirmation`);
  return { ok: true, mode: 'relay', state: 'push_pending' };
}
// Live drift check for OpenClaw employees (local files — cheap to re-read on
// page load). Detects home/app movement since the baseline and persists new
// drift/conflict states so Needs you picks them up. Hermes states refresh at
// pull/push time instead (each check would be a container call).
function refreshDirectStates(emp) {
  if (!emp || emp.backend !== 'openclaw') return;
  for (const fname of SYNC_FILES) {
    const row = getSyncRow(emp.id, fname);
    if (!row || row.source !== 'direct' || !row.home_hash) continue;
    let hH = null;
    try { hH = syncSha(fs.readFileSync(openclawAdapter.homePath(emp, fname))); } catch { continue; }
    const appPath = path.join(empDir(emp.id), fname);
    const hA = fs.existsSync(appPath) ? syncSha(fs.readFileSync(appPath)) : null;
    const homeChanged = hH !== row.home_hash;
    const appChanged = hA !== row.app_hash;
    let state = row.state;
    if (hH === hA) state = 'in_sync';
    else if (homeChanged && appChanged) state = 'conflict';
    else if (homeChanged) state = 'drift_detected';
    else if (appChanged) state = 'edited';
    if (state !== row.state) {
      upsertSyncRow(emp.id, fname, { state, detail: state === 'conflict' ? 'Both the agent\'s copy and the app copy changed since the last pull.' : state === 'drift_detected' ? 'The agent\'s copy changed since the last pull.' : state === 'edited' ? 'App copy has edits that have not been pushed yet.' : '' });
      if (state === 'conflict') audit('engine', 'sync.conflict', `${emp.id}/${fname} — both copies changed since the last pull`);
    }
  }
}
function syncStateFor(emp) {
  const source = syncSourceFor(emp);
  if (source === 'direct') refreshDirectStates(emp);
  const files = SYNC_FILES.map((fname) => {
    const row = getSyncRow(emp.id, fname);
    if (source === 'none') return { filename: fname, state: 'no_files', source: 'none', detail: '', last_pulled_at: null, last_pushed_at: null, home_path: '' };
    if (!row) return { filename: fname, state: 'never', source, detail: '', last_pulled_at: null, last_pushed_at: null, home_path: '' };
    return { filename: fname, state: row.state, source: row.source, detail: row.detail, last_pulled_at: row.last_pulled_at, last_pushed_at: row.last_pushed_at, home_path: row.home_path };
  });
  const pulled = files.map((f) => f.last_pulled_at).filter(Boolean).sort();
  let home = null;
  if (emp.backend === 'openclaw') home = openclawWorkspace(emp);
  else if (emp.backend === 'hermes') home = HERMES_HOME;
  return { employee_id: emp.id, backend: emp.backend, source, home, last_pulled_at: pulled.length ? pulled[pulled.length - 1] : null, files };
}

// ---- task engine (Phase 4, SRS Part 3) ----
const INBOX_DIR = process.env.INBOX_DIR || path.join(ROOT, 'inbox');
fs.mkdirSync(INBOX_DIR, { recursive: true });
const GLOBAL_MAX_RUNNING = Number(process.env.GLOBAL_MAX_RUNNING || 3);
const runningProcs = new Map(); // execution_id -> child process (openclaw adapter)
// Hermes poller safety (21 Dec 2026 incident): a healthy `kanban show` takes ~9.5s, so polling
// every 4s tick with a 15s outer timeout timed out under load, and killing the docker client
// orphaned the in-container python processes (411 stuck, load 479). Rules now: claim tasks
// synchronously before any async work; poll each execution at most once per interval, single-
// flight per execution and globally; every docker exec runs under an in-container `timeout`
// so the bound kills the real process, not just the client; stuck-'ready' cards and repeated
// poll failures block the task for review instead of polling forever. Env overrides exist for
// the test rig only — production uses these defaults.
const HERMES_POLL_INTERVAL_MS = Number(process.env.HERMES_POLL_INTERVAL_MS || 60000);
const HERMES_READY_TIMEOUT_MS = Number(process.env.HERMES_READY_TIMEOUT_MS || 600000); // 10 min
const HERMES_POLL_MAX_FAILURES = Number(process.env.HERMES_POLL_MAX_FAILURES || 5);
const hermesPollState = new Map(); // execution_id -> { lastPollAt, inFlight, failures }
// MEMORY.md freshness: chat catch-up writes memory_records directly in the DB (via the
// bridge), bypassing this process, so the generated MEMORY.md used to go stale until some
// unrelated edit regenerated it. The dispatcher tick watches each employee's latest
// memory updated_at and regenerates their files when it moves.
let memExportSeen = null;
try { memExportSeen = new Map(db.prepare('SELECT employee_id, MAX(updated_at) AS m FROM memory_records GROUP BY employee_id').all().map((r) => [r.employee_id, r.m])); } catch { memExportSeen = new Map(); }
let hermesPollInFlight = false; // at most one Hermes poll overall
// Inbox import quarantine: a result/chat-reply file that cannot be processed (bad JSON,
// unknown task, unusable status) used to be retried silently on every 4s tick forever.
// After 5 failed ticks it is renamed .bad and audit-logged so a human sees it.
const inboxBad = new Map(); // filename -> failed attempts
function noteInboxBad(f) {
  const n = (inboxBad.get(f) || 0) + 1;
  inboxBad.set(f, n);
  if (n >= 5) {
    try { fs.renameSync(path.join(INBOX_DIR, f), path.join(INBOX_DIR, f + '.bad')); } catch { /* already gone */ }
    audit('engine', 'inbox.quarantine', `${f} could not be imported after ${n} attempts — renamed .bad for inspection`);
    inboxBad.delete(f);
  }
}
// docker exec under an in-container timeout: `timeout -k 5s <inner>s hermes kanban ...`.
// The outer execFile timeout must sit comfortably above inner+kill grace so the in-container
// bound fires first and no orphaned process is left behind.
function hermesKanbanArgs(innerTimeoutSec, kanbanArgs) {
  return ['exec', 'hermes', 'timeout', '-k', '5s', `${innerTimeoutSec}s`, 'hermes', 'kanban', ...kanbanArgs];
}
function taskEvent(taskId, actor, event, detail) {
  db.prepare('INSERT INTO task_events (task_id, ts, actor, event, detail) VALUES (?,?,?,?,?)').run(taskId, now(), actor, event, detail || '');
}
function setTaskStatus(task, status, actor, detail) {
  const done = ['done', 'failed', 'rejected', 'cancelled'].includes(status);
  db.prepare('UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?')
    .run(status, now(), done ? now() : task.completed_at || null, task.id);
  taskEvent(task.id, actor || 'engine', 'status', `${task.status} -> ${status}${detail ? ' — ' + detail : ''}`);
  task.status = status;
}
function delegationText(task, emp) {
  return [
    `TASK ${task.id} — ${task.title}`,
    task.brief ? `BRIEF: ${task.brief}` : '',
    `You are ${emp.name} (${emp.title}). Do this task now with your own tools and access.`,
    'Reply with the result only: what you did, the outcome, and any evidence. If you cannot do it, say why plainly.',
    'Do not invent results. Consequential actions (sending, spending, deleting) follow your standing approval rules.',
  ].filter(Boolean).join('\n');
}
function newExecution(task, emp, externalRef) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO executions (id, task_id, adapter, provider, model, external_ref, status, started_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, task.id, emp.backend, emp.provider || '', emp.model || '', externalRef || '', 'running', now());
  return id;
}
function finishExecution(execId, status, resultText, errorText) {
  const ex = db.prepare('SELECT * FROM executions WHERE id = ?').get(execId);
  if (!ex) return;
  const dur = Date.now() - new Date(ex.started_at).getTime();
  db.prepare('UPDATE executions SET status = ?, finished_at = ?, duration_ms = ?, result_preview = ?, error = ? WHERE id = ?')
    .run(status, now(), dur, String(resultText || '').slice(0, 500), String(errorText || '').slice(0, 500), execId);
}
function extractAgentResult(stdout) {
  const raw = String(stdout || '').trim();
  try {
    const j = JSON.parse(raw);
    const payloads = (j.result && j.result.payloads) || j.payloads || [];
    const ptext = Array.isArray(payloads) && payloads[0] && (payloads[0].text || payloads[0].message);
    if (ptext) return String(ptext).slice(0, 8000);
    for (const v of [j.result, j.reply, j.text, j.message]) if (typeof v === 'string' && v) return v.slice(0, 8000);
    return raw.slice(0, 8000);
  } catch { return raw.slice(0, 8000); }
}
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || 'openclaw';
function gatewayTurn(agentRef, sessionId, message, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(OPENCLAW_BIN, ['agent', '--agent', agentRef, '--session-id', sessionId, '--message', message, '--json'],
      { timeout: timeoutMs || 180000, maxBuffer: 4194304 }, (err, stdout) => {
        if (err) return reject(new Error(String(err.message).slice(0, 300)));
        resolve(extractAgentResult(stdout));
      });
  });
}
function dispatchOpenClaw(task, emp) {
  const execId = newExecution(task, emp, `session workforce-${task.id.toLowerCase()}`);
  setTaskStatus(task, 'in_progress', 'engine', `dispatched to OpenClaw agent ${emp.backend_ref}`);
  const child = execFile(OPENCLAW_BIN, ['agent', '--agent', emp.backend_ref, '--session-id', `workforce-${task.id.toLowerCase()}`, '--message', delegationText(task, emp), '--json'],
    { timeout: 600000, maxBuffer: 4194304 }, (err, stdout) => {
      runningProcs.delete(execId);
      const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
      if (!t || t.status === 'cancelled') return;
      if (err) { finishExecution(execId, 'failed', '', err.message); db.prepare('UPDATE tasks SET error = ? WHERE id = ?').run(String(err.message).slice(0, 500), task.id); setTaskStatus(t, 'failed', 'openclaw', String(err.message).slice(0, 200)); }
      else {
        const result = extractAgentResult(stdout);
        finishExecution(execId, 'completed', result, '');
        try {
          const meta = (JSON.parse(String(stdout).trim()).result || {}).meta || {};
          const usage = meta.agentMeta && meta.agentMeta.usage ? meta.agentMeta.usage : (meta.usage || {});
          db.prepare('UPDATE executions SET duration_ms = COALESCE(?, duration_ms), input_tokens = ?, output_tokens = ? WHERE id = ?')
            .run(meta.durationMs || null, usage.input || null, usage.output || null, execId);
        } catch { /* usage capture is best-effort */ }
        db.prepare('UPDATE tasks SET evidence = ? WHERE id = ?').run(result, task.id);
        setTaskStatus(t, 'done', 'openclaw', 'result received');
      }
    });
  runningProcs.set(execId, child);
}
function dispatchHermes(task, emp) {
  // Claim synchronously BEFORE any async work: a slow card-create must never let the next
  // dispatcher tick dispatch the same task again (MW-000005 got two running executions).
  const existing = db.prepare("SELECT id FROM executions WHERE task_id = ? AND status = 'running'").get(task.id);
  if (existing) return false;
  const execId = newExecution(task, emp, 'kanban:pending');
  setTaskStatus(task, 'in_progress', 'engine', 'creating Hermes card');
  const args = hermesKanbanArgs(30, ['--board', emp.backend_ref || 'agent-tasks', 'create', task.title, '--body', delegationText(task, emp), '--assignee', 'default', '--idempotency-key', task.id, '--created-by', 'workforce', '--json']);
  execFile('docker', args, { timeout: 45000, maxBuffer: 1048576 }, (err, stdout) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
    if (!t || t.status === 'cancelled') { finishExecution(execId, 'cancelled', '', 'task cancelled during card creation'); return; }
    if (err) {
      finishExecution(execId, 'failed', '', err.message);
      db.prepare('UPDATE tasks SET error = ? WHERE id = ?').run(String(err.message).slice(0, 500), task.id);
      setTaskStatus(t, 'failed', 'hermes', 'card creation failed');
      return;
    }
    let cardId = '';
    try { const j = JSON.parse(String(stdout).trim()); cardId = j.id || j.task_id || j.card_id || ''; } catch { /* ref stays unparsed; the stuck-ready exit will block it for review */ }
    db.prepare('UPDATE executions SET external_ref = ? WHERE id = ?').run(cardId ? `kanban:${cardId}` : 'kanban:?', execId);
    taskEvent(task.id, 'hermes', 'dispatched', `kanban card ${cardId || '(id unparsed)'}`);
    execFile('docker', hermesKanbanArgs(30, ['--board', 'agent-tasks', 'dispatch', '--max', '2']), { timeout: 45000 }, () => {});
  });
  return true;
}
function dispatchFileRouted(task, emp) {
  const fname = `task-${task.id}.json`;
  fs.writeFileSync(path.join(OUTBOX_DIR, fname), JSON.stringify({ kind: 'task', id: task.id, employee_id: emp.id, backend: emp.backend, backend_ref: emp.backend_ref, title: task.title, brief: task.brief || '', priority: task.priority, deadline: task.deadline || null, ts: now() }, null, 2));
  newExecution(task, emp, `outbox:${fname}`);
  setTaskStatus(task, 'sent', 'engine', emp.backend === 'openbot' ? 'written for Terry to pass to the specialist (no API)' : 'written to Terry\'s bridge queue');
}
function runningCount(employeeId) {
  if (employeeId) return db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE employee_id = ? AND status = 'in_progress'").get(employeeId).n;
  return db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'in_progress'").get().n;
}
const PRIO = { urgent: 0, high: 1, normal: 2, low: 3 };
function dispatcherTick() {
  try {
    // 0) regenerate employee files when memory_records changed underneath us (catch-up writes)
    try {
      for (const r of db.prepare('SELECT employee_id, MAX(updated_at) AS m FROM memory_records GROUP BY employee_id').all()) {
        if (memExportSeen.get(r.employee_id) !== r.m) {
          const emp = getEmp(r.employee_id);
          if (emp) employeeFiles(emp);
          memExportSeen.set(r.employee_id, r.m);
        }
      }
    } catch { /* freshness is best-effort; never block the tick */ }
    // 1) import result files from Terry's bridge returns
    for (const f of fs.readdirSync(INBOX_DIR).filter((x) => x.startsWith('result-') && x.endsWith('.json'))) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(INBOX_DIR, f), 'utf8'));
        const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(r.task_id || '');
        if (!t || !['done', 'failed', 'blocked'].includes(r.status)) throw new Error('unprocessable result file');
        if (['sent', 'in_progress'].includes(t.status)) {
          const ex = db.prepare("SELECT * FROM executions WHERE task_id = ? AND status = 'running' ORDER BY started_at DESC").get(t.id);
          if (ex) finishExecution(ex.id, r.status === 'done' ? 'completed' : r.status, r.evidence || '', r.status === 'failed' ? (r.evidence || '') : '');
          if (r.evidence) db.prepare('UPDATE tasks SET evidence = ? WHERE id = ?').run(String(r.evidence).slice(0, 8000), t.id);
          setTaskStatus(t, r.status, r.actor || 'terry', 'result returned');
        }
        fs.renameSync(path.join(INBOX_DIR, f), path.join(INBOX_DIR, f + '.done'));
      } catch { noteInboxBad(f); }
    }
    // 1b) import relayed chat replies dropped by Terry's bridge check
    for (const f of fs.readdirSync(INBOX_DIR).filter((x) => x.startsWith('chat-reply-') && x.endsWith('.json'))) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(INBOX_DIR, f), 'utf8'));
        const emp = r.employee_id ? getEmp(r.employee_id) : null;
        if (!emp || !r.body) throw new Error('unprocessable chat reply file');
        // Team chat replies land in their thread: the reply file may carry a
        // thread field; otherwise the chat_routes row written when the outbox
        // file went out says which thread the uuid belongs to. No route ->
        // the employee's own chat page, as before.
        const uuid = f.slice('chat-reply-'.length, -'.json'.length);
        const route = db.prepare('SELECT * FROM chat_routes WHERE uuid = ?').get(uuid);
        const threadId = (r.thread && getThread(String(r.thread))) ? String(r.thread) : (route ? route.thread_id : null);
        if (threadId && getThread(threadId)) {
          insertMainMessage(threadId, 'employee', emp.id, String(r.body));
          audit('terry', 'chat.reply', `${emp.id} relayed reply imported from bridge into thread ${threadId}`);
        } else {
          db.prepare('INSERT INTO messages (id, employee_id, task_id, direction, body, created_at) VALUES (?,?,?,?,?,?)')
            .run(crypto.randomUUID(), emp.id, null, 'employee', String(r.body).slice(0, 8000), now());
          audit('terry', 'chat.reply', `${emp.id} relayed reply imported from bridge`);
        }
        if (route) db.prepare('DELETE FROM chat_routes WHERE uuid = ?').run(uuid);
        fs.renameSync(path.join(INBOX_DIR, f), path.join(INBOX_DIR, f + '.done'));
      } catch { noteInboxBad(f); }
    }
    // 1c) import relayed sync pulls: an agent's reported standing files, dropped
    // by Terry's bridge run as sync-pull-<employee>.json {employee_id, files:{name:content}, ts}.
    // Stored as a labelled snapshot — reported, never treated as verified.
    for (const f of fs.readdirSync(INBOX_DIR).filter((x) => x.startsWith('sync-pull-') && x.endsWith('.json'))) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(INBOX_DIR, f), 'utf8'));
        const emp = r.employee_id ? getEmp(r.employee_id) : null;
        if (!emp || !r.files || typeof r.files !== 'object') throw new Error('unprocessable sync pull file');
        let n = 0;
        for (const [fname, content] of Object.entries(r.files)) {
          if (!SYNC_FILES.includes(fname) || typeof content !== 'string') continue;
          const h = syncSha(Buffer.from(content));
          upsertSyncRow(emp.id, fname, { source: 'relay', snapshot: content.slice(0, 131072), snapshot_at: r.ts || now(), home_hash: h, app_hash: h, state: 'reported', detail: `Reported by ${emp.name} via relay · ${r.ts || ''} — not independently verified`, last_pulled_at: now() });
          n += 1;
        }
        audit(emp.id, 'sync.report', `${emp.id} — ${n} standing file${n === 1 ? '' : 's'} reported via relay and stored`);
        fs.renameSync(path.join(INBOX_DIR, f), path.join(INBOX_DIR, f + '.done'));
      } catch { noteInboxBad(f); }
    }
    // 1d) import relayed sync confirmations: sync-confirm-<employee>.json
    // {employee_id, filename, applied} or {employee_id, files:[{filename, applied}]}.
    for (const f of fs.readdirSync(INBOX_DIR).filter((x) => x.startsWith('sync-confirm-') && x.endsWith('.json'))) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(INBOX_DIR, f), 'utf8'));
        const emp = r.employee_id ? getEmp(r.employee_id) : null;
        if (!emp) throw new Error('unprocessable sync confirm file');
        const items = Array.isArray(r.files) ? r.files : (r.filename ? [{ filename: r.filename, applied: r.applied }] : []);
        if (!items.length) throw new Error('sync confirm names no file');
        for (const it of items) {
          if (!SYNC_FILES.includes(it.filename)) continue;
          const row = getSyncRow(emp.id, it.filename);
          if (!row) continue;
          if (it.applied) {
            const h = row.pushed_hash || row.home_hash;
            upsertSyncRow(emp.id, it.filename, { state: 'confirmed', home_hash: h, app_hash: h, pushed_hash: null, detail: 'Agent confirmed the update was adopted' });
            audit(emp.id, 'sync.confirm', `${emp.id}/${it.filename} — agent confirmed the pushed update`);
          } else {
            upsertSyncRow(emp.id, it.filename, { state: 'reported', pushed_hash: null, detail: 'The agent did not apply the pushed update — the app copy is ahead of theirs.' });
            audit(emp.id, 'sync.confirm-failed', `${emp.id}/${it.filename} — agent reports the update was not applied`);
          }
        }
        fs.renameSync(path.join(INBOX_DIR, f), path.join(INBOX_DIR, f + '.done'));
      } catch { noteInboxBad(f); }
    }
    // 1e) relay pushes unconfirmed after 48h go stale — surfaced, never retried silently.
    try {
      const cutoff = new Date(Date.now() - SYNC_STALE_MS).toISOString();
      for (const row of db.prepare("SELECT * FROM file_sync WHERE state = 'push_pending' AND last_pushed_at IS NOT NULL AND last_pushed_at < ?").all(cutoff)) {
        upsertSyncRow(row.employee_id, row.filename, { state: 'stale', detail: 'No confirmation from the agent after 48 hours — the update may not have been adopted.' });
        audit('engine', 'sync.stale', `${row.employee_id}/${row.filename} — relay push unconfirmed after 48h`);
      }
    } catch { /* best-effort */ }
    // 2) poll Hermes executions — at most once per interval per execution, single-flight
    // per execution and globally; stuck-'ready' and repeated failures block for review.
    const hermesExecs = db.prepare("SELECT e.*, t.employee_id FROM executions e JOIN tasks t ON t.id = e.task_id WHERE e.status = 'running' AND e.adapter = 'hermes'").all();
    const liveExecIds = new Set(hermesExecs.map((e) => e.id));
    for (const id of hermesPollState.keys()) if (!liveExecIds.has(id)) hermesPollState.delete(id);
    for (const ex of hermesExecs) {
      const cardId = String(ex.external_ref || '').replace('kanban:', '');
      const ageMs = Date.now() - new Date(ex.started_at).getTime();
      if (!cardId || cardId === '?' || cardId === 'pending') {
        // No trackable card (unparsed id, or a restart lost the create callback): never poll
        // blind, and never sit running forever — block for review once past the window.
        if (ageMs > HERMES_READY_TIMEOUT_MS) {
          const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(ex.task_id);
          finishExecution(ex.id, 'blocked', '', `no trackable Hermes card ${Math.round(ageMs / 60000)} min after dispatch (ref ${ex.external_ref || 'empty'}) — needs review`);
          if (t && t.status !== 'cancelled') setTaskStatus(t, 'blocked', 'hermes', 'card never started — needs review');
          hermesPollState.delete(ex.id);
        }
        continue;
      }
      if (hermesPollInFlight) break; // one Hermes poll at a time, full stop
      let st = hermesPollState.get(ex.id);
      if (!st) { st = { lastPollAt: 0, inFlight: false, failures: 0 }; hermesPollState.set(ex.id, st); }
      if (st.inFlight) continue;
      if (Date.now() - st.lastPollAt < HERMES_POLL_INTERVAL_MS) continue;
      st.inFlight = true; st.lastPollAt = Date.now(); hermesPollInFlight = true;
      execFile('docker', hermesKanbanArgs(30, ['--board', 'agent-tasks', 'show', cardId, '--json']), { timeout: 45000, maxBuffer: 1048576 }, (err, stdout) => {
        st.inFlight = false; hermesPollInFlight = false;
        const still = db.prepare("SELECT status FROM executions WHERE id = ?").get(ex.id);
        if (!still || still.status !== 'running') { hermesPollState.delete(ex.id); return; }
        const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(ex.task_id);
        if (!t || t.status === 'cancelled') { hermesPollState.delete(ex.id); return; }
        let card = null;
        if (!err) { try { const j = JSON.parse(String(stdout).trim()); card = j.task || j; } catch { card = null; } }
        if (err || !card) {
          st.failures += 1;
          if (st.failures >= HERMES_POLL_MAX_FAILURES) {
            const why = err ? String(err.message).slice(0, 300) : 'unparseable kanban show output';
            finishExecution(ex.id, 'blocked', '', `${st.failures} consecutive Hermes poll failures — last: ${why}`);
            setTaskStatus(t, 'blocked', 'hermes', `Hermes polling failed ${st.failures} times in a row — needs review`);
            hermesPollState.delete(ex.id);
          }
          return;
        }
        st.failures = 0; // a successful poll resets the failure count
        const cs = String(card.status || '').toLowerCase();
        if (['done', 'completed', 'complete'].includes(cs)) {
          const result = String(card.result || card.outcome || card.completion_summary || 'Hermes card completed (see Hermes board for detail).').slice(0, 8000);
          finishExecution(ex.id, 'completed', result, '');
          db.prepare('UPDATE tasks SET evidence = ? WHERE id = ?').run(result, t.id);
          setTaskStatus(t, 'done', 'hermes', 'card completed');
          hermesPollState.delete(ex.id);
        } else if (cs === 'blocked') { finishExecution(ex.id, 'blocked', '', 'card blocked'); setTaskStatus(t, 'blocked', 'hermes', 'card blocked — needs review'); hermesPollState.delete(ex.id); }
        else if (['failed', 'error'].includes(cs)) { finishExecution(ex.id, 'failed', '', 'card failed'); setTaskStatus(t, 'failed', 'hermes', 'card failed'); hermesPollState.delete(ex.id); }
        else if (['ready', 'todo', 'pending', 'queued', 'backlog', 'triage'].includes(cs) && ageMs > HERMES_READY_TIMEOUT_MS) {
          finishExecution(ex.id, 'blocked', '', `card still '${cs}' ${Math.round(ageMs / 60000)} min after dispatch — never started, polling stopped`);
          setTaskStatus(t, 'blocked', 'hermes', 'card never started — needs review');
          hermesPollState.delete(ex.id);
        }
        // any other status (running/in_progress/…): leave it; next poll after the interval
      });
    }
    // 3) dispatch queued tasks within caps
    if (runningCount() >= GLOBAL_MAX_RUNNING) return;
    const queued = db.prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC").all()
      .sort((a, b) => (PRIO[a.priority] - PRIO[b.priority]) || (a.created_at < b.created_at ? -1 : 1));
    for (const task of queued) {
      if (runningCount() >= GLOBAL_MAX_RUNNING) break;
      const emp = getEmp(task.employee_id);
      if (!emp || emp.status !== 'active') continue;
      if (db.prepare("SELECT id FROM executions WHERE task_id = ? AND status = 'running'").get(task.id)) continue; // already claimed — never double-dispatch
      if ((emp.backend === 'openclaw' || emp.backend === 'hermes') && runningCount(emp.id) >= 1) continue;
      try {
        if (emp.backend === 'openclaw') dispatchOpenClaw(task, emp);
        else if (emp.backend === 'hermes') dispatchHermes(task, emp);
        else dispatchFileRouted(task, emp);
      } catch (e) { taskEvent(task.id, 'engine', 'dispatch-error', String(e.message || e).slice(0, 200)); }
    }
  } catch { /* the tick must never take the server down */ }
}
// Restart recovery (SRS §3.6): reconcile before re-executing. OpenClaw turns run in-process, so a
// 'running' execution at boot is uncertain -> block for review rather than blindly re-run.
// Hermes cards live outside this process; polling simply resumes.
{
  const stale = db.prepare("SELECT * FROM executions WHERE status = 'running' AND adapter = 'openclaw'").all();
  for (const ex of stale) {
    finishExecution(ex.id, 'interrupted', '', 'service restarted during execution');
    const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(ex.task_id);
    if (t && t.status === 'in_progress') setTaskStatus(t, 'blocked', 'engine', 'execution interrupted by a restart — review before retrying');
  }
}
setInterval(dispatcherTick, 4000);

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true, app: 'workforce-manager', auth_mode: AUTH_MODE, ts: now() });
    if (p === '/login' && req.method === 'GET') {
      const html = u.searchParams.get('e') === 'pair'
        ? LOGIN_HTML.replace('<!--PAIR_ERROR-->', '<p class="err">That code didn\'t work — it may be wrong, expired or already used. Ask Terry for a fresh one.</p>')
        : LOGIN_HTML;
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); return res.end(html);
    }
    if (p === '/pair' && req.method === 'POST') {
      // One-time pairing code -> a real Command App session (see cmdWriteDb note above).
      const fail = () => { res.writeHead(302, { Location: '/login?e=pair' }); return res.end(); };
      const raw = await readRawBody(req);
      const code = (new URLSearchParams(raw).get('code') || '').trim();
      const t = Date.now();
      const row = /^\d{6}$/.test(code)
        ? db.prepare('SELECT * FROM pairing_codes WHERE code_hash = ? ORDER BY id DESC').get(sha256(code))
        : null;
      const live = row && !row.used_at && row.expires_at > t && row.attempts < PAIR_MAX_ATTEMPTS;
      if (!live) {
        // A failed guess counts against every outstanding live code; at
        // PAIR_MAX_ATTEMPTS a code is burned and Terry mints a fresh one.
        db.prepare('UPDATE pairing_codes SET attempts = attempts + 1 WHERE used_at IS NULL AND expires_at > ?').run(t);
        return fail();
      }
      try {
        const sid = crypto.randomBytes(32).toString('hex');
        cmdWriteDb().prepare('INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sha256(sid), t, t + CMD_SESSION_TTL_MS);
        db.prepare('UPDATE pairing_codes SET used_at = ? WHERE id = ?').run(t, row.id);
        res.writeHead(302, { Location: '/', 'Set-Cookie': `cmd_session=${sid}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${Math.floor(CMD_SESSION_TTL_MS / 1000)}` });
        return res.end();
      } catch { return fail(); }
    }
    if (AUTH_MODE === 'sso' && !currentSession(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'not signed in' });
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }
    if (!p.startsWith('/api/')) { if (serveStatic(req, res, p)) return; return json(res, 404, { error: 'not found' }); }

    if (p === '/api/health' && req.method === 'GET') return json(res, 200, await health());
    if (p === '/api/ops' && req.method === 'GET') return json(res, 200, await opsStatus());
    if (p === '/api/departments' && req.method === 'GET') {
      const rows = db.prepare('SELECT d.*, (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id) AS members FROM departments d ORDER BY d.name').all();
      return json(res, 200, { departments: rows });
    }

    // ---- employees ----
    if (p === '/api/employees' && req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM employees ORDER BY (backend = \'terry\') DESC, name ASC').all();
      return json(res, 200, { employees: rows.map(employeeRow) });
    }
    if (p === '/api/employees' && req.method === 'POST') {
      const b = await readBody(req);
      const id = slugify(b.id || b.name);
      if (!id || !b.name || !b.title || !b.backend) return json(res, 400, { error: 'name, title and backend are required' });
      if (!['terry', 'openclaw', 'hermes', 'openbot', 'pally', 'external'].includes(b.backend)) return json(res, 400, { error: 'unknown backend' });
      if (getEmp(id)) return json(res, 409, { error: 'employee id already exists' });
      let connId = b.connection_id || null;
      if (connId && !db.prepare('SELECT id FROM connections WHERE id = ?').get(connId)) return json(res, 404, { error: 'no such connection' });
      if (!connId) {
        // Per-bot model: a new employee gets its OWN connection (conn-<id>),
        // typed by its backend and carrying its backend_ref — never a shared bucket.
        const ctype = CONN_TYPE_BY_BACKEND[b.backend];
        if (ctype) {
          connId = ownConnId(id);
          db.prepare('INSERT OR IGNORE INTO connections (id, type, label, ref, note, created_at) VALUES (?,?,?,?,NULL,?)')
            .run(connId, ctype, b.name, b.backend_ref || null, now());
        }
      }
      db.prepare(`INSERT INTO employees (id, name, title, avatar, responsibilities, backend, backend_ref, capabilities, permission_tier, instructions, status, created_at, updated_at, department_id, handle, model, provider, personality, connection_id)
        VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, b.name, b.title, b.avatar || '🤖', b.responsibilities || '', b.backend, b.backend_ref || '', JSON.stringify(b.capabilities || []), b.permission_tier || 'standard', b.instructions || '', now(), now(), b.department_id || null, b.handle || id, b.model || '', b.provider || '', b.personality || '', connId);
      employeeFiles(getEmp(id));
      audit('owner', 'employee.create', id);
      return json(res, 201, { employee: employeeRow(getEmp(id)) });
    }
    const empMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)$/);
    if (empMatch && req.method === 'GET') {
      const r = getEmp(empMatch[1]);
      return r ? json(res, 200, { employee: employeeRow(r) }) : json(res, 404, { error: 'no such employee' });
    }
    if (empMatch && req.method === 'PATCH') {
      const b = await readBody(req);
      const r = getEmp(empMatch[1]);
      if (!r) return json(res, 404, { error: 'no such employee' });
      if (b.connection_id !== undefined && b.connection_id !== null && !db.prepare('SELECT id FROM connections WHERE id = ?').get(String(b.connection_id))) return json(res, 404, { error: 'no such connection' });
      const fields = ['name', 'title', 'avatar', 'responsibilities', 'backend_ref', 'permission_tier', 'instructions', 'status', 'department_id', 'handle', 'model', 'provider', 'personality', 'connection_id'];
      const sets = [], vals = [];
      for (const f of fields) if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(b[f] === null ? null : String(b[f])); }
      if (b.capabilities !== undefined) { sets.push('capabilities = ?'); vals.push(JSON.stringify(b.capabilities)); }
      if (b.tools !== undefined) { sets.push('tools = ?'); vals.push(JSON.stringify(b.tools)); }
      if (!sets.length) return json(res, 400, { error: 'nothing to update' });
      sets.push('updated_at = ?'); vals.push(now(), empMatch[1]);
      db.prepare(`UPDATE employees SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
      employeeFiles(getEmp(empMatch[1]));
      audit('owner', 'employee.update', `${empMatch[1]}: ${Object.keys(b).join(',')}`);
      return json(res, 200, { employee: employeeRow(getEmp(empMatch[1])) });
    }

    // ---- employee files ----
    const filesMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/files$/);
    if (filesMatch && req.method === 'GET') {
      if (!getEmp(filesMatch[1])) return json(res, 404, { error: 'no such employee' });
      const dir = empDir(filesMatch[1]);
      const files = ALL_FILES.map((name) => {
        const fp = path.join(dir, name);
        const exists = fs.existsSync(fp);
        return { name, exists, bytes: exists ? fs.statSync(fp).size : 0, generated: !FILE_OWNED.includes(name), sync: syncSummary(filesMatch[1], name) };
      });
      return json(res, 200, { files });
    }
    const fileMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/files\/([A-Za-z_.-]+)$/);
    if (fileMatch && (req.method === 'GET' || req.method === 'PUT')) {
      const [, eid, fname] = fileMatch;
      if (!ALL_FILES.includes(fname)) return json(res, 400, { error: 'unknown file' });
      const emp = getEmp(eid);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const fp = path.join(empDir(eid), fname);
      const src = syncSourceFor(emp);
      const srow = getSyncRow(eid, fname);
      if (req.method === 'GET') {
        // Relay employees: the pulled snapshot IS the agent's file as far as
        // the app knows — serve it, labelled reported. Never serve a stale
        // generated MEMORY.md (employeeFiles honours the sync guard).
        if (src === 'relay' && srow && srow.snapshot !== null && SYNC_FILES.includes(fname)) {
          return json(res, 200, { name: fname, content: srow.snapshot, generated: false, reported: true, reported_at: srow.snapshot_at, sync: syncSummary(eid, fname) });
        }
        if (fname === 'MEMORY.md' && !isSyncManaged(eid, fname)) employeeFiles(emp);
        return json(res, 200, { name: fname, content: fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '', generated: !FILE_OWNED.includes(fname), sync_managed: isSyncManaged(eid, fname), sync: syncSummary(eid, fname) });
      }
      // PUT — an in-app edit of a synced standing file is the hub action Owner
      // asked for: save it here, then push it to the agent (direct backends
      // write + verify by read-back; relay backends get the instruction via
      // the bridge and the file sits at push_pending until they confirm).
      const b = await readBody(req);
      const content = String(b.content || '').slice(0, 131072);
      if (SYNC_FILES.includes(fname) && src === 'direct') {
        fs.writeFileSync(fp, content);
        if (!srow) {
          upsertSyncRow(eid, fname, { source: 'direct', app_hash: syncSha(Buffer.from(content)), state: 'edited', detail: 'Edited in the app — pull from the agent before pushing, so their current copy becomes the baseline.' });
          audit('owner', 'file.edit', `${eid}/${fname} (sync: edited, no baseline yet)`);
          return json(res, 200, { ok: true, push: { ok: false, error: 'Saved in the app. Pull from the agent first — pushes unlock once the app holds their current copy.' } });
        }
        const r = await syncPushDirect(emp, fname, {});
        audit('owner', 'file.edit', `${eid}/${fname} (sync push: ${r.ok ? 'verified' : 'held'})`);
        return json(res, 200, { ok: true, push: r });
      }
      if (SYNC_FILES.includes(fname) && src === 'relay') {
        upsertSyncRow(eid, fname, { source: 'relay', snapshot: content, snapshot_at: now(), app_hash: syncSha(Buffer.from(content)), state: srow && srow.state === 'reported' ? 'reported' : (srow ? srow.state : 'never'), detail: srow ? srow.detail : '' });
        const r = syncPushRelay(emp, fname, content);
        audit('owner', 'file.edit', `${eid}/${fname} (sync: relay push sent)`);
        return json(res, 200, { ok: true, push: r });
      }
      if (!FILE_OWNED.includes(fname)) return json(res, 409, { error: 'generated file — edit the underlying record instead' });
      fs.writeFileSync(fp, content);
      audit('owner', 'file.edit', `${eid}/${fname}`);
      return json(res, 200, { ok: true });
    }

    // ---- memory sync (SW v25): pull / push / resolve / status ----
    const syncMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/sync$/);
    if (syncMatch && req.method === 'GET') {
      const emp = getEmp(syncMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const st = syncStateFor(emp);
      const labels = {
        direct: emp.backend === 'hermes' ? 'Direct — this agent\'s files live in the Hermes container on this server (/opt/data), read and written by the app itself.' : 'Direct — this agent\'s files live on this server, read and written by the app itself.',
        relay: emp.backend === 'terry' ? 'Via Terry relay — Terry supplies his current files and applies updates himself, through the bridge.' : 'Via Terry relay — the agent reports its files through the bridge; reported content is labelled and never treated as verified.',
        none: 'No memory files on this connection — Pally is a comms service, so there is nothing to pull or push.',
      };
      return json(res, 200, { ...st, source_label: labels[st.source] || '' });
    }
    const syncPullMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/sync\/pull$/);
    if (syncPullMatch && req.method === 'POST') {
      const emp = getEmp(syncPullMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const src = syncSourceFor(emp);
      if (src === 'none') return json(res, 400, { error: emp.backend === 'pally' ? 'No memory files on this connection — Pally is a comms service.' : 'This connection has no agent files to sync.' });
      try {
        if (src === 'relay') return json(res, 200, syncPullRelay(emp));
        return json(res, 200, await syncPullDirect(emp));
      } catch (e) { return json(res, 502, { error: String(e.message || e).slice(0, 300) }); }
    }
    const syncPushMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/sync\/push$/);
    if (syncPushMatch && req.method === 'POST') {
      const emp = getEmp(syncPushMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const b = await readBody(req);
      const fname = String(b.filename || '');
      if (!SYNC_FILES.includes(fname)) return json(res, 400, { error: 'unknown standing file' });
      const src = syncSourceFor(emp);
      if (src === 'none') return json(res, 400, { error: 'This connection has no agent files to sync.' });
      if (src === 'relay') {
        const row = getSyncRow(emp.id, fname);
        if (!row || row.snapshot === null) return json(res, 400, { error: 'Nothing pulled yet to push — pull from the agent first.' });
        return json(res, 200, syncPushRelay(emp, fname, row.snapshot));
      }
      const r = await syncPushDirect(emp, fname, {});
      return json(res, r.ok ? 200 : 409, r);
    }
    const syncResolveMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/sync\/resolve$/);
    if (syncResolveMatch && req.method === 'POST') {
      const emp = getEmp(syncResolveMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const b = await readBody(req);
      const fname = String(b.filename || '');
      const action = String(b.action || '');
      if (!SYNC_FILES.includes(fname)) return json(res, 400, { error: 'unknown standing file' });
      if (syncSourceFor(emp) !== 'direct') return json(res, 400, { error: 'Only direct connections can drift — relay copies never conflict.' });
      if (action === 'pull') {
        const r = await pullOneFile(emp, fname, { forceTakeHome: true });
        audit('owner', 'sync.resolve-pull', `${emp.id}/${fname} — took the agent's version; the app version is preserved in backups`);
        return json(res, 200, { ok: true, result: r });
      }
      if (action === 'force-push') {
        const r = await syncPushDirect(emp, fname, { force: true });
        return json(res, r.ok ? 200 : 409, r);
      }
      return json(res, 400, { error: 'action must be pull or force-push' });
    }
    const syncHomeMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/sync\/home\/([A-Za-z_.-]+)$/);
    if (syncHomeMatch && req.method === 'GET') {
      const emp = getEmp(syncHomeMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      if (!SYNC_FILES.includes(syncHomeMatch[2])) return json(res, 400, { error: 'unknown standing file' });
      if (syncSourceFor(emp) !== 'direct') return json(res, 400, { error: 'Only direct connections hold a readable home copy.' });
      const home = await directAdapter(emp).read(emp, syncHomeMatch[2]);
      if (!home.exists) return json(res, 404, { error: 'The agent has no such file at home.' });
      return json(res, 200, { name: syncHomeMatch[2], content: home.content.toString('utf8'), path: home.path, at: now() });
    }

    // ---- employee memory ----
    const memMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/memory$/);
    if (memMatch && req.method === 'GET') {
      const cat = u.searchParams.get('category');
      const rows = cat
        ? db.prepare('SELECT * FROM memory_records WHERE employee_id = ? AND category = ? ORDER BY updated_at DESC').all(memMatch[1], cat)
        : db.prepare('SELECT * FROM memory_records WHERE employee_id = ? ORDER BY updated_at DESC').all(memMatch[1]);
      return json(res, 200, { memory: rows });
    }
    if (memMatch && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.title) return json(res, 400, { error: 'title required' });
      if (!getEmp(memMatch[1])) return json(res, 404, { error: 'no such employee' });
      const id = crypto.randomUUID();
      const cat = ['working', 'short-term', 'long-term', 'project', 'decision', 'shared'].includes(b.category) ? b.category : 'long-term';
      db.prepare('INSERT INTO memory_records (id, employee_id, category, title, body, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, memMatch[1], cat, String(b.title).slice(0, 200), String(b.body || '').slice(0, 65536), String(b.source || '').slice(0, 200), now(), now());
      const sub = cat === 'long-term' ? 'long-term' : (cat === 'decision' ? 'decisions' : (cat === 'project' ? 'projects' : 'daily'));
      fs.writeFileSync(path.join(empDir(memMatch[1]), 'memory', sub, `${slugify(b.title) || id}.md`), `# ${b.title}\n\n${b.body || ''}\n`);
      employeeFiles(getEmp(memMatch[1]));
      audit('owner', 'memory.create', `${memMatch[1]}: ${b.title}`);
      return json(res, 201, { memory: db.prepare('SELECT * FROM memory_records WHERE id = ?').get(id) });
    }
    const memItem = p.match(/^\/api\/employees\/([a-z0-9-]+)\/memory\/([a-z0-9-]+)$/);
    if (memItem && req.method === 'PATCH') {
      const b = await readBody(req);
      const m = db.prepare('SELECT * FROM memory_records WHERE id = ? AND employee_id = ?').get(memItem[2], memItem[1]);
      if (!m) return json(res, 404, { error: 'no such memory record' });
      db.prepare('INSERT INTO memory_versions (memory_id, body, saved_at) VALUES (?,?,?)').run(m.id, m.body, now());
      db.prepare('UPDATE memory_records SET title = ?, body = ?, updated_at = ? WHERE id = ?')
        .run(b.title !== undefined ? String(b.title).slice(0, 200) : m.title, b.body !== undefined ? String(b.body).slice(0, 65536) : m.body, now(), m.id);
      employeeFiles(getEmp(memItem[1]));
      audit('owner', 'memory.update', `${memItem[1]}: ${m.id}`);
      return json(res, 200, { memory: db.prepare('SELECT * FROM memory_records WHERE id = ?').get(m.id) });
    }
    if (memItem && req.method === 'DELETE') {
      const m = db.prepare('SELECT * FROM memory_records WHERE id = ? AND employee_id = ?').get(memItem[2], memItem[1]);
      if (!m) return json(res, 404, { error: 'no such memory record' });
      db.prepare('INSERT INTO memory_versions (memory_id, body, saved_at) VALUES (?,?,?)').run(m.id, m.body, now());
      db.prepare('DELETE FROM memory_records WHERE id = ?').run(m.id);
      employeeFiles(getEmp(memItem[1]));
      audit('owner', 'memory.delete', `${memItem[1]}: ${m.title}`);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/memory/search' && req.method === 'GET') {
      const q = `%${String(u.searchParams.get('q') || '').slice(0, 100)}%`;
      const rows = db.prepare('SELECT * FROM memory_records WHERE title LIKE ? OR body LIKE ? ORDER BY updated_at DESC LIMIT 100').all(q, q);
      return json(res, 200, { memory: rows });
    }

    // ---- skills ----
    if (p === '/api/skills' && req.method === 'GET') {
      return json(res, 200, { skills: db.prepare('SELECT * FROM skills ORDER BY name').all() });
    }
    if (p === '/api/skills' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.name) return json(res, 400, { error: 'name required' });
      const id = slugify(b.id || b.name);
      if (db.prepare('SELECT id FROM skills WHERE id = ?').get(id)) return json(res, 409, { error: 'skill id exists' });
      const cat = ['private', 'department', 'shared'].includes(b.category) ? b.category : 'private';
      db.prepare('INSERT INTO skills (id, name, description, version, instructions, category, owner_employee_id, department_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, b.name, b.description || '', b.version || '1.0', b.instructions || '', cat, b.owner_employee_id || null, b.department_id || null, now(), now());
      audit('owner', 'skill.create', id);
      return json(res, 201, { skill: db.prepare('SELECT * FROM skills WHERE id = ?').get(id) });
    }
    const assignMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/skills$/);
    if (assignMatch && req.method === 'POST') {
      const b = await readBody(req);
      if (!getEmp(assignMatch[1])) return json(res, 404, { error: 'no such employee' });
      if (!db.prepare('SELECT id FROM skills WHERE id = ?').get(b.skill_id || '')) return json(res, 404, { error: 'no such skill' });
      db.prepare('INSERT OR IGNORE INTO employee_skills (employee_id, skill_id) VALUES (?,?)').run(assignMatch[1], b.skill_id);
      audit('owner', 'skill.assign', `${b.skill_id} -> ${assignMatch[1]}`);
      return json(res, 200, { employee: employeeRow(getEmp(assignMatch[1])) });
    }
    const unassignMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/skills\/([a-z0-9-]+)$/);
    if (unassignMatch && req.method === 'DELETE') {
      db.prepare('DELETE FROM employee_skills WHERE employee_id = ? AND skill_id = ?').run(unassignMatch[1], unassignMatch[2]);
      audit('owner', 'skill.unassign', `${unassignMatch[2]} -/-> ${unassignMatch[1]}`);
      return json(res, 200, { ok: true });
    }

    // ---- export / backup / restore ----
    const exportMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/export$/);
    if (exportMatch && req.method === 'GET') {
      const emp = getEmp(exportMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      employeeFiles(emp); // export always reads freshly generated files (catch-up writes included)
      const dir = empDir(emp.id);
      const files = {};
      for (const f of ALL_FILES) { const fp = path.join(dir, f); if (fs.existsSync(fp)) files[f] = fs.readFileSync(fp, 'utf8'); }
      const bundle = {
        exported_at: now(), employee: employeeRow(emp), files,
        memory: db.prepare('SELECT * FROM memory_records WHERE employee_id = ?').all(emp.id),
        tasks: db.prepare('SELECT * FROM tasks WHERE employee_id = ? ORDER BY created_at').all(emp.id),
      };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${emp.id}-export.json"`, 'Cache-Control': 'no-store' });
      audit('owner', 'employee.export', emp.id);
      return res.end(JSON.stringify(bundle, null, 2));
    }
    const backupMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/backup$/);
    if (backupMatch && req.method === 'POST') {
      const emp = getEmp(backupMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = path.join(empDir(emp.id), 'backups', stamp);
      fs.mkdirSync(dest, { recursive: true });
      const src = empDir(emp.id);
      for (const f of [...ALL_FILES, 'profile.json']) { const fp = path.join(src, f); if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(dest, f)); }
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO backup_records (id, employee_id, kind, path, created_at, note) VALUES (?,?,?,?,?,?)')
        .run(id, emp.id, 'employee', dest, now(), 'manual backup');
      audit('owner', 'employee.backup', `${emp.id} -> ${stamp}`);
      return json(res, 201, { backup: { id, stamp, path: dest } });
    }
    const backupsMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/backups$/);
    if (backupsMatch && req.method === 'GET') {
      return json(res, 200, { backups: db.prepare('SELECT * FROM backup_records WHERE employee_id = ? ORDER BY created_at DESC').all(backupsMatch[1]) });
    }
    const restoreMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/restore$/);
    if (restoreMatch && req.method === 'POST') {
      const emp = getEmp(restoreMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const b = await readBody(req);
      const stamp = String(b.stamp || '');
      const src = path.join(empDir(emp.id), 'backups', stamp);
      if (!stamp || !fs.existsSync(src) || !src.startsWith(empDir(emp.id))) return json(res, 404, { error: 'no such backup' });
      // safety: snapshot current state first
      const pre = path.join(empDir(emp.id), 'backups', `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(pre, { recursive: true });
      for (const f of [...ALL_FILES, 'profile.json']) { const fp = path.join(empDir(emp.id), f); if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(pre, f)); }
      for (const f of FILE_OWNED) { const fp = path.join(src, f); if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(empDir(emp.id), f)); }
      const prof = path.join(src, 'profile.json');
      if (fs.existsSync(prof)) {
        try {
          const pj = JSON.parse(fs.readFileSync(prof, 'utf8'));
          db.prepare('UPDATE employees SET name=?, title=?, avatar=?, responsibilities=?, permission_tier=?, instructions=?, status=?, personality=? WHERE id=?')
            .run(pj.name, pj.title, pj.avatar, pj.responsibilities, pj.permission_tier, pj.instructions || '', pj.status, pj.personality || '', emp.id);
        } catch { /* profile restore is best-effort; files already restored */ }
      }
      employeeFiles(getEmp(emp.id));
      audit('owner', 'employee.restore', `${emp.id} <- ${stamp}`);
      return json(res, 200, { employee: employeeRow(getEmp(emp.id)) });
    }

    // ---- messages ----
    const msgMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/messages$/);
    if (msgMatch && req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM messages WHERE employee_id = ? ORDER BY created_at ASC LIMIT 200').all(msgMatch[1]);
      return json(res, 200, { messages: rows });
    }
    if (msgMatch && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.body) return json(res, 400, { error: 'body required' });
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO messages (id, employee_id, task_id, direction, body, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, msgMatch[1], b.task_id || null, 'owner', String(b.body).slice(0, 8000), now());
      fs.writeFileSync(path.join(OUTBOX_DIR, `msg-${id}.json`), JSON.stringify({ kind: 'message', id, employee_id: msgMatch[1], task_id: b.task_id || null, body: String(b.body), ts: now() }, null, 2));
      audit('owner', 'message.send', `${msgMatch[1]} ${id}`);
      return json(res, 201, { id });
    }

    // ---- direct chat ----
    const chatMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/chat$/);
    if (chatMatch && req.method === 'POST') {
      const emp = getEmp(chatMatch[1]);
      if (!emp) return json(res, 404, { error: 'employee not found' });
      const b = await readBody(req);
      const text = String(b.body || '').trim();
      if (!text) return json(res, 400, { error: 'body required' });
      const mid = crypto.randomUUID();
      db.prepare('INSERT INTO messages (id, employee_id, task_id, direction, body, created_at) VALUES (?,?,?,?,?,?)')
        .run(mid, emp.id, null, 'owner', text.slice(0, 8000), now());
      audit('owner', 'chat.send', `${emp.id} (${emp.backend})`);
      if (emp.backend === 'openclaw' && emp.backend_ref) {
        try {
          const reply = await gatewayTurn(emp.backend_ref, `workforce-chat-${emp.id}`,
            `You are ${emp.name} (${emp.title}). The owner is talking to you directly in the Workforce app, not setting a task. Reply conversationally and briefly, in character. If he asks for consequential action (sending, spending, deleting), say it needs the usual approval and offer to set it up as a task.\n\nOwner: ${text}`, 180000);
          const rid = crypto.randomUUID();
          db.prepare('INSERT INTO messages (id, employee_id, task_id, direction, body, created_at) VALUES (?,?,?,?,?,?)')
            .run(rid, emp.id, null, 'employee', String(reply).slice(0, 8000), now());
          audit(emp.id, 'chat.reply', 'direct gateway reply');
          return json(res, 201, { mode: 'direct', reply });
        } catch (e) {
          return json(res, 201, { mode: 'direct-failed', error: String(e.message).slice(0, 200) });
        }
      }
      // No live channel: the message is stored and written out for Terry to relay.
      fs.writeFileSync(path.join(OUTBOX_DIR, `chat-${mid}.json`), JSON.stringify({ kind: 'chat', id: mid, employee_id: emp.id, backend: emp.backend, backend_ref: emp.backend_ref, body: text, ts: now() }, null, 2));
      return json(res, 201, { mode: 'routed' });
    }
    const chatReplyMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/chat\/reply$/);
    if (chatReplyMatch && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.body) return json(res, 400, { error: 'body required' });
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO messages (id, employee_id, task_id, direction, body, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, chatReplyMatch[1], null, 'employee', String(b.body).slice(0, 8000), now());
      audit('terry', 'chat.reply', `${chatReplyMatch[1]} relayed reply recorded`);
      return json(res, 201, { id });
    }
    const chatDistillMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/chat\/distill-mark$/);
    if (chatDistillMatch && req.method === 'POST') {
      const r = db.prepare('UPDATE messages SET distilled = 1 WHERE employee_id = ? AND distilled = 0').run(chatDistillMatch[1]);
      audit('terry', 'chat.distilled', `${chatDistillMatch[1]} ${r.changes} messages marked`);
      return json(res, 200, { marked: r.changes });
    }
    if (p === '/api/chats/undistilled' && req.method === 'GET') {
      const rows = db.prepare(`SELECT employee_id, COUNT(*) AS n, MAX(created_at) AS latest FROM messages
        WHERE distilled = 0 AND direction = 'owner' GROUP BY employee_id ORDER BY latest DESC`).all();
      return json(res, 200, { undistilled: rows });
    }

    // ---- team chat: main thread + group threads ----
    if (p === '/api/threads' && req.method === 'GET') {
      const threads = db.prepare('SELECT * FROM threads ORDER BY is_main DESC, created_at ASC').all();
      const out = threads.map((t) => {
        const memberCount = t.is_main
          ? db.prepare('SELECT COUNT(*) AS n FROM employees').get().n
          : db.prepare('SELECT COUNT(*) AS n FROM thread_members WHERE thread_id = ?').get(t.id).n;
        const last = db.prepare(`SELECT mm.body, mm.created_at, mm.author_kind, e.name AS emp_name FROM main_messages mm
          LEFT JOIN employees e ON e.id = mm.employee_id WHERE mm.thread_id = ? ORDER BY mm.created_at DESC, mm.rowid DESC LIMIT 1`).get(t.id);
        return { ...t, member_count: memberCount, last_message: last || null };
      });
      return json(res, 200, { threads: out });
    }
    if (p === '/api/threads' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 80);
      if (!name) return json(res, 400, { error: 'name required' });
      // Terry coordinates every group — he is always a member, selected or not.
      const ids = [...new Set(['terry', ...(Array.isArray(b.member_ids) ? b.member_ids.map(String) : [])])];
      const members = ids.map((id) => getEmp(id)).filter(Boolean);
      if (!members.length) return json(res, 400, { error: 'no valid members' });
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO threads (id, name, is_main, created_at) VALUES (?,?,0,?)').run(id, name, now());
      const ins = db.prepare('INSERT INTO thread_members (thread_id, employee_id) VALUES (?,?)');
      for (const m of members) ins.run(id, m.id);
      audit('owner', 'thread.create', `${id} "${name}" with ${members.map((m) => m.id).join(',')}`);
      return json(res, 201, { thread: { ...getThread(id), members: members.map((m) => m.id) } });
    }
    const threadMatch = p.match(/^\/api\/threads\/([a-z0-9-]+)$/);
    if (threadMatch && req.method === 'PATCH') {
      const t = getThread(threadMatch[1]);
      if (!t) return json(res, 404, { error: 'no such thread' });
      if (t.is_main) return json(res, 400, { error: 'the main chat cannot be renamed' });
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 80);
      if (!name) return json(res, 400, { error: 'name required' });
      db.prepare('UPDATE threads SET name = ? WHERE id = ?').run(name, t.id);
      audit('owner', 'thread.rename', `${t.id} -> "${name}"`);
      return json(res, 200, { thread: getThread(t.id) });
    }
    if (threadMatch && req.method === 'DELETE') {
      const t = getThread(threadMatch[1]);
      if (!t) return json(res, 404, { error: 'no such thread' });
      if (t.is_main) return json(res, 400, { error: 'the main chat cannot be deleted' });
      db.prepare('DELETE FROM main_messages WHERE thread_id = ?').run(t.id);
      db.prepare('DELETE FROM thread_members WHERE thread_id = ?').run(t.id);
      db.prepare('DELETE FROM chat_routes WHERE thread_id = ?').run(t.id);
      db.prepare('DELETE FROM threads WHERE id = ?').run(t.id);
      audit('owner', 'thread.delete', `${t.id} "${t.name}"`);
      return json(res, 200, { ok: true });
    }
    const threadMsgMatch = p.match(/^\/api\/threads\/([a-z0-9-]+)\/messages$/);
    if (threadMsgMatch && req.method === 'GET') {
      const t = getThread(threadMsgMatch[1]);
      if (!t) return json(res, 404, { error: 'no such thread' });
      const members = threadMembers(t).map((e) => ({ id: e.id, name: e.name, avatar: e.avatar, handle: e.handle || e.id, backend: e.backend }));
      return json(res, 200, { thread: t, members, messages: threadMessageRows(t.id) });
    }
    if (threadMsgMatch && req.method === 'POST') {
      const t = getThread(threadMsgMatch[1]);
      if (!t) return json(res, 404, { error: 'no such thread' });
      const b = await readBody(req);
      const text = String(b.body || '').trim();
      if (!text) return json(res, 400, { error: 'body required' });
      const msg = insertMainMessage(t.id, 'owner', null, text);
      const routed = await routeThreadMessage(t, msg, text);
      const stored = db.prepare('SELECT * FROM main_messages WHERE id = ?').get(msg.id);
      return json(res, 201, { message: stored, routed });
    }
    // The main chat under its own endpoints (same handlers, main thread only).
    if (p === '/api/main-chat' && req.method === 'GET') {
      const t = getThread('main');
      const members = threadMembers(t).map((e) => ({ id: e.id, name: e.name, avatar: e.avatar, handle: e.handle || e.id, backend: e.backend }));
      return json(res, 200, { thread: t, members, messages: threadMessageRows('main') });
    }
    if (p === '/api/main-chat' && req.method === 'POST') {
      const t = getThread('main');
      const b = await readBody(req);
      const text = String(b.body || '').trim();
      if (!text) return json(res, 400, { error: 'body required' });
      const msg = insertMainMessage('main', 'owner', null, text);
      const routed = await routeThreadMessage(t, msg, text);
      const stored = db.prepare('SELECT * FROM main_messages WHERE id = ?').get(msg.id);
      return json(res, 201, { message: stored, routed });
    }

    // ---- tasks ----
    if (p === '/api/tasks' && req.method === 'GET') {
      const emp = u.searchParams.get('employee');
      const rows = emp
        ? db.prepare('SELECT * FROM tasks WHERE employee_id = ? ORDER BY created_at DESC LIMIT 200').all(emp)
        : db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT 200').all();
      return json(res, 200, { tasks: rows });
    }
    if (p === '/api/tasks' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.employee_id || !b.title) return json(res, 400, { error: 'employee_id and title are required' });
      const emp = getEmp(b.employee_id);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      if (emp.status !== 'active') return json(res, 409, { error: 'employee is not active' });
      if (b.idempotency_key) {
        const existing = db.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').get(String(b.idempotency_key).slice(0, 100));
        if (existing) return json(res, 200, { task: existing, deduplicated: true });
      }
      const id = nextTaskId();
      const text = `${b.title} ${b.brief || ''}`;
      const autoApproval = /\b(send|post|publish|buy|order|pay|payment|delete|remove|email|message|book|cancel|refund|share)\b/i.test(text);
      const needsApproval = b.requires_approval !== undefined ? !!b.requires_approval : autoApproval;
      const status = needsApproval ? 'needs_approval' : 'queued';
      db.prepare(`INSERT INTO tasks (id, employee_id, title, brief, priority, deadline, status, created_at, updated_at, parent_id, idempotency_key, requires_approval)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, b.employee_id, String(b.title).slice(0, 200), String(b.brief || '').slice(0, 8000), ['low', 'normal', 'high', 'urgent'].includes(b.priority) ? b.priority : 'normal', b.deadline || null, status, now(), now(), b.parent_id || null, b.idempotency_key ? String(b.idempotency_key).slice(0, 100) : null, needsApproval ? 1 : 0);
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      taskEvent(id, b.created_by || 'owner', 'created', `assigned to ${emp.name}${needsApproval ? ' · approval required before routing' : ''}`);
      if (needsApproval) {
        const aid = crypto.randomUUID();
        db.prepare('INSERT INTO approvals (id, employee_id, task_id, action_type, summary, status, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(aid, b.employee_id, id, 'task', `${id}: ${task.title} → ${emp.name}`, 'pending', now());
        taskEvent(id, 'engine', 'approval-requested', aid);
      }
      audit(b.created_by || 'owner', 'task.create', `${id} -> ${b.employee_id}`);
      return json(res, 201, { task });
    }
    const taskMatch = p.match(/^\/api\/tasks\/([A-Za-z0-9-]+)$/);
    if (taskMatch && req.method === 'GET') {
      const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskMatch[1]);
      if (!t) return json(res, 404, { error: 'no such task' });
      return json(res, 200, {
        task: t,
        events: db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC').all(t.id),
        executions: db.prepare('SELECT * FROM executions WHERE task_id = ? ORDER BY started_at DESC').all(t.id),
        attachments: db.prepare('SELECT id, name, bytes, created_at FROM attachments WHERE task_id = ?').all(t.id),
      });
    }
    if (taskMatch && req.method === 'PATCH') {
      const b = await readBody(req);
      const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskMatch[1]);
      if (!t) return json(res, 404, { error: 'no such task' });
      const allowed = ['evidence', 'priority', 'deadline', 'employee_id'];
      const sets = [], vals = [];
      for (const f of allowed) if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(String(b[f])); }
      if (sets.length) { sets.push('updated_at = ?'); vals.push(now(), taskMatch[1]); db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals); }
      if (b.status !== undefined) {
        const t2 = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskMatch[1]);
        setTaskStatus(t2, String(b.status), b.actor || 'owner', b.note || 'manual update');
      }
      audit(b.actor || 'owner', 'task.update', `${taskMatch[1]}: ${Object.keys(b).join(',')}`);
      return json(res, 200, { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskMatch[1]) });
    }
    const taskAction = p.match(/^\/api\/tasks\/([A-Za-z0-9-]+)\/(retry|cancel|result|attachments)$/);
    if (taskAction && req.method === 'POST') {
      const [, tid, action] = taskAction;
      const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(tid);
      if (!t) return json(res, 404, { error: 'no such task' });
      const b = await readBody(req);
      if (action === 'retry') {
        if (!['failed', 'rejected', 'blocked', 'cancelled'].includes(t.status)) return json(res, 409, { error: `cannot retry a task in status ${t.status}` });
        const running = db.prepare("SELECT * FROM executions WHERE task_id = ? AND status = 'running'").get(tid);
        if (running) return json(res, 409, { error: 'an execution is still running — reconciled: retry refused to avoid a duplicate' });
        db.prepare('UPDATE tasks SET retry_count = retry_count + 1, error = \'\', completed_at = NULL WHERE id = ?').run(tid);
        const t2 = db.prepare('SELECT * FROM tasks WHERE id = ?').get(tid);
        setTaskStatus(t2, 'queued', b.actor || 'owner', `retry ${t2.retry_count}`);
        return json(res, 200, { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(tid) });
      }
      if (action === 'cancel') {
        if (['done', 'failed', 'rejected', 'cancelled'].includes(t.status)) return json(res, 409, { error: `task already ${t.status}` });
        const ex = db.prepare("SELECT * FROM executions WHERE task_id = ? AND status = 'running' ORDER BY started_at DESC").get(tid);
        if (ex && runningProcs.has(ex.id)) { try { runningProcs.get(ex.id).kill('SIGTERM'); } catch { /* already gone */ } runningProcs.delete(ex.id); }
        if (ex) finishExecution(ex.id, 'cancelled', '', 'cancelled by request');
        if (ex && ex.adapter === 'hermes' && ex.external_ref.startsWith('kanban:') && !['kanban:?', 'kanban:pending'].includes(ex.external_ref)) {
          execFile('docker', hermesKanbanArgs(20, ['--board', 'agent-tasks', 'archive', ex.external_ref.slice(7)]), { timeout: 35000 }, () => {});
        }
        if (ex && ex.adapter !== 'openclaw' && ex.adapter !== 'hermes') {
          fs.writeFileSync(path.join(OUTBOX_DIR, `cancel-${tid}.json`), JSON.stringify({ kind: 'cancel', id: tid, ts: now() }, null, 2));
        }
        setTaskStatus(t, 'cancelled', b.actor || 'owner', b.note || 'cancelled');
        return json(res, 200, { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(tid) });
      }
      if (action === 'result') {
        if (!['done', 'failed', 'blocked'].includes(b.status)) return json(res, 400, { error: 'status must be done, failed or blocked' });
        const ex = db.prepare("SELECT * FROM executions WHERE task_id = ? AND status = 'running' ORDER BY started_at DESC").get(tid);
        if (ex) finishExecution(ex.id, b.status === 'done' ? 'completed' : b.status, b.evidence || '', b.status === 'failed' ? (b.evidence || '') : '');
        if (b.evidence) db.prepare('UPDATE tasks SET evidence = ? WHERE id = ?').run(String(b.evidence).slice(0, 8000), tid);
        setTaskStatus(t, b.status, b.actor || 'terry', 'result reported');
        return json(res, 200, { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(tid) });
      }
      if (action === 'attachments') {
        if (!b.name || !b.data_base64) return json(res, 400, { error: 'name and data_base64 required' });
        const buf = Buffer.from(String(b.data_base64), 'base64');
        if (buf.length > 2621440) return json(res, 413, { error: 'attachment too large (max 2.5 MB)' });
        const dir = path.join(empDir(t.employee_id), 'tasks', 'assigned', tid);
        fs.mkdirSync(dir, { recursive: true });
        const safe = path.basename(String(b.name)).slice(0, 100) || 'file';
        const fp = path.join(dir, safe);
        fs.writeFileSync(fp, buf);
        const aid = crypto.randomUUID();
        db.prepare('INSERT INTO attachments (id, task_id, name, path, bytes, created_at) VALUES (?,?,?,?,?,?)').run(aid, tid, safe, fp, buf.length, now());
        taskEvent(tid, b.actor || 'owner', 'attachment', safe);
        return json(res, 201, { attachment: { id: aid, name: safe, bytes: buf.length } });
      }
    }
    const approvalDecide = p.match(/^\/api\/approvals\/([a-z0-9-]+)\/decide$/);
    if (approvalDecide && req.method === 'POST') {
      const b = await readBody(req);
      const a = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalDecide[1]);
      if (!a) return json(res, 404, { error: 'no such approval' });
      if (a.status !== 'pending') return json(res, 409, { error: 'already decided' });
      if (!['approved', 'denied'].includes(b.decision)) return json(res, 400, { error: 'decision must be approved or denied' });
      db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?').run(b.decision, now(), a.id);
      audit('owner', 'approval.decide', `${a.id}: ${b.decision}`);
      if (a.task_id) {
        const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(a.task_id);
        if (t && t.status === 'needs_approval') {
          if (b.decision === 'approved') { db.prepare('UPDATE tasks SET approved = 1 WHERE id = ?').run(t.id); setTaskStatus(t, 'queued', 'owner', 'approved — released to the engine'); }
          else setTaskStatus(t, 'rejected', 'owner', 'approval denied');
        }
      }
      return json(res, 200, { approval: db.prepare('SELECT * FROM approvals WHERE id = ?').get(a.id) });
    }

    if (p === '/api/approvals' && req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM approvals ORDER BY (status = \'pending\') DESC, created_at DESC LIMIT 200').all();
      return json(res, 200, { approvals: rows });
    }
    // ---- "Needs you" inbox: everything waiting on Owner, aggregated from data the app already holds ----
    if (p === '/api/needsyou' && req.method === 'GET') {
      // (a) tasks held at needs_approval, with their pending approval rows (decide via /api/approvals/:id/decide)
      const appr = db.prepare(`SELECT a.id AS approval_id, a.summary, a.action_type, a.created_at AS since,
          t.id AS task_id, t.title AS task_title, t.employee_id, e.name AS employee_name
        FROM approvals a JOIN tasks t ON t.id = a.task_id LEFT JOIN employees e ON e.id = t.employee_id
        WHERE a.status = 'pending' AND t.status = 'needs_approval' ORDER BY a.created_at ASC`).all();
      // (b) tasks failed or blocked in the last 48 hours
      const since48 = new Date(Date.now() - 48 * 3600000).toISOString();
      const problemTasks = db.prepare(`SELECT t.id, t.title, t.status, t.error, t.updated_at, t.employee_id, e.name AS employee_name
        FROM tasks t LEFT JOIN employees e ON e.id = t.employee_id
        WHERE t.status IN ('failed', 'blocked') AND t.updated_at >= ? ORDER BY t.updated_at DESC LIMIT 50`).all(since48);
      // (c) chats with messages Terry has not yet distilled into memory
      const chats = db.prepare(`SELECT m.employee_id, COUNT(*) AS n, MAX(m.created_at) AS latest, e.name AS employee_name
        FROM messages m LEFT JOIN employees e ON e.id = m.employee_id
        WHERE m.distilled = 0 AND m.direction = 'owner' GROUP BY m.employee_id ORDER BY latest ASC`).all();
      // (d) relay files sitting in the app outbox for Terry's bridge, older than 15 minutes.
      // SW v26: each row carries a human label, a message preview and a
      // navigation target — never a raw outbox filename — and a task already
      // listed above (failed/blocked or awaiting approval) is not counted twice.
      const waiting = [];
      const listedTaskIds = new Set([...problemTasks.map((t) => t.id), ...appr.map((a) => a.task_id)]);
      try {
        const empNames = Object.fromEntries(db.prepare('SELECT id, name FROM employees').all().map((e) => [e.id, e.name]));
        const taskTitle = (tid) => { const r = tid ? db.prepare('SELECT title FROM tasks WHERE id = ?').get(tid) : null; return r ? r.title : ''; };
        const preview = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > 110 ? t.slice(0, 107) + '…' : t; };
        for (const f of fs.readdirSync(OUTBOX_DIR).filter((x) => x.endsWith('.json'))) {
          const fp = path.join(OUTBOX_DIR, f);
          const st = fs.statSync(fp);
          if (Date.now() - st.mtimeMs < 15 * 60000) continue;
          let meta;
          try { meta = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; /* unparseable — skip rather than show a filename */ }
          const kind = meta.kind || f.split('-')[0];
          const empId = meta.employee_id || null;
          const empName = empId ? (empNames[empId] || empId) : '';
          const item = { kind, id: meta.id || null, employee_id: empId, employee_name: empName,
            thread_id: meta.thread || null, task_id: meta.task_id || null, label: '', preview: '', since: st.mtime.toISOString() };
          if (kind === 'chat' && meta.thread) {
            item.label = `Chat in ${meta.thread_name || 'a group chat'}`;
            item.preview = preview(meta.body);
          } else if (kind === 'chat') {
            item.label = `Chat with ${empName || 'an employee'}`;
            item.preview = preview(meta.body);
          } else if (kind === 'message') {
            item.label = `Message for ${empName || 'an employee'}`;
            item.preview = preview(meta.body);
          } else if (kind === 'task') {
            if (meta.id && listedTaskIds.has(meta.id)) continue; // already listed above — never count the same thing twice
            item.label = meta.title || 'A task';
            item.task_id = meta.id || null;
            item.preview = preview(meta.brief);
          } else if (kind === 'cancel') {
            if (meta.id && listedTaskIds.has(meta.id)) continue;
            item.label = `Cancel request — ${taskTitle(meta.id) || 'a task'}`;
            item.task_id = meta.id || null;
          } else if (kind === 'sync-pull') {
            item.label = `Standing-file pull for ${empName || 'an employee'}`;
          } else if (kind === 'sync-push') {
            item.label = `Standing-file update for ${empName || 'an employee'}`;
            item.preview = preview(meta.filename);
          } else {
            item.label = meta.title || 'Something for Terry to pass on';
            item.preview = preview(meta.body || meta.brief);
          }
          waiting.push(item);
        }
        waiting.sort((a, b) => (a.since < b.since ? -1 : 1));
      } catch { /* outbox unreadable from here — report nothing rather than failing the whole inbox */ }
      // (e) agent file sync conflicts/drift (direct connections): both copies
      // moved, or the agent's copy moved — Owner resolves from here.
      const syncConflicts = db.prepare(`SELECT fs.employee_id, fs.filename, fs.state, fs.detail, fs.last_pulled_at, fs.last_pushed_at, fs.updated_at, e.name AS employee_name
        FROM file_sync fs LEFT JOIN employees e ON e.id = fs.employee_id
        WHERE fs.state IN ('conflict', 'drift_detected') ORDER BY fs.updated_at ASC`).all();
      const count = appr.length + problemTasks.length + chats.length + waiting.length + syncConflicts.length;
      return json(res, 200, { checked_at: now(), count, approvals: appr, problem_tasks: problemTasks, chats, waiting, sync_conflicts: syncConflicts });
    }
    // ---- connections (accounts layer) ----
    // Phone-slot link for Muse connections: ref is 'slot-1'..'slot-4' or null.
    // A slot may be held by only one Muse connection at a time; other types'
    // refs are system-owned (bridge/gateway/agent-tasks) and never set via the API.
    const slotRefFor = (b, excludeId) => {
      const ref = b.ref === null || b.ref === undefined ? '' : String(b.ref).trim();
      if (!ref) return { ref: null };
      if (!/^slot-[1-4]$/.test(ref)) return { status: 400, error: 'phone slot must be slot-1 to slot-4' };
      const holder = db.prepare('SELECT id, label FROM connections WHERE type = ? AND ref = ? AND id != ?').get('muse', ref, excludeId || '');
      if (holder) return { status: 409, error: `${ref.replace('slot-', 'Slot ')} is already linked to ${holder.label}` };
      return { ref };
    };
    if (p === '/api/connections' && req.method === 'GET') {
      const h = await health();
      const byId = Object.fromEntries(h.items.map((i) => [i.id, i]));
      const rows = db.prepare("SELECT * FROM connections ORDER BY (type = 'muse') DESC, created_at ASC, label ASC").all();
      const conns = rows.map((c) => {
        const emps = db.prepare('SELECT id, name, avatar, title FROM employees WHERE connection_id = ? ORDER BY name').all(c.id);
        let status;
        if (c.type === 'openclaw') {
          const g = byId['openclaw-gateway'];
          status = g && g.ok ? { state: 'ok', label: 'Connected · OpenClaw gateway', detail: `Gateway live — this bot runs as the gateway agent "${c.ref || '—'}" on its own connection and takes its tasks and chats directly.` }
            : { state: 'down', label: 'Unreachable', detail: g ? g.detail : 'gateway check unavailable' };
        } else if (c.type === 'hermes') {
          const g = byId['hermes'];
          status = g && g.ok ? { state: 'ok', label: 'Connected · Hermes board', detail: `Hermes container ${g.detail} — this bot's work runs on its own board (${c.ref || 'agent-tasks'}).` }
            : { state: 'down', label: 'Unreachable', detail: g ? g.detail : 'container check unavailable' };
        } else if (c.type === 'muse' && c.ref === 'bridge') {
          status = { state: 'bridge', label: 'Connected via Terry bridge', detail: 'Terry picks up chats and tasks from the bridge queue.' };
        } else if (c.type === 'muse') {
          status = { state: 'registered', label: 'Registered', detail: 'Session via the Android app (PoC) — not a live session yet.' };
        } else if (c.type === 'openbot') {
          status = { state: 'ok', label: 'OpenBot Cloud', detail: 'Its own connection on OpenBot Cloud — this bot lives there and takes work in its own channel.' };
        } else {
          status = { state: 'bridge', label: 'Via Terry bridge', detail: 'Terry passes work on and brings replies back.' };
        }
        return { ...c, employees: emps, employee_count: emps.length, status };
      });
      return json(res, 200, { connections: conns, checked_at: h.checked_at });
    }
    if (p === '/api/connections' && req.method === 'POST') {
      const b = await readBody(req);
      const type = String(b.type || '');
      if (!['muse', 'openclaw', 'hermes', 'openbot', 'pally'].includes(type)) return json(res, 400, { error: 'unknown connection type' });
      const label = String(b.label || '').trim();
      if (!label) return json(res, 400, { error: 'a label is required' });
      let ref = b.ref ? String(b.ref).slice(0, 100) : null;
      if (type === 'muse') {
        const s = slotRefFor(b, null);
        if (s.error) return json(res, s.status, { error: s.error });
        ref = s.ref;
      } else if (ref && /^slot-[1-4]$/.test(ref)) {
        return json(res, 400, { error: 'phone slots only apply to Muse accounts' });
      }
      let id = 'conn-' + (slugify(label) || 'account');
      const base = id; let n = 2;
      while (db.prepare('SELECT id FROM connections WHERE id = ?').get(id)) { id = `${base}-${n++}`; }
      db.prepare('INSERT INTO connections (id, type, label, ref, note, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, type, label, ref, b.note ? String(b.note).slice(0, 500) : null, now());
      audit('owner', 'connection.create', `${id} (${type})`);
      return json(res, 201, { connection: db.prepare('SELECT * FROM connections WHERE id = ?').get(id) });
    }
    const connMatch = p.match(/^\/api\/connections\/([a-z0-9-]+)$/);
    if (connMatch && req.method === 'PATCH') {
      const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(connMatch[1]);
      if (!c) return json(res, 404, { error: 'no such connection' });
      const b = await readBody(req);
      const sets = [], vals = [];
      if (b.label !== undefined && String(b.label).trim()) { sets.push('label = ?'); vals.push(String(b.label).trim().slice(0, 100)); }
      if (b.note !== undefined) { sets.push('note = ?'); vals.push(b.note === null ? null : String(b.note).slice(0, 500)); }
      if (b.ref !== undefined) {
        if (c.type !== 'muse') return json(res, 400, { error: 'phone slots only apply to Muse accounts' });
        const s = slotRefFor(b, c.id);
        if (s.error) return json(res, s.status, { error: s.error });
        sets.push('ref = ?'); vals.push(s.ref);
      }
      if (!sets.length) return json(res, 400, { error: 'nothing to update' });
      vals.push(connMatch[1]);
      db.prepare(`UPDATE connections SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
      audit('owner', 'connection.update', connMatch[1]);
      return json(res, 200, { connection: db.prepare('SELECT * FROM connections WHERE id = ?').get(connMatch[1]) });
    }
    if (connMatch && req.method === 'DELETE') {
      const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(connMatch[1]);
      if (!c) return json(res, 404, { error: 'no such connection' });
      const n = db.prepare('SELECT COUNT(*) AS n FROM employees WHERE connection_id = ?').get(connMatch[1]).n;
      if (n > 0) return json(res, 409, { error: `${n} employee${n > 1 ? 's are' : ' is'} still assigned to this connection — move them first` });
      db.prepare('DELETE FROM connections WHERE id = ?').run(connMatch[1]);
      audit('owner', 'connection.delete', connMatch[1]);
      return json(res, 200, { ok: true });
    }
    const empConnMatch = p.match(/^\/api\/employees\/([a-z0-9-]+)\/connection$/);
    if (empConnMatch && req.method === 'POST') {
      const emp = getEmp(empConnMatch[1]);
      if (!emp) return json(res, 404, { error: 'no such employee' });
      const b = await readBody(req);
      const cid = b.connection_id || null;
      if (cid && !db.prepare('SELECT id FROM connections WHERE id = ?').get(cid)) return json(res, 404, { error: 'no such connection' });
      db.prepare('UPDATE employees SET connection_id = ?, updated_at = ? WHERE id = ?').run(cid, now(), emp.id);
      employeeFiles(getEmp(emp.id));
      audit('owner', 'employee.connection', `${emp.id} -> ${cid || 'none'}`);
      return json(res, 200, { employee: employeeRow(getEmp(emp.id)) });
    }

    if (p === '/api/report' && req.method === 'GET') {
      const byStatus = db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all();
      const byEmployee = db.prepare('SELECT employee_id, COUNT(*) AS n, SUM(CASE WHEN status = \'done\' THEN 1 ELSE 0 END) AS done FROM tasks GROUP BY employee_id').all();
      const pendingApprovals = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
      const execStats = db.prepare("SELECT COUNT(*) AS runs, AVG(duration_ms) AS avg_ms, SUM(input_tokens) AS in_tokens, SUM(output_tokens) AS out_tokens, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM executions").get();
      const recentEvents = db.prepare('SELECT * FROM task_events ORDER BY id DESC LIMIT 30').all();
      return json(res, 200, { by_status: byStatus, by_employee: byEmployee, pending_approvals: pendingApprovals, executions: execStats, recent_events: recentEvents });
    }
    if (p === '/api/audit' && req.method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit') || 100)));
      return json(res, 200, { audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) });
    }
    if (p === '/api/integrations' && req.method === 'GET') {
      const h = await health();
      const byId = Object.fromEntries(h.items.map((i) => [i.id, i]));
      const integrations = [
        { id: 'openclaw', name: 'OpenClaw Gateway', kind: 'Execution', ok: byId['openclaw-gateway'] ? byId['openclaw-gateway'].ok : false, detail: 'Runs the main, watcher and checker agents. Tasks are sent as gateway turns.', note: byId['openclaw-gateway'] ? byId['openclaw-gateway'].detail : '' },
        { id: 'hermes', name: 'Hermes', kind: 'Execution', ok: byId['hermes'] ? byId['hermes'].ok : false, detail: 'Kanban worker on the agent-tasks board. Cards are created by the engine; turns are driven in the usual way.', note: byId['hermes'] ? byId['hermes'].detail : '' },
        { id: 'openbot', name: 'OpenBot Cloud specialists', kind: 'Execution', ok: !!(await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '4', 'https://my.open.bot'], 6000) || '').replace('000', ''), detail: 'Eight domain specialists on their own platform. No API exists — tasks route through Terry, who passes them on and records the outcome.', note: 'site reachability checked live' },
        { id: 'terry', name: 'Muse / Terry bridge', kind: 'Management', ok: byId['muse'] ? byId['muse'].ok : true, detail: 'Terry manages the workforce, takes tasks routed to Muse-side employees, and returns results through the bridge.', note: byId['muse'] ? byId['muse'].detail : '' },
        { id: 'pally', name: 'Pally', kind: 'Communications', ok: true, live: false, detail: 'Phone calls the owner asks for, and the WhatsApp fallback route. Arranged through Terry when asked — not live-checked from this app.', note: 'on request' },
        { id: 'command-app', name: 'Command App sign-in', kind: 'Authentication', ok: true, live: AUTH_MODE === 'sso', detail: 'This app shares the Command App sign-in. No separate password exists.', note: `auth mode: ${AUTH_MODE}` },
        { id: 'vps', name: 'Hetzner VPS', kind: 'Infrastructure', ok: byId['vps-disk'] ? byId['vps-disk'].ok : false, detail: 'The server everything runs on. Disk watched in System health.', note: byId['vps-disk'] ? byId['vps-disk'].detail : '' },
      ];
      return json(res, 200, { integrations, checked_at: h.checked_at });
    }
    if (p === '/api/backups' && req.method === 'GET') {
      const records = db.prepare('SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 100').all();
      let nightly = [];
      try {
        const root = process.env.BACKUPS_DIR || path.join(ROOT, 'backups');
        nightly = fs.readdirSync(root).filter((d) => d.startsWith('daily-')).sort().reverse().slice(0, 14)
          .map((d) => ({ name: d, at: fs.statSync(path.join(root, d)).mtime.toISOString() }));
      } catch { /* backups dir may not exist in dev */ }
      return json(res, 200, { records, nightly });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`workforce-manager listening on http://${HOST}:${PORT} (auth_mode=${AUTH_MODE})`);
});
