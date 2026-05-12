import fs from 'node:fs';
import { NodeSSH } from 'node-ssh';
import pLimit from './pLimit.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * SSH executor with per-device connection reuse and concurrency limiting.
 *
 * Why reuse connections?
 *   Opening a new SSH session per command costs ~200ms on a healthy link
 *   and much more on a flaky VPN. The poller runs ~10 commands per cycle
 *   per device, so reusing the handshake is a huge win.
 *
 * Why limit concurrency per device?
 *   sshd's MaxSessions default is 10. We stay well below that and serialize
 *   heavy commands (nethogs) behind lighter ones.
 */

// Cache: deviceId -> { ssh: NodeSSH, limit: pLimit, lastUsedAt }
const pool = new Map();

function keyPath() {
  const p = config.ssh.privateKeyPath;
  try {
    if (p && fs.existsSync(p)) return p;
  } catch {
    /* noop */
  }
  return null;
}

function decodePassword(enc) {
  if (!enc) return null;
  try {
    return Buffer.from(enc, 'base64').toString('utf8');
  } catch {
    return enc;
  }
}

async function connect(device) {
  const ssh = new NodeSSH();
  const opts = {
    host: device.vpn_ip,
    port: device.ssh_port || config.ssh.defaultPort,
    username: device.ssh_user || config.ssh.defaultUser,
    readyTimeout: config.ssh.connectTimeoutMs,
    keepaliveInterval: 15_000,
  };

  if (device.auth_method === 'password' && device.password_enc) {
    opts.password = decodePassword(device.password_enc);
  } else {
    const kp = keyPath();
    if (!kp) {
      throw new Error(
        `no ssh key available at ${config.ssh.privateKeyPath} and device auth_method=key`,
      );
    }
    opts.privateKeyPath = kp;
  }

  await ssh.connect(opts);
  return ssh;
}

async function getClient(device) {
  const cached = pool.get(device.id);
  const now = Date.now();
  if (cached && cached.ssh.isConnected()) {
    if (now - cached.lastUsedAt < config.ssh.reuseConnectionTtlMs) {
      cached.lastUsedAt = now;
      return cached;
    }
    try {
      cached.ssh.dispose();
    } catch {
      /* noop */
    }
    pool.delete(device.id);
  }

  const ssh = await connect(device);
  const limit = pLimit(config.ssh.maxConcurrentPerDevice);
  const entry = { ssh, limit, lastUsedAt: now };
  pool.set(device.id, entry);
  return entry;
}

/**
 * Run a single command on a device and return { stdout, stderr, code }.
 *
 * Options:
 *   • timeoutMs — abort after this many ms.
 *   • stdin     — string to pipe into the remote process's stdin. Useful for
 *                 feeding `sudo -S` a password without ever putting the
 *                 password on the command line. The password is sent over the
 *                 already-encrypted SSH channel and is NOT logged here.
 *
 * Throws on connection failure; returns non-zero code for command failures.
 */
export async function exec(device, command, { timeoutMs, stdin } = {}) {
  const entry = await getClient(device);
  const t = timeoutMs ?? config.ssh.commandTimeoutMs;
  return entry.limit(async () => {
    const start = Date.now();
    try {
      // node-ssh's execCommand supports `stdin` as a string. We do NOT log
      // its contents at any level — only the (already-truncated) command
      // string, which by convention contains `sudo -S` etc. but never the
      // secret itself.
      const execOpts = { stream: 'both' };
      if (typeof stdin === 'string' && stdin.length > 0) execOpts.stdin = stdin;

      const result = await Promise.race([
        entry.ssh.execCommand(command, execOpts),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`ssh command timeout after ${t}ms`)), t),
        ),
      ]);
      entry.lastUsedAt = Date.now();
      logger.debug(
        { deviceId: device.id, cmd: command.slice(0, 80), ms: Date.now() - start, code: result.code },
        'ssh exec',
      );
      return { stdout: result.stdout || '', stderr: result.stderr || '', code: result.code ?? 0 };
    } catch (err) {
      logger.warn({ deviceId: device.id, err: err.message }, 'ssh exec failed');
      // Dispose so the next call re-handshakes cleanly.
      try {
        entry.ssh.dispose();
      } catch {
        /* noop */
      }
      pool.delete(device.id);
      throw err;
    }
  });
}

/**
 * Run multiple commands in a single SSH session. Returns an object keyed by
 * the command label. Individual command failures do NOT abort the batch —
 * the caller gets per-command results and can decide what to do.
 */
export async function execBatch(device, commands) {
  const entries = Object.entries(commands);
  const results = {};
  // Use the per-device concurrency limit (set when we connect).
  await Promise.all(
    entries.map(async ([label, cmd]) => {
      try {
        results[label] = await exec(device, cmd);
      } catch (err) {
        results[label] = { stdout: '', stderr: err.message, code: -1, error: true };
      }
    }),
  );
  return results;
}

export function disposeAll() {
  for (const entry of pool.values()) {
    try {
      entry.ssh.dispose();
    } catch {
      /* noop */
    }
  }
  pool.clear();
}

export function disposeDevice(deviceId) {
  const entry = pool.get(deviceId);
  if (entry) {
    try {
      entry.ssh.dispose();
    } catch {
      /* noop */
    }
    pool.delete(deviceId);
  }
}
