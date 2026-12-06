import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnvFiles } from '../config.js';
import { createPool } from '../db/pool.js';
import { logger } from '../logger.js';

const MAX_ATTEMPTS = 30;
const RETRY_DELAY_MS = 1000;

/**
 * Polls PostgreSQL until `SELECT 1` succeeds or throws after MAX_ATTEMPTS.
 */
export async function waitForDb(databaseUrl: string): Promise<void> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const pool = createPool(databaseUrl);
    try {
      await pool.query('SELECT 1');
      logger.info({ attempt }, 'PostgreSQL connection ready');
      return;
    } catch (err) {
      logger.warn({ attempt, maxAttempts: MAX_ATTEMPTS, err }, 'Waiting for PostgreSQL...');
      if (attempt === MAX_ATTEMPTS) {
        throw err;
      }
      await delay(RETRY_DELAY_MS);
    } finally {
      await pool.end();
    }
  }
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadEnvFiles();
  const config = loadConfig();
  waitForDb(config.DATABASE_URL).catch((err: unknown) => {
    logger.error({ err }, 'PostgreSQL did not become ready in time');
    process.exit(1);
  });
}
