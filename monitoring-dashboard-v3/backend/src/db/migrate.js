import { runMigrations } from './database.js';
import { logger } from '../utils/logger.js';

try {
  runMigrations();
  logger.info('migrations complete');
  process.exit(0);
} catch (err) {
  logger.error({ err }, 'migrations failed');
  process.exit(1);
}
