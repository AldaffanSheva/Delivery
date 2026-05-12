import { exec } from './sshExecutor.js';
import { execBatchAsSudo } from './sudoExecutor.js';
import { getSudoPasswordForDevice } from '../db/credentials.js';
import { parseDockerPs } from '../utils/parsers.js';
import { logger } from '../utils/logger.js';

/**
 * Process monitoring — counts of named workloads that matter to the operator.
 *
 *   pm2     → equivalent to:
 *              ONLINE=$(sudo pm2 jlist | jq '[.[]|select(.pm2_env.status=="online")]|length')
 *              TOTAL=$(sudo pm2 jlist | jq 'length')
 *             but with the password fed to sudo via SSH stdin (so it works
 *             non-interactively, regardless of `Defaults timestamp_timeout`).
 *             Counting is done in Node — no `jq` required on the device.
 *
 *   docker  → `sudo -n docker ps` (running) + `sudo -n docker ps -a` (total).
 *             These ride on `execBatchAsSudo` because they're a multi-command
 *             batch and Docker usually has a NOPASSWD sudoers entry already.
 *
 * Returns:
 *   {
 *     pm2:    { running, total, processes: [{name, pid, status, ...}] },
 *     docker: { running, total, containers: [...] },
 *   }
 */
export async function getProcesses(device) {
  // Run PM2 and Docker concurrently — they're independent and use separate
  // SSH exec channels. Failures in one don't block the other.
  const [pm2, docker] = await Promise.all([
    fetchPm2(device).catch((err) => {
      logger.warn({ deviceId: device.id, msg: err.message }, 'pm2 fetch failed');
      return { running: 0, total: 0, processes: [], error: 'pm2 unavailable' };
    }),
    fetchDocker(device).catch((err) => {
      logger.warn({ deviceId: device.id, msg: err.message }, 'docker fetch failed');
      return { running: 0, total: 0, containers: [], error: 'docker unavailable' };
    }),
  ]);
  return { pm2, docker };
}

/**
 * Fetch PM2 process list. Strategy:
 *   1. If a sudo password is configured for the device, feed it to `sudo -S`
 *      via SSH stdin. This works regardless of `timestamp_timeout` because
 *      sudo gets a fresh password each invocation — no cache reliance.
 *   2. If no password configured, try `pm2 jlist` directly as the SSH user.
 *      This works on devices where pm2 runs under that user's daemon.
 *   3. Always fall through to `[]` so we report 0/0 instead of throwing.
 *
 * The `read -r PWD` line + `unset PWD` mirrors the pattern in summaryService
 * — keep the password in shell memory only as long as needed.
 */
async function fetchPm2(device) {
  const pwd = getSudoPasswordForDevice(device);

  if (pwd) {
    // Implements the operator's preferred CLI form:
    //   ONLINE=$(sudo pm2 jlist | jq '[.[] | select(.pm2_env.status=="online")] | length')
    //   TOTAL=$(sudo pm2 jlist | jq 'length')
    //   echo "$ONLINE / $TOTAL"
    //
    // Differences vs. the manual form:
    //   • `pm2 jlist` is invoked exactly ONCE and the result is piped twice
    //     into jq — saves one round-trip to the PM2 daemon.
    //   • Password is fed to sudo via SSH stdin (sudo -S), so this works
    //     non-interactively regardless of `Defaults timestamp_timeout`.
    //   • Multiple pm2 paths are attempted (covers nvm / global / local
    //     installs that sudo's secure_path may not see).
    //   • If `jq` is not installed, the script emits the raw JSON with a
    //     `JSON:` marker so Node-side parsing takes over. The dashboard works
    //     either way; jq just makes the on-device CLI nicer to read.
    //
    // Output shapes the Node side handles:
    //   • "COUNT:7/10"   — produced by the jq path
    //   • "JSON:[...]"   — produced when jq is missing
    //   • "ERR:no-pm2"   — pm2 not on the device or daemon empty
    const remoteScript = `
set -u
LC_ALL=C
read -r PWD || { echo "ERR:no-pm2"; exit 0; }

# Try a list of pm2 binaries; pick the first that gives non-empty output.
JLIST=""
for BIN in pm2 /usr/local/bin/pm2 /usr/bin/pm2 /usr/local/lib/node_modules/pm2/bin/pm2; do
  CAND=$(printf '%s\\n' "$PWD" | sudo -S -p '' "$BIN" jlist 2>/dev/null) || true
  if [ -n "$CAND" ]; then JLIST="$CAND"; break; fi
done
unset PWD

if [ -z "$JLIST" ]; then
  echo "ERR:no-pm2"
  exit 0
fi

if command -v jq >/dev/null 2>&1; then
  # Faithful to the operator's spec — same two queries.
  ONLINE=$(printf '%s' "$JLIST" | jq '[.[] | select(.pm2_env.status=="online")] | length' 2>/dev/null)
  TOTAL=$(printf '%s' "$JLIST" | jq 'length' 2>/dev/null)
  printf 'COUNT:%s/%s' "\${ONLINE:-0}" "\${TOTAL:-0}"
else
  # No jq on the device — pass the raw JSON to Node to parse.
  printf 'JSON:%s' "$JLIST"
fi
`;
    const scriptB64 = Buffer.from(remoteScript, 'utf8').toString('base64');
    const remoteCmd = `bash -c 'eval "$(printf %s ${scriptB64} | base64 -d)"'`;

    const raw = await exec(device, remoteCmd, {
      stdin: pwd + '\n',
      timeoutMs: 15_000,
    });
    return interpretPm2Output(raw.stdout || '');
  }

  // No sudo password — try plain pm2 (works if SSH user runs pm2 themselves).
  const raw = await exec(device, "pm2 jlist 2>/dev/null || echo '[]'", { timeoutMs: 15_000 });
  return parsePm2JList(raw.stdout || '');
}

/**
 * Interpret the marker-prefixed output of the remote PM2 script.
 *   COUNT:N/M   — jq computed the numbers (no per-process detail)
 *   JSON:[...]  — jq absent; parse the JSON ourselves to keep detail
 *   ERR:no-pm2  — pm2 missing or daemon empty
 *   anything else — treat as 0/0 (defensive)
 */
export function interpretPm2Output(stdout) {
  const out = (stdout || '').trim();
  if (!out || out === 'ERR:no-pm2') {
    return { running: 0, total: 0, processes: [] };
  }
  const m = out.match(/^COUNT:(\d+)\/(\d+)$/);
  if (m) {
    return { running: parseInt(m[1], 10), total: parseInt(m[2], 10), processes: [] };
  }
  if (out.startsWith('JSON:')) {
    return parsePm2JList(out.slice('JSON:'.length));
  }
  // Tolerate older/buggy scripts that emit raw JSON without the marker.
  if (out.startsWith('[')) return parsePm2JList(out);
  return { running: 0, total: 0, processes: [] };
}

/**
 * Fetch Docker counts. Uses execBatchAsSudo because:
 *   - it's already multi-command (running, total, detail)
 *   - most devices have a NOPASSWD sudoers entry for docker so `sudo -n` works
 *   - no need for fresh-password feeding
 */
async function fetchDocker(device) {
  const cmds = {
    dockerRunningCount:
      "if command -v docker >/dev/null 2>&1; then " +
      "  sudo -n docker ps -q 2>/dev/null | wc -l; " +
      "else echo 0; fi",
    dockerTotalCount:
      "if command -v docker >/dev/null 2>&1; then " +
      "  sudo -n docker ps -aq 2>/dev/null | wc -l; " +
      "else echo 0; fi",
    dockerDetail:
      "if command -v docker >/dev/null 2>&1; then " +
      "  sudo -n docker ps -a --format '{{.ID}}|{{.Image}}|{{.Names}}|{{.Status}}' 2>/dev/null; " +
      "fi",
  };
  const raw = await execBatchAsSudo(device, cmds);
  const intOrZero = (s) => {
    const n = parseInt(String(s || '').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    running: intOrZero(raw.dockerRunningCount?.stdout),
    total: intOrZero(raw.dockerTotalCount?.stdout),
    containers: parseDockerPs(raw.dockerDetail?.stdout || ''),
  };
}

/**
 * Parse the JSON array produced by `pm2 jlist`. Tolerates leading log lines
 * (e.g. `[PM2] Spawning PM2 daemon ...`) by walking through `[` positions
 * until one parses as a JSON array.
 *
 * Equivalent in jq:
 *   running = jq '[.[] | select(.pm2_env.status=="online")] | length'
 *   total   = jq 'length'
 *
 * @returns {{running:number,total:number,processes:Array<object>}}
 */
export function parsePm2JList(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return { running: 0, total: 0, processes: [] };

  let arr = tryParseArray(trimmed);
  if (arr === null) {
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] !== '[') continue;
      arr = tryParseArray(trimmed.slice(i));
      if (arr !== null) break;
    }
  }
  if (arr === null || !Array.isArray(arr)) {
    return { running: 0, total: 0, processes: [] };
  }

  const processes = arr.map((p) => ({
    pmId: p.pm_id ?? null,
    name: p.name || '',
    pid: p.pid ?? null,
    status: p.pm2_env?.status || 'unknown', // online | stopped | errored | launching | one-launch-status
    restarts: p.pm2_env?.restart_time ?? 0,
    uptime: p.pm2_env?.pm_uptime ?? null,
    cpu: p.monit?.cpu ?? null,
    memory: p.monit?.memory ?? null,
  }));
  const running = processes.filter((p) => p.status === 'online').length;
  return { running, total: processes.length, processes };
}

function tryParseArray(s) {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : null;
  } catch { /* fall through */ }
  const lastEnd = s.lastIndexOf(']');
  if (lastEnd === -1) return null;
  try {
    const v = JSON.parse(s.slice(0, lastEnd + 1));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// ANSI escape codes ("\x1b[1;32m" etc) leak into output when pm2/docker
// detect a TTY-like context. Strip them so the modal renders cleanly in
// a <pre> block. Two patterns: SGR (colors / bold) and the cursor / mode
// sequences that pm2 sometimes emits ("\x1b[?25l", "\x1b[2K", etc).
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
function stripAnsi(s) {
  return (s || '').replace(ANSI_RE, '');
}

/**
 * Run `sudo pm2 status` on the device and return the raw text output exactly
 * as a human would see it in their terminal. Used by the GUI's "click PM2
 * counter → show status" modal.
 *
 * Strategy mirrors fetchPm2():
 *   • If a sudo password is configured → feed it via `sudo -S` over SSH stdin,
 *     try several pm2 binary paths (nvm / global / local installs sudo's
 *     secure_path may not see).
 *   • If no password → run `pm2 status` as the SSH user (works when pm2 runs
 *     under that user's daemon).
 *
 * Returns { stdout, stderr, code, durationMs, ranAt, sudo } so the GUI can
 * tell whether sudo was used and how long the call took.
 */
export async function getPm2StatusRaw(device) {
  const t0 = Date.now();
  const pwd = getSudoPasswordForDevice(device);
  const candidates = [
    'pm2',
    '/usr/local/bin/pm2',
    '/usr/bin/pm2',
    '/usr/local/lib/node_modules/pm2/bin/pm2',
  ].join(' ');

  // Compatibility plan — minimal, mirrors fetchPm2()'s working `jlist` call:
  //   • No CLI flag (different pm2 versions reject different flags).
  //   • No `sudo -E` (many sudoers ban it via !setenv).
  //   • No `sudo bash -c "..."` wrapper (sudoers may restrict bash).
  //   • Just `sudo -S "$BIN" status 2>&1` — exact pattern as the working
  //     `jlist` call in fetchPm2(), which we know already passes through
  //     this device's sudoers without issue.
  //   • Color codes (if any) are stripped server-side by stripAnsi().
  // pm2 invoked via SSH non-interactive exec sees no TTY, so it normally
  // emits a clean uncolored table anyway.
  const remoteScript = pwd
    ? `
set -u
LC_ALL=C
read -r PWD || { echo "missing-password" >&2; exit 1; }
RAN=0
for BIN in ${candidates}; do
  if command -v "$BIN" >/dev/null 2>&1 || [ -x "$BIN" ]; then
    printf '%s\\n' "$PWD" | sudo -S -p '' "$BIN" status 2>&1
    RAN=1
    break
  fi
done
unset PWD
if [ "$RAN" = 0 ]; then echo "pm2 binary not found on device"; exit 127; fi
`
    : `
set -u
LC_ALL=C
RAN=0
for BIN in ${candidates}; do
  if command -v "$BIN" >/dev/null 2>&1 || [ -x "$BIN" ]; then
    "$BIN" status 2>&1
    RAN=1
    break
  fi
done
if [ "$RAN" = 0 ]; then echo "pm2 binary not found on device"; exit 127; fi
`;

  const scriptB64 = Buffer.from(remoteScript, 'utf8').toString('base64');
  const remoteCmd = `bash -c 'eval "$(printf %s ${scriptB64} | base64 -d)"'`;
  const sshOpts = { timeoutMs: 20_000 };
  if (pwd) sshOpts.stdin = pwd + '\n';
  let raw;
  try {
    raw = await exec(device, remoteCmd, sshOpts);
  } catch (err) {
    return {
      stdout: '',
      stderr: err.message || 'ssh exec failed',
      code: -1,
      durationMs: Date.now() - t0,
      ranAt: new Date().toISOString(),
      sudo: !!pwd,
      error: true,
    };
  }
  return {
    stdout: stripAnsi(raw.stdout),
    stderr: stripAnsi(raw.stderr),
    code: raw.code ?? -1,
    durationMs: Date.now() - t0,
    ranAt: new Date().toISOString(),
    sudo: !!pwd,
  };
}

/**
 * Run `sudo docker ps` on the device and return the raw table output a human
 * would see in their terminal. Powers the GUI's "click Docker counter →
 * show containers" modal.
 *
 * Uses execBatchAsSudo because most devices already have docker NOPASSWD
 * entries (so `sudo -n` works without priming). Stderr is merged into stdout
 * via 2>&1 so the user sees errors inline (consistent with pasting the
 * command into a terminal).
 */
export async function getDockerPsRaw(device) {
  const t0 = Date.now();
  const cmds = {
    dockerPs:
      'if command -v docker >/dev/null 2>&1; then ' +
      '  sudo -n docker ps -a 2>&1 || docker ps -a 2>&1; ' +
      'else echo "docker not installed on device"; fi',
  };
  let raw;
  try {
    raw = await execBatchAsSudo(device, cmds, { timeoutMs: 15_000 });
  } catch (err) {
    return {
      stdout: '',
      stderr: err.message || 'docker fetch failed',
      code: -1,
      durationMs: Date.now() - t0,
      ranAt: new Date().toISOString(),
      error: true,
    };
  }
  const r = raw.dockerPs || {};
  return {
    stdout: stripAnsi(r.stdout || ''),
    stderr: stripAnsi(r.stderr || ''),
    code: r.code ?? -1,
    durationMs: Date.now() - t0,
    ranAt: new Date().toISOString(),
  };
}
