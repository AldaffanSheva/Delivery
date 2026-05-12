/**
 * Central runtime config. Reads from env with sane defaults so the service
 * boots even without a full .env (useful in local dev / docker-compose).
 */
import 'dotenv/config';

const toInt = (v, fallback) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: toInt(process.env.PORT, 4000),
  logLevel: process.env.LOG_LEVEL || 'info',
  corsOrigin: process.env.CORS_ORIGIN || '*',

  db: {
    path: process.env.DB_PATH || '/data/monitoring.db',
  },

  ssh: {
    // Key auth is strongly preferred. Password auth is allowed for dev only.
    defaultUser: process.env.SSH_DEFAULT_USER || 'root',
    defaultPort: toInt(process.env.SSH_DEFAULT_PORT, 22),
    privateKeyPath: process.env.SSH_PRIVATE_KEY_PATH || '/keys/id_rsa',
    connectTimeoutMs: toInt(process.env.SSH_CONNECT_TIMEOUT_MS, 8000),
    commandTimeoutMs: toInt(process.env.SSH_COMMAND_TIMEOUT_MS, 15000),
    maxConcurrentPerDevice: toInt(process.env.SSH_CONCURRENCY_PER_DEVICE, 2),
    reuseConnectionTtlMs: toInt(process.env.SSH_REUSE_TTL_MS, 60_000),
  },

  poll: {
    // Three-tier polling cadence:
    //
    //   FAST tick (setInterval, default 30 s):
    //     • reach   — TCP probe to vpnIp:sshPort (online/offline + latency)
    //     • network — `cat /proc/net/dev` over SSH (RX/TX bytes per interface)
    //     Both are cheap and the operator wants near-real-time visibility on
    //     them, so they're decoupled from the heavy metrics tick.
    //
    //   METRICS cron (default `0,30 * * * *` — :00 and :30 of every hour):
    //     • utilization (CPU/RAM/storage/GPU)
    //     • processes (PM2 + Docker)
    //     • anydesk status
    //
    //   DIGIPOS cron (default `0,30 * * * *`):
    //     • external HTTP quota lookup
    //
    // Cron expressions align to clock boundaries so operators always know
    // when fresh data appears (every device shows "Last poll: 11:30"
    // simultaneously). The FAST tick uses setInterval because sub-minute
    // alignment matters less than just running often.
    fastIntervalMs: toInt(process.env.FAST_INTERVAL_MS, 30 * 1000),
    metricsCron: process.env.METRICS_CRON || '0,30 * * * *',
    digiposCron: process.env.DIGIPOS_CRON || '0,30 * * * *',
    // Nethogs sample window (seconds) — used to compute instantaneous upload/download.
    nethogsSampleSec: toInt(process.env.NETHOGS_SAMPLE_SEC, 3),
  },

  cache: {
    // TTL > slowest tick so cache never goes empty between ticks. The poller
    // overwrites these values on every refresh so this is just a safety net.
    metricsTtlSec: toInt(process.env.CACHE_METRICS_TTL_SEC, 60 * 60),
    digiposTtlSec: toInt(process.env.CACHE_DIGIPOS_TTL_SEC, 60 * 60),
  },

  digipos: {
    baseUrl: process.env.DIGIPOS_BASE_URL || 'https://digipos.telkomsel.com/simcardchecking/',
    httpTimeoutMs: toInt(process.env.DIGIPOS_HTTP_TIMEOUT_MS, 12_000),
  },
};

export default config;
