/**
 * Pure parsing helpers — no side effects. Easy to unit-test.
 * Each function takes the raw stdout of a shell command (or HTML body for
 * Digipos) and returns a normalized JS object.
 */

/** Convert strings like "12.34 GB", "512 MB", "1,234 KB" into bytes. */
export function parseSizeToBytes(str) {
  if (str == null) return 0;
  const m = String(str).trim().match(/^([\d.,]+)\s*([KMGTP]?I?B|B)?$/i);
  if (!m) return 0;
  const val = parseFloat(m[1].replace(/,/g, ''));
  const unit = (m[2] || 'B').toUpperCase().replace('I', '');
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4, PB: 1024 ** 5 }[unit] ?? 1;
  return Math.round(val * mult);
}

export function bytesToHuman(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

/**
 * Parse `top -bn1` output for a single snapshot of CPU/RAM.
 * Extracts:
 *   - CPU % (100 - idle)
 *   - MEM total / used in bytes
 *   - Load averages
 */
export function parseTop(stdout) {
  if (!stdout) return null;
  const cpuIdleMatch = stdout.match(/%Cpu\(s\):.*?([\d.]+)\s*id/);
  const cpuIdle = cpuIdleMatch ? parseFloat(cpuIdleMatch[1]) : null;
  const cpuPct = cpuIdle != null ? Math.max(0, Math.min(100, 100 - cpuIdle)) : null;

  // "MiB Mem : 7983.4 total, 1234.5 free, 2345.6 used, 4403.3 buff/cache"
  const memMatch = stdout.match(/(Ki|Mi|Gi)B\s*Mem\s*:\s*([\d.]+)\s*total.*?([\d.]+)\s*used/i);
  let memTotalMB = null;
  let memUsedMB = null;
  if (memMatch) {
    const unitMult = { Ki: 1 / 1024, Mi: 1, Gi: 1024 }[memMatch[1]] || 1;
    memTotalMB = parseFloat(memMatch[2]) * unitMult;
    memUsedMB = parseFloat(memMatch[3]) * unitMult;
  }

  const loadMatch = stdout.match(/load average:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  const load = loadMatch ? loadMatch.slice(1, 4).map(parseFloat) : null;

  return {
    cpuPct,
    memTotalMB: memTotalMB != null ? Math.round(memTotalMB) : null,
    memUsedMB: memUsedMB != null ? Math.round(memUsedMB) : null,
    memPct:
      memTotalMB && memUsedMB ? Math.round((memUsedMB / memTotalMB) * 1000) / 10 : null,
    load,
  };
}

/**
 * Parse `nproc` to get core count.
 */
export function parseNproc(stdout) {
  const n = parseInt(String(stdout || '').trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a one-line "NN.NN%" output (e.g. from
 *   `top -bn1 | grep "Cpu(s)" | awk '{print 100 - $8"%"}'`
 *   `free | awk '/Mem:/ {printf("%.2f%%\n", $3/$2 * 100)}'`
 * ) into a number 0..100, rounded to 2 decimals. Returns null on bad input.
 */
export function parsePctLine(stdout) {
  if (stdout == null) return null;
  const m = String(stdout).match(/(-?\d+(?:\.\d+)?)\s*%?/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100));
}

/**
 * Parse a `free -h` display line of the form:
 *   "3.1G / 7.6G (40.72%)"
 * produced by:
 *   LC_ALL=C free -h | awk '/^Mem:/ {
 *     used=$3; total=$2;
 *     gsub(/i$/, "", used); gsub(/i$/, "", total);
 *     printf("%s / %s (%.2f%%)\n", used, total, $3/$2*100);
 *   }'
 *
 * Returns { display, used, total, percent } or null on bad input.
 * Tolerates `Gi`/`Mi` suffix from `free -h` (some awk pipelines leave it in).
 */
export function parseRamDisplay(stdout) {
  if (!stdout) return null;
  const line = String(stdout).trim().split('\n').pop()?.trim() || '';
  if (!line) return null;
  // Accept "3.1G / 7.6G (40.72%)", "3.1Gi / 7.6Gi (40,72%)", etc.
  const m = line.match(
    /^(\S+?)i?\s*\/\s*(\S+?)i?\s*\(\s*(-?\d+(?:[.,]\d+)?)\s*%\s*\)\s*$/,
  );
  if (!m) return { display: line, used: null, total: null, percent: null };
  const percent = parseFloat(m[3].replace(',', '.'));
  return {
    display: `${m[1]} / ${m[2]} (${percent.toFixed(2)}%)`,
    used: m[1],
    total: m[2],
    percent: Number.isFinite(percent)
      ? Math.max(0, Math.min(100, Math.round(percent * 100) / 100))
      : null,
  };
}

/**
 * Parse the extended `free` one-liner that emits "PCT USED TOTAL", produced by:
 *   free -m | awk '/Mem:/ {printf("%.2f %d %d\n", $3/$2 * 100, $3, $2)}'
 *
 * Returns { percent, usedMB, totalMB } or null on bad input.
 */
export function parseFreeLine(stdout) {
  if (!stdout) return null;
  const line = String(stdout).trim().split('\n')[0] || '';
  const m = line.match(/^([\d.]+)\s+(\d+)\s+(\d+)\s*$/);
  if (!m) return null;
  const percent = parseFloat(m[1]);
  const usedMB = parseInt(m[2], 10);
  const totalMB = parseInt(m[3], 10);
  if (![percent, usedMB, totalMB].every(Number.isFinite)) return null;
  return {
    percent: Math.max(0, Math.min(100, Math.round(percent * 100) / 100)),
    usedMB,
    totalMB,
  };
}

/**
 * Parse the simplified single-line `df -h /` output produced by
 *   `df -h / | awk 'NR==2 {print $3 " / " $2 " (" $5 ")"}'`
 *
 * Example input:  "12G / 50G (24%)"
 * Returns: { mount, used, total, percent, display } or null.
 */
export function parseDfRootLine(stdout) {
  if (!stdout) return null;
  const line = String(stdout).trim().split('\n')[0] || '';
  if (!line) return null;
  const m = line.match(/^(\S+)\s*\/\s*(\S+)\s*\((-?\d+(?:\.\d+)?)\s*%\)\s*$/);
  if (!m) return { mount: '/', used: null, total: null, percent: null, display: line };
  return {
    mount: '/',
    used: m[1],
    total: m[2],
    percent: Math.max(0, Math.min(100, parseFloat(m[3]))),
    display: line,
  };
}

/**
 * Parse `df -B1 --output=source,target,fstype,size,used,avail` rows.
 * Returns an array of { source, mount, fstype, sizeBytes, usedBytes, availBytes, usedPct }
 * Filters out tmpfs / devtmpfs / overlay / squashfs noise.
 */
export function parseDf(stdout) {
  if (!stdout) return [];
  const skipFs = new Set(['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'proc', 'sysfs', 'cgroup', 'cgroup2']);
  const lines = stdout.trim().split('\n').slice(1);
  const out = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [source, mount, fstype, size, used, avail] = parts;
    if (skipFs.has(fstype)) continue;
    const sizeBytes = parseInt(size, 10);
    const usedBytes = parseInt(used, 10);
    const availBytes = parseInt(avail, 10);
    if (!sizeBytes) continue;
    out.push({
      source,
      mount,
      fstype,
      sizeBytes,
      usedBytes,
      availBytes,
      usedPct: Math.round((usedBytes / sizeBytes) * 1000) / 10,
    });
  }
  return out;
}

/**
 * Parse `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`
 */
export function parseNvidiaSmi(stdout) {
  if (!stdout) return [];
  return stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [util, memUsed, memTotal] = line.split(',').map((s) => parseFloat(s.trim()));
      if (![util, memUsed, memTotal].every(Number.isFinite)) return null;
      return {
        utilPct: util,
        memUsedMB: memUsed,
        memTotalMB: memTotal,
        memPct: memTotal ? Math.round((memUsed / memTotal) * 1000) / 10 : null,
      };
    })
    .filter(Boolean);
}

/**
 * Parse `/proc/net/dev` to get cumulative RX/TX bytes per interface.
 * Returns { [iface]: { rxBytes, txBytes } }
 */
export function parseProcNetDev(stdout) {
  if (!stdout) return {};
  const out = {};
  const lines = stdout.split('\n').slice(2);
  for (const line of lines) {
    const [ifacePart, rest] = line.split(':');
    if (!rest) continue;
    const iface = ifacePart.trim();
    const cols = rest.trim().split(/\s+/);
    if (cols.length < 16) continue;
    out[iface] = {
      rxBytes: parseInt(cols[0], 10) || 0,
      txBytes: parseInt(cols[8], 10) || 0,
    };
  }
  return out;
}

/**
 * Compute sent/received deltas between two /proc/net/dev samples.
 * Bytes in the second sample minus the first, clamped at zero (handles counter resets).
 */
export function diffNetDev(prev, curr) {
  const result = {};
  for (const iface of Object.keys(curr)) {
    const p = prev[iface] || { rxBytes: 0, txBytes: 0 };
    const c = curr[iface];
    result[iface] = {
      rxBytes: Math.max(0, c.rxBytes - p.rxBytes),
      txBytes: Math.max(0, c.txBytes - p.txBytes),
    };
  }
  return result;
}

/**
 * Parse `docker ps --format '{{.ID}}|{{.Image}}|{{.Names}}|{{.Status}}'`.
 */
export function parseDockerPs(stdout) {
  if (!stdout) return [];
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, image, name, status] = line.split('|');
      return { id, image, name, status };
    });
}

/**
 * Parse `systemctl is-active <unit>`.
 */
export function parseSystemctlActive(stdout) {
  const s = String(stdout || '').trim();
  return { active: s === 'active', raw: s };
}

/**
 * Parse AnyDesk ID from `anydesk --get-id`. Returns null if not installed.
 */
export function parseAnydeskId(stdout) {
  if (!stdout) return null;
  const m = String(stdout).match(/\b(\d{6,})\b/);
  return m ? m[1] : null;
}

/**
 * Extract Digipos quota from HTML body.
 * Multi-strategy: tries __NEXT_DATA__ JSON first, then __INITIAL_STATE__,
 * then falls back to scraping visible "Sisa Kuota / Total Kuota / MSISDN" text.
 * Returns null if no recognizable data was found.
 */
export function parseDigiposHtml(html) {
  if (!html) return null;

  const jsonBlob = extractEmbeddedJson(html);
  if (jsonBlob) {
    const v = pickQuotaFromObject(jsonBlob);
    if (v) return v;
  }

  const remain =
    _firstMatch(html, /sisa\s+kuota[^<]*<[^>]*>\s*([\d.,]+\s*(?:KB|MB|GB|TB))/i) ||
    _firstMatch(html, /remaining[^<]*<[^>]*>\s*([\d.,]+\s*(?:KB|MB|GB|TB))/i);
  const total =
    _firstMatch(html, /total\s+kuota[^<]*<[^>]*>\s*([\d.,]+\s*(?:KB|MB|GB|TB))/i) || null;
  const msisdn = _firstMatch(html, /\b(08\d{8,12})\b/);
  const expires = _firstMatch(
    html,
    /(?:expires?|aktif\s+sampai|masa\s+aktif)[^<]*<[^>]*>\s*([^<]{6,40})/i,
  );
  const label = _firstMatch(html, /(kuota\s+utama|kuota\s+internet)/i);

  if (!remain && !total && !msisdn) return null;

  return {
    msisdn: msisdn || null,
    quotaLabel: label ? label.trim() : null,
    quotaRemainBytes: remain ? parseSizeToBytes(remain) : null,
    quotaTotalBytes: total ? parseSizeToBytes(total) : null,
    expiresAt: expires ? expires.trim() : null,
    source: 'html',
  };
}

function _firstMatch(str, re) {
  const m = str.match(re);
  return m ? m[1] : null;
}

function extractEmbeddedJson(html) {
  const next = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (next) {
    try {
      return JSON.parse(next[1]);
    } catch {
      /* ignore */
    }
  }
  const initial = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/);
  if (initial) {
    try {
      return JSON.parse(initial[1]);
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Walk a JSON tree for keys that smell like quota / msisdn / expiry.
 */
export function pickQuotaFromObject(root) {
  const wanted = {
    remain: ['quotaRemain', 'sisaKuota', 'remaining', 'remainingQuota'],
    total: ['quotaTotal', 'totalKuota', 'totalQuota'],
    msisdn: ['msisdn', 'nomorKartu', 'phoneNumber'],
    expires: ['expiresAt', 'expiredDate', 'masaAktif', 'activeUntil'],
    label: ['packageName', 'namaPaket', 'quotaLabel'],
  };

  const found = {};
  const visit = (node, depth = 0) => {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      node.forEach((n) => visit(n, depth + 1));
      return;
    }
    if (typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      for (const [field, aliases] of Object.entries(wanted)) {
        if (
          aliases.includes(k) &&
          found[field] == null &&
          (typeof v === 'string' || typeof v === 'number')
        ) {
          found[field] = v;
        }
      }
      if (v && typeof v === 'object') visit(v, depth + 1);
    }
  };
  visit(root);

  if (!found.remain && !found.total && !found.msisdn) return null;
  return {
    msisdn: found.msisdn ? String(found.msisdn) : null,
    quotaLabel: found.label ? String(found.label) : null,
    quotaRemainBytes: found.remain != null ? parseSizeToBytes(String(found.remain)) : null,
    quotaTotalBytes: found.total != null ? parseSizeToBytes(String(found.total)) : null,
    expiresAt: found.expires ? String(found.expires) : null,
    source: 'json',
  };
}

/**
 * Parse `nethogs -t -c N` output. We take the LAST refresh block
 * (most stable) and sum per-process rows. Each data row looks like:
 *   program/pid/uid  sent_kb_s  recv_kb_s
 */
export function parseNethogs(stdout) {
  if (!stdout) return { processes: [], totals: { sentKBs: 0, recvKBs: 0 } };
  const blocks = stdout.split(/Refreshing:/g);
  const last = blocks[blocks.length - 1] || '';
  const rows = [];
  for (const raw of last.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(.+?)\s+([\d.]+)\s+([\d.]+)$/);
    if (!m) continue;
    const [, prog, sent, recv] = m;
    rows.push({
      program: prog,
      sentKBs: parseFloat(sent),
      recvKBs: parseFloat(recv),
    });
  }
  const totals = rows.reduce(
    (acc, r) => ({
      sentKBs: acc.sentKBs + (r.sentKBs || 0),
      recvKBs: acc.recvKBs + (r.recvKBs || 0),
    }),
    { sentKBs: 0, recvKBs: 0 },
  );
  return { processes: rows, totals };
}

/**
 * Parse crontab -l output. Drops comments and blank lines.
 * Returns an array of { raw, schedule, command }.
 */
export function parseCrontab(stdout) {
  if (!stdout) return [];
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((raw) => {
      // Cron lines are either `m h dom mon dow command` (user crontab) or
      // `m h dom mon dow user command` (system crontab). Assume user-crontab here.
      const parts = raw.split(/\s+/);
      if (parts.length < 6) return { raw, schedule: null, command: raw };
      return {
        raw,
        schedule: parts.slice(0, 5).join(' '),
        command: parts.slice(5).join(' '),
      };
    });
}
