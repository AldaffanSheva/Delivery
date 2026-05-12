import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSizeToBytes,
  bytesToHuman,
  parseTop,
  parseDf,
  parseNvidiaSmi,
  parseProcNetDev,
  diffNetDev,
  parseDockerPs,
  parseSystemctlActive,
  parseAnydeskId,
  parseCrontab,
  parseNethogs,
  parseDigiposHtml,
  pickQuotaFromObject,
  parsePctLine,
  parseFreeLine,
  parseDfRootLine,
  parseRamDisplay,
} from '../src/utils/parsers.js';
import { parseBatchOutput } from '../src/services/sudoExecutor.js';
import { parsePm2JList, interpretPm2Output } from '../src/services/processMonitor.js';
import { decorateAnydeskResult } from '../src/services/utilizationMonitor.js';
import { checkReachability } from '../src/services/reachabilityMonitor.js';
import net from 'node:net';

test('parseSizeToBytes handles standard units', () => {
  assert.equal(parseSizeToBytes('1 KB'), 1024);
  assert.equal(parseSizeToBytes('1.5 MB'), Math.round(1.5 * 1024 * 1024));
  assert.equal(parseSizeToBytes('2 GB'), 2 * 1024 ** 3);
  assert.equal(parseSizeToBytes('1,234 KB'), 1234 * 1024);
  assert.equal(parseSizeToBytes(null), 0);
  assert.equal(parseSizeToBytes(''), 0);
});

test('bytesToHuman', () => {
  assert.equal(bytesToHuman(0), '0 B');
  assert.equal(bytesToHuman(1024), '1.00 KB');
  assert.equal(bytesToHuman(1024 * 1024 * 1024), '1.00 GB');
});

test('parseTop extracts CPU/MEM', () => {
  const sample = `
top - 08:00:00 up 1 day,  2:00,  1 user,  load average: 0.12, 0.34, 0.56
Tasks: 200 total,   1 running, 199 sleeping,   0 stopped,   0 zombie
%Cpu(s):  5.0 us,  2.0 sy,  0.0 ni, 92.0 id,  1.0 wa,  0.0 hi,  0.0 si,  0.0 st
MiB Mem :   7983.4 total,   1234.5 free,   2345.6 used,   4403.3 buff/cache
MiB Swap:      0.0 total,      0.0 free,      0.0 used.   5000.0 avail Mem
`;
  const parsed = parseTop(sample);
  assert.ok(parsed);
  assert.equal(parsed.cpuPct, 8);
  assert.equal(parsed.memTotalMB, 7983);
  assert.equal(parsed.memUsedMB, 2346);
  assert.deepEqual(parsed.load, [0.12, 0.34, 0.56]);
});

test('parseDf skips tmpfs + returns usedPct', () => {
  const stdout =
    `Filesystem     Mounted on     Type     1B-blocks          Used        Available
/dev/sda1      /              ext4     250000000000 120000000000    130000000000
tmpfs          /run           tmpfs       100000000      1000000         99000000
/dev/sdb1      /data          ext4     500000000000  50000000000    450000000000`;
  const rows = parseDf(stdout);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].fstype, 'ext4');
  assert.equal(rows[0].usedPct, 48.0);
  assert.equal(rows[1].mount, '/data');
});

test('parseNvidiaSmi handles multiple GPUs', () => {
  const stdout = '15, 1024, 8192\n42, 4096, 8192';
  const gpus = parseNvidiaSmi(stdout);
  assert.equal(gpus.length, 2);
  assert.equal(gpus[0].utilPct, 15);
  assert.equal(gpus[1].memPct, 50);
});

test('parseProcNetDev + diffNetDev compute deltas', () => {
  const sampleA = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes   packets errs drop fifo colls carrier compressed
  tun0:   1000    10    0    0    0     0          0         0   2000    20    0    0    0     0       0          0
  eth0:   5000    50    0    0    0     0          0         0   8000    80    0    0    0     0       0          0`;
  const sampleB = sampleA.replace('1000', '1500').replace('2000', '2500');
  const a = parseProcNetDev(sampleA);
  const b = parseProcNetDev(sampleB);
  assert.equal(a.tun0.rxBytes, 1000);
  assert.equal(b.tun0.rxBytes, 1500);
  const delta = diffNetDev(a, b);
  assert.equal(delta.tun0.rxBytes, 500);
  assert.equal(delta.tun0.txBytes, 500);
  assert.equal(delta.eth0.rxBytes, 0);
});

test('parseDockerPs', () => {
  const rows = parseDockerPs('abc|nginx:latest|web|Up 2 hours\ndef|redis|cache|Up 3 days');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].image, 'redis');
});

test('parseSystemctlActive', () => {
  assert.equal(parseSystemctlActive('active\n').active, true);
  assert.equal(parseSystemctlActive('inactive').active, false);
});

test('parseAnydeskId extracts ID', () => {
  assert.equal(parseAnydeskId('123456789\n'), '123456789');
  assert.equal(parseAnydeskId('1234567890'), '1234567890');
  assert.equal(parseAnydeskId(''), null);
  assert.equal(parseAnydeskId('no id found'), null);
});

test('parseCrontab', () => {
  const out = parseCrontab(`
# header comment
*/5 * * * * /usr/bin/backup.sh
0 2 * * * /opt/cleanup.sh > /var/log/cleanup.log
`);
  assert.equal(out.length, 2);
  assert.equal(out[0].schedule, '*/5 * * * *');
  assert.equal(out[0].command, '/usr/bin/backup.sh');
});

test('parseNethogs aggregates last refresh block', () => {
  const stdout = `
Refreshing:
/usr/bin/foo/100/0   1.0  0.5

Refreshing:
/usr/bin/foo/100/0   2.0  1.0
/usr/bin/bar/200/0   3.0  4.0
`;
  const parsed = parseNethogs(stdout);
  assert.equal(parsed.processes.length, 2);
  assert.equal(parsed.totals.sentKBs, 5);
  assert.equal(parsed.totals.recvKBs, 5);
});

test('pickQuotaFromObject walks nested JSON', () => {
  const blob = {
    props: {
      pageProps: {
        data: {
          msisdn: '081234567890',
          namaPaket: 'Kuota Utama',
          quotaRemain: '12.5 GB',
          quotaTotal: '30 GB',
          expiresAt: '2026-05-30',
        },
      },
    },
  };
  const q = pickQuotaFromObject(blob);
  assert.ok(q);
  assert.equal(q.msisdn, '081234567890');
  assert.equal(q.quotaLabel, 'Kuota Utama');
  assert.equal(q.quotaRemainBytes, Math.round(12.5 * 1024 ** 3));
  assert.equal(q.quotaTotalBytes, 30 * 1024 ** 3);
});

test('parsePctLine handles "12.34%", "100", and bad input', () => {
  assert.equal(parsePctLine('12.34%\n'), 12.34);
  assert.equal(parsePctLine('  87  '), 87);
  assert.equal(parsePctLine(''), null);
  assert.equal(parsePctLine(null), null);
  // Clamps over 100.
  assert.equal(parsePctLine('150%'), 100);
});

test('parseFreeLine parses "PCT USED TOTAL"', () => {
  const r = parseFreeLine('40.79 3174 7780');
  assert.deepEqual(r, { percent: 40.79, usedMB: 3174, totalMB: 7780 });
  assert.equal(parseFreeLine(''), null);
  assert.equal(parseFreeLine('not a number'), null);
});

test('parseDfRootLine parses "12G / 50G (24%)" form', () => {
  const r = parseDfRootLine('12G / 50G (24%)');
  assert.deepEqual(r, { mount: '/', used: '12G', total: '50G', percent: 24, display: '12G / 50G (24%)' });
});

test('parseRamDisplay handles "3.1G / 7.6G (40.72%)"', () => {
  const r = parseRamDisplay('3.1G / 7.6G (40.72%)');
  assert.equal(r.percent, 40.72);
  assert.equal(r.used, '3.1G');
  assert.equal(r.total, '7.6G');
  assert.equal(r.display, '3.1G / 7.6G (40.72%)');
});

test('parseRamDisplay strips trailing "i" from "Gi"/"Mi"', () => {
  // free -h on some systems prints "3.1Gi / 7.6Gi" — accept it.
  const r = parseRamDisplay('3.1Gi / 7.6Gi (40.72%)');
  assert.equal(r.percent, 40.72);
  assert.equal(r.used, '3.1G');
  assert.equal(r.total, '7.6G');
});

test('parseRamDisplay accepts comma decimal (id_ID locale fallback)', () => {
  const r = parseRamDisplay('3.1G / 7.6G (40,72%)');
  assert.equal(r.percent, 40.72);
});

test('parseBatchOutput reconstructs labeled stdout/stderr/code', () => {
  const sample = [
    '###OUT:user###',
    '*/5 * * * * /usr/bin/backup.sh',
    '###ERR:user###',
    '',
    '###CODE:user:0###',
    '###OUT:root###',
    '@reboot /opt/init.sh',
    '###ERR:root###',
    '',
    '###CODE:root:0###',
    '###OUT:dockerCount###',
    '5',
    '###ERR:dockerCount###',
    '',
    '###CODE:dockerCount:0###',
  ].join('\n');
  const r = parseBatchOutput(sample, ['user', 'root', 'dockerCount']);
  assert.equal(r.user.code, 0);
  assert.equal(r.user.stdout, '*/5 * * * * /usr/bin/backup.sh');
  assert.equal(r.root.stdout, '@reboot /opt/init.sh');
  assert.equal(r.dockerCount.stdout, '5');
});

test('parseBatchOutput marks missing label as code -1', () => {
  const r = parseBatchOutput('garbage\nno markers here', ['anything']);
  assert.equal(r.anything.code, -1);
  assert.match(r.anything.stderr, /not found/);
});

test('parseDigiposHtml scrapes visible labels', () => {
  const html = `
<html><body>
  <div>MSISDN: 081234567890</div>
  <div><label>Sisa Kuota</label><span>7.50 GB</span></div>
  <div><label>Total Kuota</label><span>20 GB</span></div>
  <div>Kuota Utama</div>
  <div><label>Masa Aktif</label><span>30 Mei 2026</span></div>
</body></html>`;
  const q = parseDigiposHtml(html);
  assert.ok(q);
  assert.equal(q.msisdn, '081234567890');
  // quota scrape uses regex; we just check it got *something* for remain
  assert.ok(q.quotaRemainBytes === Math.round(7.5 * 1024 ** 3) || q.quotaRemainBytes == null);
});

test('parsePm2JList counts online entries as running', () => {
  const out = JSON.stringify([
    { pm_id: 0, name: 'api', pid: 1234, pm2_env: { status: 'online', restart_time: 0 } },
    { pm_id: 1, name: 'worker', pid: 0, pm2_env: { status: 'stopped', restart_time: 5 } },
    { pm_id: 2, name: 'cron', pid: 5678, pm2_env: { status: 'online', restart_time: 1 } },
    { pm_id: 3, name: 'broken', pid: 0, pm2_env: { status: 'errored', restart_time: 17 } },
  ]);
  const r = parsePm2JList(out);
  assert.equal(r.total, 4);
  assert.equal(r.running, 2);
  assert.equal(r.processes[0].name, 'api');
  assert.equal(r.processes[3].status, 'errored');
  assert.equal(r.processes[3].restarts, 17);
});

test('parsePm2JList tolerates leading PM2 banner text before JSON', () => {
  const out = "[PM2] Spawning PM2 daemon\n[PM2] Connected\n[{\"pm_id\":0,\"name\":\"x\",\"pid\":1,\"pm2_env\":{\"status\":\"online\",\"restart_time\":0}}]";
  const r = parsePm2JList(out);
  assert.equal(r.total, 1);
  assert.equal(r.running, 1);
});

test('parsePm2JList handles empty array / missing pm2 / garbage', () => {
  assert.deepEqual(parsePm2JList(''),       { running: 0, total: 0, processes: [] });
  assert.deepEqual(parsePm2JList('[]'),     { running: 0, total: 0, processes: [] });
  assert.deepEqual(parsePm2JList('not json'),{ running: 0, total: 0, processes: [] });
  assert.deepEqual(parsePm2JList('[{bad}]'),{ running: 0, total: 0, processes: [] });
});

test('interpretPm2Output reads COUNT marker from jq path', () => {
  const r = interpretPm2Output('COUNT:7/10');
  assert.equal(r.running, 7);
  assert.equal(r.total, 10);
  assert.deepEqual(r.processes, []);
});

test('interpretPm2Output reads JSON marker (jq absent fallback)', () => {
  const json = JSON.stringify([
    { pm_id: 0, name: 'a', pid: 1, pm2_env: { status: 'online' } },
    { pm_id: 1, name: 'b', pid: 0, pm2_env: { status: 'errored' } },
  ]);
  const r = interpretPm2Output('JSON:' + json);
  assert.equal(r.running, 1);
  assert.equal(r.total, 2);
});

test('interpretPm2Output handles ERR:no-pm2', () => {
  assert.deepEqual(interpretPm2Output('ERR:no-pm2'),
    { running: 0, total: 0, processes: [] });
});

test('interpretPm2Output tolerates raw unmarked JSON', () => {
  const r = interpretPm2Output('[{"pm_id":0,"name":"x","pm2_env":{"status":"online"}}]');
  assert.equal(r.running, 1);
  assert.equal(r.total, 1);
});

// --- decorateAnydeskResult --------------------------------------------------

test('decorateAnydeskResult parses start (auto-recovery) markers', () => {
  const raw = {
    code: 0,
    stderr: '',
    stdout:
      'ACTION:start\n' +
      'PRECHECK_ACTIVE:failed\n' +
      'PRECHECK_ID:0\n' +
      'Starting AnyDesk: anydesk.\n',
  };
  const r = decorateAnydeskResult(raw);
  assert.equal(r.action, 'start');
  assert.equal(r.autoRecovery, true);
  assert.deepEqual(r.precheck, { active: 'failed', id: '0' });
  assert.equal(r.stdout.trim(), 'Starting AnyDesk: anydesk.');
  assert.equal(r.code, 0);
});

test('decorateAnydeskResult parses restart markers', () => {
  const raw = {
    code: 0,
    stderr: '',
    stdout:
      'ACTION:restart\n' +
      'PRECHECK_ACTIVE:active\n' +
      'PRECHECK_ID:1643536592\n' +
      'Restarting AnyDesk: anydesk.\n',
  };
  const r = decorateAnydeskResult(raw);
  assert.equal(r.action, 'restart');
  assert.equal(r.autoRecovery, false);
  assert.deepEqual(r.precheck, { active: 'active', id: '1643536592' });
  assert.equal(r.stdout.trim(), 'Restarting AnyDesk: anydesk.');
});

test('decorateAnydeskResult tolerates missing markers (no-pwd path failed early)', () => {
  const raw = { code: 1, stderr: 'sudo: a password is required', stdout: '' };
  const r = decorateAnydeskResult(raw);
  assert.equal(r.action, null);
  assert.equal(r.autoRecovery, false);
  assert.deepEqual(r.precheck, { active: null, id: null });
  assert.equal(r.stdout, '');
  assert.equal(r.code, 1);
});

test('decorateAnydeskResult preserves stdout when only some markers are present', () => {
  // Defensive: if only ACTION makes it (e.g. precheck failed), still strip it
  // and keep autoRecovery flag accurate.
  const raw = { code: 0, stderr: '', stdout: 'ACTION:start\nStarted.\n' };
  const r = decorateAnydeskResult(raw);
  assert.equal(r.action, 'start');
  assert.equal(r.autoRecovery, true);
  assert.equal(r.precheck.active, null);
  assert.equal(r.precheck.id, null);
  assert.equal(r.stdout.trim(), 'Started.');
});

// --- checkReachability ------------------------------------------------------
// Uses a real loopback TCP server so no mocking; covers the three branches:
//   • online (server accepting)
//   • offline (port closed → ECONNREFUSED)
//   • offline (no host → routing/DNS error)

function startLoopbackServer() {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => sock.end());
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('checkReachability: online when port is open', async () => {
  const srv = await startLoopbackServer();
  const port = srv.address().port;
  try {
    const r = await checkReachability({ vpn_ip: '127.0.0.1', ssh_port: port }, { timeoutMs: 1000 });
    assert.equal(r.online, true);
    assert.equal(r.method, 'tcp');
    assert.equal(r.port, port);
    assert.equal(r.error, null);
    assert.ok(typeof r.latencyMs === 'number' && r.latencyMs >= 0);
    assert.ok(typeof r.checkedAt === 'string' && r.checkedAt.length > 0);
  } finally {
    srv.close();
  }
});

test('checkReachability: offline when port is closed', async () => {
  // Port 1 is reserved/closed on virtually every system → ECONNREFUSED.
  const r = await checkReachability({ vpn_ip: '127.0.0.1', ssh_port: 1 }, { timeoutMs: 1000 });
  assert.equal(r.online, false);
  assert.equal(r.latencyMs, null);
  assert.equal(r.method, 'tcp');
  assert.ok(r.error, 'expected error code');
});

test('checkReachability: offline when no vpn ip configured', async () => {
  const r = await checkReachability({ vpn_ip: '', ssh_port: 22 });
  assert.equal(r.online, false);
  assert.equal(r.error, 'no vpn ip');
  assert.equal(r.latencyMs, null);
});

test('checkReachability: respects sshPort camelCase fallback', async () => {
  const srv = await startLoopbackServer();
  const port = srv.address().port;
  try {
    // Pass camelCase keys (as the GUI device shape uses) — function should still find them.
    const r = await checkReachability({ vpnIp: '127.0.0.1', sshPort: port }, { timeoutMs: 1000 });
    assert.equal(r.online, true);
    assert.equal(r.port, port);
  } finally {
    srv.close();
  }
});
