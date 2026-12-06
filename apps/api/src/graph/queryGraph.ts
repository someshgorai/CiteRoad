import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import type { AccessContext } from '../auth/types.js';
import type { DbQueryable } from '../db/pool.js';
import type { ChatMessage, ChatOptions, LLMProvider } from '../llm/types.js';
import { UsageTracker } from '../llm/utils.js';
import { type ContextPassage, resolveAmendments } from '../modules/amendments/index.js';
import { type ResolvedCitation, validateAndResolveCitations } from '../modules/citations/index.js';
import {
  CONFLICT_DISAGREE_MESSAGE,
  type ConflictDetectionResult,
  detectConflict,
} from '../modules/conflicts/index.js';
import {
  type AnswerSegment,
  generateGroundedAnswer,
  type LabeledPassage,
  labelPassages,
} from '../modules/generate/index.js';
import { gradePassages, type GradeResult } from '../modules/grade/index.js';
import { containsDevanagari, translateHindiForRetrieval } from '../modules/language/index.js';
import {
  hybridSearch,
  type HybridSearchResult,
  type MatchedTableRow,
} from '../modules/retrieval/index.js';

export const NOT_FOUND_ANSWER = 'I could not find this in the documents.';
const DEFAULT_SUGGESTIONS_LIMIT = 3;

export interface SuggestedPassage {
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  content: string;
  score: number;
}

export interface StageLatenciesMs {
  rewrite: number;
  retrieve: number;
  grade: number;
  generate: number;
}

export interface QueryUsageMetrics {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  calls: number;
  latencyMs: number;
}

export const QueryGraphState = Annotation.Root({
  ctx: Annotation<AccessContext>(),
  question: Annotation<string>(),
  history: Annotation<ChatMessage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  standalone: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  isHindi: Annotation<boolean>({
    reducer: (_prev, next) => next,
    default: () => false,
  }),
  asOnDate: Annotation<string | undefined>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
  activeDate: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => new Date().toISOString().slice(0, 10),
  }),
  retrieved: Annotation<HybridSearchResult[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  conflict: Annotation<ConflictDetectionResult | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  context: Annotation<ContextPassage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  grade: Annotation<GradeResult | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  labeledPassages: Annotation<LabeledPassage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  answerSegments: Annotation<AnswerSegment[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  citations: Annotation<ResolvedCitation[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  matchedRows: Annotation<MatchedTableRow[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  suggestions: Annotation<SuggestedPassage[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  changedNote: Annotation<string | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  outcome: Annotation<'answered' | 'not_found'>({
    reducer: (_prev, next) => next,
    default: () => 'not_found',
  }),
  usage: Annotation<QueryUsageMetrics>({
    reducer: (_prev, next) => next,
    default: () => ({
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      calls: 0,
      latencyMs: 0,
    }),
  }),
  stageLatencies: Annotation<StageLatenciesMs>({
    reducer: (prev, next) => ({ ...prev, ...next }),
    default: () => ({
      rewrite: 0,
      retrieve: 0,
      grade: 0,
      generate: 0,
    }),
  }),
});

export type QueryGraphStateValue = typeof QueryGraphState.State;

const rewriteSchema = z.object({
  standalone: z.string().trim().min(1),
});

export interface QueryGraphDeps {
  db: DbQueryable;
  llm: LLMProvider;
  relevanceThreshold?: number;
  onToken?: (token: string) => void;
  chatOptions?: ChatOptions;
  hybridSearchFn?: typeof hybridSearch;
  detectConflictFn?: typeof detectConflict;
  resolveAmendmentsFn?: typeof resolveAmendments;
  gradePassagesFn?: typeof gradePassages;
  generateAnswerFn?: typeof generateGroundedAnswer;
  validateCitationsFn?: typeof validateAndResolveCitations;
}

function buildSuggestions(
  retrieved: readonly HybridSearchResult[],
  context: readonly ContextPassage[],
): SuggestedPassage[] {
  const source = retrieved.length > 0 ? retrieved : context;
  const seen = new Set<number>();
  const suggestions: SuggestedPassage[] = [];

  for (const item of source) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    suggestions.push({
      chunk_id: item.id,
      document_id: item.document_id,
      document_title: item.title,
      page: item.page,
      clause_number: item.clause_number,
      content: item.source_text ?? item.content,
      score: item.score,
    });
    if (suggestions.length >= DEFAULT_SUGGESTIONS_LIMIT) {
      break;
    }
  }

  return suggestions;
}

/**
 * Builds and compiles the CiteRoad RAG LangGraph (`rewrite -> retrieve -> resolveAmendments -> grade -> generate -> validateCitations | notFound`).
 */
export function buildQueryGraph(deps: QueryGraphDeps) {
  const relevanceThreshold = deps.relevanceThreshold ?? 0.65;
  const runHybridSearch = deps.hybridSearchFn ?? hybridSearch;
  const runDetectConflict = deps.detectConflictFn ?? detectConflict;
  const runResolveAmendments = deps.resolveAmendmentsFn ?? resolveAmendments;
  const runGrade = deps.gradePassagesFn ?? gradePassages;
  const runGenerate = deps.generateAnswerFn ?? generateGroundedAnswer;
  const runValidateCitations = deps.validateCitationsFn ?? validateAndResolveCitations;

  const rewriteNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const started = Date.now();
    const isHindi = containsDevanagari(state.question);

    if (isHindi) {
      const englishQuery = await translateHindiForRetrieval({
        question: state.question,
        history: state.history,
        llm: deps.llm,
        chatOptions: deps.chatOptions,
      });
      return {
        isHindi: true,
        standalone: englishQuery,
        stageLatencies: { rewrite: Math.max(0, Date.now() - started), retrieve: 0, grade: 0, generate: 0 },
      };
    }

    if (state.history.length === 0) {
      return {
        isHindi: false,
        standalone: state.question,
        stageLatencies: { rewrite: Math.max(0, Date.now() - started), retrieve: 0, grade: 0, generate: 0 },
      };
    }

    // Rewriter sees ONLY conversation history + current question, never retrieved text.
    const historyTranscript = state.history
      .map((msg) => `${msg.role.toUpperCase()}: ${msg.content}`)
      .join('\n');

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'Rewrite the follow-up user question into a clear, self-contained standalone question using ONLY the conversation history. ' +
          'Return JSON: {"standalone": "..."}.',
      },
      {
        role: 'user',
        content: `Conversation history:\n${historyTranscript}\n\nFollow-up question: ${state.question}`,
      },
    ];

    const rewritten = await deps.llm.chatJson(messages, rewriteSchema, deps.chatOptions);
    return {
      isHindi: false,
      standalone: rewritten.standalone,
      stageLatencies: { rewrite: Math.max(0, Date.now() - started), retrieve: 0, grade: 0, generate: 0 },
    };
  };

  const retrieveNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const started = Date.now();
    const queryText = state.standalone || state.question;
    const effectiveDate = state.asOnDate ?? state.activeDate ?? new Date().toISOString().slice(0, 10);
    const retrieved = await runHybridSearch(queryText, state.ctx, {
      db: deps.db,
      llm: deps.llm,
      embedOptions: { onUsage: deps.chatOptions?.onUsage },
      asOnDate: effectiveDate,
    });
    return {
      retrieved,
      activeDate: effectiveDate,
      stageLatencies: { ...state.stageLatencies, retrieve: Math.max(0, Date.now() - started) },
    };
  };

  const detectConflictNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const queryText = state.standalone || state.question;
    const conflict = await runDetectConflict({
      db: deps.db,
      ctx: state.ctx,
      question: queryText,
      retrieved: state.retrieved,
      llm: deps.llm,
      chatOptions: deps.chatOptions,
    });

    if (!conflict.detected || conflict.passages.length < 2) {
      return { conflict };
    }

    const conflictContext: ContextPassage[] = conflict.passages.map((p) => ({
      ...p,
      source_role: 'retrieved',
    }));
    const labeledPassages = labelPassages(conflictContext);

    const p1 = labeledPassages[0]!;
    const p2 = labeledPassages[1]!;
    const doc1 = conflict.documents[0]!;
    const doc2 = conflict.documents[1]!;

    const formatDocDate = (issue: string | null, effective: string | null): string => {
      const parts = [
        issue ? `Issued: ${issue}` : null,
        effective ? `Effective: ${effective}` : null,
      ].filter(Boolean);
      return parts.length > 0 ? ` (${parts.join(', ')})` : '';
    };

    const introText = conflict.explanation
      ? `${CONFLICT_DISAGREE_MESSAGE} ${conflict.explanation}`
      : CONFLICT_DISAGREE_MESSAGE;

    const answerSegments: AnswerSegment[] = [
      {
        text: introText,
        passage_ids: [p1.passageId, p2.passageId],
      },
      {
        text: `${doc1.title}${formatDocDate(doc1.issue_date, doc1.effective_date)} [p.${doc1.page}]: ${doc1.excerpt}`,
        passage_ids: [p1.passageId],
      },
      {
        text: `${doc2.title}${formatDocDate(doc2.issue_date, doc2.effective_date)} [p.${doc2.page}]: ${doc2.excerpt}`,
        passage_ids: [p2.passageId],
      },
    ];

    const streamedText = answerSegments.map((s) => s.text).join('\n\n');
    deps.onToken?.(streamedText);

    return {
      conflict,
      context: conflictContext,
      labeledPassages,
      answerSegments,
      grade: {
        passed: true,
        bestScore: 1,
        reason: 'Same-rank document conflict detected; returning both passages neutrally.',
      },
    };
  };

  const resolveAmendmentsNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const exactMatches = state.retrieved.filter((item) => item.exact_match === true);
    const retrievedForAmendments = exactMatches.length > 0 ? exactMatches : state.retrieved;
    const effectiveDate = state.asOnDate ?? state.activeDate ?? new Date().toISOString().slice(0, 10);

    const resolved = await runResolveAmendments({
      db: deps.db,
      ctx: state.ctx,
      retrieved: retrievedForAmendments,
      asOnDate: effectiveDate,
    });
    return {
      context: resolved.context,
      changedNote: resolved.changedNote,
    };
  };

  const hasExactClauseMatches = (state: QueryGraphStateValue): boolean =>
    state.retrieved.some((item) => item.exact_match === true) && state.context.length > 0;

  const exactClauseFastPathNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const seenIds = new Set<number>();
    const exactPassages: ContextPassage[] = [];
    for (const passage of state.context) {
      if (seenIds.has(passage.id)) {
        continue;
      }
      if (
        passage.exact_match === true ||
        passage.source_role === 'amendment' ||
        passage.source_role === 'amended_original'
      ) {
        seenIds.add(passage.id);
        exactPassages.push(passage);
      }
    }

    const labeledPassages = labelPassages(exactPassages);
    const hasCircularPassageFor = (clauseNumber: string | null): boolean =>
      labeledPassages.some(
        (lp) =>
          (lp.passage.source_role === 'amendment' || lp.passage.doc_type === 'circular') &&
          (clauseNumber === null || lp.passage.clause_number === clauseNumber),
      );

    const answerSegments: AnswerSegment[] = labeledPassages.map((lp) => {
      const verbatim = (lp.passage.source_text ?? lp.passage.content).trim();
      if (lp.passage.source_role === 'amendment' || lp.passage.doc_type === 'circular') {
        const effectiveLabel = lp.passage.effective_date
          ? `AMENDED by ${lp.passage.title}, effective ${lp.passage.effective_date}`
          : `AMENDED by ${lp.passage.title}`;
        return {
          text: `${effectiveLabel}\n${verbatim}`,
          passage_ids: [lp.passageId],
        };
      }
      if (lp.passage.amended_note && !hasCircularPassageFor(lp.passage.clause_number)) {
        return {
          text: `${verbatim}\n\n${lp.passage.amended_note}`,
          passage_ids: [lp.passageId],
        };
      }
      return {
        text: verbatim,
        passage_ids: [lp.passageId],
      };
    });

    const streamedText = answerSegments.map((seg) => seg.text).join('\n\n');
    if (streamedText.length > 0) {
      deps.onToken?.(streamedText);
    }

    return {
      labeledPassages,
      answerSegments,
      grade: {
        passed: true,
        bestScore: 1,
        reason: 'Exact clause fast path matched; skipped LLM grading and generation.',
      },
    };
  };

  const gradeNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const started = Date.now();
    const queryText = state.standalone || state.question;
    const grade = await runGrade({
      question: queryText,
      retrieved: state.retrieved,
      llm: deps.llm,
      relevanceThreshold,
      chatOptions: deps.chatOptions,
    });
    return {
      grade,
      stageLatencies: { ...state.stageLatencies, grade: Math.max(0, Date.now() - started) },
    };
  };

  const generateNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const started = Date.now();
    const replyQuestion = state.isHindi ? state.question : state.standalone || state.question;
    const generated = await runGenerate({
      question: replyQuestion,
      context: state.context,
      llm: deps.llm,
      responseLanguage: state.isHindi ? 'hi' : 'en',
      onToken: deps.onToken,
      chatOptions: deps.chatOptions,
    });

    return {
      labeledPassages: generated.labeledPassages,
      answerSegments: generated.segments,
      changedNote: generated.changedNote ?? state.changedNote,
      stageLatencies: { ...state.stageLatencies, generate: Math.max(0, Date.now() - started) },
    };
  };

  const validateCitationsNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    const validated = await runValidateCitations({
      db: deps.db,
      ctx: state.ctx,
      segments: state.answerSegments,
      labeledPassages: state.labeledPassages,
    });

    if (validated.validSegments.length === 0) {
      return {
        answerSegments: [{ text: NOT_FOUND_ANSWER, passage_ids: [] }],
        citations: [],
        matchedRows: [],
        suggestions: buildSuggestions(state.retrieved, state.context),
        outcome: 'not_found',
      };
    }

    const citedChunkIds = new Set(validated.citations.map((c) => c.chunk_id));
    const matchedRows: MatchedTableRow[] = [];
    for (const passage of state.context) {
      if (citedChunkIds.has(passage.id) && passage.matched_table_rows) {
        for (const row of passage.matched_table_rows) {
          matchedRows.push(row);
        }
      }
    }

    return {
      answerSegments: validated.validSegments,
      citations: validated.citations,
      matchedRows,
      suggestions: [],
      outcome: 'answered',
    };
  };

  const notFoundNode = async (
    state: QueryGraphStateValue,
  ): Promise<Partial<QueryGraphStateValue>> => {
    return {
      answerSegments: [{ text: NOT_FOUND_ANSWER, passage_ids: [] }],
      citations: [],
      matchedRows: [],
      suggestions: buildSuggestions(state.retrieved, state.context),
      outcome: 'not_found',
    };
  };

  const graph = new StateGraph(QueryGraphState)
    .addNode('rewrite_question', rewriteNode)
    .addNode('retrieve_passages', retrieveNode)
    .addNode('detect_conflict', detectConflictNode)
    .addNode('resolve_amendments', resolveAmendmentsNode)
    .addNode('exact_clause_fast_path', exactClauseFastPathNode)
    .addNode('grade_passages', gradeNode)
    .addNode('generate_answer', generateNode)
    .addNode('validate_citations', validateCitationsNode)
    .addNode('not_found', notFoundNode)
    .addEdge(START, 'rewrite_question')
    .addEdge('rewrite_question', 'retrieve_passages')
    .addEdge('retrieve_passages', 'detect_conflict')
    .addConditionalEdges(
      'detect_conflict',
      (state) => (state.conflict?.detected ? 'validate_citations' : 'resolve_amendments'),
      {
        validate_citations: 'validate_citations',
        resolve_amendments: 'resolve_amendments',
      },
    )
    .addConditionalEdges(
      'resolve_amendments',
      (state) => {
        if (!hasExactClauseMatches(state)) {
          return 'grade_passages';
        }
        return state.isHindi ? 'generate_answer' : 'exact_clause_fast_path';
      },
      {
        exact_clause_fast_path: 'exact_clause_fast_path',
        generate_answer: 'generate_answer',
        grade_passages: 'grade_passages',
      },
    )
    .addEdge('exact_clause_fast_path', 'validate_citations')
    .addConditionalEdges(
      'grade_passages',
      (state) => (state.grade?.passed ? 'generate_answer' : 'not_found'),
      {
        generate_answer: 'generate_answer',
        not_found: 'not_found',
      },
    )
    .addEdge('generate_answer', 'validate_citations')
    .addEdge('validate_citations', END)
    .addEdge('not_found', END);

  return graph.compile();
}

export interface RunQueryGraphInput {
  ctx: AccessContext;
  question: string;
  history?: ChatMessage[];
  asOnDate?: string;
}

/**
 * Executes the full queryGraph with per-run token usage and latency tracking.
 */
export async function runQueryGraph(
  deps: QueryGraphDeps,
  input: RunQueryGraphInput,
): Promise<QueryGraphStateValue> {
  const startedAt = Date.now();
  const runTracker = new UsageTracker();
  const userOnUsage = deps.chatOptions?.onUsage;

  const trackedDeps: QueryGraphDeps = {
    ...deps,
    chatOptions: {
      ...deps.chatOptions,
      onUsage: (usage) => {
        runTracker.record(usage);
        userOnUsage?.(usage);
      },
    },
  };

  const compiled = buildQueryGraph(trackedDeps);
  const resolvedActiveDate = input.asOnDate ?? new Date().toISOString().slice(0, 10);
  const finalState = await compiled.invoke({
    ctx: input.ctx,
    question: input.question,
    history: input.history ?? [],
    asOnDate: input.asOnDate,
    activeDate: resolvedActiveDate,
  });

  const latencyMs = Math.max(0, Date.now() - startedAt);
  const summary = runTracker.getSummary();

  return {
    ...finalState,
    usage: {
      ...summary,
      latencyMs,
    },
  };
}
