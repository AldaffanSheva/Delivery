import cron from 'node-cron';
import { stmts } from '../db/database.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { cacheGet, cacheSet, metricsKey } from '../utils/cache.js';
import { getUtilization, getAnydeskStatus } from './utilizationMonitor.js';
import { getProcesses } from './processMonitor.js';
import { sampleNetwork } from './networkMonitor.js';
// (sampleNetwork moved out of the metrics tick into the fast 30s loop —
//  see networkOneDevice below.)
import { maintenance, rollupToday } from './networkAggregator.js';
import { getDigiposMany } from './digiposService.js';
import { checkReachability } from './reachabilityMonitor.js';

/**
 * The poller keeps per-device metrics fresh in-memory + in SQLite.
 *
 * Three loops, decoupled so the heavy SSH metrics pass doesn't delay the
 * online/offline + network signal that the operator watches in real time:
 *
 *   • FAST loop (setInterval, every 30s by default):
 *       — reach (TCP probe to vpnIp:sshPort) → online/latencyMs/reachAt
 *       — network (cat /proc/net/dev)        → RX/TX bytes + Bps deltas
 *     Both are cheap, run in parallel per device, and feed the always-visible
 *     parts of the dashboard (status badge + Network panel).
 *
 *   • METRICS loop (cron, default `0,30 * * * *` — :00 and :30):
 *       — utilization (CPU/RAM/storage/GPU)
 *       — processes (PM2 + Docker)
 *       — anydesk status
 *
 *   • DIGIPOS loop (cron, default `0,30 * * * *`): external HTTP quota.
 *
 * Each device runs in parallel; per-device failures never stop the global
 * cadence. We log and move on so one unreachable VPN doesn't starve the
 * others.
 *
 * Snapshot shape under `metrics:<deviceId>` after one cycle of each loop:
 *   {
 *     deviceId, ok, updatedAt,                      // metrics tick
 *     utilization, processes, anydesk,              // metrics tick
 *     online, latencyMs, reachMethod, reachAt,      // fast loop (reach part)
 *     reachError,                                   //   "
 *     network, networkAt,                           // fast loop (network part)
 *   }
 *
 * All ticks merge into the same key so the GUI gets a single coherent view.
 */

let started = false;
let fastTimer = null;
let metricsCron = null;
let digiposCron = null;
let maintCron = null;

async function pollOneDevice(device) {
  const t0 = Date.now();
  try {
    // Network is intentionally NOT here — it lives in the 30s fast loop now
    // (sampleNetwork is cheap enough to run that often, and the operator
    // wants near-real-time visibility on the Network panel).
    const [util, procs, any] = await Promise.allSettled([
      getUtilization(device),
      getProcesses(device),
      getAnydeskStatus(device),
    ]);

    // Best-effort daily rollup as we have new samples
    try {
      rollupToday(device.id);
    } catch (err) {
      logger.warn({ err: err.message, id: device.id }, 'rollupToday failed');
    }

    // Preserve fields owned by the fast loop (online/latency/network/...)
    // so the metrics tick doesn't clobber them. The fast loop owns those
    // keys; metrics tick owns utilization/processes/anydesk.
    const existing = cacheGet(metricsKey(device.id)) || {};
    const snapshot = {
      ...existing,
      deviceId: device.id,
      ok: true,
      updatedAt: new Date().toISOString(),
      utilization: util.status === 'fulfilled' ? util.value : { error: errMsg(util) },
      processes: procs.status === 'fulfilled' ? procs.value : { error: errMsg(procs) },
      anydesk: any.status === 'fulfilled' ? any.value : { error: errMsg(any) },
    };

    cacheSet(metricsKey(device.id), snapshot, config.cache.metricsTtlSec);
    logger.debug({ id: device.id, ms: Date.now() - t0 }, 'metrics poll ok');
    return snapshot;
  } catch (err) {
    logger.warn({ id: device.id, err: err.message }, 'metrics poll failed');
    const existing = cacheGet(metricsKey(device.id)) || {};
    const snapshot = {
      ...existing,
      deviceId: device.id,
      ok: false,
      updatedAt: new Date().toISOString(),
      error: err.message,
    };
    cacheSet(metricsKey(device.id), snapshot, config.cache.metricsTtlSec);
    return snapshot;
  }
}

function errMsg(r) {
  return r.reason ? r.reason.message || String(r.reason) : 'unknown';
}

async function pollDigiposForDevice(device) {
  let codes;
  try {
    codes = JSON.parse(device.digipos_codes || '[]');
  } catch {
    codes = [];
  }
  if (!codes.length) return {};
  try {
    return await getDigiposMany(codes, { deviceId: device.id });
  } catch (err) {
    logger.warn({ err: err.message, id: device.id }, 'digipos poll failed');
    return { error: err.message };
  }
}

/**
 * Reach a single device — TCP probe to <vpnIp>:<sshPort>. Merges result into
 * the existing cached snapshot so the GUI keeps its metrics fields intact
 * (those are owned by the metrics tick).
 */
async function reachOneDevice(device) {
  const reach = await checkReachability(device);
  const existing = cacheGet(metricsKey(device.id)) || { deviceId: device.id };
  const snapshot = {
    ...existing,
    deviceId: device.id,
    online: reach.online,
    latencyMs: reach.latencyMs,
    reachMethod: reach.method,
    reachPort: reach.port,
    reachError: reach.error,
    reachAt: reach.checkedAt,
  };
  cacheSet(metricsKey(device.id), snapshot, config.cache.metricsTtlSec);
  return reach;
}

/**
 * Sample one device's network counters and merge into the snapshot. Skips
 * cleanly when the device is offline (no point hammering SSH on a dead VPN).
 * Persists the sample into network_samples for daily rollups.
 */
async function networkOneDevice(device) {
  try {
    const net = await sampleNetwork(device);
    const existing = cacheGet(metricsKey(device.id)) || { deviceId: device.id };
    const snapshot = {
      ...existing,
      deviceId: device.id,
      network: net,
      networkAt: new Date().toISOString(),
    };
    cacheSet(metricsKey(device.id), snapshot, config.cache.metricsTtlSec);
    return net;
  } catch (err) {
    logger.debug({ id: device.id, err: err.message }, 'network sample failed');
    // Don't overwrite previous network with an error — the GUI keeps the
    // last good value until the next successful sample.
    const existing = cacheGet(metricsKey(device.id)) || { deviceId: device.id };
    cacheSet(metricsKey(device.id), {
      ...existing,
      deviceId: device.id,
      networkError: err.message,
      networkAt: new Date().toISOString(),
    }, config.cache.metricsTtlSec);
    return { error: err.message };
  }
}

/**
 * Heavy metrics tick (every 30 min on the boundary).
 * Renamed conceptually from "fast" → "metrics" but the function name stays
 * `tickMetrics` for the export / Refresh All endpoint.
 */
async function tickMetrics() {
  const devices = stmts.listDevices.all();
  if (!devices.length) return;
  await Promise.all(devices.map((d) => pollOneDevice(d)));
}

async function tickDigipos() {
  const devices = stmts.listDevices.all();
  if (!devices.length) return;
  await Promise.all(devices.map((d) => pollDigiposForDevice(d)));
}

/**
 * Fast 30-second tick: reach + network for every device, in parallel.
 * Both run per-device in parallel too (Promise.allSettled), so a slow ssh
 * connection on one device can't delay reach updates on the others.
 */
async function tickFast() {
  const devices = stmts.listDevices.all();
  if (!devices.length) return;
  await Promise.all(devices.map(async (d) => {
    const [, ] = await Promise.allSettled([
      reachOneDevice(d).catch((err) => {
        logger.warn({ id: d.id, err: err.message }, 'reach failed');
      }),
      networkOneDevice(d).catch((err) => {
        logger.debug({ id: d.id, err: err.message }, 'network sample failed');
      }),
    ]);
  }));
}

// Legacy name kept for callers — alias of the new combined fast tick.
const tickReach = tickFast;

/**
 * Run every loop at once — the "Refresh All" trigger button hits this.
 * Fast (reach+network) finishes first, so the online badge + Network panel
 * update almost immediately while the heavier metrics + digipos ticks run on.
 */
async function tickAll() {
  const t0 = Date.now();
  const devices = stmts.listDevices.all();
  const [fast, metrics, digipos] = await Promise.allSettled([
    tickFast(),
    tickMetrics(),
    tickDigipos(),
  ]);
  return {
    devices: devices.length,
    durationMs: Date.now() - t0,
    fast: fast.status,
    // Legacy field name preserved for the GUI's existing toast template.
    reach: fast.status,
    metrics: metrics.status,
    digipos: digipos.status,
    ranAt: new Date().toISOString(),
  };
}

export function startPoller() {
  if (started) return;
  started = true;

  // Kick immediately so the UI has data on first load — without this, the
  // dashboard would be empty until the next scheduled fire. Fast first
  // (reach + network) so the status badge updates within seconds.
  tickFast().catch((err) => logger.warn({ err: err.message }, 'initial fast tick failed'));
  tickMetrics().catch((err) => logger.warn({ err: err.message }, 'initial metrics tick failed'));
  tickDigipos().catch((err) => logger.warn({ err: err.message }, 'initial digipos tick failed'));

  // Fast loop (reach + network): every 30s by default. setInterval rather
  // than cron because sub-minute alignment isn't meaningful — what matters
  // is that the operator sees fresh online/offline + bandwidth quickly.
  fastTimer = setInterval(() => {
    tickFast().catch((err) => logger.warn({ err: err.message }, 'fast tick failed'));
  }, config.poll.fastIntervalMs);

  // Metrics: clock-aligned at :00 and :30 (default `0,30 * * * *`).
  // Operators see "Last poll: 11:00" / "Last poll: 11:30" predictably.
  metricsCron = cron.schedule(config.poll.metricsCron, () => {
    tickMetrics().catch((err) => logger.warn({ err: err.message }, 'metrics tick failed'));
  });

  // Digipos: same boundary cadence as metrics so the whole snapshot lines up.
  digiposCron = cron.schedule(config.poll.digiposCron, () => {
    tickDigipos().catch((err) => logger.warn({ err: err.message }, 'digipos tick failed'));
  });

  // Hourly maintenance: seal yesterday, prune old raw samples.
  maintCron = cron.schedule('5 * * * *', () => {
    try {
      const ids = stmts.listDevices.all().map((d) => d.id);
      maintenance(ids);
      logger.info({ n: ids.length }, 'hourly maintenance ok');
    } catch (err) {
      logger.warn({ err: err.message }, 'hourly maintenance failed');
    }
  });

  logger.info(
    {
      fastMs: config.poll.fastIntervalMs,
      metrics: config.poll.metricsCron,
      digipos: config.poll.digiposCron,
    },
    'poller started',
  );
}

export function stopPoller() {
  if (fastTimer) clearInterval(fastTimer);
  if (metricsCron) metricsCron.stop();
  if (digiposCron) digiposCron.stop();
  if (maintCron) maintCron.stop();
  started = false;
}

// Exposed for tests / on-demand refresh + the global "Refresh All" trigger.
// `tickFast`/`tickReach` are the same function (reach + network); both names
// are exported for backward-compat with existing imports.
// `pollDigiposForDevice` is the per-device variant used by /api/monitor/:id/refresh
// and the per-device digipos refresh route.
export {
  pollOneDevice,
  pollDigiposForDevice,
  reachOneDevice,
  networkOneDevice,
  tickFast,
  tickReach,
  tickMetrics,
  tickDigipos,
  tickAll,
};
