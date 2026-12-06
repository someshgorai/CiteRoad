import { z } from 'zod';
import type { ChatMessage, ChatOptions, LLMProvider } from '../../llm/types.js';
import type { HybridSearchResult } from '../retrieval/index.js';

export const gradeCheckSchema = z.object({
  canAnswer: z.boolean(),
  reason: z.string().optional(),
});

export type GradeCheckResponse = z.infer<typeof gradeCheckSchema>;

export interface GradeResult {
  passed: boolean;
  bestScore: number;
  reason: string;
}

export interface GradePassagesParams {
  question: string;
  retrieved: readonly HybridSearchResult[];
  llm: LLMProvider;
  relevanceThreshold: number;
  chatOptions?: ChatOptions;
}

/**
 * Computes the best relevance score across retrieved passages and checks whether it meets
 * RELEVANCE_THRESHOLD, followed by an LLM yes/no sufficiency check.
 */
export async function gradePassages(params: GradePassagesParams): Promise<GradeResult> {
  if (params.retrieved.length === 0) {
    return {
      passed: false,
      bestScore: 0,
      reason: 'No passages retrieved',
    };
  }

  const bestScore = Math.max(
    ...params.retrieved.map((item) =>
      item.exact_match ? Math.max(1, item.score) : (item.similarity_score ?? item.score),
    ),
  );

  if (bestScore < params.relevanceThreshold) {
    return {
      passed: false,
      bestScore,
      reason: `Best score ${bestScore.toFixed(4)} is below RELEVANCE_THRESHOLD ${params.relevanceThreshold}`,
    };
  }

  const passagePreview = params.retrieved
    .slice(0, 8)
    .map(
      (chunk, idx) =>
        `[P${idx + 1}] (${chunk.title}, page ${chunk.page}, clause ${chunk.clause_number ?? 'N/A'}): ${chunk.content.slice(0, 600)}`,
    )
    .join('\n\n');

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        'You are a strict relevance grader for road-project engineering documents. ' +
        'Determine whether the provided passages contain enough factual information to answer the user question. ' +
        'Return JSON: {"canAnswer": true | false, "reason": "short explanation"}.',
    },
    {
      role: 'user',
      content: `Question: ${params.question}\n\nPassages:\n${passagePreview}`,
    },
  ];

  const verdict = await params.llm.chatJson(messages, gradeCheckSchema, params.chatOptions);
  return {
    passed: verdict.canAnswer,
    bestScore,
    reason:
      verdict.reason ??
      (verdict.canAnswer
        ? 'Passages contain sufficient evidence to answer the question'
        : 'Passages cannot answer the question'),
  };
}
