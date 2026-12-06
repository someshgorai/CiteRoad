import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { AccessContext } from '../auth/types.js';
import type { DbClient, DbPool, DbQueryResult } from '../db/pool.js';
import {
  type DocumentRow,
  type DocumentVersionRow,
  INGEST_QUEUE,
  type JobQueueClient,
  processDocumentJob,
} from '../documents/index.js';
import { FakeLLM } from '../llm/index.js';
import { retrieveChunks, type RetrievedChunk } from '../modules/retrieval/index.js';

const TEST_JWT_SECRET = 'test-replace-secret-at-least-32-chars';

interface StoredChunkRow {
  id: number;
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  table_row: Array<Record<string, string>> | null;
  content: string;
  source_text: string | null;
  embedding: string;
  source: 'text' | 'ocr';
}

function createReplaceMockDb(): {
  pool: DbPool;
  docs: DocumentRow[];
  chunks: StoredChunkRow[];
  packages: Set<string>;
} {
  const packages = new Set<string>(['PKG1', 'PKG2']);
  const docs: DocumentRow[] = [];
  const chunks: StoredChunkRow[] = [];
  let nextDocId = 1;
  let nextChunkId = 1;

  const client: DbClient = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<DbQueryResult<Row>> {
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

      if (text.includes('FROM documents') && text.includes('FOR UPDATE')) {
        const id = Number(values?.[0]);
        const found = docs.find((d) => d.id === id);
        return found
          ? { rows: [{ ...found } as unknown as Row], rowCount: 1 }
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
        const hasVersionParam = text.includes(', version, status, file_path, uploaded_by');
        const now = new Date().toISOString();
        const row: DocumentRow = hasVersionParam
          ? {
              id: nextDocId++,
              title: String(values?.[0]),
              doc_type: values?.[1] as DocumentRow['doc_type'],
              issue_date: (values?.[2] as string | null) ?? null,
              effective_date: (values?.[3] as string | null) ?? null,
              package_code: String(values?.[4] ?? 'all'),
              amends_document_id: (values?.[5] as number | null) ?? null,
              amends_clause: (values?.[6] as string | null) ?? null,
              version: Number(values?.[7]),
              status: 'queued',
              failure_reason: null,
              file_path: String(values?.[8]),
              page_count: null,
              replaced_by: null,
              uploaded_by: (values?.[9] as number | null) ?? null,
              created_at: now,
              updated_at: now,
            }
          : {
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
        return { rows: [{ ...row } as unknown as Row], rowCount: 1 };
      }

      if (text.includes("SET status = 'superseded'")) {
        const oldId = Number(values?.[0]);
        const newId = Number(values?.[1]);
        const found = docs.find((d) => d.id === oldId);
        if (found) {
          found.status = 'superseded';
          found.replaced_by = newId;
        }
        return { rows: [], rowCount: found ? 1 : 0 };
      }

      if (text.includes('SET amends_document_id = $2')) {
        const oldId = Number(values?.[0]);
        const newId = Number(values?.[1]);
        let count = 0;
        for (const doc of docs) {
          if (doc.amends_document_id === oldId && doc.id !== newId) {
            doc.amends_document_id = newId;
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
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
          id: nextChunkId++,
          document_id: Number(values?.[0]),
          page: Number(values?.[1]),
          clause_number: (values?.[2] as string | null) ?? null,
          chunk_type: values?.[3] as 'text' | 'table',
          table_row: values?.[4] ? (JSON.parse(String(values[4])) as Array<Record<string, string>>) : null,
          content: String(values?.[5]),
          source_text: (values?.[6] as string | null) ?? null,
          embedding: String(values?.[7]),
          source: values?.[8] as 'text' | 'ocr',
        });
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('WITH RECURSIVE ancestors AS')) {
        const targetId = Number(values?.[0]);
        const startDoc = docs.find((d) => d.id === targetId);
        if (!startDoc) {
          return { rows: [], rowCount: 0 };
        }
        const chain = new Map<number, DocumentRow>();
        chain.set(startDoc.id, startDoc);

        // Walk backward
        let curr = startDoc;
        while (true) {
          const prev = docs.find((d) => d.replaced_by === curr.id);
          if (!prev || chain.has(prev.id)) {
            break;
          }
          chain.set(prev.id, prev);
          curr = prev;
        }

        // Walk forward
        curr = startDoc;
        while (curr.replaced_by !== null) {
          const next = docs.find((d) => d.id === curr.replaced_by);
          if (!next || chain.has(next.id)) {
            break;
          }
          chain.set(next.id, next);
          curr = next;
        }

        const ordered = Array.from(chain.values())
          .sort((a, b) => a.version - b.version || a.id - b.id)
          .map(({ file_path: _omit, ...rest }) => rest);
        return { rows: ordered as unknown as Row[], rowCount: ordered.length };
      }

      if (text.includes('FROM chunks c') && text.includes('INNER JOIN documents d ON d.id = c.document_id')) {
        // Strictly enforce d.status = 'ready' and package filter emitted by accessWhereClause(ctx, 'd', 3)
        expect(text).toContain("d.status = 'ready'");
        const question = String(values?.[1] ?? '').toLowerCase();
        const pkgFilter = text.includes('ANY($3::text[])') ? (values?.[2] as string[]) : null;
        const onlyAll = text.includes("d.package_code = 'all'") && !pkgFilter;

        const matching: RetrievedChunk[] = [];
        for (const c of chunks) {
          const doc = docs.find((d) => d.id === c.document_id);
          if (!doc || doc.status !== 'ready') {
            continue;
          }
          if (onlyAll && doc.package_code !== 'all') {
            continue;
          }
          if (pkgFilter && doc.package_code !== 'all' && !pkgFilter.includes(doc.package_code)) {
            continue;
          }
          const textScore = c.content.toLowerCase().includes(question) ? 1 : 0;
          matching.push({
            chunk_id: c.id,
            document_id: doc.id,
            document_title: doc.title,
            doc_type: doc.doc_type,
            document_version: doc.version,
            package_code: doc.package_code,
            page: c.page,
            clause_number: c.clause_number,
            chunk_type: c.chunk_type,
            table_row: c.table_row,
            content: c.content,
            source_text: c.source_text,
            source: c.source,
            vector_score: 0.9,
            text_score: textScore,
          });
        }

        matching.sort((a, b) => b.text_score - a.text_score || a.chunk_id - b.chunk_id);
        return { rows: matching as unknown as Row[], rowCount: matching.length };
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  const pool: DbPool = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<DbQueryResult<Row>> {
      return client.query<Row>(text, values);
    },
    async connect(): Promise<DbClient> {
      return client;
    },
    async end(): Promise<void> {},
  };

  return { pool, docs, chunks, packages };
}

describe('POST /api/documents/:id/replace, GET /versions, and retrieval version isolation', () => {
  it('atomically replaces v1 with v2, re-points circulars, keeps audit PDF, serves /versions, and never returns v1 from retrieval', async () => {
    const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-replace-'));
    const dbCtx = createReplaceMockDb();
    const fakeLlm = new FakeLLM({ embeddingDim: 16 });
    const queuedJobs: Array<{ name: string; documentId: number }> = [];

    const jobQueue: JobQueueClient = {
      async send(name, data) {
        const payload = data as { documentId: number };
        queuedJobs.push({ name, documentId: payload.documentId });
        return `job-${payload.documentId}`;
      },
    };

    const app = createApp({
      db: dbCtx.pool,
      jwtSecret: TEST_JWT_SECRET,
      llm: fakeLlm,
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
      const eng1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
      const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF', 'utf8'));

      // 1. Upload & ingest v1 ("retention 5%")
      const v1Form = new FormData();
      v1Form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'contract-v1.pdf');
      v1Form.append('title', 'Concession Agreement');
      v1Form.append('doc_type', 'contract');
      v1Form.append('package_code', 'PKG1');

      const v1Res = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: v1Form,
      });
      expect(v1Res.status).toBe(201);
      const { document: v1Doc } = (await v1Res.json()) as { document: DocumentRow };

      await processDocumentJob(
        {
          pool: dbCtx.pool,
          llm: fakeLlm,
          extractPages: async () => ({
            pageCount: 1,
            pages: [
              {
                pageNumber: 1,
                source: 'text',
                text: '7.1 Retention Money\nThe retention 5% shall be deducted from interim bills.',
                items: [],
              },
            ],
          }),
        },
        v1Doc.id,
      );

      // Verify v1 is retrievable before replacement
      const beforeReplace = await retrieveChunks({
        db: dbCtx.pool,
        ctx: eng1Ctx,
        question: 'retention',
        llm: fakeLlm,
      });
      expect(beforeReplace).toHaveLength(1);
      expect(beforeReplace[0]?.content).toContain('retention 5%');

      // Attach a circular amending v1 so we verify re-pointing to v2
      const circForm = new FormData();
      circForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'circular.pdf');
      circForm.append('title', 'Amendment Circular');
      circForm.append('doc_type', 'circular');
      circForm.append('package_code', 'PKG1');
      circForm.append('amends_document_id', String(v1Doc.id));
      circForm.append('amends_clause', '7.2');

      const circRes = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: circForm,
      });
      expect(circRes.status).toBe(201);
      const { document: circularDoc } = (await circRes.json()) as { document: DocumentRow };

      // 2. Replace v1 with v2 ("retention 10%")
      const replaceForm = new FormData();
      replaceForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'contract-v2.pdf');
      replaceForm.append('effective_date', '2026-03-01');

      const replaceRes = await fetch(`${baseUrl}/api/documents/${v1Doc.id}/replace`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: replaceForm,
      });
      expect(replaceRes.status).toBe(201);

      const replacePayload = (await replaceRes.json()) as {
        document: DocumentRow;
        supersededDocumentId: number;
        jobId: string;
      };
      const v2Doc = replacePayload.document;

      expect(replacePayload.supersededDocumentId).toBe(v1Doc.id);
      expect(v2Doc.version).toBe(2);
      expect(v2Doc.status).toBe('queued');
      expect(v2Doc.title).toBe('Concession Agreement');
      expect(v2Doc.doc_type).toBe('contract');
      expect(v2Doc.package_code).toBe('PKG1');
      expect(v2Doc.effective_date).toBe('2026-03-01');

      // Verify old row marked superseded with replaced_by = v2.id
      const storedV1 = dbCtx.docs.find((d) => d.id === v1Doc.id)!;
      expect(storedV1.status).toBe('superseded');
      expect(storedV1.replaced_by).toBe(v2Doc.id);

      // Verify v1's chunks were deleted and circular was re-pointed to v2 (same clause)
      expect(dbCtx.chunks.filter((c) => c.document_id === v1Doc.id)).toHaveLength(0);
      const storedCirc = dbCtx.docs.find((d) => d.id === circularDoc.id)!;
      expect(storedCirc.amends_document_id).toBe(v2Doc.id);
      expect(storedCirc.amends_clause).toBe('7.2');

      // Verify old PDF is still kept on disk for audit
      await expect(fs.access(v1Doc.file_path)).resolves.toBeUndefined();
      await expect(fs.access(v2Doc.file_path)).resolves.toBeUndefined();
      expect(queuedJobs[queuedJobs.length - 1]).toEqual({
        name: INGEST_QUEUE,
        documentId: v2Doc.id,
      });

      // Double-replacing superseded v1 is rejected with 409
      const doubleForm = new FormData();
      doubleForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'v3.pdf');
      const doubleRes = await fetch(`${baseUrl}/api/documents/${v1Doc.id}/replace`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: doubleForm,
      });
      expect(doubleRes.status).toBe(409);

      // 3. Guarantee while v2 is QUEUED: retrieval returns nothing from either version
      const whileQueued = await retrieveChunks({
        db: dbCtx.pool,
        ctx: eng1Ctx,
        question: 'retention',
        llm: fakeLlm,
      });
      expect(whileQueued).toEqual([]);

      // 4. Guarantee while v2 is PROCESSING (after step 1 of worker before commit):
      let observedProcessingResults: RetrievedChunk[] = [];
      await processDocumentJob(
        {
          pool: dbCtx.pool,
          llm: fakeLlm,
          extractPages: async () => {
            observedProcessingResults = await retrieveChunks({
              db: dbCtx.pool,
              ctx: eng1Ctx,
              question: 'retention',
              llm: fakeLlm,
            });
            return {
              pageCount: 1,
              pages: [
                {
                  pageNumber: 1,
                  source: 'text',
                  text: '7.1 Retention Money\nThe retention 10% shall be deducted from interim bills.',
                  items: [],
                },
              ],
            };
          },
        },
        v2Doc.id,
      );
      expect(observedProcessingResults).toEqual([]);

      // 5. After v2 is READY: retrieval returns ONLY v2 ('retention 10%'), never v1 ('retention 5%')
      const afterReady = await retrieveChunks({
        db: dbCtx.pool,
        ctx: eng1Ctx,
        question: 'retention',
        llm: fakeLlm,
      });
      expect(afterReady).toHaveLength(1);
      expect(afterReady[0]?.document_id).toBe(v2Doc.id);
      expect(afterReady[0]?.document_version).toBe(2);
      expect(afterReady[0]?.content).toContain('retention 10%');
      expect(afterReady.some((c) => c.content.includes('retention 5%'))).toBe(false);

      // 6. GET /api/documents/:id/versions returns full version chain without file_path
      const versionsRes = await fetch(`${baseUrl}/api/documents/${v1Doc.id}/versions`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(versionsRes.status).toBe(200);
      const versionsPayload = (await versionsRes.json()) as {
        documentId: number;
        versions: Array<DocumentVersionRow & { file_path?: string }>;
      };
      expect(versionsPayload.versions.map((v) => ({ id: v.id, version: v.version, status: v.status }))).toEqual([
        { id: v1Doc.id, version: 1, status: 'superseded' },
        { id: v2Doc.id, version: 2, status: 'ready' },
      ]);
      expect(versionsPayload.versions[0]?.file_path).toBeUndefined();
      expect(versionsPayload.versions[1]?.file_path).toBeUndefined();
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
});
