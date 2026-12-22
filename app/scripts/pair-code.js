'use strict';
// Mint a one-time pairing code for the Workforce Manager sign-in page.
// Run this on the server; the owner types the printed 6-digit code
// into the app's /login pairing form. Only the code's sha256 is stored.
// The plain code is printed ONCE here and never logged or saved anywhere.
//
//   node scripts/pair-code.js            (DATA_DIR env overrides the data dir)
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PAIR_CODE_TTL_MS = 10 * 60 * 1000; // must match the server's pairing lifetime

const db = new DatabaseSync(path.join(DATA_DIR, 'workforce.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  used_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_hash ON pairing_codes(code_hash);
`);

const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const t = Date.now();
const codeHash = crypto.createHash('sha256').update(code).digest('hex');
db.prepare('INSERT INTO pairing_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)')
  .run(codeHash, t, t + PAIR_CODE_TTL_MS);
console.log(code);
