import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../app.js';
import { loadConfig, loadEnvFiles } from '../config.js';
import { createPool } from '../db/pool.js';
import { createLLMProvider } from '../llm/index.js';
import {
  buildEvalReport,
  type CitationSummary,
  type EvalMode,
  type EvalQuestion,
  type EvalReport,
  type EvalSearchMode,
  evaluateQuestionResult,
  formatConsoleComparisonTable,
  formatConsoleSummaryTable,
  formatResultsMarkdown,
  type ParsedSseResult,
  parseEvalQuestions,
  parseSseEvents,
  type QuestionEvalResult,
  type RetrievalModeSummary,
  type RetrievedChunkSummary,
  summarizeRetrievalMode,
} from './lib.js';

export interface UserSession {
  token: string;
  userId: number;
  email: string;
  role: string;
  packages: string[];
}

export interface RunEvaluationOptions {
  apiUrl: string;
  password?: string;
  questionsPath: string;
  resultsJsonPath: string;
  resultsMdPath: string;
  retrievalOnly?: boolean;
  compareRetrievalModes?: boolean;
  fetchFn?: typeof fetch;
  quiet?: boolean;
}

interface LoginResponseBody {
  token: string;
  user: {
    id: number;
    email: string;
    name: string;
    role: string;
    packages: string[];
  };
}

interface RetrieveResponseBody {
  chunks: RetrievedChunkSummary[];
  llmConfigured?: boolean;
}

function parseRetryDelayMs(res: Response): number {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000 + 250, 65_000);
    }
  }
  const reset = res.headers.get('ratelimit-reset');
  if (reset) {
    const seconds = Number(reset);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000 + 250, 65_000);
    }
  }
  return 5_000;
}

async function fetchWith429Retry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  maxRetries = 2,
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetchFn(url, init);
    if (res.status !== 429 || attempt >= maxRetries) {
      return res;
    }
    attempt += 1;
    await delay(parseRetryDelayMs(res));
  }
}

async function loginUsers(
  apiUrl: string,
  emails: readonly string[],
  password: string,
  fetchFn: typeof fetch,
): Promise<Map<string, UserSession>> {
  const sessions = new Map<string, UserSession>();
  const uniqueEmails = Array.from(new Set(emails.map((e) => e.toLowerCase())));

  for (const email of uniqueEmails) {
    const res = await fetchWith429Retry(fetchFn, `${apiUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Login failed for ${email} (${res.status}): ${errText}`);
    }

    const body = (await res.json()) as LoginResponseBody;
    sessions.set(email, {
      token: body.token,
      userId: body.user.id,
      email: body.user.email.toLowerCase(),
      role: body.user.role,
      packages: body.user.packages,
    });
  }

  return sessions;
}

async function callRetrieve(
  apiUrl: string,
  token: string,
  question: string,
  fetchFn: typeof fetch,
  searchMode: EvalSearchMode = 'hybrid',
): Promise<RetrieveResponseBody> {
  const res = await fetchWith429Retry(fetchFn, `${apiUrl}/api/chat/retrieve`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ question, topK: 5, mode: searchMode }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`POST /api/chat/retrieve failed (${res.status}): ${errText}`);
  }

  return (await res.json()) as RetrieveResponseBody;
}

async function callChatStream(
  apiUrl: string,
  token: string,
  question: string,
  conversationId: number | undefined,
  fetchFn: typeof fetch,
): Promise<ParsedSseResult> {
  const payload: { question: string; conversationId?: number } = { question };
  if (conversationId !== undefined) {
    payload.conversationId = conversationId;
  }

  const res = await fetchWith429Retry(fetchFn, `${apiUrl}/api/chat/stream`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text();
    let code: string | null = null;
    let message = `HTTP ${res.status}: ${text}`;
    try {
      const json = JSON.parse(text) as { error?: string; code?: string };
      message = json.error ?? message;
      code =
        json.code ??
        (res.status === 503 && /LLM key not configured/i.test(message)
          ? 'LLM_KEY_NOT_CONFIGURED'
          : null);
    } catch {
      if (res.status === 503 && /LLM key not configured/i.test(text)) {
        code = 'LLM_KEY_NOT_CONFIGURED';
      }
    }

    return {
      conversationId: conversationId ?? null,
      answer: '',
      citations: [] as CitationSummary[],
      outcome: null,
      latencyMs: null,
      error: message,
      errorCode: code,
    };
  }

  const rawSse = await res.text();
  return parseSseEvents(rawSse);
}

/**
 * Runs the CiteRoad evaluation suite against an API base URL and writes `results.json` and `results.md`.
 */
export async function runEvaluation(options: RunEvaluationOptions): Promise<EvalReport> {
  const apiUrl = options.apiUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const password = options.password ?? process.env.SEED_USER_PASSWORD ?? 'citeroad123';

  const rawQuestions = JSON.parse(await fs.readFile(options.questionsPath, 'utf8')) as unknown;
  const questions = parseEvalQuestions(rawQuestions);
  const questionById = new Map<string, EvalQuestion>(questions.map((q) => [q.id, q]));

  const sessions = await loginUsers(
    apiUrl,
    questions.map((q) => q.user),
    password,
    fetchFn,
  );

  let mode: EvalMode = options.retrievalOnly ? 'retrieval_only' : 'full';
  const compareModes = options.compareRetrievalModes ?? true;
  const conversationIdByQuestionId = new Map<string, number>();
  const results: QuestionEvalResult[] = [];
  const vectorModeResults: QuestionEvalResult[] = [];
  const keywordModeResults: QuestionEvalResult[] = [];

  for (const q of questions) {
    const session = sessions.get(q.user);
    if (!session) {
      throw new Error(`Missing login session for ${q.user}`);
    }

    const priorQuestion = q.followup_of ? questionById.get(q.followup_of) : undefined;
    const retrievalQuery = priorQuestion ? `${priorQuestion.question} ${q.question}` : q.question;

    const retrievalRes = await callRetrieve(apiUrl, session.token, retrievalQuery, fetchFn, 'hybrid');
    if (retrievalRes.llmConfigured === false && mode === 'full') {
      mode = 'retrieval_only';
    }

    if (compareModes) {
      const [vecRes, kwRes] = await Promise.all([
        callRetrieve(apiUrl, session.token, retrievalQuery, fetchFn, 'vector'),
        callRetrieve(apiUrl, session.token, retrievalQuery, fetchFn, 'keyword'),
      ]);
      vectorModeResults.push(
        evaluateQuestionResult({
          question: q,
          userRole: session.role,
          userPackages: session.packages,
          retrievedTop5: vecRes.chunks,
          chatResult: null,
        }),
      );
      keywordModeResults.push(
        evaluateQuestionResult({
          question: q,
          userRole: session.role,
          userPackages: session.packages,
          retrievedTop5: kwRes.chunks,
          chatResult: null,
        }),
      );
    }

    let chatResult: ParsedSseResult | null = null;
    if (mode === 'full') {
      const priorConvId = q.followup_of
        ? conversationIdByQuestionId.get(q.followup_of)
        : undefined;
      chatResult = await callChatStream(apiUrl, session.token, q.question, priorConvId, fetchFn);

      if (
        chatResult.errorCode === 'LLM_KEY_NOT_CONFIGURED' ||
        (chatResult.error !== null && /LLM key not configured/i.test(chatResult.error))
      ) {
        mode = 'retrieval_only';
        chatResult = null;
      } else if (chatResult.conversationId !== null) {
        conversationIdByQuestionId.set(q.id, chatResult.conversationId);
      }
    }

    results.push(
      evaluateQuestionResult({
        question: q,
        userRole: session.role,
        userPackages: session.packages,
        retrievedTop5: retrievalRes.chunks,
        chatResult,
      }),
    );
  }

  if (mode === 'retrieval_only') {
    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      if (r && r.outcome !== 'skipped_no_llm') {
        results[i] = {
          ...r,
          citation_pass: null,
          abstention_pass: null,
          overall_answer_pass: null,
          outcome: 'skipped_no_llm',
          answer_preview: null,
          citations: [],
          latency_ms: null,
          error: null,
        };
      }
    }
  }

  const retrievalComparison: RetrievalModeSummary[] | undefined = compareModes
    ? [
        summarizeRetrievalMode('vector', vectorModeResults),
        summarizeRetrievalMode('keyword', keywordModeResults),
        summarizeRetrievalMode('hybrid', results),
      ]
    : undefined;

  const report = buildEvalReport(results, { mode, apiUrl, retrievalComparison });

  await fs.mkdir(path.dirname(options.resultsJsonPath), { recursive: true });
  await fs.writeFile(options.resultsJsonPath, JSON.stringify(report, null, 2), 'utf8');
  await fs.mkdir(path.dirname(options.resultsMdPath), { recursive: true });
  await fs.writeFile(options.resultsMdPath, formatResultsMarkdown(report), 'utf8');

  if (!options.quiet) {
    console.log('\n=== CiteRoad Evaluation Summary ===');
    console.log(
      `Mode: ${report.mode === 'full' ? 'full (retrieval + LLM citations)' : 'retrieval_only (no LLM key configured)'}`,
    );
    console.log(`Target: ${report.api_url}\n`);
    console.log(formatConsoleSummaryTable(report));
    if (report.retrieval_comparison && report.retrieval_comparison.length > 0) {
      console.log('\n=== Retrieval Strategy Comparison (Vector vs Keyword vs Hybrid) ===');
      console.log(formatConsoleComparisonTable(report.retrieval_comparison));
    }
    console.log(`\nWrote ${options.resultsJsonPath}`);
    console.log(`Wrote ${options.resultsMdPath}`);
  }

  return report;
}

async function isServerHealthy(apiUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function startInProcessApi(): Promise<{ apiUrl: string; close: () => Promise<void> }> {
  const config = loadConfig();
  const pool = createPool(config.DATABASE_URL);
  await pool.query('SELECT 1');

  const llm = createLLMProvider(config);
  const app = createApp({
    db: pool,
    jwtSecret: config.JWT_SECRET,
    llm,
    embeddingDim: config.EMBEDDING_DIM,
    relevanceThreshold: config.RELEVANCE_THRESHOLD,
    loginRateLimitMax: 200,
    chatRateLimitMax: 200,
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const address = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await pool.end();
    },
  };
}

function parseCliArgs(argv: readonly string[]): {
  apiUrl?: string;
  questionsPath?: string;
  retrievalOnly: boolean;
} {
  let apiUrl: string | undefined;
  let questionsPath: string | undefined;
  let retrievalOnly = process.env.EVAL_RETRIEVAL_ONLY === 'true';

  for (const arg of argv) {
    if (arg === '--retrieval-only') {
      retrievalOnly = true;
    } else if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length);
    } else if (arg.startsWith('--questions=')) {
      questionsPath = arg.slice('--questions='.length);
    }
  }

  return { apiUrl, questionsPath, retrievalOnly };
}

/**
 * CLI entrypoint invoked by `eval/run.ts` (`npm run eval`).
 */
export async function runEvalCli(
  evalDir: string,
  argv: readonly string[] = process.argv.slice(2),
): Promise<EvalReport> {
  loadEnvFiles();

  const args = parseCliArgs(argv);
  const configuredPort = process.env.PORT ?? '4000';
  const targetUrl = args.apiUrl ?? process.env.EVAL_API_URL ?? `http://localhost:${configuredPort}`;

  let cleanup: (() => Promise<void>) | null = null;
  let apiUrl = targetUrl;

  if (!(await isServerHealthy(targetUrl))) {
    try {
      const embedded = await startInProcessApi();
      apiUrl = embedded.apiUrl;
      cleanup = embedded.close;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `API server is not reachable at ${targetUrl} and PostgreSQL fallback failed (${msg}). Start the database and API (or pass --api-url=...) before running \`npm run eval\`.`,
      );
    }
  }

  try {
    return await runEvaluation({
      apiUrl,
      questionsPath: args.questionsPath ?? path.join(evalDir, 'questions.json'),
      resultsJsonPath: path.join(evalDir, 'results.json'),
      resultsMdPath: path.join(evalDir, 'results.md'),
      retrievalOnly: args.retrievalOnly,
    });
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
}
