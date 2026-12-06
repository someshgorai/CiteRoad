import { z } from 'zod';
import type { AccessContext } from '../../auth/types.js';
import type { DbQueryable } from '../../db/pool.js';
import type { ChatMessage, ChatOptions, LLMProvider } from '../../llm/types.js';
import { accessWhereClause, type HybridSearchResult } from '../retrieval/index.js';

export const CONFLICT_DISAGREE_MESSAGE = 'These documents disagree; I am not choosing between them.';

const conflictCompareSchema = z.object({
  disagree: z.boolean(),
  reason: z.string().trim().min(1).optional(),
});

export interface ConflictDocumentInfo {
  document_id: number;
  title: string;
  doc_type: string;
  issue_date: string | null;
  effective_date: string | null;
  page: number;
  clause_number: string | null;
  chunk_id: number;
  excerpt: string;
}

export interface ConflictDetectionResult {
  detected: boolean;
  message: string | null;
  explanation: string | null;
  passages: HybridSearchResult[];
  documents: ConflictDocumentInfo[];
}

export interface DetectConflictParams {
  db: DbQueryable;
  ctx: AccessContext;
  question: string;
  retrieved: readonly HybridSearchResult[];
  llm: LLMProvider;
  chatOptions?: ChatOptions;
}

interface AmendsLookupRow {
  id: number;
  amends_document_id: number | null;
}

function toConflictDocInfo(chunk: HybridSearchResult): ConflictDocumentInfo {
  const excerpt = (chunk.source_text ?? chunk.content).trim();
  return {
    document_id: chunk.document_id,
    title: chunk.title,
    doc_type: chunk.doc_type,
    issue_date: chunk.issue_date,
    effective_date: chunk.effective_date,
    page: chunk.page,
    clause_number: chunk.clause_number,
    chunk_id: chunk.id,
    excerpt,
  };
}

/**
 * Finds candidate pairs of retrieved passages that share the exact same `doc_type`
 * (same authority rank) across distinct documents.
 */
function findSameRankPairs(
  retrieved: readonly HybridSearchResult[],
): Array<{ a: HybridSearchResult; b: HybridSearchResult }> {
  const bestChunkByTypeAndDoc = new Map<string, Map<number, HybridSearchResult>>();

  for (const chunk of retrieved) {
    let byDoc = bestChunkByTypeAndDoc.get(chunk.doc_type);
    if (!byDoc) {
      byDoc = new Map<number, HybridSearchResult>();
      bestChunkByTypeAndDoc.set(chunk.doc_type, byDoc);
    }
    const existing = byDoc.get(chunk.document_id);
    if (!existing || chunk.score > existing.score) {
      byDoc.set(chunk.document_id, chunk);
    }
  }

  const pairs: Array<{ a: HybridSearchResult; b: HybridSearchResult }> = [];
  for (const byDoc of bestChunkByTypeAndDoc.values()) {
    const distinctChunks = Array.from(byDoc.values()).sort((x, y) => y.score - x.score);
    if (distinctChunks.length >= 2) {
      pairs.push({ a: distinctChunks[0]!, b: distinctChunks[1]! });
    }
  }

  return pairs;
}

async function resolveAmendsMap(
  db: DbQueryable,
  ctx: AccessContext,
  chunks: readonly HybridSearchResult[],
): Promise<Map<number, number | null>> {
  const map = new Map<number, number | null>();
  const unknownDocIds = new Set<number>();

  for (const c of chunks) {
    if (c.amends_document_id !== undefined) {
      map.set(c.document_id, c.amends_document_id);
    } else {
      unknownDocIds.add(c.document_id);
    }
  }

  if (unknownDocIds.size > 0) {
    const access = accessWhereClause(ctx, 'd', 2);
    const sql = `
      SELECT d.id, d.amends_document_id
      FROM documents d
      WHERE d.id = ANY($1::int[])
        AND ${access.sql}
    `;
    try {
      const res = await db.query<AmendsLookupRow>(sql, [Array.from(unknownDocIds), ...access.params]);
      for (const row of res.rows) {
        map.set(row.id, row.amends_document_id ?? null);
      }
    } catch {
      // Fall back cleanly if mock DB does not handle documents amends lookup
    }
  }

  return map;
}

function formatPassageForPrompt(label: string, chunk: HybridSearchResult): string {
  const dateInfo = [
    chunk.issue_date ? `Issued: ${chunk.issue_date}` : null,
    chunk.effective_date ? `Effective: ${chunk.effective_date}` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    `[${label}] Title: ${chunk.title} | Type: ${chunk.doc_type}` +
    `${dateInfo ? ` | ${dateInfo}` : ''} | Page: ${chunk.page}\n` +
    `${(chunk.source_text ?? chunk.content).trim()}`
  );
}

/**
 * Checks whether two retrieved documents of the same `doc_type` (where neither amends the other)
 * state conflicting requirements for the user's question.
 */
export async function detectConflict(
  params: DetectConflictParams,
): Promise<ConflictDetectionResult> {
  const candidatePairs = findSameRankPairs(params.retrieved);
  if (candidatePairs.length === 0) {
    return {
      detected: false,
      message: null,
      explanation: null,
      passages: [],
      documents: [],
    };
  }

  const amendsMap = await resolveAmendsMap(
    params.db,
    params.ctx,
    candidatePairs.flatMap((pair) => [pair.a, pair.b]),
  );

  for (const pair of candidatePairs) {
    const aAmends = amendsMap.get(pair.a.document_id) ?? null;
    const bAmends = amendsMap.get(pair.b.document_id) ?? null;
    if (aAmends === pair.b.document_id || bAmends === pair.a.document_id) {
      continue;
    }

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You compare two engineering/contract passages of the same authority level (`doc_type`) to detect direct conflicts. ' +
          'Return `{"disagree": true, "reason": "..."}` ONLY if both passages address the user question and state contradictory, mutually incompatible values or rules. ' +
          'If they agree, complement each other, or cover unrelated subtopics, return `{"disagree": false}`.',
      },
      {
        role: 'user',
        content:
          `Question: ${params.question}\n\n` +
          `${formatPassageForPrompt('A', pair.a)}\n\n` +
          `${formatPassageForPrompt('B', pair.b)}`,
      },
    ];

    const verdict = await params.llm.chatJson(messages, conflictCompareSchema, params.chatOptions);
    if (verdict.disagree) {
      return {
        detected: true,
        message: CONFLICT_DISAGREE_MESSAGE,
        explanation: verdict.reason ?? null,
        passages: [pair.a, pair.b],
        documents: [toConflictDocInfo(pair.a), toConflictDocInfo(pair.b)],
      };
    }
  }

  return {
    detected: false,
    message: null,
    explanation: null,
    passages: [],
    documents: [],
  };
}
