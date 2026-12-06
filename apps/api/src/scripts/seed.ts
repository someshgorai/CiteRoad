import { loadConfig, loadEnvFiles } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { logger } from '../logger.js';
import { seedSampleData } from './seed-sample-data.js';
import { seedUsers } from './seed-users.js';

loadEnvFiles();

async function main(): Promise<void> {
  const config = loadConfig();
  await runMigrations({
    databaseUrl: config.DATABASE_URL,
    embeddingDim: config.EMBEDDING_DIM,
  });
  await seedUsers(config.DATABASE_URL, { password: config.SEED_USER_PASSWORD });
  await seedSampleData(config);
}

main().catch((err: unknown) => {
  logger.error({ err }, 'Seed pipeline failed');
  process.exit(1);
});
