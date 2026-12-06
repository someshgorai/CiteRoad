import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type MigrationPool,
  type MigrationQueryClient,
  type MigrationQueryResult,
  renderMigrationSql,
  resolveEmbeddingDim,
  runMigrations,
} from '../db/migrate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationsDir = path.resolve(__dirname, '../../migrations');

interface RecordedQuery {
  text: string;
  values?: unknown[];
}

function createMockPool(options: {
  appliedVersions?: string[];
  failOnVersionContent?: string;
} = {}): { pool: MigrationPool; queries: RecordedQuery[] } {
  const applied = new Set(options.appliedVersions ?? []);
  const queries: RecordedQuery[] = [];

  const client: MigrationQueryClient = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<MigrationQueryResult<Row>> {
      queries.push({ text, values });

      if (text.startsWith('SELECT version FROM schema_migrations')) {
        const version = String(values?.[0] ?? '');
        const rows = applied.has(version) ? ([{ version }] as unknown as Row[]) : [];
        return { rows, rowCount: rows.length };
      }

      if (
        options.failOnVersionContent !== undefined &&
        text.includes(options.failOnVersionContent)
      ) {
        throw new Error('Simulated migration SQL failure');
      }

      if (text.startsWith('INSERT INTO schema_migrations')) {
        const version = String(values?.[0] ?? '');
        applied.add(version);
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  const pool: MigrationPool = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<MigrationQueryResult<Row>> {
      return client.query<Row>(text, values);
    },
    async connect(): Promise<MigrationQueryClient> {
      return client;
    },
    async end(): Promise<void> {},
  };

  return { pool, queries };
}

describe('resolveEmbeddingDim and renderMigrationSql', () => {
  it('defaults EMBEDDING_DIM to 768 and reads from env', () => {
    expect(resolveEmbeddingDim(undefined, {})).toBe(768);
    expect(resolveEmbeddingDim(undefined, { EMBEDDING_DIM: '1536' })).toBe(1536);
  });

  it('rejects invalid EMBEDDING_DIM values', () => {
    expect(() => renderMigrationSql('vector({{EMBEDDING_DIM}})', 0)).toThrow(RangeError);
    expect(() => renderMigrationSql('vector({{EMBEDDING_DIM}})', -1)).toThrow(RangeError);
    expect(() => renderMigrationSql('vector({{EMBEDDING_DIM}})', 1.5)).toThrow(RangeError);
    expect(() => renderMigrationSql('vector({{EMBEDDING_DIM}})', 3000)).toThrow(RangeError);
  });

  it('replaces {{EMBEDDING_DIM}} in SQL templates', () => {
    expect(renderMigrationSql('embedding vector({{EMBEDDING_DIM}})', 768)).toBe(
      'embedding vector(768)',
    );
    expect(renderMigrationSql('embedding vector({{EMBEDDING_DIM}})', 1536)).toBe(
      'embedding vector(1536)',
    );
  });
});

describe('SQL migration files', () => {
  it('defines extensions, all required tables, generated tsv, and indexes', async () => {
    const extSql = await fs.readFile(path.join(migrationsDir, '001_extensions.sql'), 'utf8');
    expect(extSql).toContain('CREATE EXTENSION IF NOT EXISTS vector');
    expect(extSql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');

    const rawSchemaSql = await fs.readFile(path.join(migrationsDir, '002_schema.sql'), 'utf8');
    const rendered = renderMigrationSql(rawSchemaSql, 1024);

    expect(rendered).toContain('embedding vector(1024)');
    expect(rendered).not.toContain('{{');
    expect(rendered).toContain("to_tsvector('english', content)");
    expect(rendered).toContain('ON DELETE CASCADE');

    const expectedTables = [
      'users',
      'packages',
      'user_packages',
      'documents',
      'chunks',
      'conversations',
      'messages',
      'feedback',
      'query_log',
    ];
    for (const table of expectedTables) {
      expect(rendered).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }

    const expectedIndexes = [
      'idx_chunks_embedding_hnsw',
      'idx_chunks_tsv_gin',
      'idx_chunks_document_page',
      'idx_chunks_clause_number',
      'idx_documents_status_package_type',
      'idx_documents_amends',
    ];
    for (const indexName of expectedIndexes) {
      expect(rendered).toContain(indexName);
    }

    const sourceTextSql = await fs.readFile(
      path.join(migrationsDir, '003_chunk_source_text.sql'),
      'utf8',
    );
    expect(sourceTextSql).toContain('ADD COLUMN IF NOT EXISTS source_text TEXT');

    const stageLatSql = await fs.readFile(
      path.join(migrationsDir, '004_stage_latencies.sql'),
      'utf8',
    );
    expect(stageLatSql).toContain('ADD COLUMN IF NOT EXISTS stage_latencies JSONB');
  });
});

describe('runMigrations', () => {
  it('applies unapplied migrations in sorted order and skips applied ones', async () => {
    const { pool, queries } = createMockPool({
      appliedVersions: ['001_extensions.sql'],
    });

    const newlyApplied = await runMigrations({
      databaseUrl: 'postgresql://unused:unused@localhost:5432/test',
      embeddingDim: 1024,
      pool,
    });

    expect(newlyApplied).toEqual([
      '002_schema.sql',
      '003_chunk_source_text.sql',
      '004_stage_latencies.sql',
    ]);

    const schemaQuery = queries.find((q) => q.text.includes('CREATE TABLE IF NOT EXISTS chunks'));
    expect(schemaQuery?.text).toContain('embedding vector(1024)');
    expect(
      queries.some(
        (q) =>
          q.text === 'INSERT INTO schema_migrations (version) VALUES ($1)' &&
          q.values?.[0] === '002_schema.sql',
      ),
    ).toBe(true);
  });

  it('rolls back and rethrows when a migration fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-mig-'));
    try {
      await fs.writeFile(path.join(tmpDir, '001_ok.sql'), 'SELECT 1;', 'utf8');
      await fs.writeFile(path.join(tmpDir, '002_fail.sql'), 'BROKEN_SQL;', 'utf8');

      const { pool, queries } = createMockPool({
        failOnVersionContent: 'BROKEN_SQL',
      });

      await expect(
        runMigrations({
          databaseUrl: 'postgresql://unused:unused@localhost:5432/test',
          embeddingDim: 768,
          pool,
          migrationsPath: tmpDir,
        }),
      ).rejects.toThrow('Simulated migration SQL failure');

      expect(queries.some((q) => q.text === 'ROLLBACK')).toBe(true);
      expect(
        queries.some(
          (q) =>
            q.text === 'INSERT INTO schema_migrations (version) VALUES ($1)' &&
            q.values?.[0] === '002_fail.sql',
        ),
      ).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
