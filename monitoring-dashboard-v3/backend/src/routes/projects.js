import { Router } from 'express';
import { z } from 'zod';
import db, { stmts } from '../db/database.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { validate } from '../middleware/validate.js';

/**
 * Project registry routes.
 *
 *   GET    /api/projects        — list with stats (deviceCount, locationCount)
 *   POST   /api/projects        — create a new project
 *   GET    /api/projects/:id    — single project + stats
 *   PATCH  /api/projects/:id    — rename / edit description (cascades to devices)
 *   DELETE /api/projects/:id    — delete (only if no devices reference it)
 *
 * Devices reference a project by NAME (devices.project_name) rather than by
 * id, so renaming the project requires a cascading UPDATE on devices. That
 * happens in a single transaction so the registry never goes inconsistent.
 */
const router = Router();

const ProjectInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional().nullable(),
});

function serialize(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    deviceCount: row.device_count ?? 0,
    locationCount: row.location_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// GET /api/projects — list with per-project aggregate stats
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const rows = stmts.projectStats.all();
    res.json(rows.map(serialize));
  }),
);

// GET /api/projects/:id — single project with stats
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    // We can't reuse projectStats easily because it groups across all rows;
    // a single-row stats query keeps the same shape for the response.
    const row = db
      .prepare(
        `SELECT p.id              AS id,
                p.name            AS name,
                p.description     AS description,
                p.created_at      AS created_at,
                p.updated_at      AS updated_at,
                COUNT(d.id)       AS device_count,
                COUNT(DISTINCT CASE
                                WHEN d.location IS NULL OR TRIM(d.location) = '' THEN NULL
                                ELSE d.location
                              END) AS location_count
           FROM projects p
           LEFT JOIN devices d ON d.project_name = p.name
          WHERE p.id = ?
          GROUP BY p.id`,
      )
      .get(id);
    if (!row) {
      const err = new Error('project not found');
      err.status = 404;
      throw err;
    }
    res.json(serialize(row));
  }),
);

// POST /api/projects — create a new project. Name is unique (case-sensitive at
// the DB level — UI normalizes); duplicate name returns 409 instead of a 500.
router.post(
  '/',
  validate(ProjectInput),
  asyncHandler(async (req, res) => {
    const { name, description } = req.body;
    const trimmed = name.trim();
    if (!trimmed) {
      const err = new Error('project name cannot be empty');
      err.status = 400;
      throw err;
    }
    const existing = stmts.getProjectByName.get(trimmed);
    if (existing) {
      const err = new Error(`project "${trimmed}" already exists`);
      err.status = 409;
      err.code = 'duplicate_project';
      throw err;
    }
    const info = stmts.insertProject.run({
      name: trimmed,
      description: description || null,
    });
    const row = stmts.getProject.get(info.lastInsertRowid);
    res.status(201).json(serialize({ ...row, device_count: 0, location_count: 0 }));
  }),
);

// PATCH /api/projects/:id — rename / edit description. Renaming cascades into
// devices.project_name so existing device cards stay grouped under the same
// project. Wrapped in a transaction to avoid half-applied state.
const ProjectPatch = ProjectInput.partial();
router.patch(
  '/:id',
  validate(ProjectPatch),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const current = stmts.getProject.get(id);
    if (!current) {
      const err = new Error('project not found');
      err.status = 404;
      throw err;
    }
    const newName = (req.body.name ?? current.name).trim();
    const newDesc =
      req.body.description === undefined ? current.description : req.body.description;
    if (!newName) {
      const err = new Error('project name cannot be empty');
      err.status = 400;
      throw err;
    }
    if (newName !== current.name) {
      const conflict = stmts.getProjectByName.get(newName);
      if (conflict && conflict.id !== id) {
        const err = new Error(`project "${newName}" already exists`);
        err.status = 409;
        err.code = 'duplicate_project';
        throw err;
      }
    }
    const tx = db.transaction(() => {
      stmts.updateProject.run({ id, name: newName, description: newDesc });
      if (newName !== current.name) {
        stmts.renameDevicesProject.run(newName, current.name);
      }
    });
    tx();
    res.json(serialize(stmts.getProject.get(id)));
  }),
);

// DELETE /api/projects/:id — only allowed when no devices reference the
// project. Forces the operator to either move or delete the devices first,
// preventing accidental orphaning.
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const current = stmts.getProject.get(id);
    if (!current) return res.status(204).end();
    const { n } = stmts.countDevicesInProject.get(current.name);
    if (n > 0) {
      const err = new Error(
        `project "${current.name}" still has ${n} device${n === 1 ? '' : 's'}; remove or reassign them first`,
      );
      err.status = 409;
      err.code = 'project_has_devices';
      throw err;
    }
    stmts.deleteProject.run(id);
    res.status(204).end();
  }),
);

export default router;
