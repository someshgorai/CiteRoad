import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { AccessContext } from '../auth/types.js';
import { runMigrations } from '../db/migrate.js';
import { createPool, type DbPool } from '../db/pool.js';
import { type DocumentRow, type JobQueueClient, processDocumentJob } from '../documents/index.js';
import { runQueryGraph } from '../graph/queryGraph.js';
import { FakeLLM } from '../llm/index.js';
import { resolveAmendments } from '../modules/amendments/index.js';
import { validateAndResolveCitations } from '../modules/citations/index.js';
import { labelPassages } from '../modules/generate/index.js';
import { hybridSearch } from '../modules/retrieval/index.js';
import { seedUsers } from '../scripts/seed-users.js';

const execFileAsync = promisify(execFile);

const TEST_JWT_SECRET = 'pg-integration-secret-at-least-32-chars';
const EMBED_DIM = 768;

interface DockerPostgresHandle {
  databaseUrl: string;
  containerId: string | null;
}

async function waitForPostgres(databaseUrl: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probePool = createPool(databaseUrl);
    try {
      await probePool.query('SELECT 1');
      await probePool.end();
      return;
    } catch {
      await probePool.end().catch(() => undefined);
      await delay(500);
    }
  }
  throw new Error(`Timed out waiting for PostgreSQL at ${databaseUrl}`);
}

async function startDockerPostgres(): Promise<DockerPostgresHandle> {
  const envUrl = process.env.TEST_DATABASE_URL;
  if (envUrl && envUrl.trim().length > 0) {
    await waitForPostgres(envUrl.trim(), 20_000);
    return { databaseUrl: envUrl.trim(), containerId: null };
  }

  let cid = '';
  try {
    const { stdout } = await execFileAsync('docker', [
      'run',
      '--rm',
      '-d',
      '-p',
      '127.0.0.1:0:5432',
      '-e',
      'POSTGRES_USER=citeroad',
      '-e',
      'POSTGRES_PASSWORD=citeroad',
      '-e',
      'POSTGRES_DB=citeroad_test',
      'pgvector/pgvector:pg16',
    ]);
    cid = stdout.trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Real Postgres Docker integration test requires Docker running (pgvector/pgvector:pg16) or TEST_DATABASE_URL set. Docker failed: ${message}`,
    );
  }

  try {
    const { stdout: portOut } = await execFileAsync('docker', ['port', cid, '5432/tcp']);
    const firstLine = portOut.trim().split(/\r?\n/)[0] ?? '';
    const match = /:(\d+)$/.exec(firstLine);
    if (!match?.[1]) {
      throw new Error(`Could not determine mapped host port from: ${portOut}`);
    }
    const databaseUrl = `postgresql://citeroad:citeroad@127.0.0.1:${match[1]}/citeroad_test`;
    await waitForPostgres(databaseUrl, 60_000);
    return { databaseUrl, containerId: cid };
  } catch (err) {
    if (cid) {
      await execFileAsync('docker', ['rm', '-f', cid]).catch(() => undefined);
    }
    throw err;
  }
}

describe('Real Docker PostgreSQL + FakeLLM integration suite', () => {
  let pgHandle: DockerPostgresHandle | null = null;
  let pool: DbPool | null = null;
  let uploadDir = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
  let baseUrl = '';
  let adminToken = '';

  const fakeLlm = new FakeLLM({ embeddingDim: EMBED_DIM });

  beforeAll(async () => {
    pgHandle = await startDockerPostgres();
    await runMigrations({ databaseUrl: pgHandle.databaseUrl, embeddingDim: EMBED_DIM });
    await seedUsers(pgHandle.databaseUrl);

    pool = createPool(pgHandle.databaseUrl);
    uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-pg-int-'));

    const adminRes = await pool.query<{ id: number }>(
      "SELECT id FROM users WHERE email = 'admin@citeroad.dev'",
    );
    const adminId = adminRes.rows[0]!.id;
    adminToken = jwt.sign({ sub: String(adminId) }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });

    const jobQueue: JobQueueClient = {
      async send() {
        return 'job-test-id';
      },
    };

    const app = createApp({
      db: pool,
      jwtSecret: TEST_JWT_SECRET,
      llm: fakeLlm,
      embeddingDim: EMBED_DIM,
      uploadDir,
      jobQueue,
      loginRateLimitMax: 200,
      chatRateLimitMax: 200,
    });

    server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
    }
    if (pool) {
      await pool.end();
    }
    if (uploadDir) {
      await fs.rm(uploadDir, { recursive: true, force: true });
    }
    if (pgHandle?.containerId) {
      await execFileAsync('docker', ['rm', '-f', pgHandle.containerId]).catch(() => undefined);
    }
  });

  it('verifies status flow (queued -> processing -> ready & failed), chunker persistence, access filter, clause lookup, amendments, citations, and replace on real PostgreSQL', async () => {
    expect(pool).not.toBeNull();
    const db = pool!;
    const minimalPdfBytes = Buffer.from('%PDF-1.4\n%citeroad-test\n', 'utf8');

    const eng1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const hoCtx: AccessContext = { userId: 4, role: 'head_office', packages: [] };

    // 1. Upload Base Contract v1 via HTTP -> status = queued
    const baseForm = new FormData();
    baseForm.append('file', new Blob([minimalPdfBytes], { type: 'application/pdf' }), 'contract.pdf');
    baseForm.append('title', 'Base Concession Agreement');
    baseForm.append('doc_type', 'contract');
    baseForm.append('issue_date', '2025-01-01');
    baseForm.append('effective_date', '2025-01-10');
    baseForm.append('package_code', 'all');

    const uploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: baseForm,
    });
    expect(uploadRes.status).toBe(201);
    const { document: baseDocV1 } = (await uploadRes.json()) as { document: DocumentRow };
    expect(baseDocV1.status).toBe('queued');

    // Observe queued -> processing -> ready transition directly in PostgreSQL
    let observedProcessingStatus = '';
    await processDocumentJob(
      {
        pool: db,
        llm: fakeLlm,
        extractPages: async () => {
          const row = await db.query<{ status: string }>(
            'SELECT status FROM documents WHERE id = $1',
            [baseDocV1.id],
          );
          observedProcessingStatus = row.rows[0]?.status ?? '';
          return {
            pageCount: 2,
            pages: [
              {
                pageNumber: 1,
                source: 'text',
                text: [
                  '13.3 Defect Liability Period',
                  'The initial Defect Liability Period shall be 24 months with retention 5%.',
                ].join('\n'),
                items: [],
              },
              {
                pageNumber: 2,
                source: 'text',
                text: [
                  '5.1 Layer Test Table',
                  'Table 5.1: Frequencies',
                  'Layer  Frequency',
                  'DBM  1 per 700 sqm',
                ].join('\n'),
                items: [],
              },
            ],
          };
        },
      },
      baseDocV1.id,
    );
    expect(observedProcessingStatus).toBe('processing');

    const statusRes = await fetch(`${baseUrl}/api/documents/${baseDocV1.id}/status`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect((await statusRes.json()) as { status: string }).toMatchObject({ status: 'ready' });

    // Worker failure transitions to failed + readable failure_reason
    const failForm = new FormData();
    failForm.append('file', new Blob([minimalPdfBytes], { type: 'application/pdf' }), 'broken.pdf');
    failForm.append('title', 'Corrupt Spec');
    failForm.append('doc_type', 'spec');
    failForm.append('package_code', 'all');
    const failUpload = (await (
      await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: failForm,
      })
    ).json()) as { document: DocumentRow };

    await expect(
      processDocumentJob(
        {
          pool: db,
          llm: fakeLlm,
          extractPages: async () => {
            throw new Error('Malformed PDF stream header');
          },
        },
        failUpload.document.id,
      ),
    ).rejects.toThrow('Malformed PDF stream header');

    const failedCheck = await db.query<{ status: string; failure_reason: string | null }>(
      'SELECT status, failure_reason FROM documents WHERE id = $1',
      [failUpload.document.id],
    );
    expect(failedCheck.rows[0]).toEqual({
      status: 'failed',
      failure_reason: 'Malformed PDF stream header',
    });

    // 2. Upload PKG2-only ready document to test access filter
    const pkg2Form = new FormData();
    pkg2Form.append('file', new Blob([minimalPdfBytes], { type: 'application/pdf' }), 'pkg2.pdf');
    pkg2Form.append('title', 'PKG2 Bridge Structural Spec');
    pkg2Form.append('doc_type', 'spec');
    pkg2Form.append('issue_date', '2025-01-05');
    pkg2Form.append('effective_date', '2025-01-12');
    pkg2Form.append('package_code', 'PKG2');
    const { document: pkg2Doc } = (await (
      await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        body: pkg2Form,
      })
    ).json()) as { document: DocumentRow };

    await processDocumentJob(
      {
        pool: db,
        llm: fakeLlm,
        extractPages: async () => ({
          pageCount: 1,
          pages: [
            {
              pageNumber: 1,
              source: 'text',
              text: '8.1.2 PKG2 Viaduct Box Girder Concrete Grade M45.',
              items: [],
            },
          ],
        }),
      },
      pkg2Doc.id,
    );

    // 3. Clause lookup + Access Filter on real Postgres
    const eng1Lookup = await hybridSearch('What does clause 13.3 say?', eng1Ctx, {
      db,
      llm: fakeLlm,
      topK: 8,
    });
    expect(eng1Lookup[0]?.clause_number).toBe('13.3');
    expect(eng1Lookup[0]?.exact_match).toBe(true);
    expect(eng1Lookup.some((r) => r.package_code === 'PKG2')).toBe(false);
    expect(eng1Lookup.some((r) => r.document_id === failUpload.document.id)).toBe(false);

    const eng1Pkg2Clause = await hybridSearch('clause 8.1.2 M45', eng1Ctx, { db, llm: fakeLlm });
    expect(eng1Pkg2Clause.some((r) => r.document_id === pkg2Doc.id)).toBe(false);

    const hoPkg2Clause = await hybridSearch('clause 8.1.2 M45', hoCtx, { db, llm: fakeLlm });
    expect(hoPkg2Clause[0]?.document_id).toBe(pkg2Doc.id);
    expect(hoPkg2Clause[0]?.exact_match).toBe(true);

    // 4. Amendments: Circular 1 (2025-02-15) & Circular 2 (2025-04-15) amending Clause 13.3
    const createReadyCircular = async (title: string, effectiveDate: string, text: string) => {
      const cForm = new FormData();
      cForm.append('file', new Blob([minimalPdfBytes], { type: 'application/pdf' }), 'circ.pdf');
      cForm.append('title', title);
      cForm.append('doc_type', 'circular');
      cForm.append('issue_date', effectiveDate);
      cForm.append('effective_date', effectiveDate);
      cForm.append('package_code', 'all');
      cForm.append('amends_document_id', String(baseDocV1.id));
      cForm.append('amends_clause', '13.3');
      const { document: cDoc } = (await (
        await fetch(`${baseUrl}/api/documents`, {
          method: 'POST',
          headers: { authorization: `Bearer ${adminToken}` },
          body: cForm,
        })
      ).json()) as { document: DocumentRow };

      await processDocumentJob(
        {
          pool: db,
          llm: fakeLlm,
          extractPages: async () => ({
            pageCount: 1,
            pages: [{ pageNumber: 1, source: 'text', text, items: [] }],
          }),
        },
        cDoc.id,
      );
      return cDoc;
    };

    const circ1 = await createReadyCircular(
      'Circular 2025-01 DLP 36 Months',
      '2025-02-15',
      '13.3 Revised Defect Liability Period extended to 36 months.',
    );
    const circ2 = await createReadyCircular(
      'Circular 2025-02 DLP 60 Months',
      '2025-04-15',
      '13.3 Revised Defect Liability Period extended to 60 months.',
    );

    const latestAmend = await resolveAmendments({
      db,
      ctx: eng1Ctx,
      retrieved: [eng1Lookup[0]!],
      asOnDate: '2025-12-31',
    });
    expect(latestAmend.context[0]?.amended_note).toBe(
      `AMENDED by ${circ2.title}, effective 2025-04-15`,
    );
    expect(latestAmend.context.some((c) => c.document_id === circ2.id)).toBe(true);

    const midAmend = await resolveAmendments({
      db,
      ctx: eng1Ctx,
      retrieved: [eng1Lookup[0]!],
      asOnDate: '2025-03-01',
    });
    expect(midAmend.context[0]?.amended_note).toBe(
      `AMENDED by ${circ1.title}, effective 2025-02-15`,
    );

    const preAmend = await resolveAmendments({
      db,
      ctx: eng1Ctx,
      retrieved: [eng1Lookup[0]!],
      asOnDate: '2025-02-01',
    });
    expect(preAmend.context[0]?.amended_note).toBeUndefined();
    expect(preAmend.changedNote).toBeNull();

    // 5. Citation Validator on real Postgres chunk records
    const labeled = labelPassages(latestAmend.context);
    const validated = await validateAndResolveCitations({
      db,
      ctx: eng1Ctx,
      labeledPassages: labeled,
      segments: [
        { text: 'Amended to 60 months.', passage_ids: ['P2', 'P999'] },
        { text: 'Hallucinated sentence.', passage_ids: ['P404'] },
      ],
    });
    expect(validated.rejectedPassageIds).toEqual(['P999', 'P404']);
    expect(validated.validSegments).toHaveLength(1);
    expect(validated.citations).toHaveLength(1);
    expect(validated.citations[0]?.document_title).toBe(circ2.title);
    expect(validated.citations[0]?.page).toBe(1);

    // 5b. Variant A exact-clause fast path on real Postgres (skips generation, returns verbatim + amendment note)
    const chatCountBefore = fakeLlm.chatHistory.length;
    const fastPath = await runQueryGraph(
      { db, llm: fakeLlm },
      {
        ctx: eng1Ctx,
        question: 'Quote Base Concession Agreement cl. 13.3 verbatim.',
        asOnDate: '2025-12-31',
      },
    );
    expect(fakeLlm.chatHistory.length).toBe(chatCountBefore);
    expect(fastPath.outcome).toBe('answered');
    expect(fastPath.changedNote).toBe(`AMENDED by ${circ2.title}, effective 2025-04-15`);
    expect(fastPath.answerSegments.map((s) => s.text).join('\n')).toContain(
      'The initial Defect Liability Period shall be 24 months with retention 5%.',
    );
    expect(fastPath.citations.length).toBeGreaterThanOrEqual(2);

    // 6. Replace Document v1 -> v2 on real Postgres: zero old text returned even while v2 is queued/processing
    const repForm = new FormData();
    repForm.append('file', new Blob([minimalPdfBytes], { type: 'application/pdf' }), 'contract-v2.pdf');
    repForm.append('effective_date', '2026-01-01');
    const repRes = await fetch(`${baseUrl}/api/documents/${baseDocV1.id}/replace`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: repForm,
    });
    expect(repRes.status).toBe(201);
    const { document: baseDocV2 } = (await repRes.json()) as { document: DocumentRow };

    const whileV2Queued = await hybridSearch('retention 5% Defect Liability', eng1Ctx, {
      db,
      llm: fakeLlm,
    });
    expect(whileV2Queued.some((r) => r.document_id === baseDocV1.id)).toBe(false);
    expect(whileV2Queued.some((r) => r.content.includes('retention 5%'))).toBe(false);

    let processingSawOld = false;
    await processDocumentJob(
      {
        pool: db,
        llm: fakeLlm,
        extractPages: async () => {
          const mid = await hybridSearch('retention', eng1Ctx, { db, llm: fakeLlm });
          processingSawOld = mid.some(
            (r) => r.document_id === baseDocV1.id || r.content.includes('retention 5%'),
          );
          return {
            pageCount: 1,
            pages: [
              {
                pageNumber: 1,
                source: 'text',
                text: '13.3 Defect Liability Period\nThe Defect Liability Period retains retention 10%.',
                items: [],
              },
            ],
          };
        },
      },
      baseDocV2.id,
    );
    expect(processingSawOld).toBe(false);

    const afterV2Ready = await hybridSearch('retention', eng1Ctx, { db, llm: fakeLlm });
    expect(afterV2Ready.some((r) => r.document_id === baseDocV2.id)).toBe(true);
    expect(afterV2Ready.some((r) => r.content.includes('retention 10%'))).toBe(true);
    expect(afterV2Ready.some((r) => r.content.includes('retention 5%'))).toBe(false);
  });
});
