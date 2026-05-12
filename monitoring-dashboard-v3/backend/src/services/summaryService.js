/**
 * Compact-summary service.
 *
 * Produces the JSON shape requested by the operator spec:
 *   {
 *     "ram": "3.1G / 7.6G (40.79%)",
 *     "ssd": "200G / 512G (41%)",
 *     "docker_total": 5,
 *     "cron_user": "...",
 *     "cron_root": "..."
 *   }
 *
 * Privileged commands (`docker ps -aq`, `crontab -l` for root) need sudo.
 * The sudo password is stored in SQLite as a base64 blob (see
 * `db/credentials.js`) and decoded just-in-time here. Critical rules:
 *
 *   • The plaintext password is NEVER placed on the command line. It travels
 *     to the remote host only via the SSH stdin channel (already encrypted
 *     by SSH) and is consumed by `read SUDO_PWD` in the remote script.
 *   • Inside the remote shell, the variable is `unset` immediately after
 *     priming sudo's credential cache via `sudo -S -v`.
 *   • The password is never logged or returned in any HTTP response. On
 *     auth failure we surface only a sentinel marker "SUDO_AUTH_FAILED".
 *
 * The composite remote script is sent base64-encoded inside `bash -c "$(…)"`
 * to keep awk single-quote programs intact and so that bash's stdin is free
 * for the password line. Newlines in cron output are joined with `;` to
 * match the spec.
 */

import { exec } from './sshExecutor.js';
import { getSudoPasswordForDevice } from '../db/credentials.js';
import { logger } from '../utils/logger.js';

// Remote script. Reads ONE line from stdin (the sudo password), primes
// the sudo credential cache, then runs the monitoring commands using
// cached creds. The script never echoes the password back.
const REMOTE_SCRIPT = `
set -u
LC_ALL=C
read -r SUDO_PWD || { echo "SUDO_PWD_MISSING" >&2; exit 1; }
printf '%s\\n' "$SUDO_PWD" | sudo -S -v -p '' >/dev/null 2>&1 || { echo "SUDO_AUTH_FAILED" >&2; exit 2; }
unset SUDO_PWD

echo "===RAM==="
free | awk '/^Mem:/ {
  used=$3; total=$2;
  pct=(total>0)?(used/total*100):0;
  if (used >= 1048576) usedh=sprintf("%.1fG", used/1048576); else usedh=sprintf("%dM", used/1024);
  if (total >= 1048576) totalh=sprintf("%.1fG", total/1048576); else totalh=sprintf("%dM", total/1024);
  printf("%s / %s (%.2f%%)\\n", usedh, totalh, pct);
}'

echo "===SSD==="
df -h / | awk 'NR==2 {print $3 " / " $2 " (" $5 ")"}'

echo "===DOCKER==="
if command -v docker >/dev/null 2>&1; then
  sudo -n docker ps -aq 2>/dev/null | wc -l
else
  echo 0
fi

echo "===CRON_USER==="
crontab -l 2>/dev/null

echo "===CRON_ROOT==="
sudo -n crontab -l 2>/dev/null

echo "===END==="
`;

const SCRIPT_B64 = Buffer.from(REMOTE_SCRIPT, 'utf8').toString('base64');

// Wrapper command. The script comes from a base64 blob (only [A-Za-z0-9+/=],
// no shell-special chars), is decoded by `base64 -d` and executed via `eval`.
// `eval` runs in the same shell so `read SUDO_PWD` reads from this shell's
// stdin (which is the SSH stdin channel — that's where we send the password).
//
// The command line itself contains no secret. The logger's
// `cmd.slice(0, 80)` only sees the wrapper.
const REMOTE_CMD =
  `bash -c 'eval "$(printf %s ${SCRIPT_B64} | base64 -d)"'`;

/**
 * Run the remote summary script and return the parsed JSON object.
 */
export async function getSummary(device) {
  // Resolve sudo password: prefer the device row's stored password (set via
  // the GUI form), fall back to the global CLI-seeded credential. Held in
  // a single local variable, never passed to logger / never put on the
  // command line / never returned in any HTTP response.
  const sudoPwd = getSudoPasswordForDevice(device);
  if (!sudoPwd) {
    const err = new Error(
      'sudo credential not configured for this device (set it in the device form or run scripts/set-sudo-password.js)',
    );
    err.status = 412; // Precondition Failed
    throw err;
  }

  let raw;
  try {
    raw = await exec(device, REMOTE_CMD, {
      stdin: sudoPwd + '\n',
      timeoutMs: 30_000,
    });
  } catch (err) {
    // Don't include `err.message` verbatim if it could echo stdin; node-ssh
    // generally doesn't, but be defensive: surface a generic message.
    logger.warn({ deviceId: device.id }, 'summary ssh exec failed');
    throw new Error('summary ssh exec failed');
  }
  // sudoPwd goes out of scope here; GC will reclaim the immutable string.

  if (raw.code !== 0) {
    // Inspect ONLY for the sentinel markers we explicitly emit. Don't echo
    // arbitrary stderr in case some sudo configurations print the password
    // back (they shouldn't, but defense-in-depth).
    const stderr = raw.stderr || '';
    if (stderr.includes('SUDO_AUTH_FAILED')) {
      const err = new Error('sudo authentication failed (wrong password or sudoers config)');
      err.status = 401;
      throw err;
    }
    if (stderr.includes('SUDO_PWD_MISSING')) {
      throw new Error('remote script did not receive sudo password');
    }
    logger.warn({ deviceId: device.id, code: raw.code }, 'summary script non-zero exit');
    throw new Error('summary script failed');
  }

  return parseSummary(raw.stdout);
}

/**
 * Parse the sectioned stdout from the remote script.
 * Sections are delimited by lines like `===NAME===`.
 */
export function parseSummary(stdout) {
  const sections = splitSections(stdout || '');
  const ram = (sections.RAM || '').trim().split('\n').pop()?.trim() || '';
  const ssd = (sections.SSD || '').trim().split('\n').pop()?.trim() || '';
  const dockerRaw = (sections.DOCKER || '').trim().split('\n').pop()?.trim() || '0';
  const docker_total = Number.isFinite(parseInt(dockerRaw, 10)) ? parseInt(dockerRaw, 10) : 0;
  const cron_user = joinWithSemicolons(sections.CRON_USER || '');
  const cron_root = joinWithSemicolons(sections.CRON_ROOT || '');
  return { ram, ssd, docker_total, cron_user, cron_root };
}

function splitSections(stdout) {
  const out = {};
  const re = /===([A-Z_]+)===\n([\s\S]*?)(?=\n===[A-Z_]+===|$)/g;
  let m;
  while ((m = re.exec(stdout)) !== null) {
    out[m[1]] = m[2];
  }
  return out;
}

/**
 * Replace newlines in cron output with `;`. Strips empty / comment-only
 * lines so the joined string is dense rather than `;;;...`.
 */
function joinWithSemicolons(text) {
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join(';');
}
