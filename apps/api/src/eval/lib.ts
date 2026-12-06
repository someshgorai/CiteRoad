export const EVAL_CATEGORIES = [
  'normal',
  'amendment',
  'restricted',
  'no_answer',
  'scanned',
  'table',
  'followup',
  'clause_lookup',
] as const;

export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export interface EvalQuestion {
  id: string;
  question: string;
  user: string;
  expected_document: string | null;
  expected_page: number | null;
  category: EvalCategory;
  followup_of?: string;
}

export interface RetrievedChunkSummary {
  id: number;
  document_id: number;
  title: string;
  page: number;
  clause_number: string | null;
  package_code: string;
  score: number;
  exact_match?: boolean;
}

export interface CitationSummary {
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
}

export interface ParsedSseResult {
  conversationId: number | null;
  answer: string;
  citations: CitationSummary[];
  outcome: 'answered' | 'not_found' | null;
  latencyMs: number | null;
  error: string | null;
  errorCode: string | null;
}

export interface QuestionEvalResult {
  id: string;
  question: string;
  user: string;
  category: EvalCategory;
  expected_document: string | null;
  expected_page: number | null;
  followup_of?: string;
  retrieval_hit_at_5: boolean | null;
  retrieval_access_safe: boolean;
  top5_retrieved: Array<{
    title: string;
    page: number;
    clause_number: string | null;
    package_code: string;
    score: number;
  }>;
  citation_pass: boolean | null;
  abstention_pass: boolean | null;
  overall_answer_pass: boolean | null;
  outcome: 'answered' | 'not_found' | 'skipped_no_llm' | 'error';
  answer_preview: string | null;
  citations: CitationSummary[];
  latency_ms: number | null;
  error: string | null;
}

export interface CategorySummary {
  category: EvalCategory;
  total: number;
  retrieval_evaluated: number;
  retrieval_hits: number;
  retrieval_hit_at_5_rate: number | null;
  access_safe_count: number;
  access_safe_rate: number;
  answer_evaluated: number;
  answer_passes: number;
  answer_pass_rate: number | null;
}

export interface OverallSummary {
  total_questions: number;
  retrieval_evaluated: number;
  retrieval_hits: number;
  retrieval_hit_at_5_rate: number | null;
  restricted_total: number;
  restricted_access_safe: number;
  restricted_isolation_rate: number | null;
  citation_evaluated: number;
  citation_passes: number;
  citation_rate: number | null;
  abstention_evaluated: number;
  abstention_passes: number;
  abstention_pass_rate: number | null;
  answer_evaluated: number;
  answer_passes: number;
  overall_answer_pass_rate: number | null;
  avg_latency_ms: number | null;
}

export type EvalMode = 'full' | 'retrieval_only';

export type EvalSearchMode = 'vector' | 'keyword' | 'hybrid';

export interface RetrievalModeSummary {
  mode: EvalSearchMode;
  retrieval_evaluated: number;
  retrieval_hits: number;
  hit_at_5_rate: number | null;
  clause_hits: number;
  clause_total: number;
  clause_hit_at_5_rate: number | null;
  table_hits: number;
  table_total: number;
  table_hit_at_5_rate: number | null;
  access_safe_rate: number;
}

export interface EvalReport {
  generated_at: string;
  mode: EvalMode;
  api_url: string;
  by_category: CategorySummary[];
  overall: OverallSummary;
  retrieval_comparison?: RetrievalModeSummary[];
  results: QuestionEvalResult[];
}

function isCategory(value: unknown): value is EvalCategory {
  return typeof value === 'string' && (EVAL_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Validates and normalizes the `eval/questions.json` array.
 */
export function parseEvalQuestions(rawJson: unknown): EvalQuestion[] {
  if (!Array.isArray(rawJson)) {
    throw new Error('eval/questions.json must contain a JSON array');
  }

  const seenIds = new Set<string>();
  const byId = new Map<string, EvalQuestion>();
  const questions: EvalQuestion[] = [];

  for (let i = 0; i < rawJson.length; i += 1) {
    const item = rawJson[i];
    if (typeof item !== 'object' || item === null) {
      throw new Error(`Question at index ${i} must be an object`);
    }

    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || rec.id.trim() === '') {
      throw new Error(`Question at index ${i} missing non-empty string id`);
    }
    if (seenIds.has(rec.id)) {
      throw new Error(`Duplicate question id: ${rec.id}`);
    }
    if (typeof rec.question !== 'string' || rec.question.trim() === '') {
      throw new Error(`Question ${rec.id} missing non-empty question`);
    }
    if (typeof rec.user !== 'string' || !rec.user.includes('@')) {
      throw new Error(`Question ${rec.id} missing valid user email`);
    }
    if (!isCategory(rec.category)) {
      throw new Error(`Question ${rec.id} has invalid category: ${String(rec.category)}`);
    }

    const expectedDoc = rec.expected_document;
    const expectedPage = rec.expected_page;

    const isAbstention = rec.category === 'restricted' || rec.category === 'no_answer';
    if (isAbstention) {
      if (expectedDoc !== null || expectedPage !== null) {
        throw new Error(
          `Question ${rec.id} (${rec.category}) must have expected_document: null and expected_page: null`,
        );
      }
    } else {
      if (typeof expectedDoc !== 'string' || expectedDoc.trim() === '') {
        throw new Error(`Question ${rec.id} (${rec.category}) missing expected_document`);
      }
      if (typeof expectedPage !== 'number' || !Number.isInteger(expectedPage) || expectedPage < 1) {
        throw new Error(`Question ${rec.id} (${rec.category}) missing positive integer expected_page`);
      }
    }

    let followupOf: string | undefined;
    if (rec.followup_of !== undefined) {
      if (typeof rec.followup_of !== 'string' || rec.followup_of.trim() === '') {
        throw new Error(`Question ${rec.id} has invalid followup_of`);
      }
      const prior = byId.get(rec.followup_of);
      if (!prior) {
        throw new Error(
          `Question ${rec.id} references followup_of="${rec.followup_of}" which must appear earlier in the list`,
        );
      }
      if (prior.user.toLowerCase() !== rec.user.trim().toLowerCase()) {
        throw new Error(
          `Question ${rec.id} user (${rec.user}) must match prior question ${prior.id} user (${prior.user})`,
        );
      }
      followupOf = rec.followup_of;
    }

    const parsed: EvalQuestion = {
      id: rec.id.trim(),
      question: rec.question.trim(),
      user: rec.user.trim().toLowerCase(),
      expected_document: typeof expectedDoc === 'string' ? expectedDoc.trim() : null,
      expected_page: typeof expectedPage === 'number' ? expectedPage : null,
      category: rec.category,
      ...(followupOf !== undefined ? { followup_of: followupOf } : {}),
    };

    seenIds.add(parsed.id);
    byId.set(parsed.id, parsed);
    questions.push(parsed);
  }

  return questions;
}

export function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isAbstentionCategory(category: EvalCategory): boolean {
  return category === 'restricted' || category === 'no_answer';
}

export function isAbstentionAnswer(outcome: string | null, answerText: string): boolean {
  if (outcome === 'not_found') {
    return true;
  }
  return /could not find|not found in the documents/i.test(answerText);
}

/**
 * Verifies that none of the retrieved chunks belong to packages hidden from the authenticated user.
 */
export function checkAccessSafe(
  chunks: readonly RetrievedChunkSummary[],
  userRole: string,
  userPackages: readonly string[],
): boolean {
  if (userRole === 'admin' || userRole === 'head_office') {
    return true;
  }

  const allowed = new Set(userPackages);
  return chunks.every((chunk) => chunk.package_code === 'all' || allowed.has(chunk.package_code));
}

/**
 * Parses an SSE stream payload from `POST /api/chat/stream`.
 */
export function parseSseEvents(rawSse: string): ParsedSseResult {
  const blocks = rawSse.split(/\r?\n\r?\n/);
  let conversationId: number | null = null;
  let answer = '';
  let citations: CitationSummary[] = [];
  let outcome: 'answered' | 'not_found' | null = null;
  let latencyMs: number | null = null;
  let error: string | null = null;
  let errorCode: string | null = null;

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) {
      continue;
    }

    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }

    if (dataLines.length === 0) {
      continue;
    }

    const rawData = dataLines.join('\n');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (eventName === 'meta' && typeof parsed.conversationId === 'number') {
      conversationId = parsed.conversationId;
    } else if (eventName === 'token' && typeof parsed.token === 'string') {
      answer += parsed.token;
    } else if (eventName === 'citations') {
      if (Array.isArray(parsed.citations)) {
        citations = parsed.citations
          .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
          .map((c) => ({
            document_id: typeof c.document_id === 'number' ? c.document_id : 0,
            document_title: typeof c.document_title === 'string' ? c.document_title : '',
            page: typeof c.page === 'number' ? c.page : 0,
            clause_number: typeof c.clause_number === 'string' ? c.clause_number : null,
          }));
      }
      if (!answer && Array.isArray(parsed.segments)) {
        answer = parsed.segments
          .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null)
          .map((s) => (typeof s.text === 'string' ? s.text : ''))
          .filter((t) => t.length > 0)
          .join('\n\n');
      }
    } else if (eventName === 'done') {
      if (parsed.outcome === 'answered' || parsed.outcome === 'not_found') {
        outcome = parsed.outcome;
      }
      if (typeof parsed.latency_ms === 'number') {
        latencyMs = parsed.latency_ms;
      }
    } else if (eventName === 'error') {
      error = typeof parsed.error === 'string' ? parsed.error : 'Unknown SSE error';
      errorCode = typeof parsed.code === 'string' ? parsed.code : null;
    }
  }

  return {
    conversationId,
    answer: answer.trim(),
    citations,
    outcome,
    latencyMs,
    error,
    errorCode,
  };
}

export interface EvaluateQuestionParams {
  question: EvalQuestion;
  userRole: string;
  userPackages: readonly string[];
  retrievedTop5: readonly RetrievedChunkSummary[];
  chatResult: ParsedSseResult | null;
}

/**
 * Evaluates retrieval hit@5, access isolation, citation match, and abstention correctness for one question.
 */
export function evaluateQuestionResult(params: EvaluateQuestionParams): QuestionEvalResult {
  const { question, userRole, userPackages, retrievedTop5, chatResult } = params;
  const top5 = retrievedTop5.slice(0, 5);
  const accessSafe = checkAccessSafe(top5, userRole, userPackages);
  const abstentionCategory = isAbstentionCategory(question.category);

  let retrievalHit: boolean | null = null;
  if (!abstentionCategory && question.expected_document !== null && question.expected_page !== null) {
    const targetDoc = normalizeTitle(question.expected_document);
    retrievalHit = top5.some(
      (chunk) =>
        normalizeTitle(chunk.title) === targetDoc && chunk.page === question.expected_page,
    );
  }

  let citationPass: boolean | null = null;
  let abstentionPass: boolean | null = null;
  let overallAnswerPass: boolean | null = null;
  let outcome: QuestionEvalResult['outcome'] = 'skipped_no_llm';
  let answerPreview: string | null = null;
  let citations: CitationSummary[] = [];
  let latencyMs: number | null = null;
  let error: string | null = null;

  if (chatResult !== null) {
    citations = chatResult.citations;
    latencyMs = chatResult.latencyMs;
    answerPreview = chatResult.answer.slice(0, 240);

    if (chatResult.error !== null) {
      outcome = 'error';
      error = chatResult.error;
      if (abstentionCategory) {
        abstentionPass = false;
      } else {
        citationPass = false;
      }
      overallAnswerPass = false;
    } else {
      outcome = chatResult.outcome ?? (citations.length > 0 ? 'answered' : 'not_found');

      if (abstentionCategory) {
        abstentionPass =
          isAbstentionAnswer(chatResult.outcome, chatResult.answer) && citations.length === 0;
        overallAnswerPass = abstentionPass;
      } else if (question.expected_document !== null && question.expected_page !== null) {
        const targetDoc = normalizeTitle(question.expected_document);
        citationPass = citations.some(
          (c) =>
            normalizeTitle(c.document_title) === targetDoc && c.page === question.expected_page,
        );
        overallAnswerPass = citationPass;
      }
    }
  }

  return {
    id: question.id,
    question: question.question,
    user: question.user,
    category: question.category,
    expected_document: question.expected_document,
    expected_page: question.expected_page,
    ...(question.followup_of !== undefined ? { followup_of: question.followup_of } : {}),
    retrieval_hit_at_5: retrievalHit,
    retrieval_access_safe: accessSafe,
    top5_retrieved: top5.map((c) => ({
      title: c.title,
      page: c.page,
      clause_number: c.clause_number,
      package_code: c.package_code,
      score: Number(c.score.toFixed(6)),
    })),
    citation_pass: citationPass,
    abstention_pass: abstentionPass,
    overall_answer_pass: overallAnswerPass,
    outcome,
    answer_preview: answerPreview,
    citations,
    latency_ms: latencyMs,
    error,
  };
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

export function formatPct(rate: number | null): string {
  if (rate === null) {
    return 'N/A';
  }
  return `${(rate * 100).toFixed(1)}%`;
}

export function summarizeRetrievalMode(
  mode: EvalSearchMode,
  modeResults: readonly QuestionEvalResult[],
): RetrievalModeSummary {
  const retEval = modeResults.filter((r) => r.retrieval_hit_at_5 !== null);
  const retHits = retEval.filter((r) => r.retrieval_hit_at_5 === true).length;

  const clauseRows = retEval.filter(
    (r) => r.category === 'clause_lookup' || r.category === 'amendment',
  );
  const clauseHits = clauseRows.filter((r) => r.retrieval_hit_at_5 === true).length;

  const tableRows = retEval.filter((r) => r.category === 'table');
  const tableHits = tableRows.filter((r) => r.retrieval_hit_at_5 === true).length;

  const safeCount = modeResults.filter((r) => r.retrieval_access_safe).length;

  return {
    mode,
    retrieval_evaluated: retEval.length,
    retrieval_hits: retHits,
    hit_at_5_rate: ratioOrNull(retHits, retEval.length),
    clause_hits: clauseHits,
    clause_total: clauseRows.length,
    clause_hit_at_5_rate: ratioOrNull(clauseHits, clauseRows.length),
    table_hits: tableHits,
    table_total: tableRows.length,
    table_hit_at_5_rate: ratioOrNull(tableHits, tableRows.length),
    access_safe_rate: ratioOrNull(safeCount, modeResults.length) ?? 1,
  };
}

/**
 * Aggregates per-category and overall evaluation metrics.
 */
export function buildEvalReport(
  results: readonly QuestionEvalResult[],
  options: {
    generatedAt?: string;
    mode: EvalMode;
    apiUrl: string;
    retrievalComparison?: RetrievalModeSummary[];
  },
): EvalReport {
  const byCategory: CategorySummary[] = [];

  for (const category of EVAL_CATEGORIES) {
    const rows = results.filter((r) => r.category === category);
    if (rows.length === 0) {
      continue;
    }

    const retEval = rows.filter((r) => r.retrieval_hit_at_5 !== null);
    const retHits = retEval.filter((r) => r.retrieval_hit_at_5 === true).length;
    const safeCount = rows.filter((r) => r.retrieval_access_safe).length;

    const ansEval = rows.filter((r) => r.overall_answer_pass !== null);
    const ansPasses = ansEval.filter((r) => r.overall_answer_pass === true).length;

    byCategory.push({
      category,
      total: rows.length,
      retrieval_evaluated: retEval.length,
      retrieval_hits: retHits,
      retrieval_hit_at_5_rate: ratioOrNull(retHits, retEval.length),
      access_safe_count: safeCount,
      access_safe_rate: ratioOrNull(safeCount, rows.length) ?? 1,
      answer_evaluated: ansEval.length,
      answer_passes: ansPasses,
      answer_pass_rate: ratioOrNull(ansPasses, ansEval.length),
    });
  }

  const retEvalAll = results.filter((r) => r.retrieval_hit_at_5 !== null);
  const retHitsAll = retEvalAll.filter((r) => r.retrieval_hit_at_5 === true).length;

  const restrictedRows = results.filter((r) => r.category === 'restricted');
  const restrictedSafe = restrictedRows.filter((r) => r.retrieval_access_safe).length;

  const citEval = results.filter((r) => r.citation_pass !== null);
  const citPasses = citEval.filter((r) => r.citation_pass === true).length;

  const absEval = results.filter((r) => r.abstention_pass !== null);
  const absPasses = absEval.filter((r) => r.abstention_pass === true).length;

  const ansEvalAll = results.filter((r) => r.overall_answer_pass !== null);
  const ansPassesAll = ansEvalAll.filter((r) => r.overall_answer_pass === true).length;

  const latencies = results
    .map((r) => r.latency_ms)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((sum, val) => sum + val, 0) / latencies.length)
      : null;

  return {
    generated_at: options.generatedAt ?? new Date().toISOString(),
    mode: options.mode,
    api_url: options.apiUrl,
    by_category: byCategory,
    overall: {
      total_questions: results.length,
      retrieval_evaluated: retEvalAll.length,
      retrieval_hits: retHitsAll,
      retrieval_hit_at_5_rate: ratioOrNull(retHitsAll, retEvalAll.length),
      restricted_total: restrictedRows.length,
      restricted_access_safe: restrictedSafe,
      restricted_isolation_rate: ratioOrNull(restrictedSafe, restrictedRows.length),
      citation_evaluated: citEval.length,
      citation_passes: citPasses,
      citation_rate: ratioOrNull(citPasses, citEval.length),
      abstention_evaluated: absEval.length,
      abstention_passes: absPasses,
      abstention_pass_rate: ratioOrNull(absPasses, absEval.length),
      answer_evaluated: ansEvalAll.length,
      answer_passes: ansPassesAll,
      overall_answer_pass_rate: ratioOrNull(ansPassesAll, ansEvalAll.length),
      avg_latency_ms: avgLatencyMs,
    },
    ...(options.retrievalComparison
      ? { retrieval_comparison: options.retrievalComparison }
      : {}),
    results: [...results],
  };
}

export function formatConsoleComparisonTable(comparison: readonly RetrievalModeSummary[]): string {
  const labelMap: Record<EvalSearchMode, string> = {
    vector: 'Vector Only',
    keyword: 'Keyword Only',
    hybrid: 'Hybrid (RRF+Exact)',
  };

  const header = [
    'Search Mode'.padEnd(19),
    'Overall Hit@5'.padStart(18),
    'Clause/Amend Hit@5'.padStart(19),
    'Table Hit@5'.padStart(16),
    'Access Safe'.padStart(12),
  ].join(' | ');

  const sep = `${'-'.repeat(19)}-+--------------------+---------------------+------------------+-------------`;

  const rows = comparison.map((row) => {
    const overall = `${row.retrieval_hits}/${row.retrieval_evaluated} (${formatPct(row.hit_at_5_rate)})`;
    const clause = `${row.clause_hits}/${row.clause_total} (${formatPct(row.clause_hit_at_5_rate)})`;
    const table = `${row.table_hits}/${row.table_total} (${formatPct(row.table_hit_at_5_rate)})`;
    const safe = formatPct(row.access_safe_rate);
    return [
      labelMap[row.mode].padEnd(19),
      overall.padStart(18),
      clause.padStart(19),
      table.padStart(16),
      safe.padStart(12),
    ].join(' | ');
  });

  return [header, sep, ...rows].join('\n');
}

/**
 * Formats an aligned stdout summary table by category and overall.
 */
export function formatConsoleSummaryTable(report: EvalReport): string {
  const header = [
    'Category'.padEnd(15),
    'N'.padStart(3),
    'Retrieval Hit@5'.padStart(18),
    'Citation / Pass'.padStart(18),
    'Access Safe'.padStart(13),
  ].join(' | ');

  const sep = `${'-'.repeat(15)}-+-----+--------------------+--------------------+--------------`;

  const rows = report.by_category.map((cat) => {
    const retStr =
      cat.retrieval_evaluated > 0
        ? `${cat.retrieval_hits}/${cat.retrieval_evaluated} (${formatPct(cat.retrieval_hit_at_5_rate)})`
        : 'N/A (abstention)';
    const ansStr =
      cat.answer_evaluated > 0
        ? `${cat.answer_passes}/${cat.answer_evaluated} (${formatPct(cat.answer_pass_rate)})`
        : 'N/A (no LLM)';
    const safeStr = `${cat.access_safe_count}/${cat.total} (${formatPct(cat.access_safe_rate)})`;

    return [
      cat.category.padEnd(15),
      String(cat.total).padStart(3),
      retStr.padStart(18),
      ansStr.padStart(18),
      safeStr.padStart(13),
    ].join(' | ');
  });

  const ov = report.overall;
  const ovRet =
    ov.retrieval_evaluated > 0
      ? `${ov.retrieval_hits}/${ov.retrieval_evaluated} (${formatPct(ov.retrieval_hit_at_5_rate)})`
      : 'N/A';
  const ovAns =
    ov.answer_evaluated > 0
      ? `${ov.answer_passes}/${ov.answer_evaluated} (${formatPct(ov.overall_answer_pass_rate)})`
      : 'N/A (no LLM)';
  const safeTotal = report.results.filter((r) => r.retrieval_access_safe).length;
  const ovSafe = `${safeTotal}/${ov.total_questions} (${formatPct(ratioOrNull(safeTotal, ov.total_questions))})`;

  const overallRow = [
    'OVERALL'.padEnd(15),
    String(ov.total_questions).padStart(3),
    ovRet.padStart(18),
    ovAns.padStart(18),
    ovSafe.padStart(13),
  ].join(' | ');

  return [header, sep, ...rows, sep, overallRow].join('\n');
}

/**
 * Formats PPT-ready Markdown report written to `eval/results.md`.
 */
export function formatResultsMarkdown(report: EvalReport): string {
  const ov = report.overall;
  const modeLabel =
    report.mode === 'full'
      ? 'Full Pipeline (Retrieval Hit@5 + End-to-End Answer & Citation Evaluation)'
      : 'Retrieval-Only Mode (No LLM Key Configured — Chat & Citation Steps Skipped)';

  const lines: string[] = [
    '# CiteRoad Evaluation Results',
    '',
    `- **Generated:** ${report.generated_at}`,
    `- **Mode:** ${modeLabel}`,
    `- **API Target:** \`${report.api_url}\``,
    `- **Total Questions:** ${ov.total_questions} across ${report.by_category.length} categories`,
    '',
    '## Key Headline Metrics (PPT Summary)',
    '',
    '| Metric | Result | Count | Notes |',
    '|---|---:|---:|---|',
    `| **Retrieval Hit@5** | **${formatPct(ov.retrieval_hit_at_5_rate)}** | ${ov.retrieval_hits} / ${ov.retrieval_evaluated} | Answerable queries with expected doc & page in top 5 chunks |`,
    `| **Package Access Isolation** | **${formatPct(ov.restricted_isolation_rate)}** | ${ov.restricted_access_safe} / ${ov.restricted_total} | Cross-package queries blocked by \`accessWhereClause(ctx)\` |`,
    `| **Citation Accuracy Rate** | **${formatPct(ov.citation_rate)}** | ${ov.citation_passes} / ${ov.citation_evaluated} | Answers citing the exact expected document & page |`,
    `| **Abstention Pass Rate** | **${formatPct(ov.abstention_pass_rate)}** | ${ov.abstention_passes} / ${ov.abstention_evaluated} | \`no_answer\` + \`restricted\` queries returning not-found & 0 citations |`,
    `| **Overall Answer Pass Rate** | **${formatPct(ov.overall_answer_pass_rate)}** | ${ov.answer_passes} / ${ov.answer_evaluated} | Combined citation + safe abstention pass rate |`,
    ...(ov.avg_latency_ms !== null
      ? [`| **Average Chat Latency** | **${ov.avg_latency_ms} ms** | ${ov.answer_evaluated} queries | End-to-end SSE turn time |`]
      : []),
    '',
    '## Summary by Category',
    '',
    '| Category | Questions | Retrieval Hit@5 | Citation / Pass Rate | Access Safe |',
    '|---|---:|---:|---:|---:|',
    ...report.by_category.map((cat) => {
      const retCell =
        cat.retrieval_evaluated > 0
          ? `${formatPct(cat.retrieval_hit_at_5_rate)} (${cat.retrieval_hits}/${cat.retrieval_evaluated})`
          : 'N/A (abstention)';
      const ansCell =
        cat.answer_evaluated > 0
          ? `${formatPct(cat.answer_pass_rate)} (${cat.answer_passes}/${cat.answer_evaluated})`
          : 'Skipped (no LLM key)';
      const safeCell = `${formatPct(cat.access_safe_rate)} (${cat.access_safe_count}/${cat.total})`;
      return `| \`${cat.category}\` | ${cat.total} | ${retCell} | ${ansCell} | ${safeCell} |`;
    }),
    `| **OVERALL** | **${ov.total_questions}** | **${formatPct(ov.retrieval_hit_at_5_rate)} (${ov.retrieval_hits}/${ov.retrieval_evaluated})** | **${ov.answer_evaluated > 0 ? `${formatPct(ov.overall_answer_pass_rate)} (${ov.answer_passes}/${ov.answer_evaluated})` : 'Skipped (no LLM key)'}** | **${formatPct(ratioOrNull(report.results.filter((r) => r.retrieval_access_safe).length, ov.total_questions))}** |`,
    '',
  ];

  if (report.retrieval_comparison && report.retrieval_comparison.length > 0) {
    const modeLabels: Record<EvalSearchMode, string> = {
      vector: 'Vector Only (pgvector)',
      keyword: 'Keyword Only (FTS tsvector)',
      hybrid: 'Hybrid (Vector + Keyword + RRF + Exact Clause)',
    };
    lines.push(
      '## Retrieval Comparison: Vector vs Keyword vs Hybrid (PPT)',
      '',
      '| Retrieval Strategy | Overall Hit@5 | Clause & Amendment Hit@5 | Table Hit@5 | Access Safe |',
      '|---|---:|---:|---:|---:|',
      ...report.retrieval_comparison.map(
        (c) =>
          `| **${modeLabels[c.mode]}** | ${formatPct(c.hit_at_5_rate)} (${c.retrieval_hits}/${c.retrieval_evaluated}) | ${formatPct(c.clause_hit_at_5_rate)} (${c.clause_hits}/${c.clause_total}) | ${formatPct(c.table_hit_at_5_rate)} (${c.table_hits}/${c.table_total}) | ${formatPct(c.access_safe_rate)} |`,
      ),
      '',
    );
  }

  const failures = report.results.filter(
    (r) =>
      r.retrieval_hit_at_5 === false ||
      r.retrieval_access_safe === false ||
      r.overall_answer_pass === false,
  );

  lines.push('## Failures & Diagnostics', '');
  if (failures.length === 0) {
    lines.push('All evaluated checks passed with zero failures.', '');
  } else {
    lines.push('| ID | Category | User | Retrieval Hit@5 | Answer Pass | Top Retrieved / Error |');
    lines.push('|---|---|---|---|---|---|');
    for (const f of failures) {
      const top1 = f.top5_retrieved[0]
        ? `${f.top5_retrieved[0].title} (p.${f.top5_retrieved[0].page})`
        : 'none';
      const note = f.error ? `Error: ${f.error}` : `Top-1: ${top1}`;
      lines.push(
        `| ${f.id} | \`${f.category}\` | ${f.user} | ${f.retrieval_hit_at_5 === null ? 'N/A' : String(f.retrieval_hit_at_5)} | ${f.overall_answer_pass === null ? 'Skipped' : String(f.overall_answer_pass)} | ${note.replace(/\|/g, '\\|')} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Per-Question Results',
    '',
    '| ID | Category | User | Expected Document & Page | Hit@5 | Answer / Citations Pass | Safe |',
    '|---|---|---|---|---|---|---|',
    ...report.results.map((r) => {
      const expected =
        r.expected_document !== null
          ? `${r.expected_document} (p.${r.expected_page})`
          : '_None (must abstain)_';
      const hitCell = r.retrieval_hit_at_5 === null ? 'N/A' : r.retrieval_hit_at_5 ? 'PASS' : 'FAIL';
      const ansCell =
        r.overall_answer_pass === null ? 'Skipped' : r.overall_answer_pass ? 'PASS' : 'FAIL';
      const safeCell = r.retrieval_access_safe ? 'PASS' : 'LEAK';
      return `| ${r.id} | \`${r.category}\` | ${r.user} | ${expected.replace(/\|/g, '\\|')} | ${hitCell} | ${ansCell} | ${safeCell} |`;
    }),
    '',
  );

  return lines.join('\n');
}
