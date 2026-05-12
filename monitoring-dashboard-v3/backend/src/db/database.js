import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure parent directory exists (important when using /data in a container).
fs.mkdirSync(path.dirname(config.db.path), { recursive: true });

export const db = new Database(config.db.path);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export function runMigrations() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const ddl = fs.readFileSync(schemaPath, 'utf8');
  db.exec(ddl);
  // In-place column adds for tables that pre-existed before a column was
  // introduced. SQLite doesn't support `ADD COLUMN IF NOT EXISTS`, so we
  // detect-then-add. Idempotent: no-op if the column is already there.
  ensureColumn('devices', 'sudo_password_enc', 'TEXT');
  // Backfill projects table from any existing device.project_name values that
  // were created before the projects feature existed. Idempotent thanks to
  // INSERT OR IGNORE on the unique name column.
  backfillProjectsFromDevices();
  logger.info({ path: config.db.path }, 'sqlite schema ensured');
}

/**
 * For each unique non-empty project_name in the devices table, ensure a row
 * exists in the projects table. This lets existing installs upgrade without
 * losing any device → project association (since devices reference projects
 * by name, not by id).
 */
function backfillProjectsFromDevices() {
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT project_name FROM devices
          WHERE project_name IS NOT NULL AND TRIM(project_name) <> ''`,
      )
      .all();
    const insert = db.prepare(
      'INSERT OR IGNORE INTO projects (name) VALUES (?)',
    );
    const tx = db.transaction((items) => {
      for (const r of items) insert.run(r.project_name);
    });
    tx(rows);
    if (rows.length) logger.info({ n: rows.length }, 'projects backfilled');
  } catch (err) {
    logger.warn({ err: err.message }, 'projects backfill failed (continuing)');
  }
}

function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  logger.info({ table, column, type }, 'added missing column');
}

// Run migrations at module load so `db.prepare(...)` calls below succeed.
// The schema uses CREATE TABLE IF NOT EXISTS, so it's idempotent.
runMigrations();

// Prepared statements — compiled once, reused everywhere. Much faster than
// re-parsing SQL on every call, and the API is safer than string interpolation.
export const stmts = {
  // projects — registry of project groups. Devices reference projects by
  // name (devices.project_name), so renaming a project requires a cascading
  // UPDATE on devices (handled in the route).
  insertProject: db.prepare(
    'INSERT INTO projects (name, description) VALUES (@name, @description)',
  ),
  getProject: db.prepare('SELECT * FROM projects WHERE id = ?'),
  getProjectByName: db.prepare('SELECT * FROM projects WHERE name = ?'),
  listProjects: db.prepare('SELECT * FROM projects ORDER BY name COLLATE NOCASE ASC'),
  updateProject: db.prepare(
    `UPDATE projects
        SET name = @name,
            description = @description,
            updated_at = datetime('now')
      WHERE id = @id`,
  ),
  deleteProject: db.prepare('DELETE FROM projects WHERE id = ?'),
  // Used by the cascading rename: also bump devices.project_name when the
  // project itself is renamed.
  renameDevicesProject: db.prepare(
    "UPDATE devices SET project_name = ?, updated_at = datetime('now') WHERE project_name = ?",
  ),
  countDevicesInProject: db.prepare(
    'SELECT COUNT(*) AS n FROM devices WHERE project_name = ?',
  ),
  // Per-project aggregate stats used by the GUI's grouped landing page.
  // location count = distinct non-null/non-empty locations.
  projectStats: db.prepare(
    `SELECT p.id              AS id,
            p.name            AS name,
            p.description     AS description,
            p.created_at      AS created_at,
            p.updated_at      AS updated_at,
            COUNT(d.id)       AS device_count,
            COUNT(DISTINCT CASE
                            WHEN d.location IS NULL OR TRIM(d.location) = '' THEN NULL
                            ELSE d.location
                          END) AS location_count
       FROM projects p
       LEFT JOIN devices d ON d.project_name = p.name
      GROUP BY p.id
      ORDER BY p.name COLLATE NOCASE ASC`,
  ),

  // devices
  insertDevice: db.prepare(`
    INSERT INTO devices (project_name, location, vpn_ip, ssh_user, ssh_port,
                         auth_method, password_enc, sudo_password_enc,
                         digipos_codes, interfaces, anydesk_unit)
    VALUES (@project_name, @location, @vpn_ip, @ssh_user, @ssh_port,
            @auth_method, @password_enc, @sudo_password_enc,
            @digipos_codes, @interfaces, @anydesk_unit)
  `),
  getDevice: db.prepare('SELECT * FROM devices WHERE id = ?'),
  getDeviceByIp: db.prepare('SELECT * FROM devices WHERE vpn_ip = ?'),
  listDevices: db.prepare('SELECT * FROM devices ORDER BY created_at DESC'),
  updateDevice: db.prepare(`
    UPDATE devices
       SET project_name = @project_name,
           location = @location,
           vpn_ip = @vpn_ip,
           ssh_user = @ssh_user,
           ssh_port = @ssh_port,
           auth_method = @auth_method,
           password_enc = @password_enc,
           sudo_password_enc = @sudo_password_enc,
           digipos_codes = @digipos_codes,
           interfaces = @interfaces,
           anydesk_unit = @anydesk_unit,
           updated_at = datetime('now')
     WHERE id = @id
  `),
  deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),

  // network samples
  insertNetSample: db.prepare(`
    INSERT INTO network_samples (device_id, iface, rx_bytes, tx_bytes)
    VALUES (?, ?, ?, ?)
  `),
  latestNetSamples: db.prepare(`
    SELECT iface, rx_bytes, tx_bytes, sampled_at
      FROM network_samples
     WHERE device_id = ?
       AND sampled_at >= datetime('now', '-10 minutes')
     ORDER BY sampled_at DESC
  `),
  netSamplesInDay: db.prepare(`
    SELECT iface,
           MIN(rx_bytes) AS rx_min,
           MAX(rx_bytes) AS rx_max,
           MIN(tx_bytes) AS tx_min,
           MAX(tx_bytes) AS tx_max
      FROM network_samples
     WHERE device_id = ?
       AND date(sampled_at, 'localtime') = ?
     GROUP BY iface
  `),
  // For a usage chart: one row per hour per interface
  netSamplesHourly: db.prepare(`
    SELECT iface,
           strftime('%Y-%m-%d %H:00:00', sampled_at, 'localtime') AS hour,
           MAX(rx_bytes) - MIN(rx_bytes) AS rx_delta,
           MAX(tx_bytes) - MIN(tx_bytes) AS tx_delta
      FROM network_samples
     WHERE device_id = ?
       AND sampled_at >= datetime('now', '-24 hours')
     GROUP BY iface, hour
     ORDER BY hour ASC
  `),
  pruneNetSamples: db.prepare(`
    DELETE FROM network_samples WHERE sampled_at < datetime('now', '-7 days')
  `),

  // daily roll-up
  upsertNetDaily: db.prepare(`
    INSERT INTO network_daily (device_id, iface, day, rx_bytes, tx_bytes, updated_at)
    VALUES (@device_id, @iface, @day, @rx_bytes, @tx_bytes, datetime('now'))
    ON CONFLICT(device_id, iface, day) DO UPDATE SET
      rx_bytes = excluded.rx_bytes,
      tx_bytes = excluded.tx_bytes,
      updated_at = datetime('now')
  `),
  netDailyRange: db.prepare(`
    SELECT day, iface, rx_bytes, tx_bytes
      FROM network_daily
     WHERE device_id = ?
       AND day >= ?
     ORDER BY day ASC, iface ASC
  `),

  // digipos
  insertDigipos: db.prepare(`
    INSERT INTO digipos_samples (device_id, code, msisdn, quota_label,
                                 quota_remain_bytes, quota_total_bytes, expires_at, raw)
    VALUES (@device_id, @code, @msisdn, @quota_label,
            @quota_remain_bytes, @quota_total_bytes, @expires_at, @raw)
  `),
  latestDigipos: db.prepare(`
    SELECT * FROM digipos_samples
     WHERE code = ?
     ORDER BY sampled_at DESC
     LIMIT 1
  `),
  digiposHistory: db.prepare(`
    SELECT quota_remain_bytes, sampled_at
      FROM digipos_samples
     WHERE code = ?
       AND sampled_at >= datetime('now', '-7 days')
     ORDER BY sampled_at ASC
  `),

  // audit log
  insertAction: db.prepare(`
    INSERT INTO action_log (device_id, action, actor, success, stdout, stderr)
    VALUES (@device_id, @action, @actor, @success, @stdout, @stderr)
  `),
  listActions: db.prepare(`
    SELECT * FROM action_log
     WHERE device_id = ?
     ORDER BY created_at DESC
     LIMIT 50
  `),
};

export default db;
