import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { MigrationPool, MigrationQueryClient, MigrationQueryResult } from '../db/migrate.js';
import type { DbQueryResult } from '../db/pool.js';
import { type DocumentRow, INGEST_QUEUE, type JobQueueClient, processDocumentJob } from '../documents/index.js';
import { FakeLLM } from '../llm/index.js';

const TEST_JWT_SECRET = 'test-documents-secret-at-least-32-chars';

interface StoredChunk {
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: string;
  table_row: unknown;
  content: string;
  source_text: string;
  embedding: string;
  source: string;
}

function createDocumentsMockDb(): {
  pool: MigrationPool;
  docs: DocumentRow[];
  chunks: StoredChunk[];
  packages: Set<string>;
} {
  const passwordHash = bcrypt.hashSync('citeroad123', 4);
  const packages = new Set<string>(['PKG1', 'PKG2']);
  const docs: DocumentRow[] = [
    {
      id: 10,
      title: 'Base Concession Agreement',
      doc_type: 'contract',
      issue_date: '2025-01-01',
      effective_date: '2025-01-15',
      package_code: 'PKG1',
      amends_document_id: null,
      amends_clause: null,
      version: 1,
      status: 'ready',
      failure_reason: null,
      file_path: '/tmp/base.pdf',
      page_count: 12,
      replaced_by: null,
      uploaded_by: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ];
  const chunks: StoredChunk[] = [];
  let nextDocId = 11;

  const client: MigrationQueryClient = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<MigrationQueryResult<Row>> {
      if (text.includes('FROM users WHERE id = $1')) {
        const id = Number(values?.[0]);
        if (id === 1) {
          return {
            rows: [{ id: 1, email: 'admin@citeroad.dev', name: 'Admin', role: 'admin' } as unknown as Row],
            rowCount: 1,
          };
        }
        if (id === 2) {
          return {
            rows: [{ id: 2, email: 'eng1@citeroad.dev', name: 'Eng1', role: 'engineer' } as unknown as Row],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (text.includes('FROM user_packages WHERE user_id = $1')) {
        const id = Number(values?.[0]);
        if (id === 2) {
          return { rows: [{ package_code: 'PKG1' } as unknown as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (text.includes('FROM users WHERE LOWER(email)')) {
        return {
          rows: [{ id: 1, email: 'admin@citeroad.dev', name: 'Admin', password_hash: passwordHash, role: 'admin' } as unknown as Row],
          rowCount: 1,
        };
      }

      if (text.startsWith('SELECT code FROM packages WHERE code = $1')) {
        const code = String(values?.[0] ?? '');
        return packages.has(code)
          ? { rows: [{ code } as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (text.startsWith('SELECT id FROM documents WHERE id = $1')) {
        const id = Number(values?.[0]);
        const found = docs.find((d) => d.id === id);
        return found
          ? { rows: [{ id: found.id } as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (text.startsWith('SELECT id, file_path, doc_type, amends_clause FROM documents WHERE id = $1')) {
        const id = Number(values?.[0]);
        const found = docs.find((d) => d.id === id);
        return found
          ? {
              rows: [
                {
                  id: found.id,
                  file_path: found.file_path,
                  doc_type: found.doc_type,
                  amends_clause: found.amends_clause,
                } as unknown as Row,
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }

      if (text.includes('INSERT INTO documents')) {
        const now = new Date().toISOString();
        const row: DocumentRow = {
          id: nextDocId++,
          title: String(values?.[0]),
          doc_type: values?.[1] as DocumentRow['doc_type'],
          issue_date: (values?.[2] as string | null) ?? null,
          effective_date: (values?.[3] as string | null) ?? null,
          package_code: String(values?.[4] ?? 'all'),
          amends_document_id: (values?.[5] as number | null) ?? null,
          amends_clause: (values?.[6] as string | null) ?? null,
          version: 1,
          status: 'queued',
          failure_reason: null,
          file_path: String(values?.[7]),
          page_count: null,
          replaced_by: null,
          uploaded_by: (values?.[8] as number | null) ?? null,
          created_at: now,
          updated_at: now,
        };
        docs.push(row);
        return { rows: [row as unknown as Row], rowCount: 1 };
      }

      if (text.includes('FROM documents') && text.includes('ORDER BY created_at DESC')) {
        return {
          rows: [...docs].reverse() as unknown as Row[],
          rowCount: docs.length,
        };
      }

      if (text.includes('SELECT id, title, package_code, status, failure_reason, page_count')) {
        const id = Number(values?.[0]);
        const found = docs.find((d) => d.id === id);
        return found
          ? { rows: [found as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (text.includes("SET status = 'processing'")) {
        const id = Number(values?.[0]);
        const found = docs.find((d) => d.id === id);
        if (found) {
          found.status = 'processing';
          found.failure_reason = null;
        }
        return { rows: [], rowCount: found ? 1 : 0 };
      }

      if (text.includes("SET status = 'ready'")) {
        const id = Number(values?.[0]);
        const pageCount = Number(values?.[1]);
        const found = docs.find((d) => d.id === id);
        if (found) {
          found.status = 'ready';
          found.page_count = pageCount;
          found.failure_reason = null;
        }
        return { rows: [], rowCount: found ? 1 : 0 };
      }

      if (text.includes("SET status = 'failed'")) {
        const id = Number(values?.[0]);
        const reason = String(values?.[1] ?? '');
        const found = docs.find((d) => d.id === id);
        if (found) {
          found.status = 'failed';
          found.failure_reason = reason;
        }
        return { rows: [], rowCount: found ? 1 : 0 };
      }

      if (text.startsWith('DELETE FROM chunks WHERE document_id = $1')) {
        const docId = Number(values?.[0]);
        for (let i = chunks.length - 1; i >= 0; i -= 1) {
          if (chunks[i]?.document_id === docId) {
            chunks.splice(i, 1);
          }
        }
        return { rows: [], rowCount: 0 };
      }

      if (text.includes('INSERT INTO chunks')) {
        chunks.push({
          document_id: Number(values?.[0]),
          page: Number(values?.[1]),
          clause_number: (values?.[2] as string | null) ?? null,
          chunk_type: String(values?.[3]),
          table_row: values?.[4] ? JSON.parse(String(values[4])) : null,
          content: String(values?.[5]),
          source_text: String(values?.[6]),
          embedding: String(values?.[7]),
          source: String(values?.[8]),
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 } as DbQueryResult<Row>;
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

  return { pool, docs, chunks, packages };
}

describe('Documents API routes and ingestion worker', () => {
  it('validates POST /api/documents, saves random PDF to UPLOAD_DIR, queues job, and lists/polls status', async () => {
    const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-uploads-'));
    const dbCtx = createDocumentsMockDb();
    const sentJobs: Array<{ name: string; data: object; options?: object }> = [];

    const jobQueue: JobQueueClient = {
      async send(name, data, options) {
        sentJobs.push({ name, data, options });
        return 'job-123';
      },
    };

    const app = createApp({
      db: dbCtx.pool,
      jwtSecret: TEST_JWT_SECRET,
      uploadDir,
      jobQueue,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const adminToken = jwt.sign({ sub: '1' }, TEST_JWT_SECRET, { expiresIn: '8h' });
      const eng1Token = jwt.sign({ sub: '2' }, TEST_JWT_SECRET, { expiresIn: '8h' });

      const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF', 'utf8'));

      // 1. Engineer cannot upload or list all documents
      const engForm = new FormData();
      engForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'spec.pdf');
      engForm.append('title', 'Spec');
      engForm.append('doc_type', 'spec');
      const engUploadRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${eng1Token}` },
        body: engForm,
      });
      expect(engUploadRes.status).toBe(403);

      // 2. Non-PDF file rejected
      const txtForm = new FormData();
      txtForm.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
      txtForm.append('title', 'Bad File');
      txtForm.append('doc_type', 'spec');
      const badMimeRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: txtForm,
      });
      expect(badMimeRes.status).toBe(400);

      // 3. Circular requires amends_document_id and amends_clause
      const badCircularForm = new FormData();
      badCircularForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'circ.pdf');
      badCircularForm.append('title', 'Missing Amends');
      badCircularForm.append('doc_type', 'circular');
      const badCircularRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: badCircularForm,
      });
      expect(badCircularRes.status).toBe(400);

      // 4. Non-circular rejects amends_document_id / amends_clause
      const badSpecForm = new FormData();
      badSpecForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'spec.pdf');
      badSpecForm.append('title', 'Spec With Amends');
      badSpecForm.append('doc_type', 'spec');
      badSpecForm.append('amends_document_id', '10');
      badSpecForm.append('amends_clause', '4.2');
      const badSpecRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: badSpecForm,
      });
      expect(badSpecRes.status).toBe(400);

      // 5. Unknown package_code rejected
      const badPkgForm = new FormData();
      badPkgForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'spec.pdf');
      badPkgForm.append('title', 'Unknown Pkg');
      badPkgForm.append('doc_type', 'spec');
      badPkgForm.append('package_code', 'PKG999');
      const badPkgRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: badPkgForm,
      });
      expect(badPkgRes.status).toBe(400);

      // Verify rejected uploads left zero orphan files behind
      expect(await fs.readdir(uploadDir)).toEqual([]);

      // 6. Valid circular upload succeeds (201), stores random filename, queues pg-boss job with 2 retries
      const validForm = new FormData();
      validForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'circular1.pdf');
      validForm.append('title', 'Circular No. 12');
      validForm.append('doc_type', 'circular');
      validForm.append('issue_date', '2026-01-10');
      validForm.append('effective_date', '2026-02-01');
      validForm.append('package_code', 'PKG1');
      validForm.append('amends_document_id', '10');
      validForm.append('amends_clause', 'Clause 4.2');

      const okRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: validForm,
      });
      expect(okRes.status).toBe(201);

      const okPayload = (await okRes.json()) as { document: DocumentRow; jobId: string };
      expect(okPayload.document.status).toBe('queued');
      expect(okPayload.document.package_code).toBe('PKG1');
      expect(okPayload.document.amends_document_id).toBe(10);
      expect(okPayload.document.amends_clause).toBe('Clause 4.2');
      expect(path.basename(okPayload.document.file_path)).not.toBe('circular1.pdf');
      expect(path.basename(okPayload.document.file_path)).toMatch(/^[0-9a-f-]{36}\.pdf$/);

      const filesOnDisk = await fs.readdir(uploadDir);
      expect(filesOnDisk).toEqual([path.basename(okPayload.document.file_path)]);

      expect(sentJobs).toEqual([
        {
          name: INGEST_QUEUE,
          data: { documentId: okPayload.document.id },
          options: { retryLimit: 2, retryDelay: 5, retryBackoff: true },
        },
      ]);

      // 7. GET /api/documents (admin) and GET /api/documents/:id/status
      const listRes = await fetch(`${baseUrl}/api/documents`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(listRes.status).toBe(200);
      const listPayload = (await listRes.json()) as { documents: DocumentRow[] };
      expect(listPayload.documents.length).toBeGreaterThanOrEqual(2);

      const statusRes = await fetch(`${baseUrl}/api/documents/${okPayload.document.id}/status`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(statusRes.status).toBe(200);
      const statusPayload = (await statusRes.json()) as { status: string; failure_reason: string | null };
      expect(statusPayload.status).toBe('queued');
      expect(statusPayload.failure_reason).toBeNull();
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
      await fs.rm(uploadDir, { recursive: true, force: true });
    }
  });

  it('worker transitions status processing -> ready, stores exact source_text and embeddings, and marks failed on error', async () => {
    const dbCtx = createDocumentsMockDb();
    const fakeLlm = new FakeLLM({ embeddingDim: 16 });

    dbCtx.docs.push({
      id: 20,
      title: 'Circular 20',
      doc_type: 'circular',
      issue_date: '2026-01-10',
      effective_date: '2026-02-01',
      package_code: 'PKG1',
      amends_document_id: 10,
      amends_clause: 'Clause 4.2',
      version: 1,
      status: 'queued',
      failure_reason: null,
      file_path: '/tmp/circ20.pdf',
      page_count: null,
      replaced_by: null,
      uploaded_by: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    let observedStatusDuringProcessing: string | undefined;

    await processDocumentJob(
      {
        pool: dbCtx.pool,
        llm: fakeLlm,
        extractPages: async () => {
          observedStatusDuringProcessing = dbCtx.docs.find((d) => d.id === 20)?.status;
          return {
            pageCount: 2,
            pages: [
              {
                pageNumber: 1,
                source: 'text',
                text: '4.2 Revised Bituminous Layer\nMinimum compacted thickness shall be 50 mm.',
                items: [],
              },
              {
                pageNumber: 2,
                source: 'ocr',
                text: 'Layer  Thickness\nBC  50 mm',
                items: [],
              },
            ],
          };
        },
      },
      20,
    );

    expect(observedStatusDuringProcessing).toBe('processing');

    const processedDoc = dbCtx.docs.find((d) => d.id === 20)!;
    expect(processedDoc.status).toBe('ready');
    expect(processedDoc.page_count).toBe(2);
    expect(processedDoc.failure_reason).toBeNull();

    expect(dbCtx.chunks).toHaveLength(2);
    expect(dbCtx.chunks[0]).toMatchObject({
      document_id: 20,
      page: 1,
      clause_number: '4.2',
      chunk_type: 'text',
      source: 'text',
      content: 'Circular amending Clause 4.2: 4.2 Revised Bituminous Layer\nMinimum compacted thickness shall be 50 mm.',
      source_text: '4.2 Revised Bituminous Layer\nMinimum compacted thickness shall be 50 mm.',
    });
    expect(dbCtx.chunks[1]).toMatchObject({
      document_id: 20,
      page: 2,
      chunk_type: 'table',
      source: 'ocr',
      table_row: [{ Layer: 'BC', Thickness: '50 mm' }],
      source_text: 'Layer  Thickness\nBC  50 mm',
    });

    // Error handling sets status = 'failed' and readable failure_reason
    await expect(
      processDocumentJob(
        {
          pool: dbCtx.pool,
          llm: fakeLlm,
          extractPages: async () => {
            throw new Error('Corrupt PDF xref table');
          },
        },
        20,
      ),
    ).rejects.toThrow('Corrupt PDF xref table');

    expect(processedDoc.status).toBe('failed');
    expect(processedDoc.failure_reason).toBe('Corrupt PDF xref table');
  });
});
