import { logger } from '../utils/logger.js';

export function notFound(req, res) {
  res.status(404).json({ error: 'not_found', path: req.path });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    logger.error({ err, path: req.path }, 'request failed');
  } else {
    logger.warn({ msg: err.message, path: req.path }, 'request rejected');
  }
  res.status(status).json({
    error: err.code || err.name || 'error',
    message: err.message || 'unexpected error',
    details: err.details || undefined,
  });
}

export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
