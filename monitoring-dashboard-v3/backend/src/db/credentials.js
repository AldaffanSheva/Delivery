/**
 * Sudo credential store (DEV ONLY).
 *
 * The plaintext password is base64-encoded and stored in SQLite. This is NOT
 * encryption — it's just enough obfuscation to keep the password from showing
 * up in casual `cat`s of the DB file. For production, replace with a real
 * secret store (HashiCorp Vault, AWS Secrets Manager, sops, etc.).
 *
 * Importantly:
 *   • This module never logs the password.
 *   • Callers should hold the decoded value for as short a time as possible.
 *   • Callers must never put the decoded value on a command line, in a log
 *     line, in an HTTP response, or in an error message.
 */

import { db } from './database.js';

const selectStmt = db.prepare('SELECT password FROM credentials WHERE name = ? LIMIT 1');
const upsertStmt = db.prepare(`
  INSERT INTO credentials (name, password, updated_at)
  VALUES (?, ?, datetime('now'))
  ON CONFLICT(name) DO UPDATE SET
    password   = excluded.password,
    updated_at = datetime('now')
`);
const deleteStmt = db.prepare('DELETE FROM credentials WHERE name = ?');

/**
 * Returns the decoded plaintext sudo password, or null if not configured.
 * Caller is responsible for using it briefly and not logging it.
 */
export function getSudoPassword(name = 'sudo') {
  const row = selectStmt.get(name);
  if (!row || !row.password) return null;
  try {
    return Buffer.from(String(row.password), 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Stores a plaintext sudo password as base64 in SQLite.
 * Returns true on success.
 */
export function setSudoPassword(plaintext, name = 'sudo') {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('plaintext password is required');
  }
  const b64 = Buffer.from(plaintext, 'utf8').toString('base64');
  upsertStmt.run(name, b64);
  return true;
}

/** Returns true if a credential with the given name exists. */
export function hasSudoPassword(name = 'sudo') {
  return !!selectStmt.get(name);
}

/** Removes a stored credential. */
export function clearSudoPassword(name = 'sudo') {
  deleteStmt.run(name);
}

/**
 * Resolve the sudo password for a specific device with the following priority:
 *   1. The device row's `sudo_password_enc` (set via the GUI form).
 *   2. The shared `credentials` table (legacy CLI-seeded global password).
 *   3. null (no sudo configured — caller must fall back to non-sudo behavior).
 *
 * Caller passes the device row from `stmts.getDevice`. Returns the decoded
 * plaintext or null. Never logs the value. Caller must use it briefly and
 * never put it on a command line.
 */
export function getSudoPasswordForDevice(deviceRow) {
  if (deviceRow && deviceRow.sudo_password_enc) {
    try {
      return Buffer.from(String(deviceRow.sudo_password_enc), 'base64').toString('utf8');
    } catch {
      /* fall through to global */
    }
  }
  return getSudoPassword();
}
