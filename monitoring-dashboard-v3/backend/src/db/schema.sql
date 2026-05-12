-- Schema for the monitoring dashboard.
-- Kept minimal: registry + time-series for daily network usage and raw samples.
-- Use WAL mode for concurrent reads from the API while the poller writes.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Project registry. Devices reference a project by name (devices.project_name)
-- so existing rows keep working without a schema migration on the devices table.
-- The dashboard groups devices by project for the collapsed-by-default UI.
CREATE TABLE IF NOT EXISTS projects (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);

CREATE TABLE IF NOT EXISTS devices (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  project_name      TEXT NOT NULL,
  location          TEXT,
  vpn_ip            TEXT NOT NULL,
  ssh_user          TEXT NOT NULL DEFAULT 'root',
  ssh_port          INTEGER NOT NULL DEFAULT 22,
  -- Auth is either key-based (null password) or password (stored only in dev).
  -- Passwords are base64-wrapped here; for production, swap this for a secret store.
  auth_method       TEXT NOT NULL CHECK (auth_method IN ('key','password')) DEFAULT 'key',
  password_enc      TEXT,
  -- Per-device sudo password (base64). Used by services/sudoExecutor.js to
  -- prime sudo's credential cache for `sudo crontab -l`, `sudo docker ps`, etc.
  -- Optional: when null, the helper falls back to the shared `credentials`
  -- table (legacy global password) and finally to non-sudo execution.
  sudo_password_enc TEXT,
  digipos_codes     TEXT NOT NULL DEFAULT '[]',  -- JSON array of sim-card-checking codes
  interfaces        TEXT NOT NULL DEFAULT '["tun0","eth0"]',  -- JSON array of interface names to monitor
  anydesk_unit      TEXT NOT NULL DEFAULT 'anydesk',  -- systemd unit name
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_vpn_ip ON devices(vpn_ip);

-- Raw network samples. Each row is one interface at one point in time.
-- We store cumulative counter bytes so aggregation can compute deltas
-- over any window. The poller writes one batch per sample.
CREATE TABLE IF NOT EXISTS network_samples (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  iface       TEXT NOT NULL,
  rx_bytes    INTEGER NOT NULL,   -- cumulative (as reported by /proc/net/dev)
  tx_bytes    INTEGER NOT NULL,   -- cumulative
  sampled_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_netsamples_device_time
  ON network_samples(device_id, sampled_at);

-- Daily roll-up of interface traffic. Computed from network_samples at
-- midnight UTC (and lazily when the UI asks). Idempotent upsert.
CREATE TABLE IF NOT EXISTS network_daily (
  device_id   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  iface       TEXT NOT NULL,
  day         TEXT NOT NULL,  -- YYYY-MM-DD (local time)
  rx_bytes    INTEGER NOT NULL DEFAULT 0,
  tx_bytes    INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (device_id, iface, day)
);

CREATE INDEX IF NOT EXISTS idx_netdaily_device_day
  ON network_daily(device_id, day);

-- Digipos quota snapshots. We keep the most recent successful parse per code
-- and write a row per poll so users get a trend line of remaining quota.
CREATE TABLE IF NOT EXISTS digipos_samples (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  code          TEXT NOT NULL,
  msisdn        TEXT,
  quota_label   TEXT,       -- human label e.g. "Kuota Utama"
  quota_remain_bytes INTEGER,
  quota_total_bytes  INTEGER,
  expires_at    TEXT,
  raw           TEXT,       -- raw JSON payload (truncated)
  sampled_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_digipos_code_time
  ON digipos_samples(code, sampled_at);

-- Sudo / privileged credentials (DEV ONLY).
-- Single row per `name` (default 'sudo'). The password column is a base64
-- encoding of the plaintext password — not encryption, just obfuscation.
-- Treat the SQLite file with the same care you'd give an SSH private key:
-- restrict filesystem permissions and never commit it.
CREATE TABLE IF NOT EXISTS credentials (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE DEFAULT 'sudo',
  password    TEXT NOT NULL,        -- base64(plaintext)
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Audit log for operator-triggered actions (restart anydesk, etc.)
CREATE TABLE IF NOT EXISTS action_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  actor       TEXT,        -- reserved for future auth
  success     INTEGER NOT NULL,
  stdout      TEXT,
  stderr      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
