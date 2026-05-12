import { exec, execBatch } from './sshExecutor.js';
import { parseProcNetDev, diffNetDev, parseNethogs } from '../utils/parsers.js';
import { cacheGet, cacheSet, netSampleKey } from '../utils/cache.js';
import db, { stmts } from '../db/database.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Network monitoring strategy
 * ---------------------------
 * Two complementary sources:
 *
 * 1. /proc/net/dev (always available) — cumulative RX/TX counters per interface.
 *    We snapshot them every poll tick and persist to `network_samples`. Two
 *    samples in the same day let us compute usage for that day (max − min).
 *    This is what powers the "Total Usage Kuota Harian" daily total + chart.
 *
 * 2. nethogs (needs CAP_NET_RAW / root) — per-process traffic over a short
 *    window. Used on-demand when the UI wants to break a spike down by
 *    process. It's expensive, so we don't run it every poll.
 *
 * The spec asks for both "tun0" and "eth0". We treat the `interfaces` column
 * on the device row as the canonical list — so the operator can monitor any
 * set of interfaces per device.
 */

export function parseInterfaces(device) {
  try {
    const arr = JSON.parse(device.interfaces || '[]');
    return Array.isArray(arr) && arr.length ? arr : ['tun0', 'eth0'];
  } catch {
    return ['tun0', 'eth0'];
  }
}

/**
 * Take a cumulative counter snapshot. Persists a row per interface and
 * computes an instantaneous sent/received delta against the previous sample
 * (cached in-memory) so the UI can render a live speed.
 */
export async function sampleNetwork(device) {
  const ifaces = parseInterfaces(device);
  const raw = await exec(device, 'cat /proc/net/dev');
  const snapshot = parseProcNetDev(raw.stdout);
  const now = new Date().toISOString();

  const per = {};
  // Compute delta vs previous in-memory sample (for live rate).
  const prev = cacheGet(netSampleKey(device.id));
  const deltas = prev ? diffNetDev(prev.snapshot, snapshot) : {};
  const deltaDtSec = prev ? Math.max(1, (Date.now() - prev.at) / 1000) : null;

  const rows = [];
  for (const iface of ifaces) {
    const s = snapshot[iface];
    if (!s) {
      per[iface] = { missing: true };
      continue;
    }
    rows.push({ iface, ...s });
    per[iface] = {
      rxBytesCumulative: s.rxBytes,
      txBytesCumulative: s.txBytes,
      // Instantaneous rate (null on first sample)
      rxBps: deltas[iface] && deltaDtSec ? Math.round(deltas[iface].rxBytes / deltaDtSec) : null,
      txBps: deltas[iface] && deltaDtSec ? Math.round(deltas[iface].txBytes / deltaDtSec) : null,
    };
  }

  // Persist in a single transaction
  db_persist(device.id, rows);

  cacheSet(netSampleKey(device.id), { snapshot, at: Date.now() }, 300);
  return { sampledAt: now, interfaces: per };
}

const persistTx = db.transaction((deviceId, rows) => {
  for (const r of rows) stmts.insertNetSample.run(deviceId, r.iface, r.rxBytes, r.txBytes);
});

function db_persist(deviceId, rows) {
  if (!rows.length) return;
  try {
    persistTx(deviceId, rows);
  } catch (err) {
    logger.warn({ err: err.message, deviceId }, 'net sample persist failed');
  }
}

/**
 * On-demand nethogs sample. Runs nethogs in trace mode for N seconds and
 * parses the last output block. Requires `sudo nethogs -t -c <n>` to be
 * configured in sudoers for the SSH user.
 */
export async function nethogsSample(device, { seconds } = {}) {
  const sec = Math.max(1, Math.min(30, seconds || config.poll.nethogsSampleSec));
  // -t: trace mode (plain text), -c: number of refreshes, -d: delay per refresh = 1s
  const cmd = `sudo -n nethogs -t -c ${sec} -d 1 2>/dev/null || nethogs -t -c ${sec} -d 1 2>/dev/null`;
  const res = await exec(device, cmd, { timeoutMs: (sec + 5) * 1000 });
  return parseNethogs(res.stdout);
}

// parseNethogs lives in utils/parsers.js (pure, unit-tested).
