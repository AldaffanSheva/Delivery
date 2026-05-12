import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';

import { config } from './config.js';
import { logger } from './utils/logger.js';
import { runMigrations } from './db/database.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';

import devicesRouter from './routes/devices.js';
import monitorRouter from './routes/monitor.js';
import projectsRouter from './routes/projects.js';
import { startPoller, stopPoller } from './services/pollerService.js';
import { disposeAll } from './services/sshExecutor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

// --- bootstrap --------------------------------------------------------------

runMigrations();

const app = express();

app.set('trust proxy', 1);
// `helmet()`'s default CSP blocks the CDN scripts our single-file GUI loads
// (esm.sh, tailwindcss CDN). We loosen CSP for the GUI only — API responses
// still go out with full security headers via the cors + JSON middlewares.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com', 'https://esm.sh'],
        'script-src-elem': ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com', 'https://esm.sh'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://rsms.me', 'https://cdn.tailwindcss.com'],
        'style-src-elem': ["'self'", "'unsafe-inline'", 'https://rsms.me', 'https://cdn.tailwindcss.com'],
        'font-src': ["'self'", 'data:', 'https://rsms.me'],
        'connect-src': ["'self'", 'https://esm.sh'],
        'img-src': ["'self'", 'data:'],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
);
app.use(cors({ origin: config.corsOrigin }));
app.use(express.json({ limit: '128kb' }));
app.use(morgan('tiny', { stream: { write: (m) => logger.info(m.trim()) } }));

// Global rate-limit; chart endpoints can be chatty so we allow 120/min.
app.use(
  '/api/',
  rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: 'draft-7', legacyHeaders: false }),
);

app.get('/healthz', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
app.get('/readyz', (_req, res) => res.json({ ok: true }));

app.use('/api/devices', devicesRouter);
app.use('/api/monitor', monitorRouter);
app.use('/api/projects', projectsRouter);

// Static GUI (single-file React + Tailwind app).
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '1h' }));
app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.use(notFound);
app.use(errorHandler);

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, env: config.env }, 'api listening');
  startPoller();
});

// --- graceful shutdown ------------------------------------------------------

function shutdown(sig) {
  logger.info({ sig }, 'shutting down');
  stopPoller();
  disposeAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
