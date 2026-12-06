import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnvFiles } from '../config.js';
import { logger } from '../logger.js';
import { createPool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultMigrationsDir = path.resolve(__dirname, '../../migrations');

const MIGRATION_LOCK_KEY = 72849101;
const MIN_EMBEDDING_DIM = 1;
const MAX_EMBEDDING_DIM = 2000;
const DEFAULT_EMBEDDING_DIM = 768;

export interface MigrationQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

export interface MigrationQueryClient {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<MigrationQueryResult<Row>>;
  release(err?: Error | boolean): void;
}

export interface MigrationPool {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<MigrationQueryResult<Row>>;
  connect(): Promise<MigrationQueryClient>;
  end(): Promise<void>;
}

export interface RunMigrationsOptions {
  databaseUrl: string;
  embeddingDim?: number;
  pool?: MigrationPool;
  migrationsPath?: string;
}

/**
 * Validates and resolves EMBEDDING_DIM from explicit input or environment variables.
 */
export function resolveEmbeddingDim(
  rawDim?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value =
    rawDim !== undefined
      ? rawDim
      : env.EMBEDDING_DIM !== undefined && env.EMBEDDING_DIM !== ''
        ? Number(env.EMBEDDING_DIM)
        : DEFAULT_EMBEDDING_DIM;

  if (!Number.isInteger(value) || value < MIN_EMBEDDING_DIM || value > MAX_EMBEDDING_DIM) {
    throw new RangeError(
      `EMBEDDING_DIM must be an integer between ${MIN_EMBEDDING_DIM} and ${MAX_EMBEDDING_DIM}; received ${String(value)}`,
    );
  }

  return value;
}

/**
 * Renders template placeholders in plain .sql migrations safely.
 */
export function renderMigrationSql(rawSql: string, embeddingDim: number): string {
  const dim = resolveEmbeddingDim(embeddingDim);
  return rawSql.replaceAll('{{EMBEDDING_DIM}}', String(dim));
}

/**
 * Applies pending .sql migrations in alphabetical order inside transactions.
 * Returns the list of newly applied migration filenames.
 */
export async function runMigrations(
  optionsOrDatabaseUrl: RunMigrationsOptions | string,
  embeddingDimArg?: number,
): Promise<string[]> {
  const options: RunMigrationsOptions =
    typeof optionsOrDatabaseUrl === 'string'
      ? { databaseUrl: optionsOrDatabaseUrl, embeddingDim: embeddingDimArg }
      : optionsOrDatabaseUrl;

  const embeddingDim = resolveEmbeddingDim(options.embeddingDim);
  const migrationsDir = options.migrationsPath ?? defaultMigrationsDir;
  const ownsPool = options.pool === undefined;
  const pool: MigrationPool = options.pool ?? createPool(options.databaseUrl);

  const appliedVersions: string[] = [];

  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);

        const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
        const sqlFiles = entries
          .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));

        for (const fileName of sqlFiles) {
          const existing = await client.query<{ version: string }>(
            'SELECT version FROM schema_migrations WHERE version = $1',
            [fileName],
          );

          if ((existing.rowCount ?? existing.rows.length) > 0) {
            logger.debug({ version: fileName }, 'Migration already applied');
            continue;
          }

          const rawSql = await fs.readFile(path.join(migrationsDir, fileName), 'utf8');
          const renderedSql = renderMigrationSql(rawSql, embeddingDim);

          try {
            await client.query('BEGIN');
            await client.query(renderedSql);
            await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [fileName]);
            await client.query('COMMIT');
            appliedVersions.push(fileName);
            logger.info({ version: fileName }, 'Applied database migration');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          }
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {
          // Best-effort advisory unlock when connection is closing or errored
        });
      }
    } finally {
      client.release();
    }
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }

  return appliedVersions;
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadEnvFiles();
  const config = loadConfig();
  runMigrations({
    databaseUrl: config.DATABASE_URL,
    embeddingDim: config.EMBEDDING_DIM,
  }).catch((err: unknown) => {
    logger.error({ err }, 'Database migration failed');
    process.exit(1);
  });
}
