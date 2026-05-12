import net from 'net';
import { logger } from '../utils/logger.js';

/**
 * Per-device VPN reachability check.
 *
 * Strategy:
 *   1. Open a TCP connection to <vpnIp>:<sshPort> with a short timeout
 *      (default 2.5s). If it connects within the budget → online.
 *   2. The SSH port is the right probe target for two reasons:
 *        • If we can't open it, we can't poll metrics anyway (every other
 *          monitor task rides on SSH) — so reachability matches what the
 *          rest of the dashboard cares about.
 *        • TCP works in any container without NET_RAW / CAP_NET_ADMIN,
 *          unlike ICMP `ping` which often needs raw-socket privileges.
 *
 * We measure round-trip-to-connect as `latencyMs`. This is a noisier signal
 * than ICMP RTT (it includes TCP handshake + TCP listen-queue scheduling),
 * but it's still useful as a relative trend and runs everywhere.
 *
 * Returns:
 *   {
 *     online: boolean,
 *     latencyMs: number | null,    // null when offline
 *     method: 'tcp',
 *     port: number,                // probe target port
 *     error: string | null,        // ECONNREFUSED / EHOSTUNREACH / timeout / ...
 *     checkedAt: string,           // ISO timestamp
 *   }
 *
 * Never throws — failures collapse to { online:false, error }. Callers can
 * cache the result without a try/catch.
 */
export async function checkReachability(device, opts = {}) {
  const host = device.vpn_ip || device.vpnIp;
  const port = device.ssh_port || device.sshPort || 22;
  const timeoutMs = opts.timeoutMs ?? 2500;
  const checkedAt = new Date().toISOString();

  if (!host) {
    return { online: false, latencyMs: null, method: 'tcp', port, error: 'no vpn ip', checkedAt };
  }

  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let done = false;
    const finish = (online, error) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve({
        online,
        latencyMs: online ? Date.now() - t0 : null,
        method: 'tcp',
        port,
        error: error || null,
        checkedAt,
      });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true, null));
    sock.once('timeout', () => finish(false, 'timeout'));
    sock.once('error', (err) => finish(false, err.code || err.message || 'error'));
    try {
      sock.connect(port, host);
    } catch (err) {
      finish(false, err.message || 'connect threw');
    }
  });
}

/**
 * Run reachability for many devices in parallel. Returns a map keyed by
 * device id. Per-device errors are absorbed into the result (online:false).
 */
export async function checkReachabilityMany(devices) {
  const out = {};
  await Promise.all(
    devices.map(async (d) => {
      try {
        out[d.id] = await checkReachability(d);
      } catch (err) {
        // Defensive — checkReachability should never throw, but just in case.
        logger.warn({ id: d.id, err: err.message }, 'reachability check threw');
        out[d.id] = {
          online: false,
          latencyMs: null,
          method: 'tcp',
          port: d.ssh_port || 22,
          error: err.message || 'threw',
          checkedAt: new Date().toISOString(),
        };
      }
    }),
  );
  return out;
}
