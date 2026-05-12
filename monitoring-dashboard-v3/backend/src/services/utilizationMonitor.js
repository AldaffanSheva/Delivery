import { exec, execBatch } from './sshExecutor.js';
import { execBatchAsSudo } from './sudoExecutor.js';
import { getSudoPasswordForDevice } from '../db/credentials.js';
import {
  parseNproc,
  parseDf,
  parseNvidiaSmi,
  parseAnydeskId,
  parseSystemctlActive,
  parsePctLine,
  parseRamDisplay,
} from '../utils/parsers.js';
import { logger } from '../utils/logger.js';

/**
 * Gather CPU / RAM / GPU / Storage metrics in a single SSH batch.
 * Each piece is independent — failures in one don't poison the others.
 *
 * Commands used:
 *   CPU%   : top -bn1 | grep "Cpu(s)" | awk '{print 100 - $8"%"}'
 *   RAM    : LC_ALL=C free -h | awk '/^Mem:/ {
 *              used=$3; total=$2;
 *              gsub(/i$/, "", used); gsub(/i$/, "", total);
 *              printf("%s / %s (%.2f%%)\n", used, total, $3/$2*100);
 *            }'
 *            → emits a single human-friendly line "3.1G / 7.6G (40.79%)".
 *              `LC_ALL=C` is critical — non-C locales use `,` as the decimal
 *              separator and break downstream parsing.
 *   Disks  : df -B1 --output=source,target,fstype,size,used,avail
 *            + lsblk to flag SSD vs HDD per device.
 *
 * Storage shape returned to the GUI:
 *   storage = [
 *     { mount: '/', type: 'SSD', usedBytes, sizeBytes, usedPct, source, fstype, ... },
 *     { mount: 'HDD-TOTAL', type: 'HDD', usedBytes, sizeBytes, usedPct, source: 'aggregate', count: N }  // only if any HDDs found
 *   ]
 */
export async function getUtilization(device) {
  const cmds = {
    cpu: 'top -bn1 | grep "Cpu(s)" | awk \'{print 100 - $8"%"}\'',
    ram:
      "LC_ALL=C free -h | awk '/^Mem:/ {" +
      'used=$3; total=$2; ' +
      'gsub(/i$/, "", used); gsub(/i$/, "", total); ' +
      'printf("%s / %s (%.2f%%)\\n", used, total, $3/$2*100);' +
      "}'",
    nproc: 'nproc',
    df: "LC_ALL=C df -B1 --output=source,target,fstype,size,used,avail | tail -n +1",
    // nvidia-smi may not exist — we swallow the error
    nvidia:
      'command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits || true',
    // SSD vs HDD per mounted block device (rotational 1=HDD, 0=SSD).
    storageType:
      "for d in $(lsblk -dn -o NAME); do printf '/dev/%s %s\\n' \"$d\" \"$(cat /sys/block/$d/queue/rotational 2>/dev/null || echo ?)\"; done",
  };

  const raw = await execBatch(device, cmds);

  const cpuPct = parsePctLine(raw.cpu.stdout);
  const mem = parseRamDisplay(raw.ram.stdout);
  const cores = parseNproc(raw.nproc.stdout);
  const disks = parseDf(raw.df.stdout);
  const gpus = parseNvidiaSmi(raw.nvidia.stdout);
  const diskTypes = parseStorageTypes(raw.storageType.stdout);
  const disksWithType = disks
    .map((d) => ({ ...d, type: resolveDiskType(d.source, diskTypes) }))
    // Drop firmware/efi housekeeping mounts that aren't useful storage.
    .filter((d) => !isHousekeepingMount(d));

  return {
    cpu: cpuPct != null ? { percent: cpuPct, cores } : null,
    ram: mem
      ? { display: mem.display, percent: mem.percent, used: mem.used, total: mem.total }
      : null,
    gpu: gpus, // array (may be empty)
    storage: condenseStorage(disksWithType),
  };
}

/**
 * Filter rules applied AFTER `parseDf` (which already drops tmpfs/overlay/etc).
 * efivarfs / vfat firmware mounts (/boot/efi, /boot, /efi) aren't really
 * "storage capacity" the user cares about, so we hide them from the UI.
 */
function isHousekeepingMount(d) {
  if (!d) return true;
  if (d.fstype === 'efivarfs') return true;
  const m = (d.mount || '').toLowerCase();
  if (m === '/boot' || m === '/boot/efi' || m === '/efi') return true;
  if (d.fstype === 'vfat' && m.startsWith('/boot')) return true;
  return false;
}

/**
 * Reduce the disk list to just:
 *   • the root filesystem `/` (typically the OS SSD)
 *   • a single aggregated row for ALL non-root disks tagged HDD, if any exist
 *
 * If no HDDs are present, only `/` is returned. If `/` is missing, falls back
 * to whichever disk has mount === `/`.
 */
function condenseStorage(disks) {
  const out = [];
  const root = disks.find((d) => d.mount === '/');
  if (root) out.push(root);

  const hdds = disks.filter((d) => d.type === 'HDD' && d.mount !== '/');
  if (hdds.length > 0) {
    const sizeBytes = hdds.reduce((s, d) => s + (d.sizeBytes || 0), 0);
    const usedBytes = hdds.reduce((s, d) => s + (d.usedBytes || 0), 0);
    const availBytes = hdds.reduce((s, d) => s + (d.availBytes || 0), 0);
    out.push({
      source: 'aggregate',
      mount: 'HDD-TOTAL',
      fstype: 'mixed',
      type: 'HDD',
      sizeBytes,
      usedBytes,
      availBytes,
      usedPct: sizeBytes ? Math.round((usedBytes / sizeBytes) * 1000) / 10 : 0,
      count: hdds.length,
    });
  }
  return out;
}

function parseStorageTypes(stdout) {
  const map = {};
  if (!stdout) return map;
  for (const line of stdout.trim().split('\n')) {
    const [dev, rot] = line.trim().split(/\s+/);
    if (!dev) continue;
    if (rot === '0') map[dev] = 'SSD';
    else if (rot === '1') map[dev] = 'HDD';
    else map[dev] = 'UNKNOWN';
  }
  return map;
}

/** Match /dev/sda1 -> /dev/sda -> map['/dev/sda']. */
function resolveDiskType(source, map) {
  if (!source) return null;
  // Strip partition suffix (digits, or pN for nvme).
  const base = source.replace(/p?\d+$/, '');
  return map[base] || map[source] || null;
}

/**
 * AnyDesk monitoring — gets the ID plus systemd unit status.
 * Reports ON when the unit is active AND we could read an ID.
 */
export async function getAnydeskStatus(device) {
  const unit = device.anydesk_unit || 'anydesk';
  try {
    const raw = await execBatch(device, {
      active: `systemctl is-active ${unit} 2>/dev/null || true`,
      id: 'anydesk --get-id 2>/dev/null || true',
      version: 'anydesk --version 2>/dev/null || true',
    });
    const active = parseSystemctlActive(raw.active.stdout).active;
    const id = parseAnydeskId(raw.id.stdout);
    const version = (raw.version.stdout || '').trim() || null;
    return {
      installed: !!id || !!version,
      running: active,
      status: active && id ? 'on' : 'off',
      id,
      version,
      unit,
    };
  } catch (err) {
    logger.warn({ err: err.message, deviceId: device.id }, 'anydesk status failed');
    return { installed: false, running: false, status: 'off', id: null, version: null, unit };
  }
}

/**
 * Restart the AnyDesk service on the remote device — unconditional.
 *
 * Always runs `sudo service <unit> restart`. No precheck, no auto-recovery
 * branching: regardless of whether the service was active/inactive/failed or
 * the AnyDesk ID is missing, we simply issue a `restart`. systemd's `restart`
 * is equivalent to `stop` (if running) + `start`, so this also brings up the
 * service when it was previously down.
 *
 * Implementation notes:
 *   • Sudo password fed via SSH stdin (`sudo -S`) so the call is
 *     non-interactive regardless of `Defaults timestamp_timeout`.
 *   • Configurable unit name (`device.anydesk_unit`, default "anydesk") so
 *     deployments using non-standard names keep working.
 *   • Fallback: if `service` exits non-zero and `systemctl` is available we
 *     retry `sudo systemctl restart <unit>`. Same password feed.
 *   • If no sudo password is configured we fall back to bare `sudo -n …`,
 *     which only succeeds when NOPASSWD is set in sudoers.
 *
 * Returns the same shape `exec()` does — {stdout, stderr, code} — augmented
 * with the fields the existing route handler / GUI already consumes:
 *   action       : always 'restart'
 *   precheck     : { active: null, id: null }  (kept for response-shape compat)
 *   autoRecovery : always false
 */
export async function restartAnydesk(device) {
  // Allow only safe characters in the unit name; we splice it into a shell
  // command. Anything outside this set defaults back to "anydesk".
  const rawUnit = device.anydesk_unit || 'anydesk';
  const unit = /^[A-Za-z0-9._@-]+$/.test(rawUnit) ? rawUnit : 'anydesk';

  const pwd = getSudoPasswordForDevice(device);

  if (pwd) {
    // Markers (ACTION:, PRECHECK_ACTIVE:, PRECHECK_ID:) on the first three
    // lines keep `decorateAnydeskResult()` happy. PRECHECK_* are emitted
    // empty since we no longer probe.
    const remoteScript = `
set -u
LC_ALL=C
read -r PWD || { echo "no password on stdin" >&2; exit 1; }
run_with_sudo() {
  printf '%s\\n' "$PWD" | sudo -S -p '' "$@" 2>&1
}

out=$(run_with_sudo service ${unit} restart) ; rc=$?
if [ $rc -ne 0 ] && command -v systemctl >/dev/null 2>&1; then
  out2=$(run_with_sudo systemctl restart ${unit}) ; rc=$?
  out="$out
--- fallback systemctl restart ---
$out2"
fi
unset PWD
printf 'ACTION:restart\\n'
printf 'PRECHECK_ACTIVE:\\n'
printf 'PRECHECK_ID:\\n'
printf '%s' "$out"
exit $rc
`;
    const scriptB64 = Buffer.from(remoteScript, 'utf8').toString('base64');
    const remoteCmd = `bash -c 'eval "$(printf %s ${scriptB64} | base64 -d)"'`;
    const result = await exec(device, remoteCmd, { stdin: pwd + '\n', timeoutMs: 25_000 });
    return decorateAnydeskResult(result);
  }

  // No password — bare `sudo -n` path. Same unconditional restart.
  const noPwdScript = `
set -u
LC_ALL=C
out=$(sudo -n service ${unit} restart 2>&1) ; rc=$?
if [ $rc -ne 0 ]; then
  out2=$(sudo -n systemctl restart ${unit} 2>&1) ; rc=$?
  out="$out
--- fallback systemctl restart ---
$out2"
fi
printf 'ACTION:restart\\n'
printf 'PRECHECK_ACTIVE:\\n'
printf 'PRECHECK_ID:\\n'
printf '%s' "$out"
exit $rc
`;
  const noPwdB64 = Buffer.from(noPwdScript, 'utf8').toString('base64');
  const noPwdCmd = `bash -c 'eval "$(printf %s ${noPwdB64} | base64 -d)"'`;
  const result = await exec(device, noPwdCmd, { timeoutMs: 25_000 });
  return decorateAnydeskResult(result);
}

/**
 * Strip the marker lines (ACTION:, PRECHECK_ACTIVE:, PRECHECK_ID:) from the
 * head of `result.stdout` and surface them as parsed fields. The remaining
 * stdout is exactly what `service`/`systemctl` printed, ready for the alert.
 */
export function decorateAnydeskResult(result) {
  const stdout = result.stdout || '';
  let action = null;
  let precheckActive = null;
  let precheckId = null;
  const lines = stdout.split('\n');
  // Markers are emitted in a fixed order at the top; consume up to 3.
  let consumed = 0;
  while (consumed < lines.length && consumed < 3) {
    const line = lines[consumed];
    const m = line.match(/^(ACTION|PRECHECK_ACTIVE|PRECHECK_ID):(.*)$/);
    if (!m) break;
    if (m[1] === 'ACTION') action = m[2].trim() || null;
    else if (m[1] === 'PRECHECK_ACTIVE') precheckActive = m[2].trim() || null;
    else if (m[1] === 'PRECHECK_ID') precheckId = m[2].trim() || null;
    consumed += 1;
  }
  const cleanStdout = lines.slice(consumed).join('\n');
  return {
    ...result,
    stdout: cleanStdout,
    action,
    precheck: { active: precheckActive, id: precheckId },
    autoRecovery: action === 'start',
  };
}

/**
 * Cronjob listing — prints both crontabs:
 *   • User crontab (`crontab -l`)
 *   • Root crontab (`sudo crontab -l`)
 *
 * Routing: we use `execBatchAsSudo`, which transparently primes sudo's
 * credential cache from the base64-stored password in SQLite. After priming,
 * `sudo -n crontab -l` works without ever putting the password on the command
 * line. If no sudo password has been seeded, the helper falls back to plain
 * `execBatch`, in which case the root crontab will only succeed if the SSH
 * user is already root or has a NOPASSWD sudoers entry.
 *
 * `/etc/crontab` and `/etc/cron.d/*` are also returned for completeness.
 */
export async function getCrontab(device) {
  const raw = await execBatchAsSudo(device, {
    user: 'crontab -l 2>/dev/null || true',
    root: 'sudo -n crontab -l 2>/dev/null || true',
    whoami: 'whoami 2>/dev/null || true',
    system: 'cat /etc/crontab 2>/dev/null || true',
    daily: 'ls -1 /etc/cron.d 2>/dev/null || true',
  });

  const sshUser = (raw.whoami.stdout || '').trim() || (device.ssh_user || 'unknown');
  return {
    sshUser,
    userCrontab: raw.user.stdout || '',
    rootCrontab: raw.root.stdout || '',
    systemCrontab: raw.system.stdout || '',
    cronDFiles: (raw.daily.stdout || '').trim().split('\n').filter(Boolean),
  };
}
