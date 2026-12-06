import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import PgBoss from 'pg-boss';
import { createApp } from '../app.js';
import { type AppConfig, loadConfig, loadEnvFiles } from '../config.js';
import { createPool } from '../db/pool.js';
import { type DocumentRow, INGEST_QUEUE, registerDocumentWorker } from '../documents/index.js';
import { createLLMProvider, FakeLLM } from '../llm/index.js';
import { logger } from '../logger.js';
import { generateSampleData, type ManifestEntry, type SampleManifest } from '../sample-data/generator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultSampleDataDir = path.resolve(__dirname, '../../../../sample-data');

export type SeedSampleConfig = Pick<
  AppConfig,
  | 'DATABASE_URL'
  | 'JWT_SECRET'
  | 'UPLOAD_DIR'
  | 'LLM_PROVIDER'
  | 'GOOGLE_API_KEY'
  | 'GEMINI_CHAT_MODEL'
  | 'GEMINI_EMBED_MODEL'
  | 'EMBEDDING_DIM'
  | 'OLLAMA_BASE_URL'
  | 'OLLAMA_CHAT_MODEL'
  | 'OLLAMA_EMBED_MODEL'
  | 'OPENROUTER_API_KEY'
  | 'OPENROUTER_BASE_URL'
  | 'OPENROUTER_CHAT_MODEL'
  | 'OPENROUTER_EMBED_MODEL'
>;

export interface SeedSampleOptions {
  sampleDataDir?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export function formatDocumentStatusTable(
  rows: ReadonlyArray<
    Pick<DocumentRow, 'id' | 'title' | 'doc_type' | 'package_code' | 'version' | 'status' | 'page_count'>
  >,
): string {
  const header = ['ID', 'Type', 'Pkg', 'Ver', 'Pages', 'Status', 'Title'];
  const lines = [
    header.join(' | '),
    '---|------|-----|-----|-------|--------|------',
    ...rows.map((r) =>
      [
        String(r.id),
        r.doc_type,
        r.package_code,
        `v${r.version}`,
        r.page_count !== null ? String(r.page_count) : '-',
        r.status,
        r.title,
      ].join(' | '),
    ),
  ];
  return lines.join('\n');
}

async function ensureSampleDataFiles(sampleDataDir: string): Promise<SampleManifest> {
  const manifestPath = path.join(sampleDataDir, 'manifest.json');
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(raw) as SampleManifest;
    for (const entry of manifest.documents) {
      await fs.access(path.join(sampleDataDir, entry.filename));
    }
    return manifest;
  } catch {
    logger.info({ sampleDataDir }, 'Generating sample PDFs and manifest.json...');
    return generateSampleData(sampleDataDir);
  }
}

async function uploadManifestEntry(
  baseUrl: string,
  adminToken: string,
  sampleDataDir: string,
  entry: ManifestEntry,
  idByFilename: Map<string, number>,
): Promise<DocumentRow> {
  const fileBytes = await fs.readFile(path.join(sampleDataDir, entry.filename));
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(fileBytes)], { type: 'application/pdf' }),
    entry.filename,
  );
  form.append('title', entry.title);
  form.append('doc_type', entry.doc_type);
  form.append('issue_date', entry.issue_date);
  form.append('effective_date', entry.effective_date);
  form.append('package_code', entry.package_code);

  if (entry.doc_type === 'circular') {
    const targetId = entry.amends_file ? idByFilename.get(entry.amends_file) : undefined;
    if (targetId === undefined || !entry.amends_clause) {
      throw new Error(`Circular ${entry.filename} missing amends_file or amends_clause mapping`);
    }
    form.append('amends_document_id', String(targetId));
    form.append('amends_clause', entry.amends_clause);
  }

  const res = await fetch(`${baseUrl}/api/documents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to upload ${entry.filename} (${res.status}): ${errText}`);
  }

  const payload = (await res.json()) as { document: DocumentRow };
  return payload.document;
}

/**
 * Generates sample PDFs if missing, uploads corpus PDFs through the real HTTP + pg-boss
 * ingestion pipeline, waits until every document status is 'ready', and prints a status table.
 */
export async function seedSampleData(
  config: SeedSampleConfig,
  options: SeedSampleOptions = {},
): Promise<DocumentRow[]> {
  const sampleDataDir = options.sampleDataDir ?? defaultSampleDataDir;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 600_000;

  await fs.mkdir(config.UPLOAD_DIR, { recursive: true });
  const manifest = await ensureSampleDataFiles(sampleDataDir);

  const pool = createPool(config.DATABASE_URL);
  try {
    const existingRes = await pool.query<DocumentRow>(
      `SELECT id, title, doc_type, issue_date, effective_date, package_code,
              amends_document_id, amends_clause, version, status, failure_reason,
              file_path, page_count, replaced_by, uploaded_by, created_at, updated_at
       FROM documents
       ORDER BY id ASC`,
    );

    if (
      existingRes.rows.length > 0 &&
      existingRes.rows.every((row) => row.status === 'ready' || row.status === 'superseded')
    ) {
      console.log('\n=== CiteRoad Sample Document Statuses ===');
      console.log(formatDocumentStatusTable(existingRes.rows));
      logger.info({ count: existingRes.rows.length }, 'Sample documents already seeded and ready');
      return existingRes.rows;
    }

    const adminRes = await pool.query<{ id: number }>(
      "SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1",
    );
    const adminUser = adminRes.rows[0];
    if (!adminUser) {
      throw new Error('Admin user must be seeded before sample data');
    }

    const adminToken = jwt.sign({ sub: String(adminUser.id) }, config.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });

    const configuredLlm = createLLMProvider(config);
    const llm = configuredLlm.isConfigured()
      ? configuredLlm
      : (() => {
          logger.warn(
            'GOOGLE_API_KEY is not configured; using FakeLLM embeddings during startup seed so sample corpus reaches ready status.',
          );
          return new FakeLLM({ embeddingDim: config.EMBEDDING_DIM });
        })();

    const boss = new PgBoss(config.DATABASE_URL);
    boss.on('error', (err) => {
      logger.error({ err }, 'pg-boss seed error');
    });

    await boss.start();
    // Clear stale jobs from any previously interrupted seed before registering the worker.
    await pool.query('DELETE FROM pgboss.job WHERE name = $1', [INGEST_QUEUE]).catch(() => undefined);
    await registerDocumentWorker(boss, { pool, llm });

    const app = createApp({
      db: pool,
      jwtSecret: config.JWT_SECRET,
      llm,
      uploadDir: config.UPLOAD_DIR,
      jobQueue: boss,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const corpusEntries = manifest.documents.filter((entry) => entry.seed_role === 'corpus');
      const nonCirculars = corpusEntries.filter((entry) => entry.doc_type !== 'circular');
      const circulars = corpusEntries.filter((entry) => entry.doc_type === 'circular');

      const existingByTitle = new Map<string, DocumentRow>(
        existingRes.rows.map((row) => [row.title, row]),
      );
      const idByFilename = new Map<string, number>();
      const targetIds = new Set<number>();

      const requeueIfIncomplete = async (existing: DocumentRow): Promise<void> => {
        if (existing.status === 'ready') {
          return;
        }
        await pool.query('DELETE FROM chunks WHERE document_id = $1', [existing.id]);
        await pool.query(
          `UPDATE documents
           SET status = 'queued', failure_reason = NULL, updated_at = NOW()
           WHERE id = $1`,
          [existing.id],
        );
        await boss.send(INGEST_QUEUE, { documentId: existing.id });
      };

      for (const entry of nonCirculars) {
        const existing = existingByTitle.get(entry.title);
        if (existing) {
          await requeueIfIncomplete(existing);
          idByFilename.set(entry.filename, existing.id);
          targetIds.add(existing.id);
          continue;
        }
        const created = await uploadManifestEntry(
          baseUrl,
          adminToken,
          sampleDataDir,
          entry,
          idByFilename,
        );
        idByFilename.set(entry.filename, created.id);
        targetIds.add(created.id);
      }

      for (const entry of circulars) {
        const existing = existingByTitle.get(entry.title);
        if (existing) {
          await requeueIfIncomplete(existing);
          idByFilename.set(entry.filename, existing.id);
          targetIds.add(existing.id);
          continue;
        }
        const created = await uploadManifestEntry(
          baseUrl,
          adminToken,
          sampleDataDir,
          entry,
          idByFilename,
        );
        idByFilename.set(entry.filename, created.id);
        targetIds.add(created.id);
      }

      // Poll GET /api/documents until every uploaded document is 'ready'
      const deadline = Date.now() + timeoutMs;
      let latestDocs: DocumentRow[] = [];

      while (true) {
        const listRes = await fetch(`${baseUrl}/api/documents`, {
          headers: { authorization: `Bearer ${adminToken}` },
        });
        if (!listRes.ok) {
          throw new Error(`Failed to poll /api/documents (${listRes.status})`);
        }
        const listPayload = (await listRes.json()) as { documents: DocumentRow[] };
        latestDocs = listPayload.documents.filter((d) => targetIds.has(d.id));

        const failed = latestDocs.find((d) => d.status === 'failed');
        if (failed) {
          throw new Error(
            `Document #${failed.id} (${failed.title}) failed ingestion: ${failed.failure_reason ?? 'unknown error'}`,
          );
        }

        const allReady =
          latestDocs.length === corpusEntries.length &&
          latestDocs.every((d) => d.status === 'ready');

        if (allReady) {
          break;
        }

        if (Date.now() >= deadline) {
          const pending = latestDocs
            .filter((d) => d.status !== 'ready')
            .map((d) => `#${d.id}:${d.status}`);
          throw new Error(`Timed out waiting for sample documents to be ready: ${pending.join(', ')}`);
        }

        await delay(pollIntervalMs);
      }

      const sortedDocs = [...latestDocs].sort((a, b) => a.id - b.id);
      console.log('\n=== CiteRoad Sample Document Statuses ===');
      console.log(formatDocumentStatusTable(sortedDocs));
      return sortedDocs;
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      await boss.stop({ graceful: true, timeout: 5000 }).catch(() => {});
    }
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadEnvFiles();
  const config = loadConfig();
  seedSampleData(config).catch((err: unknown) => {
    logger.error({ err }, 'Sample data seeding failed');
    process.exit(1);
  });
}
