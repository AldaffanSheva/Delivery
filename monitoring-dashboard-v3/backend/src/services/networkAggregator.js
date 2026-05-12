import db, { stmts } from '../db/database.js';
import { logger } from '../utils/logger.js';

/**
 * Network usage aggregation.
 *
 * Strategy
 * --------
 * We store raw counter snapshots (cumulative RX/TX from /proc/net/dev) every
 * poll. For a given day the usage is simply:
 *     usageBytes(iface, day) = max(counter) - min(counter)   within that day
 *
 * Pitfalls we handle:
 *   - Counter resets (reboot, interface down): a reset shows max < min across
 *     the day if we only took one sample afterwards. We guard by summing the
 *     positive deltas between consecutive samples instead of a naive max−min
 *     when a reset is detected.
 *   - Day boundaries: we use local-time midnight so operator dashboards match
 *     "kuota harian" in the operator's mental model.
 *
 * Roll-up cadence
 * ---------------
 * `rollupToday()` runs at each poll tick (cheap). `rollupPastDays(N)` can be
 * scheduled at startup to backfill after a crash. A nightly cron (local
 * midnight) calls `rollupToday()` one more time, then yesterday, to seal it.
 */

/** Return YYYY-MM-DD for today in the SQLite 'localtime' timezone. */
export function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Walk samples chronologically and sum positive deltas. This is resilient
 * to counter resets (each reset contributes 0, not a negative number).
 */
function sumPositiveDeltas(samples) {
  if (!samples || samples.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const delta = samples[i] - samples[i - 1];
    if (delta > 0) total += delta;
  }
  return total;
}

const dayStatement = db.prepare(`
  SELECT iface, rx_bytes, tx_bytes
    FROM network_samples
   WHERE device_id = ?
     AND date(sampled_at, 'localtime') = ?
   ORDER BY sampled_at ASC
`);

export function computeDay(deviceId, day) {
  const rows = dayStatement.all(deviceId, day);
  const byIface = new Map();
  for (const r of rows) {
    if (!byIface.has(r.iface)) byIface.set(r.iface, { rx: [], tx: [] });
    const b = byIface.get(r.iface);
    b.rx.push(r.rx_bytes);
    b.tx.push(r.tx_bytes);
  }
  const out = [];
  for (const [iface, { rx, tx }] of byIface) {
    out.push({
      iface,
      rxBytes: sumPositiveDeltas(rx),
      txBytes: sumPositiveDeltas(tx),
    });
  }
  return out;
}

const upsertTx = db.transaction((deviceId, day, ifaceRows) => {
  for (const row of ifaceRows) {
    stmts.upsertNetDaily.run({
      device_id: deviceId,
      iface: row.iface,
      day,
      rx_bytes: row.rxBytes,
      tx_bytes: row.txBytes,
    });
  }
});

export function rollupDay(deviceId, day) {
  const rows = computeDay(deviceId, day);
  upsertTx(deviceId, day, rows);
  return rows;
}

export function rollupToday(deviceId) {
  return rollupDay(deviceId, today());
}

/**
 * Seal-and-prune: materialize yesterday + today and prune very old raw samples.
 * Called at startup and once per hour to keep the raw table small.
 */
export function maintenance(deviceIds) {
  const t = today();
  const y = new Date(Date.now() - 86_400_000);
  const yday = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
  for (const id of deviceIds) {
    try {
      rollupDay(id, yday);
      rollupDay(id, t);
    } catch (err) {
      logger.warn({ err: err.message, id }, 'rollup failed');
    }
  }
  try {
    stmts.pruneNetSamples.run();
  } catch (err) {
    logger.warn({ err: err.message }, 'prune failed');
  }
}

/**
 * Return an object suitable for the dashboard:
 *   - today's total across all interfaces
 *   - per-interface breakdown
 *   - hourly points for the last 24h (for a trend chart)
 *   - daily totals for the last N days (for a trend chart)
 */
export function getDeviceUsage(deviceId, { days = 7 } = {}) {
  // Make sure today's rollup reflects the most recent samples.
  const todayRows = rollupToday(deviceId);
  const todayTotal = todayRows.reduce(
    (acc, r) => ({ rxBytes: acc.rxBytes + r.rxBytes, txBytes: acc.txBytes + r.txBytes }),
    { rxBytes: 0, txBytes: 0 },
  );

  const since = new Date(Date.now() - days * 86_400_000);
  const sinceStr = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, '0')}-${String(since.getDate()).padStart(2, '0')}`;

  const daily = stmts.netDailyRange.all(deviceId, sinceStr);
  const hourly = stmts.netSamplesHourly.all(deviceId);

  return {
    today: {
      day: today(),
      perInterface: todayRows,
      total: {
        ...todayTotal,
        combinedBytes: todayTotal.rxBytes + todayTotal.txBytes,
      },
    },
    daily, // [{ day, iface, rx_bytes, tx_bytes }, ...]
    hourly, // [{ hour, iface, rx_delta, tx_delta }, ...]
  };
}
