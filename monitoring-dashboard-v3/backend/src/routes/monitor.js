import { Router } from 'express';
import { z } from 'zod';
import { stmts } from '../db/database.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import { cacheGet, metricsKey } from '../utils/cache.js';
import {
  pollOneDevice,
  pollDigiposForDevice,
  reachOneDevice,
  networkOneDevice,
  tickAll,
} from '../services/pollerService.js';
import { getCrontab, restartAnydesk } from '../services/utilizationMonitor.js';
import { getSummary } from '../services/summaryService.js';
import { nethogsSample } from '../services/networkMonitor.js';
import { getDeviceUsage } from '../services/networkAggregator.js';
import { getDigipos, getDigiposMany } from '../services/digiposService.js';
import { execBatchAsSudo } from '../services/sudoExecutor.js';
import { getSudoPasswordForDevice } from '../db/credentials.js';
import { getPm2StatusRaw, getDockerPsRaw } from '../services/processMonitor.js';

const router = Router();

function requireDevice(req) {
  const id = Number(req.params.id);
  const device = stmts.getDevice.get(id);
  if (!device) {
    const err = new Error('device not found');
    err.status = 404;
    throw err;
  }
  return device;
}

// GET /api/monitor/:id — latest cached snapshot (fast, no SSH)
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const snap = cacheGet(metricsKey(device.id));
    if (snap) return res.json(snap);
    // Cold cache: poll on demand so the caller gets something.
    const fresh = await pollOneDevice(device);
    res.json(fresh);
  }),
);

// POST /api/monitor/:id/refresh — per-device "Refresh All" trigger.
// Runs reach + network + metrics + digipos for THIS device in parallel and
// returns the merged snapshot. Used by the per-card "↻ Refresh All" button so
// an operator can refresh one branch without touching the others.
router.post(
  '/:id/refresh',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const t0 = Date.now();
    const [reachR, networkR, metricsR, digiposR] = await Promise.allSettled([
      reachOneDevice(device),
      networkOneDevice(device),
      pollOneDevice(device),
      pollDigiposForDevice(device),
    ]);
    // pollOneDevice merges with whatever reach + network wrote, so the cached
    // snapshot already has those fields. Re-read it so the response is the
    // single source of truth the GUI also gets from /api/monitor.
    const fresh = (metricsR.status === 'fulfilled' ? metricsR.value : null) || {};
    res.json({
      ...fresh,
      refreshSummary: {
        reach: reachR.status,
        network: networkR.status,
        metrics: metricsR.status,
        digipos: digiposR.status,
        durationMs: Date.now() - t0,
        ranAt: new Date().toISOString(),
      },
    });
  }),
);

// POST /api/monitor/refresh-all — global trigger button. Runs the reach,
// metrics, and digipos ticks for every device in parallel and waits for all
// three to settle. Cheap-but-not-free; tag the action log so abuse is visible.
router.post(
  '/refresh-all',
  asyncHandler(async (_req, res) => {
    const summary = await tickAll();
    res.json({ ok: true, ...summary });
  }),
);

// GET /api/monitor/:id/usage — daily / hourly network usage aggregation
router.get(
  '/:id/usage',
  validate(z.object({ days: z.coerce.number().int().min(1).max(30).optional() }), 'query'),
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const days = req.query.days || 7;
    res.json(getDeviceUsage(device.id, { days }));
  }),
);

// GET /api/monitor/:id/cronjobs
router.get(
  '/:id/cronjobs',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    res.json(await getCrontab(device));
  }),
);

// GET /api/monitor/:id/summary — compact JSON: ram / ssd / docker_total /
// cron_user / cron_root. Uses a sudo password stored (base64) in SQLite to
// run privileged commands. The password is never logged or returned.
router.get(
  '/:id/summary',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    res.json(await getSummary(device));
  }),
);

// POST /api/monitor/:id/anydesk/restart
// Simple endpoint: backend unconditionally runs `sudo service <unit> restart`
// (with `systemctl restart` fallback) regardless of current status / ID. The
// previous precheck + auto-recovery branching was removed per operator request.
router.post(
  '/:id/anydesk/restart',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const result = await restartAnydesk(device);
    stmts.insertAction.run({
      device_id: device.id,
      action: 'anydesk.restart',
      actor: null,
      success: result.code === 0 ? 1 : 0,
      stdout: (result.stdout || '').slice(0, 4000),
      stderr: (result.stderr || '').slice(0, 4000),
    });
    res.json(result);
  }),
);

// GET /api/monitor/:id/nethogs?seconds=3 — on-demand process breakdown
router.get(
  '/:id/nethogs',
  validate(z.object({ seconds: z.coerce.number().int().min(1).max(30).optional() }), 'query'),
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const result = await nethogsSample(device, { seconds: req.query.seconds });
    res.json(result);
  }),
);

// GET /api/monitor/:id/digipos — all codes for this device
router.get(
  '/:id/digipos',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    let codes;
    try {
      codes = JSON.parse(device.digipos_codes || '[]');
    } catch {
      codes = [];
    }
    if (!codes.length) return res.json({});
    res.json(await getDigiposMany(codes, { deviceId: device.id }));
  }),
);

// POST /api/monitor/:id/digipos/refresh — bypass cache
router.post(
  '/:id/digipos/refresh',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const out = await pollDigiposForDevice(device);
    res.json(out);
  }),
);

// GET /api/digipos?code=XYZ — ad-hoc lookup (not tied to a device)
router.get(
  '/digipos/lookup',
  validate(z.object({ code: z.string().min(1).max(128) }), 'query'),
  asyncHandler(async (req, res) => {
    const record = await getDigipos(req.query.code);
    res.json(record);
  }),
);

// GET /api/monitor/:id/sudo/info — diagnostics for the stored sudo password.
// Returns whether one is configured + its byte length. The plaintext value
// is NEVER returned over HTTP. To inspect the actual decoded value (dev only)
// query SQLite directly — see README → "Compact summary endpoint".
router.get(
  '/:id/sudo/info',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const pwd = getSudoPasswordForDevice(device);
    const source = device.sudo_password_enc
      ? 'device'
      : pwd
      ? 'global'
      : 'none';
    res.json({
      configured: !!pwd,
      length: pwd ? pwd.length : 0,
      source, // 'device' | 'global' (legacy CLI seed) | 'none'
    });
  }),
);

// POST /api/monitor/:id/sudo/test — runs `sudo docker ps -q | wc -l` exactly
// once, with the stored password fed via SSH stdin. Returns clear success/
// failure plus the actual command output so the operator can verify the
// password is correct. Distinguishes:
//   • 401 — sudo authentication failed (password wrong / sudoers refuses)
//   • 412 — no sudo password configured for this device
//   • 200 ok=true — command ran; dockerCount tells you the real count
//   • 200 ok=false — command exited non-zero (docker not installed, etc.)
router.post(
  '/:id/sudo/test',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const t0 = Date.now();
    // We split docker into THREE commands so we can disambiguate the result:
    //   • dockerCount   — sudo -n docker ps -q | wc -l   (NO 2>&1)
    //                     If sudo silently fails, count will be 0 and the
    //                     "sudo: a password is required" error lands in stderr
    //                     instead of poisoning the count.
    //   • dockerRaw     — sudo -n docker ps -q  (separate stderr)
    //                     Lets us inspect the actual sudo error message.
    //   • dockerNoSudo  — docker ps -q | wc -l  (baseline without sudo)
    //                     Shows what a non-privileged docker call sees, which
    //                     is useful when the SSH user is in the docker group.
    const result = await execBatchAsSudo(
      device,
      {
        dockerCount:  'sudo -n docker ps -q | wc -l',
        dockerRaw:    'sudo -n docker ps -q',
        dockerNoSudo: 'docker ps -q 2>/dev/null | wc -l',
        whoami:       'whoami',
        sudoCheck:    'sudo -n -l 2>&1 | head -n 5',
      },
      { requireSudo: true, timeoutMs: 20_000 },
    );
    const dur = Date.now() - t0;

    const countStr = (result.dockerCount?.stdout || '').trim();
    const count = parseInt(countStr, 10);
    const rawStderr = (result.dockerRaw?.stderr || '').trim();
    const rawCode = result.dockerRaw?.code ?? -1;
    const noSudoCountStr = (result.dockerNoSudo?.stdout || '').trim();
    const noSudoCount = parseInt(noSudoCountStr, 10);

    // sudo really worked iff dockerRaw exited 0 AND no auth error in its stderr.
    const sudoActuallyWorked =
      rawCode === 0 && !/password is required|incorrect password/i.test(rawStderr);

    res.json({
      ok: sudoActuallyWorked,
      dockerCount: Number.isFinite(count) ? count : null,
      dockerStdout: countStr,
      dockerStderr: rawStderr.slice(0, 500),
      dockerCountWithoutSudo: Number.isFinite(noSudoCount) ? noSudoCount : null,
      whoami: (result.whoami?.stdout || '').trim(),
      sudoNonInteractive: (result.sudoCheck?.stdout || '').slice(0, 500),
      durationMs: dur,
    });
  }),
);

// GET /api/monitor/:id/pm2/status — raw `sudo pm2 status` output for the
// "click PM2 counter" modal in the GUI. Returns the table the operator sees
// in their terminal (ANSI codes stripped). Pre-checks several pm2 binary
// paths so nvm / global / local installs all work.
router.get(
  '/:id/pm2/status',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const result = await getPm2StatusRaw(device);
    res.json({
      command: 'sudo pm2 status',
      ...result,
    });
  }),
);

// GET /api/monitor/:id/docker/ps — raw `sudo docker ps` output for the
// "click Docker counter" modal. Stderr is merged into stdout so messages
// like "permission denied" appear inline (matches paste-into-terminal UX).
router.get(
  '/:id/docker/ps',
  asyncHandler(async (req, res) => {
    const device = requireDevice(req);
    const result = await getDockerPsRaw(device);
    res.json({
      command: 'sudo docker ps',
      ...result,
    });
  }),
);

// GET /api/monitor — summary across all devices (for dashboard overview)
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const devices = stmts.listDevices.all();
    const rows = devices.map((d) => {
      const snap = cacheGet(metricsKey(d.id)) || null;
      return {
        id: d.id,
        projectName: d.project_name,
        location: d.location,
        vpnIp: d.vpn_ip,
        snapshot: snap,
      };
    });
    res.json(rows);
  }),
);

export default router;
