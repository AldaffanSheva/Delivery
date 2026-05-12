import { Router } from 'express';
import { z } from 'zod';
import db, { stmts } from '../db/database.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';
import { flushForDevice } from '../utils/cache.js';
import { disposeDevice } from '../services/sshExecutor.js';

const router = Router();

const DeviceInput = z.object({
  projectName: z.string().min(1).max(120),
  location: z.string().max(200).optional().nullable(),
  vpnIp: z
    .string()
    .min(7)
    .max(64)
    .regex(/^[a-zA-Z0-9.\-:]+$/, 'invalid host/ip'),
  sshUser: z.string().min(1).max(64).default('root'),
  sshPort: z.number().int().min(1).max(65535).default(22),
  authMethod: z.enum(['key', 'password']).default('key'),
  password: z.string().optional(),
  // Per-device sudo password — used to prime sudo for `sudo crontab -l`,
  // `sudo docker ps`, etc. Stored base64. Never returned in responses.
  sudoPassword: z.string().max(512).optional(),
  digiposCodes: z.array(z.string().min(1).max(128)).default([]),
  interfaces: z.array(z.string().min(1).max(32)).default(['tun0', 'eth0']),
  anydeskUnit: z.string().min(1).max(64).default('anydesk'),
});

function serialize(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectName: row.project_name,
    location: row.location,
    vpnIp: row.vpn_ip,
    sshUser: row.ssh_user,
    sshPort: row.ssh_port,
    authMethod: row.auth_method,
    // Boolean flag only — the value itself is never sent over the wire.
    hasSudoPassword: !!row.sudo_password_enc,
    digiposCodes: safeJson(row.digipos_codes, []),
    interfaces: safeJson(row.interfaces, ['tun0', 'eth0']),
    anydeskUnit: row.anydesk_unit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeJson(s, fallback) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

function toInsertPayload(input) {
  return {
    project_name: input.projectName,
    location: input.location || null,
    vpn_ip: input.vpnIp,
    ssh_user: input.sshUser,
    ssh_port: input.sshPort,
    auth_method: input.authMethod,
    password_enc:
      input.authMethod === 'password' && input.password
        ? Buffer.from(input.password, 'utf8').toString('base64')
        : null,
    sudo_password_enc:
      input.sudoPassword && input.sudoPassword.length > 0
        ? Buffer.from(input.sudoPassword, 'utf8').toString('base64')
        : null,
    digipos_codes: JSON.stringify(input.digiposCodes || []),
    interfaces: JSON.stringify(input.interfaces || ['tun0', 'eth0']),
    anydesk_unit: input.anydeskUnit || 'anydesk',
  };
}

/**
 * Make sure a project row exists for the given name. The GUI now drives device
 * registration from a project picker, but the API still accepts a free-form
 * projectName so existing scripts / curl tests keep working — we just create
 * the missing project row on the fly. INSERT OR IGNORE keeps it idempotent.
 */
function ensureProject(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) return;
  try {
    db.prepare('INSERT OR IGNORE INTO projects (name) VALUES (?)').run(trimmed);
  } catch {
    /* race-safe: unique constraint already protects us */
  }
}

// POST /api/devices — register new device
router.post(
  '/',
  validate(DeviceInput),
  asyncHandler(async (req, res) => {
    const input = req.body;
    const existing = stmts.getDeviceByIp.get(input.vpnIp);
    if (existing) {
      const err = new Error(`device with vpnIp ${input.vpnIp} already exists`);
      err.status = 409;
      err.code = 'duplicate_device';
      throw err;
    }
    ensureProject(input.projectName);
    const info = stmts.insertDevice.run(toInsertPayload(input));
    const row = stmts.getDevice.get(info.lastInsertRowid);
    res.status(201).json(serialize(row));
  }),
);

// GET /api/devices — list
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(stmts.listDevices.all().map(serialize));
  }),
);

// GET /api/devices/:id
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = stmts.getDevice.get(Number(req.params.id));
    if (!row) {
      const err = new Error('device not found');
      err.status = 404;
      throw err;
    }
    res.json(serialize(row));
  }),
);

// PATCH /api/devices/:id — update
const DevicePatch = DeviceInput.partial();
router.patch(
  '/:id',
  validate(DevicePatch),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const current = stmts.getDevice.get(id);
    if (!current) {
      const err = new Error('device not found');
      err.status = 404;
      throw err;
    }
    const merged = {
      projectName: req.body.projectName ?? current.project_name,
      location: req.body.location ?? current.location,
      vpnIp: req.body.vpnIp ?? current.vpn_ip,
      sshUser: req.body.sshUser ?? current.ssh_user,
      sshPort: req.body.sshPort ?? current.ssh_port,
      authMethod: req.body.authMethod ?? current.auth_method,
      password: req.body.password,
      sudoPassword: req.body.sudoPassword,
      digiposCodes: req.body.digiposCodes ?? safeJson(current.digipos_codes, []),
      interfaces: req.body.interfaces ?? safeJson(current.interfaces, ['tun0', 'eth0']),
      anydeskUnit: req.body.anydeskUnit ?? current.anydesk_unit,
    };
    const payload = toInsertPayload(merged);
    // Preserve existing SSH password if caller didn't send one and method is password.
    if (merged.authMethod === 'password' && !req.body.password) {
      payload.password_enc = current.password_enc;
    }
    // Preserve existing sudo password unless caller explicitly sent one
    // (empty-string is treated as "leave alone"; use the dedicated CLI/API
    // path with --clear to wipe).
    if (req.body.sudoPassword == null || req.body.sudoPassword === '') {
      payload.sudo_password_enc = current.sudo_password_enc;
    }
    if (req.body.projectName) ensureProject(merged.projectName);
    stmts.updateDevice.run({ id, ...payload });
    disposeDevice(id);
    flushForDevice(id);
    res.json(serialize(stmts.getDevice.get(id)));
  }),
);

// DELETE /api/devices/:id
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    stmts.deleteDevice.run(id);
    disposeDevice(id);
    flushForDevice(id);
    res.status(204).end();
  }),
);

export default router;
