import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { describe, expect, it } from 'vitest';
import {
  buildEvalReport,
  EVAL_CATEGORIES,
  evaluateQuestionResult,
  formatConsoleSummaryTable,
  formatResultsMarkdown,
  parseEvalQuestions,
  parseSseEvents,
} from '../eval/lib.js';
import { runEvaluation } from '../eval/runner.js';
import { createApp } from '../app.js';
import type { DbQueryResult } from '../db/pool.js';
import { NOT_FOUND_ANSWER, type QueryGraphDeps, type QueryGraphStateValue, type RunQueryGraphInput } from '../graph/queryGraph.js';
import { FakeLLM, GeminiLLMProvider } from '../llm/index.js';
import { containsDevanagari } from '../modules/language/index.js';
import type { HybridSearchOptions, HybridSearchResult } from '../modules/retrieval/index.js';
import type { SampleManifest } from '../sample-data/generator.js';
import { DEFAULT_SEED_PASSWORD, SEED_USERS } from '../scripts/seed-users.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../../..');

const TEST_JWT_SECRET = 'eval-test-jwt-secret-at-least-32-chars';

interface MockDbState {
  conversations: Array<{ id: number; user_id: number; title: string; created_at: string }>;
  messages: Array<{
    id: number;
    conversation_id: number;
    role: 'user' | 'assistant';
    content: string;
    citations: unknown;
    answer_meta: unknown;
    created_at: string;
  }>;
  loginQueries: string[];
}

function createEvalMockDb(passwordHash: string) {
  const state: MockDbState = {
    conversations: [],
    messages: [],
    loginQueries: [],
  };

  let nextConvId = 1;
  let nextMsgId = 1;

  const userRows = SEED_USERS.map((u, idx) => ({
    id: idx + 1,
    email: u.email,
    name: u.name,
    password_hash: passwordHash,
    role: u.role,
    packages: [...u.packages],
  }));

  async function query<R = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<DbQueryResult<R>> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.includes('FROM users WHERE LOWER(email)')) {
      const email = String(params[0] ?? '').toLowerCase();
      state.loginQueries.push(email);
      const found = userRows.find((u) => u.email.toLowerCase() === email);
      return {
        rows: (found ? [found] : []) as unknown as R[],
        rowCount: found ? 1 : 0,
      };
    }

    if (normalized.startsWith('SELECT id, email, name, role FROM users WHERE id = $1')) {
      const id = Number(params[0]);
      const found = userRows.find((u) => u.id === id);
      return {
        rows: (found ? [found] : []) as unknown as R[],
        rowCount: found ? 1 : 0,
      };
    }

    if (normalized.includes('FROM user_packages WHERE user_id = $1')) {
      const id = Number(params[0]);
      const found = userRows.find((u) => u.id === id);
      const rows = (found?.packages ?? []).map((package_code) => ({ package_code }));
      return {
        rows: rows as unknown as R[],
        rowCount: rows.length,
      };
    }

    if (normalized.startsWith('INSERT INTO conversations')) {
      const row = {
        id: nextConvId,
        user_id: Number(params[0]),
        title: String(params[1] ?? ''),
        created_at: new Date().toISOString(),
      };
      nextConvId += 1;
      state.conversations.push(row);
      return {
        rows: [{ id: row.id }] as unknown as R[],
        rowCount: 1,
      };
    }

    if (normalized.includes('FROM conversations WHERE id = $1 AND user_id = $2')) {
      const convId = Number(params[0]);
      const userId = Number(params[1]);
      const found = state.conversations.find((c) => c.id === convId && c.user_id === userId);
      return {
        rows: (found ? [found] : []) as unknown as R[],
        rowCount: found ? 1 : 0,
      };
    }

    if (normalized.includes('FROM messages WHERE conversation_id = $1')) {
      const convId = Number(params[0]);
      const rows = state.messages
        .filter((m) => m.conversation_id === convId)
        .slice(-12)
        .map((m) => ({ role: m.role, content: m.content }));
      return {
        rows: rows as unknown as R[],
        rowCount: rows.length,
      };
    }

    if (normalized.startsWith('INSERT INTO messages')) {
      const msg = {
        id: nextMsgId,
        conversation_id: Number(params[0]),
        role: (normalized.includes("'user'") ? 'user' : 'assistant') as 'user' | 'assistant',
        content: String(params[1] ?? ''),
        citations: params[2] ? JSON.parse(String(params[2])) : [],
        answer_meta: params[3] ? JSON.parse(String(params[3])) : null,
        created_at: new Date().toISOString(),
      };
      nextMsgId += 1;
      state.messages.push(msg);
      return {
        rows: [{ id: msg.id }] as unknown as R[],
        rowCount: 1,
      };
    }

    if (normalized.startsWith('INSERT INTO query_log')) {
      return { rows: [] as unknown as R[], rowCount: 1 };
    }

    return { rows: [] as unknown as R[], rowCount: 0 };
  }

  return { db: { query }, state };
}

describe('eval questions dataset and runner', () => {
  it('validates eval/questions.json (>=30 questions, all 8 categories, aligned with sample manifest)', async () => {
    const rawQuestions = JSON.parse(
      await fs.readFile(path.join(repoRoot, 'eval/questions.json'), 'utf8'),
    ) as unknown;
    const questions = parseEvalQuestions(rawQuestions);

    expect(questions.length).toBeGreaterThanOrEqual(30);
    const hindiQuestions = questions.filter((q) => containsDevanagari(q.question));
    expect(hindiQuestions.length).toBeGreaterThanOrEqual(3);

    const categoriesPresent = new Set(questions.map((q) => q.category));
    for (const cat of EVAL_CATEGORIES) {
      expect(categoriesPresent.has(cat)).toBe(true);
    }

    const manifest = JSON.parse(
      await fs.readFile(path.join(repoRoot, 'sample-data/manifest.json'), 'utf8'),
    ) as SampleManifest;
    const corpusByTitle = new Map(
      manifest.documents
        .filter((d) => d.seed_role === 'corpus')
        .map((d) => [d.title, d]),
    );

    const seedEmails = new Set(SEED_USERS.map((u) => u.email.toLowerCase()));
    for (const q of questions) {
      expect(seedEmails.has(q.user)).toBe(true);

      if (q.category === 'restricted' || q.category === 'no_answer') {
        expect(q.expected_document).toBeNull();
        expect(q.expected_page).toBeNull();
      } else {
        expect(q.expected_document).not.toBeNull();
        const doc = corpusByTitle.get(q.expected_document ?? '');
        expect(doc).toBeDefined();
        expect(q.expected_page).toBeGreaterThanOrEqual(1);
        expect(q.expected_page).toBeLessThanOrEqual(doc?.page_count ?? 0);
      }
    }
  });

  it('parses SSE events and scores citation + abstention + aggregation accurately', () => {
    const ssePayload = [
      'event: meta\ndata: {"conversationId":12}\n\n',
      'event: token\ndata: {"token":"Retention is 10% "}\n\n',
      'event: token\ndata: {"token":"under Clause 18.4."}\n\n',
      'event: citations\ndata: {"citations":[{"document_id":11,"document_title":"Circular 2025-01: Revised Retention Money & IPC Payment Terms","page":1,"clause_number":"18.4"}]}\n\n',
      'event: done\ndata: {"messageId":99,"outcome":"answered","latency_ms":420}\n\n',
    ].join('');

    const parsed = parseSseEvents(ssePayload);
    expect(parsed.conversationId).toBe(12);
    expect(parsed.answer).toBe('Retention is 10% under Clause 18.4.');
    expect(parsed.outcome).toBe('answered');
    expect(parsed.latencyMs).toBe(420);
    expect(parsed.citations).toHaveLength(1);

    const row = evaluateQuestionResult({
      question: {
        id: 't1',
        question: 'Retention?',
        user: 'eng1@citeroad.dev',
        expected_document: 'Circular 2025-01: Revised Retention Money & IPC Payment Terms',
        expected_page: 1,
        category: 'amendment',
      },
      userRole: 'engineer',
      userPackages: ['PKG1'],
      retrievedTop5: [
        {
          id: 1,
          document_id: 11,
          title: 'Circular 2025-01: Revised Retention Money & IPC Payment Terms',
          page: 1,
          clause_number: '18.4',
          package_code: 'all',
          score: 1.02,
          exact_match: true,
        },
      ],
      chatResult: parsed,
    });

    expect(row.retrieval_hit_at_5).toBe(true);
    expect(row.retrieval_access_safe).toBe(true);
    expect(row.citation_pass).toBe(true);
    expect(row.overall_answer_pass).toBe(true);

    // Restricted abstention must fail if it leaks a restricted package OR emits citations
    const leakedRow = evaluateQuestionResult({
      question: {
        id: 't2',
        question: 'PKG2 pile cap?',
        user: 'eng1@citeroad.dev',
        expected_document: null,
        expected_page: null,
        category: 'restricted',
      },
      userRole: 'engineer',
      userPackages: ['PKG1'],
      retrievedTop5: [
        {
          id: 9,
          document_id: 21,
          title: 'Minutes of Package 2 Viaduct Pier Foundation Meeting',
          page: 1,
          clause_number: '5.1.1',
          package_code: 'PKG2',
          score: 0.9,
        },
      ],
      chatResult: {
        conversationId: 2,
        answer: NOT_FOUND_ANSWER,
        citations: [],
        outcome: 'not_found',
        latencyMs: 110,
        error: null,
        errorCode: null,
      },
    });
    expect(leakedRow.retrieval_access_safe).toBe(false);
    expect(leakedRow.abstention_pass).toBe(true);

    const report = buildEvalReport([row, leakedRow], {
      mode: 'full',
      apiUrl: 'http://localhost:4000',
    });
    const table = formatConsoleSummaryTable(report);
    const md = formatResultsMarkdown(report);
    expect(table).toContain('amendment');
    expect(table).toContain('OVERALL');
    expect(md).toContain('# CiteRoad Evaluation Results');
    expect(md).toContain('Retrieval Hit@5');
  });

  it('runs full evaluation end-to-end against API routes and writes results.json + results.md', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-eval-full-'));
    try {
      const passwordHash = await bcrypt.hash(DEFAULT_SEED_PASSWORD, 4);
      const { db, state } = createEvalMockDb(passwordHash);

      const questionsFixture = [
        {
          id: 'e1',
          question: 'What is the test frequency for Embankment in Table 5.1?',
          user: 'eng1@citeroad.dev',
          expected_document: 'Quality Assurance & Testing Manual',
          expected_page: 1,
          category: 'table',
        },
        {
          id: 'e2',
          question: 'And what about GSB in that same table?',
          user: 'eng1@citeroad.dev',
          expected_document: 'Quality Assurance & Testing Manual',
          expected_page: 1,
          category: 'followup',
          followup_of: 'e1',
        },
        {
          id: 'e3',
          question: 'What pile depth was approved for PKG2 pile caps?',
          user: 'eng1@citeroad.dev',
          expected_document: null,
          expected_page: null,
          category: 'restricted',
        },
        {
          id: 'e4',
          question: 'What drone ceiling applies?',
          user: 'eng2@citeroad.dev',
          expected_document: null,
          expected_page: null,
          category: 'no_answer',
        },
      ];

      const questionsPath = path.join(tmpDir, 'questions.json');
      const resultsJsonPath = path.join(tmpDir, 'results.json');
      const resultsMdPath = path.join(tmpDir, 'results.md');
      await fs.writeFile(questionsPath, JSON.stringify(questionsFixture), 'utf8');

      const sawFollowupHistory: number[] = [];

      const mockRetrieve = async (
        query: string,
        _ctx: unknown,
        _options: HybridSearchOptions,
      ): Promise<HybridSearchResult[]> => {
        if (query.toLowerCase().includes('embankment') || query.toLowerCase().includes('gsb')) {
          return [
            {
              id: 101,
              document_id: 3,
              title: 'Quality Assurance & Testing Manual',
              doc_type: 'quality_manual',
              issue_date: '2025-01-15',
              effective_date: '2025-01-20',
              package_code: 'all',
              page: 1,
              clause_number: '5.2.1',
              chunk_type: 'table',
              content: 'Table 5.1 Embankment GSB',
              source_text: null,
              score: 0.91,
              exact_match: false,
            },
          ];
        }
        return [
          {
            id: 102,
            document_id: 1,
            title: 'Concession Agreement — NH-48 Bypass Corridor',
            doc_type: 'contract',
            issue_date: '2025-01-10',
            effective_date: '2025-01-15',
            package_code: 'all',
            page: 1,
            clause_number: '1.1',
            chunk_type: 'text',
            content: 'Scope of the project',
            source_text: null,
            score: 0.25,
            exact_match: false,
          },
        ];
      };

      const mockRunGraph = async (
        deps: QueryGraphDeps,
        input: RunQueryGraphInput,
      ): Promise<QueryGraphStateValue> => {
        if (input.question.includes('GSB')) {
          sawFollowupHistory.push(input.history?.length ?? 0);
        }

        const isQa = input.question.includes('Embankment') || input.question.includes('GSB');
        if (isQa) {
          deps.onToken?.('See Table 5.1.');
          return {
            ctx: input.ctx,
            question: input.question,
            history: input.history ?? [],
            standalone: input.question,
            isHindi: false,
            asOnDate: undefined,
            activeDate: '2026-01-01',
            retrieved: [],
            context: [],
            grade: { passed: true, bestScore: 0.91, reason: 'ok' },
            labeledPassages: [],
            answerSegments: [{ text: 'See Table 5.1.', passage_ids: ['P1'] }],
            citations: [
              {
                passage_id: 'P1',
                chunk_id: 101,
                document_id: 3,
                document_title: 'Quality Assurance & Testing Manual',
                page: 1,
                clause_number: '5.2.1',
                quote: 'Table 5.1',
              },
            ],
            suggestions: [],
            matchedRows: [],
            conflict: null,
            changedNote: null,
            outcome: 'answered',
            usage: { tokensIn: 10, tokensOut: 5, costUsd: 0, calls: 1, latencyMs: 45 },
            stageLatencies: { rewrite: 0, retrieve: 10, grade: 10, generate: 25 },
          };
        }

        return {
          ctx: input.ctx,
          question: input.question,
          history: input.history ?? [],
          standalone: input.question,
          isHindi: false,
          asOnDate: undefined,
          activeDate: '2026-01-01',
          retrieved: [],
          context: [],
          grade: { passed: false, bestScore: 0.25, reason: 'not found' },
          labeledPassages: [],
          answerSegments: [{ text: NOT_FOUND_ANSWER, passage_ids: [] }],
          citations: [],
          suggestions: [],
          matchedRows: [],
          conflict: null,
          changedNote: null,
          outcome: 'not_found',
          usage: { tokensIn: 10, tokensOut: 4, costUsd: 0, calls: 1, latencyMs: 25 },
          stageLatencies: { rewrite: 0, retrieve: 15, grade: 10, generate: 0 },
        };
      };

      const app = createApp({
        db,
        jwtSecret: TEST_JWT_SECRET,
        llm: new FakeLLM(),
        loginRateLimitMax: 100,
        chatRateLimitMax: 100,
        hybridSearchFn: mockRetrieve,
        runGraphFn: mockRunGraph,
      });

      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });

      try {
        const address = server.address() as AddressInfo;
        const report = await runEvaluation({
          apiUrl: `http://127.0.0.1:${address.port}`,
          questionsPath,
          resultsJsonPath,
          resultsMdPath,
          quiet: true,
        });

        expect(report.mode).toBe('full');
        expect(report.overall.total_questions).toBe(4);
        expect(report.overall.retrieval_hit_at_5_rate).toBe(1);
        expect(report.overall.citation_rate).toBe(1);
        expect(report.overall.abstention_pass_rate).toBe(1);
        expect(report.overall.overall_answer_pass_rate).toBe(1);
        expect(report.overall.restricted_isolation_rate).toBe(1);
        // Should login once per unique email (eng1 + eng2 = 2 logins for 4 questions)
        expect(state.loginQueries).toEqual(['eng1@citeroad.dev', 'eng2@citeroad.dev']);
        // Follow-up should inherit conversation history (>= 2 messages from prior turn)
        expect(sawFollowupHistory).toEqual([2]);

        const savedJson = JSON.parse(await fs.readFile(resultsJsonPath, 'utf8')) as {
          mode: string;
          overall: { overall_answer_pass_rate: number };
        };
        const savedMd = await fs.readFile(resultsMdPath, 'utf8');
        expect(savedJson.mode).toBe('full');
        expect(savedJson.overall.overall_answer_pass_rate).toBe(1);
        expect(report.retrieval_comparison?.map((c) => c.mode)).toEqual([
          'vector',
          'keyword',
          'hybrid',
        ]);
        expect(savedMd).toContain('| `followup` | 1 | 100.0% (1/1) | 100.0% (1/1) |');
        expect(savedMd).toContain('## Retrieval Comparison: Vector vs Keyword vs Hybrid (PPT)');
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports running without an LLM key by running retrieval metrics only', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-eval-nollm-'));
    try {
      const passwordHash = await bcrypt.hash(DEFAULT_SEED_PASSWORD, 4);
      const { db } = createEvalMockDb(passwordHash);

      const questionsFixture = [
        {
          id: 'r1',
          question: 'Under clause 18.4, what is retention money?',
          user: 'eng1@citeroad.dev',
          expected_document: 'Circular 2025-01: Revised Retention Money & IPC Payment Terms',
          expected_page: 1,
          category: 'amendment',
        },
        {
          id: 'r2',
          question: 'What was decided for PKG2 pile caps?',
          user: 'eng1@citeroad.dev',
          expected_document: null,
          expected_page: null,
          category: 'restricted',
        },
      ];

      const questionsPath = path.join(tmpDir, 'questions.json');
      const resultsJsonPath = path.join(tmpDir, 'results.json');
      const resultsMdPath = path.join(tmpDir, 'results.md');
      await fs.writeFile(questionsPath, JSON.stringify(questionsFixture), 'utf8');

      // Simulate missing GOOGLE_API_KEY: GeminiLLMProvider with empty apiKey -> isConfigured() === false
      const unconfiguredLlm = new GeminiLLMProvider({
        apiKey: '',
        chatModelName: 'gemini-2.5-flash',
        embedModelName: 'text-embedding-004',
        embeddingDim: 768,
      });
      expect(unconfiguredLlm.isConfigured()).toBe(false);

      const mockRetrieve = async (
        query: string,
        ctx: { packages: readonly string[] },
        options: HybridSearchOptions,
      ): Promise<HybridSearchResult[]> => {
        // Verify /api/chat/retrieve supplies a configured fallback embedder (FakeLLM) even when Gemini key is absent
        expect(options.llm?.isConfigured()).toBe(true);
        expect(ctx.packages).toEqual(['PKG1']);

        if (query.includes('18.4')) {
          return [
            {
              id: 50,
              document_id: 11,
              title: 'Circular 2025-01: Revised Retention Money & IPC Payment Terms',
              doc_type: 'circular',
              issue_date: '2025-03-20',
              effective_date: '2025-04-01',
              package_code: 'all',
              page: 1,
              clause_number: '18.4',
              chunk_type: 'text',
              content: '18.4 Retention money increased from 5% to 10%.',
              source_text: null,
              score: 1.03,
              exact_match: true,
            },
          ];
        }
        return [];
      };

      const app = createApp({
        db,
        jwtSecret: TEST_JWT_SECRET,
        llm: unconfiguredLlm,
        hybridSearchFn: mockRetrieve,
      });

      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });

      try {
        const address = server.address() as AddressInfo;
        const report = await runEvaluation({
          apiUrl: `http://127.0.0.1:${address.port}`,
          questionsPath,
          resultsJsonPath,
          resultsMdPath,
          quiet: true,
        });

        expect(report.mode).toBe('retrieval_only');
        expect(report.overall.retrieval_hit_at_5_rate).toBe(1);
        expect(report.overall.restricted_isolation_rate).toBe(1);
        expect(report.overall.citation_rate).toBeNull();
        expect(report.overall.overall_answer_pass_rate).toBeNull();
        expect(report.results.every((r) => r.outcome === 'skipped_no_llm')).toBe(true);

        const md = await fs.readFile(resultsMdPath, 'utf8');
        expect(md).toContain('Retrieval-Only Mode');
        expect(md).toContain('Skipped (no LLM key)');
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
