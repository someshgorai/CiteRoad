import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { DbClient, DbPool, DbQueryResult } from '../db/pool.js';
import { type JobQueueClient } from '../documents/index.js';
import type { QueryGraphDeps, QueryGraphStateValue, RunQueryGraphInput } from '../graph/queryGraph.js';
import { FakeLLM, LlmKeyNotConfiguredError } from '../llm/index.js';

const TEST_JWT_SECRET = 'test-endpoints-secret-at-least-32-chars';

interface UserRecord {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'engineer' | 'head_office';
  packages: string[];
  created_at: string;
}

interface DocRecord {
  id: number;
  title: string;
  doc_type: string;
  package_code: string;
  status: string;
  file_path: string;
}

interface ChunkRecord {
  id: number;
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string | null;
  source: 'text' | 'ocr';
}

interface ConvRecord {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
}

interface MsgRecord {
  id: number;
  conversation_id: number;
  role: 'user' | 'assistant';
  content: string;
  citations: unknown;
  answer_meta: unknown;
  created_at: string;
}

interface FeedbackRecord {
  id: number;
  message_id: number;
  user_id: number;
  rating: 'up' | 'down';
  comment: string | null;
  created_at: string;
}

interface QueryLogRecord {
  id: number;
  user_id: number | null;
  conversation_id: number | null;
  question: string;
  rewritten_question: string | null;
  latency_ms: number;
  stage_latencies: { rewrite: number; retrieve: number; grade: number; generate: number };
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  retrieved_chunk_ids: number[];
  outcome: 'answered' | 'not_found';
  created_at: string;
}

function createFullApiMockDb(pdf1Path: string, pdf2Path: string, pdfSupersededPath: string) {
  const now = new Date().toISOString();
  const users: UserRecord[] = [
    { id: 1, email: 'admin@citeroad.dev', name: 'Admin', role: 'admin', packages: [], created_at: now },
    { id: 2, email: 'eng1@citeroad.dev', name: 'Eng1', role: 'engineer', packages: ['PKG1'], created_at: now },
    { id: 3, email: 'eng2@citeroad.dev', name: 'Eng2', role: 'engineer', packages: ['PKG2'], created_at: now },
  ];

  const docs: DocRecord[] = [
    { id: 1, title: 'PKG1 Pavement Spec', doc_type: 'spec', package_code: 'PKG1', status: 'ready', file_path: pdf1Path },
    { id: 2, title: 'PKG2 Bridge Spec', doc_type: 'spec', package_code: 'PKG2', status: 'ready', file_path: pdf2Path },
    { id: 3, title: 'Old Spec v1', doc_type: 'spec', package_code: 'all', status: 'superseded', file_path: pdfSupersededPath },
  ];

  const chunks: ChunkRecord[] = [
    {
      id: 10,
      document_id: 1,
      page: 5,
      clause_number: '4.1',
      chunk_type: 'text',
      content: '4.1 DBM thickness is 90 mm.',
      source_text: '4.1 DBM thickness is 90 mm.',
      source: 'text',
    },
    {
      id: 20,
      document_id: 2,
      page: 3,
      clause_number: '8.2',
      chunk_type: 'text',
      content: '8.2 PKG2 pile cap concrete grade M40.',
      source_text: '8.2 PKG2 pile cap concrete grade M40.',
      source: 'text',
    },
  ];

  const conversations: ConvRecord[] = [];
  const messages: MsgRecord[] = [];
  const feedbacks: FeedbackRecord[] = [];
  const queryLogs: QueryLogRecord[] = [];
  let nextConvId = 1;
  let nextMsgId = 1;
  let nextFbId = 1;
  let nextLogId = 1;

  const isDocAllowed = (sql: string, values: unknown[], doc: DocRecord): boolean => {
    if (doc.status !== 'ready') {
      return false;
    }
    const pkgMatch = /ANY\(\$(\d+)::text\[\]\)/.exec(sql);
    if (pkgMatch) {
      const pkgs = values[Number(pkgMatch[1]) - 1] as string[];
      return doc.package_code === 'all' || pkgs.includes(doc.package_code);
    }
    if (sql.includes("d.package_code = 'all'")) {
      return doc.package_code === 'all';
    }
    return true;
  };

  const client: DbClient = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      values: unknown[] = [],
    ): Promise<DbQueryResult<Row>> {
      if (sql.includes('FROM users WHERE id = $1')) {
        const u = users.find((x) => x.id === Number(values[0]));
        return u
          ? { rows: [{ id: u.id, email: u.email, name: u.name, role: u.role } as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM user_packages WHERE user_id = $1')) {
        const u = users.find((x) => x.id === Number(values[0]));
        const rows = (u?.packages ?? []).map((p) => ({ package_code: p })) as unknown as Row[];
        return { rows, rowCount: rows.length };
      }

      // Conversations
      if (sql.includes('INSERT INTO conversations')) {
        const conv: ConvRecord = {
          id: nextConvId++,
          user_id: Number(values[0]),
          title: String(values[1]),
          created_at: new Date().toISOString(),
        };
        conversations.push(conv);
        return { rows: [{ id: conv.id } as unknown as Row], rowCount: 1 };
      }

      if (sql.includes('FROM conversations WHERE id = $1 AND user_id = $2')) {
        const conv = conversations.find(
          (c) => c.id === Number(values[0]) && c.user_id === Number(values[1]),
        );
        return conv
          ? { rows: [conv as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM conversations') && sql.includes('WHERE user_id = $1')) {
        const rows = conversations
          .filter((c) => c.user_id === Number(values[0]))
          .sort((a, b) => b.id - a.id);
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // Messages
      if (sql.includes('INSERT INTO messages')) {
        const isAssistant = sql.includes("'assistant'");
        const msg: MsgRecord = isAssistant
          ? {
              id: nextMsgId++,
              conversation_id: Number(values[0]),
              role: 'assistant',
              content: String(values[1]),
              citations: JSON.parse(String(values[2])),
              answer_meta: JSON.parse(String(values[3])),
              created_at: new Date().toISOString(),
            }
          : {
              id: nextMsgId++,
              conversation_id: Number(values[0]),
              role: 'user',
              content: String(values[1]),
              citations: [],
              answer_meta: null,
              created_at: new Date().toISOString(),
            };
        messages.push(msg);
        return { rows: [{ id: msg.id } as unknown as Row], rowCount: 1 };
      }

      if (sql.includes('FROM messages') && sql.includes('LIMIT 12')) {
        const convId = Number(values[0]);
        const recent = messages
          .filter((m) => m.conversation_id === convId)
          .slice(-12)
          .map((m) => ({ role: m.role, content: m.content }));
        return { rows: recent as unknown as Row[], rowCount: recent.length };
      }

      if (sql.includes('FROM messages') && sql.includes('WHERE conversation_id = $1')) {
        const convId = Number(values[0]);
        const rows = messages.filter((m) => m.conversation_id === convId);
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // Feedback
      if (sql.includes('SELECT m.id, c.user_id') && sql.includes('FROM messages m')) {
        const msg = messages.find((m) => m.id === Number(values[0]));
        if (!msg) {
          return { rows: [], rowCount: 0 };
        }
        const conv = conversations.find((c) => c.id === msg.conversation_id);
        return conv
          ? { rows: [{ id: msg.id, user_id: conv.user_id } as unknown as Row], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (sql.includes('INSERT INTO feedback')) {
        const fb: FeedbackRecord = {
          id: nextFbId++,
          message_id: Number(values[0]),
          user_id: Number(values[1]),
          rating: values[2] as 'up' | 'down',
          comment: (values[3] as string | null) ?? null,
          created_at: new Date().toISOString(),
        };
        feedbacks.push(fb);
        return { rows: [fb as unknown as Row], rowCount: 1 };
      }

      // Query log
      if (sql.includes('INSERT INTO query_log')) {
        const parsedStages = JSON.parse(String(values[5] ?? '{}')) as {
          rewrite?: number;
          retrieve?: number;
          grade?: number;
          generate?: number;
        };
        const log: QueryLogRecord = {
          id: nextLogId++,
          user_id: Number(values[0]),
          conversation_id: Number(values[1]),
          question: String(values[2]),
          rewritten_question: String(values[3]),
          latency_ms: Number(values[4]),
          stage_latencies: {
            rewrite: Number(parsedStages.rewrite ?? 0),
            retrieve: Number(parsedStages.retrieve ?? 0),
            grade: Number(parsedStages.grade ?? 0),
            generate: Number(parsedStages.generate ?? 0),
          },
          tokens_in: Number(values[6]),
          tokens_out: Number(values[7]),
          cost_usd: Number(values[8]),
          retrieved_chunk_ids: values[9] as number[],
          outcome: values[10] as 'answered' | 'not_found',
          created_at: new Date().toISOString(),
        };
        queryLogs.push(log);
        return { rows: [], rowCount: 1 };
      }

      // GET /api/documents/:id/file
      if (sql.includes('SELECT d.id, d.title, d.file_path')) {
        const doc = docs.find((d) => d.id === Number(values[0]));
        if (!doc || !isDocAllowed(sql, values, doc)) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{ id: doc.id, title: doc.title, file_path: doc.file_path } as unknown as Row],
          rowCount: 1,
        };
      }

      // GET /api/chunks/:id
      if (sql.includes('FROM chunks c') && sql.includes('WHERE c.id = $1')) {
        const chunk = chunks.find((c) => c.id === Number(values[0]));
        if (!chunk) {
          return { rows: [], rowCount: 0 };
        }
        const doc = docs.find((d) => d.id === chunk.document_id);
        if (!doc || !isDocAllowed(sql, values, doc)) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{ ...chunk, document_title: doc.title } as unknown as Row],
          rowCount: 1,
        };
      }

      // Admin endpoints
      if (sql.includes('FROM feedback f')) {
        const rows = feedbacks.map((f) => {
          const msg = messages.find((m) => m.id === f.message_id)!;
          const user = users.find((u) => u.id === f.user_id)!;
          const prevQuestion = [...messages]
            .reverse()
            .find((m) => m.conversation_id === msg.conversation_id && m.role === 'user' && m.id < msg.id);
          return {
            id: f.id,
            message_id: f.message_id,
            rating: f.rating,
            comment: f.comment,
            created_at: f.created_at,
            user_id: user.id,
            user_email: user.email,
            user_name: user.name,
            user_role: user.role,
            question: prevQuestion?.content ?? null,
            answer: msg.content,
            conversation_id: msg.conversation_id,
          };
        });
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      if (sql.includes('FROM query_log') && sql.includes('ORDER BY created_at DESC')) {
        return { rows: [...queryLogs].reverse() as unknown as Row[], rowCount: queryLogs.length };
      }

      if (sql.includes('AVG(latency_ms)')) {
        const total = queryLogs.length;
        const sumLat = queryLogs.reduce((s, q) => s + q.latency_ms, 0);
        const sumIn = queryLogs.reduce((s, q) => s + q.tokens_in, 0);
        const sumOut = queryLogs.reduce((s, q) => s + q.tokens_out, 0);
        const sumCost = queryLogs.reduce((s, q) => s + q.cost_usd, 0);
        const sumRewrite = queryLogs.reduce((s, q) => s + q.stage_latencies.rewrite, 0);
        const sumRetrieve = queryLogs.reduce((s, q) => s + q.stage_latencies.retrieve, 0);
        const sumGrade = queryLogs.reduce((s, q) => s + q.stage_latencies.grade, 0);
        const sumGenerate = queryLogs.reduce((s, q) => s + q.stage_latencies.generate, 0);
        return {
          rows: [
            {
              total_queries: total,
              avg_latency_ms: total ? sumLat / total : 0,
              total_latency_ms: sumLat,
              avg_tokens_in: total ? sumIn / total : 0,
              avg_tokens_out: total ? sumOut / total : 0,
              total_tokens_in: sumIn,
              total_tokens_out: sumOut,
              avg_cost_usd: total ? sumCost / total : 0,
              total_cost_usd: sumCost,
              total_rewrite_ms: sumRewrite,
              total_retrieve_ms: sumRetrieve,
              total_grade_ms: sumGrade,
              total_generate_ms: sumGenerate,
              answered_count: queryLogs.filter((q) => q.outcome === 'answered').length,
              not_found_count: queryLogs.filter((q) => q.outcome === 'not_found').length,
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM users u') && sql.includes('LEFT JOIN user_packages')) {
        return { rows: users as unknown as Row[], rowCount: users.length };
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  const pool: DbPool = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      values?: unknown[],
    ): Promise<DbQueryResult<Row>> {
      return client.query<Row>(sql, values);
    },
    async connect(): Promise<DbClient> {
      return client;
    },
    async end(): Promise<void> {},
  };

  return { pool, conversations, messages, feedbacks, queryLogs };
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const blocks = raw.split(/\r?\n\r?\n/).filter((b) => b.trim().length > 0);
  return blocks.map((block) => {
    let event = 'message';
    let dataLine = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLine += line.slice(5).trim();
      }
    }
    return { event, data: JSON.parse(dataLine) as unknown };
  });
}

describe('Chat SSE, Conversations, Feedback, File/Chunk access, Admin, and Security endpoints', () => {
  it('streams SSE chat events, persists history + query_log, and validates feedback ownership', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-api-test-'));
    const pdf1 = path.join(tmpDir, 'pkg1.pdf');
    const pdf2 = path.join(tmpDir, 'pkg2.pdf');
    const pdfOld = path.join(tmpDir, 'old.pdf');
    await fs.writeFile(pdf1, '%PDF-1.4\npkg1\n%%EOF');
    await fs.writeFile(pdf2, '%PDF-1.4\npkg2\n%%EOF');
    await fs.writeFile(pdfOld, '%PDF-1.4\nold\n%%EOF');

    const dbCtx = createFullApiMockDb(pdf1, pdf2, pdfOld);
    const fakeLlm = new FakeLLM({ embeddingDim: 16 });
    const capturedHistories: Array<{ question: string; historyLen: number }> = [];

    const stubRunGraph = async (
      deps: QueryGraphDeps,
      input: RunQueryGraphInput,
    ): Promise<QueryGraphStateValue> => {
      capturedHistories.push({ question: input.question, historyLen: input.history?.length ?? 0 });
      deps.onToken?.('DBM thickness ');
      deps.onToken?.('is 90 mm.');
      return {
        ctx: input.ctx,
        question: input.question,
        history: input.history ?? [],
        standalone: input.question,
        isHindi: false,
        asOnDate: input.asOnDate,
        activeDate: input.asOnDate ?? '2026-01-01',
        retrieved: [
          {
            id: 10,
            document_id: 1,
            title: 'PKG1 Pavement Spec',
            doc_type: 'spec',
            issue_date: '2025-01-01',
            effective_date: '2025-01-01',
            package_code: 'PKG1',
            page: 5,
            clause_number: '4.1',
            chunk_type: 'text',
            content: '4.1 DBM thickness is 90 mm.',
            source_text: '4.1 DBM thickness is 90 mm.',
            score: 0.9,
            exact_match: true,
          },
        ],
        context: [],
        grade: { passed: true, bestScore: 0.9, reason: 'ok' },
        labeledPassages: [],
        answerSegments: [{ text: 'DBM thickness is 90 mm.', passage_ids: ['P1'] }],
        citations: [
          {
            passage_id: 'P1',
            chunk_id: 10,
            document_id: 1,
            document_title: 'PKG1 Pavement Spec',
            page: 5,
            clause_number: '4.1',
            quote: '4.1 DBM thickness is 90 mm.',
          },
        ],
        suggestions: [],
        matchedRows: [],
        conflict: null,
        changedNote: null,
        outcome: 'answered',
        usage: { tokensIn: 120, tokensOut: 30, costUsd: 0.0001, calls: 2, latencyMs: 42 },
        stageLatencies: { rewrite: 5, retrieve: 12, grade: 8, generate: 17 },
      };
    };

    const jobQueue: JobQueueClient = { async send() { return 'job-1'; } };
    const app = createApp({
      db: dbCtx.pool,
      jwtSecret: TEST_JWT_SECRET,
      llm: fakeLlm,
      uploadDir: tmpDir,
      jobQueue,
      webOrigin: 'http://localhost:5173',
      chatRateLimitMax: 5,
      runGraphFn: stubRunGraph,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const adminToken = jwt.sign({ sub: '1' }, TEST_JWT_SECRET, { expiresIn: '8h' });
      const eng1Token = jwt.sign({ sub: '2' }, TEST_JWT_SECRET, { expiresIn: '8h' });
      const eng2Token = jwt.sign({ sub: '3' }, TEST_JWT_SECRET, { expiresIn: '8h' });

      // 1. Zod validation error returns { error, code }
      const badChatRes = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ question: '' }),
      });
      expect(badChatRes.status).toBe(400);
      const badChatJson = (await badChatRes.json()) as { error: string; code: string };
      expect(badChatJson.code).toBe('VALIDATION_ERROR');

      // 2. First chat turn creates conversation, streams meta/token/citations/done, persists messages & query_log
      const sseRes = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ question: 'What is DBM thickness?' }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

      const events = parseSseEvents(await sseRes.text());
      expect(events.map((e) => e.event)).toEqual(['meta', 'token', 'token', 'citations', 'done']);
      const meta = events[0]!.data as { conversationId: number };
      const done = events[4]!.data as { messageId: number; outcome: string; latency_ms: number };
      expect(meta.conversationId).toBe(1);
      expect(done.outcome).toBe('answered');
      expect(done.latency_ms).toBe(42);
      expect(dbCtx.queryLogs).toHaveLength(1);
      expect(dbCtx.queryLogs[0]?.retrieved_chunk_ids).toEqual([10]);

      // 3. Follow-up turn loads previous turn(s) as history
      const sseRes2 = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ conversationId: meta.conversationId, question: 'And WMM?' }),
      });
      expect(sseRes2.status).toBe(200);
      await sseRes2.text();
      expect(capturedHistories[1]?.historyLen).toBe(2);

      // 4. GET /api/conversations & GET /api/conversations/:id/messages
      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(convRes.status).toBe(200);
      const convPayload = (await convRes.json()) as { conversations: Array<{ id: number }> };
      expect(convPayload.conversations).toHaveLength(1);

      const msgsRes = await fetch(`${baseUrl}/api/conversations/${meta.conversationId}/messages`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(msgsRes.status).toBe(200);
      const msgsPayload = (await msgsRes.json()) as { messages: Array<{ id: number; role: string }> };
      expect(msgsPayload.messages).toHaveLength(4);

      // Another engineer cannot read eng1's conversation
      const otherMsgsRes = await fetch(`${baseUrl}/api/conversations/${meta.conversationId}/messages`, {
        headers: { authorization: `Bearer ${eng2Token}` },
      });
      expect(otherMsgsRes.status).toBe(404);

      // 5. POST /api/messages/:id/feedback only on user's own conversation
      const otherFbRes = await fetch(`${baseUrl}/api/messages/${done.messageId}/feedback`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng2Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ rating: 'down', comment: 'Not mine' }),
      });
      expect(otherFbRes.status).toBe(403);

      const ownFbRes = await fetch(`${baseUrl}/api/messages/${done.messageId}/feedback`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ rating: 'up', comment: 'Accurate page citation' }),
      });
      expect(ownFbRes.status).toBe(201);

      // 6. GET /api/documents/:id/file streams allowed PDF and returns 404 (not 403) for restricted/superseded
      const fileOkRes = await fetch(`${baseUrl}/api/documents/1/file`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(fileOkRes.status).toBe(200);
      expect(fileOkRes.headers.get('content-type')).toBe('application/pdf');
      expect(await fileOkRes.text()).toContain('%PDF-1.4');

      const filePkg2Res = await fetch(`${baseUrl}/api/documents/2/file`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(filePkg2Res.status).toBe(404);
      expect((await filePkg2Res.json()) as { code: string }).toMatchObject({ code: 'NOT_FOUND' });

      const fileSupersededRes = await fetch(`${baseUrl}/api/documents/3/file`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(fileSupersededRes.status).toBe(404);

      // 7. GET /api/chunks/:id respects access rules
      const chunkOkRes = await fetch(`${baseUrl}/api/chunks/10`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(chunkOkRes.status).toBe(200);
      expect(await chunkOkRes.json()).toMatchObject({
        id: 10,
        page: 5,
        text: '4.1 DBM thickness is 90 mm.',
      });

      const chunkForbiddenRes = await fetch(`${baseUrl}/api/chunks/20`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(chunkForbiddenRes.status).toBe(404);

      // 8. Admin endpoints (feedback, stats, users)
      const nonAdminStats = await fetch(`${baseUrl}/api/admin/stats`, {
        headers: { authorization: `Bearer ${eng1Token}` },
      });
      expect(nonAdminStats.status).toBe(403);

      const adminFbRes = await fetch(`${baseUrl}/api/admin/feedback`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminFbRes.status).toBe(200);
      expect(await adminFbRes.json()).toMatchObject({
        feedback: [
          {
            rating: 'up',
            comment: 'Accurate page citation',
            question: 'What is DBM thickness?',
            answer: 'DBM thickness is 90 mm.',
            user_email: 'eng1@citeroad.dev',
          },
        ],
      });

      const adminStatsRes = await fetch(`${baseUrl}/api/admin/stats`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminStatsRes.status).toBe(200);
      const statsJson = (await adminStatsRes.json()) as {
        queries: Array<{ stage_latencies: { rewrite: number; retrieve: number; grade: number; generate: number } }>;
        averages: {
          total_queries: number;
          avg_latency_ms: number;
          total_latency_ms: number;
          total_tokens_in: number;
          total_tokens_out: number;
          total_cost_usd: number;
          stage_totals_ms: { rewrite: number; retrieve: number; grade: number; generate: number };
        };
      };
      expect(statsJson.queries).toHaveLength(2);
      expect(statsJson.queries[0]?.stage_latencies).toEqual({
        rewrite: 5,
        retrieve: 12,
        grade: 8,
        generate: 17,
      });
      expect(statsJson.averages.total_queries).toBe(2);
      expect(statsJson.averages.avg_latency_ms).toBe(42);
      expect(statsJson.averages.total_latency_ms).toBe(84);
      expect(statsJson.averages.total_tokens_in).toBe(240);
      expect(statsJson.averages.total_tokens_out).toBe(60);
      expect(statsJson.averages.stage_totals_ms).toEqual({
        rewrite: 10,
        retrieve: 24,
        grade: 16,
        generate: 34,
      });

      const adminUsersRes = await fetch(`${baseUrl}/api/admin/users`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminUsersRes.status).toBe(200);
      const usersJson = (await adminUsersRes.json()) as { users: Array<Record<string, unknown>> };
      expect(usersJson.users).toHaveLength(3);
      expect(usersJson.users[0]?.password_hash).toBeUndefined();

      // 9. CORS, Helmet, and chat rate limit
      const corsOk = await fetch(`${baseUrl}/health`, {
        headers: { origin: 'http://localhost:5173' },
      });
      expect(corsOk.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
      expect(corsOk.headers.get('x-content-type-options')).toBe('nosniff');

      const corsBlocked = await fetch(`${baseUrl}/api/conversations`, {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example.com' },
      });
      expect(corsBlocked.status).toBe(403);
      expect(corsBlocked.headers.get('access-control-allow-origin')).toBeNull();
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
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits SSE error event without stack trace on LlmKeyNotConfiguredError and enforces chat rate limit', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-sse-err-'));
    const dbCtx = createFullApiMockDb('', '', '');
    const fakeLlm = new FakeLLM({ embeddingDim: 16 });

    const app = createApp({
      db: dbCtx.pool,
      jwtSecret: TEST_JWT_SECRET,
      llm: fakeLlm,
      uploadDir: tmpDir,
      jobQueue: { async send() { return 'j'; } },
      chatRateLimitMax: 2,
      chatRateLimitWindowMs: 60_000,
      runGraphFn: async () => {
        throw new LlmKeyNotConfiguredError();
      },
      mountRoutes: (expressApp) => {
        expressApp.get('/api/test/boom', () => {
          throw new Error('Sensitive internal failure');
        });
      },
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const eng1Token = jwt.sign({ sub: '2' }, TEST_JWT_SECRET, { expiresIn: '8h' });

      // 1. SSE error event
      const errSse = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ question: 'hello' }),
      });
      expect(errSse.status).toBe(200);
      const events = parseSseEvents(await errSse.text());
      expect(events.map((e) => e.event)).toEqual(['meta', 'error']);
      expect(events[1]?.data).toEqual({
        error: 'LLM key not configured',
        code: 'LLM_KEY_NOT_CONFIGURED',
      });

      // 2. Second request hits 2/2 limit, third request returns 429
      await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ question: 'hello 2' }),
      });

      const rateLimited = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${eng1Token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ question: 'hello 3' }),
      });
      expect(rateLimited.status).toBe(429);

      // 3. Unhandled errors never expose stack traces
      const boomRes = await fetch(`${baseUrl}/api/test/boom`);
      expect(boomRes.status).toBe(500);
      const boomBody = await boomRes.text();
      expect(boomBody).not.toContain('Sensitive internal failure');
      expect(boomBody).not.toContain('at ');
      expect(JSON.parse(boomBody)).toEqual({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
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
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
