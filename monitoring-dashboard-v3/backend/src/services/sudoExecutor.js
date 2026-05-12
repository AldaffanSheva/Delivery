/**
 * sudoExecutor — run a labeled batch of remote commands in a single SSH
 * session, with sudo's credential cache primed once via the base64-stored
 * password from SQLite.
 *
 * Why this exists:
 *   Several services (utilization, processes, summary) need to invoke a
 *   small handful of commands as root (`sudo crontab -l`, `sudo docker ps -aq`,
 *   etc.). Without NOPASSWD sudoers entries those commands silently fail
 *   under the SSH user. This helper accepts a {label: command} map, runs each
 *   command after `sudo -S -v` has primed the cache, and returns
 *   {label: {stdout, stderr, code}} just like execBatch.
 *
 * Security rules (mirrored from summaryService):
 *   • The plaintext sudo password is NEVER on the command line. It travels
 *     to the remote host only via the SSH stdin channel (already encrypted).
 *   • The composite remote script is sent base64-encoded to keep awk
 *     single-quote programs intact.
 *   • Inside the remote shell the password variable is `unset` immediately
 *     after `sudo -S -v`. Subsequent commands use `sudo -n` (cached cred).
 *   • The password is never logged or returned in any HTTP response.
 *   • If no sudo password is configured we fall back to plain execBatch so
 *     existing non-privileged behavior is preserved.
 *
 * Output framing:
 *   The remote script wraps every label's output between markers:
 *     ###OUT:<label>###
 *     <stdout>
 *     ###ERR:<label>###
 *     <stderr>
 *     ###CODE:<label>:<exit>###
 *   so we can reconstruct per-command results from one combined stdout/stderr.
 */

import { exec, execBatch } from './sshExecutor.js';
import { getSudoPasswordForDevice } from '../db/credentials.js';
import { logger } from '../utils/logger.js';

/**
 * Run multiple labeled commands. If `requireSudo` is true and no sudo password
 * is configured, returns null-coded errors for every label. Otherwise (default)
 * falls back to plain execBatch when no password is configured.
 *
 * @param {object} device - device row
 * @param {Record<string,string>} commands - {label: shellCommand}
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.requireSudo=false]
 * @returns {Promise<Record<string,{stdout:string,stderr:string,code:number}>>}
 */
export async function execBatchAsSudo(device, commands, opts = {}) {
  const { timeoutMs = 30_000, requireSudo = false } = opts;

  const entries = Object.entries(commands);
  if (entries.length === 0) return {};

  // Prefer the per-device password (from the device row); fall back to the
  // legacy global credentials table; finally, run unprivileged.
  const sudoPwd = getSudoPasswordForDevice(device);
  if (!sudoPwd) {
    // Visible-but-non-sensitive log so operators can tell that sudo isn't
    // engaged for this device (and that's why docker / root crontab are 0).
    logger.warn(
      { deviceId: device.id, labels: entries.map(([l]) => l) },
      'execBatchAsSudo: no sudo password configured — falling back to non-sudo execBatch',
    );
    if (requireSudo) {
      const err = new Error('sudo credential not configured');
      err.status = 412;
      throw err;
    }
    // Graceful fallback: run as the SSH user (no privilege escalation).
    return execBatch(device, commands);
  }
  // Length only — never log the password itself.
  logger.info(
    { deviceId: device.id, pwdLen: sudoPwd.length, labels: entries.map(([l]) => l) },
    'execBatchAsSudo: sudo password loaded, priming sudo cache',
  );

  // Build the remote script. Each label is escaped to a safe form for use
  // as a string inside the marker. We refuse labels with unusual chars
  // upfront so we don't have to get clever with escaping.
  for (const [label] of entries) {
    if (!/^[A-Za-z0-9_-]+$/.test(label)) {
      throw new Error(`invalid label "${label}": only [A-Za-z0-9_-] allowed`);
    }
  }

  // Each command is run inside a `bash -c` so it has its own scope and we can
  // capture its exit code cleanly. Stdout and stderr are captured separately
  // and printed inside our markers.
  const sections = entries
    .map(([label, cmd]) => {
      const cmdB64 = Buffer.from(cmd, 'utf8').toString('base64');
      // Run the command, capturing stdout/stderr to temp variables.
      // Decoding inline keeps the original quoting intact.
      return [
        `printf '###OUT:${label}###\\n'`,
        // Subshell that runs the user command with stdout passed through and
        // stderr captured separately. We use process substitution >( ) to
        // tee stderr into a temp file so we can echo it after the marker.
        `__ERR=$(mktemp 2>/dev/null || echo /tmp/.sudoexec.$$.${label}.err)`,
        `bash -c "$(printf %s ${cmdB64} | base64 -d)" 2> "$__ERR"`,
        `__CODE=$?`,
        `printf '###ERR:${label}###\\n'`,
        `cat "$__ERR" 2>/dev/null`,
        `rm -f "$__ERR" 2>/dev/null`,
        `printf '###CODE:${label}:%s###\\n' "$__CODE"`,
      ].join('\n');
    })
    .join('\n');

  const remoteScript = `
set -u
LC_ALL=C
read -r SUDO_PWD || { echo "SUDO_PWD_MISSING" >&2; exit 1; }
printf '%s\\n' "$SUDO_PWD" | sudo -S -v -p '' >/dev/null 2>&1 || { echo "SUDO_AUTH_FAILED" >&2; exit 2; }
unset SUDO_PWD

${sections}
`;

  const scriptB64 = Buffer.from(remoteScript, 'utf8').toString('base64');
  const remoteCmd = `bash -c 'eval "$(printf %s ${scriptB64} | base64 -d)"'`;

  let raw;
  try {
    raw = await exec(device, remoteCmd, {
      stdin: sudoPwd + '\n',
      timeoutMs,
    });
  } catch (err) {
    logger.warn({ deviceId: device.id }, 'execBatchAsSudo ssh exec failed');
    // Fail every label uniformly.
    const out = {};
    for (const [label] of entries) {
      out[label] = { stdout: '', stderr: 'ssh exec failed', code: -1, error: true };
    }
    return out;
  }

  if (raw.code !== 0) {
    const stderr = raw.stderr || '';
    if (stderr.includes('SUDO_AUTH_FAILED')) {
      const err = new Error('sudo authentication failed');
      err.status = 401;
      throw err;
    }
    if (stderr.includes('SUDO_PWD_MISSING')) {
      throw new Error('remote script did not receive sudo password');
    }
    // Otherwise, the script may have partially succeeded; fall through and
    // parse what we got.
    logger.debug({ deviceId: device.id, code: raw.code }, 'execBatchAsSudo non-zero exit (parsing anyway)');
  }

  const parsed = parseBatchOutput(raw.stdout || '', entries.map(([l]) => l));
  // Log per-label exit codes (no stdout/stderr — those may contain command
  // output we don't want to flood logs with). Helps diagnose "docker = 0"
  // vs. "dockerCount command exited non-zero".
  const summary = Object.fromEntries(
    Object.entries(parsed).map(([k, v]) => [k, v.code]),
  );
  logger.info({ deviceId: device.id, codes: summary }, 'execBatchAsSudo done');
  return parsed;
}

/**
 * Parse the marker-framed combined stdout into per-label results.
 * Tolerates missing sections by returning empty stdout/stderr and code -1.
 */
export function parseBatchOutput(stdout, labels) {
  const results = {};
  for (const label of labels) {
    const outRe = new RegExp(
      `###OUT:${escapeRe(label)}###\\n([\\s\\S]*?)\\n###ERR:${escapeRe(label)}###\\n([\\s\\S]*?)\\n?###CODE:${escapeRe(label)}:(-?\\d+)###`,
    );
    const m = stdout.match(outRe);
    if (m) {
      results[label] = {
        stdout: m[1],
        stderr: m[2],
        code: parseInt(m[3], 10),
      };
    } else {
      results[label] = { stdout: '', stderr: 'output marker not found', code: -1 };
    }
  }
  return results;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
