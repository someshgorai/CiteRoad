import fs from 'node:fs/promises';
import PgBoss from 'pg-boss';
import { createApp } from './app.js';
import { loadConfig, loadEnvFiles } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { registerDocumentWorker } from './documents/worker.js';
import { checkLlmStartup, createLLMProvider } from './llm/index.js';
import { logger } from './logger.js';

loadEnvFiles();

async function start(): Promise<void> {
  const config = loadConfig();
  await fs.mkdir(config.UPLOAD_DIR, { recursive: true });

  await runMigrations({
    databaseUrl: config.DATABASE_URL,
    embeddingDim: config.EMBEDDING_DIM,
  });

  checkLlmStartup(config);
  const llm = createLLMProvider(config);

  const pool = createPool(config.DATABASE_URL);
  const boss = new PgBoss(config.DATABASE_URL);
  boss.on('error', (err) => {
    logger.error({ err }, 'pg-boss error');
  });

  await boss.start();
  await registerDocumentWorker(boss, { pool, llm });

  const app = createApp({
    db: pool,
    jwtSecret: config.JWT_SECRET,
    llm,
    uploadDir: config.UPLOAD_DIR,
    jobQueue: boss,
    webOrigin: config.WEB_ORIGIN,
    embeddingDim: config.EMBEDDING_DIM,
    relevanceThreshold: config.RELEVANCE_THRESHOLD,
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, provider: config.LLM_PROVIDER }, 'CiteRoad API listening');
  });

  function shutdown(signal: string): void {
    logger.info({ signal }, 'Shutting down CiteRoad API');
    server.close(() => {
      void boss
        .stop({ graceful: true, timeout: 5000 })
        .catch((err: unknown) => {
          logger.error({ err }, 'Error stopping pg-boss');
        })
        .finally(() => {
          void pool.end().finally(() => {
            process.exit(0);
          });
        });
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err: unknown) => {
  logger.error({ err }, 'Failed to start CiteRoad API');
  process.exit(1);
});
