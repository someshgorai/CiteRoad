import type { AccessContext } from '../../auth/types.js';
import type { DbQueryable } from '../../db/pool.js';
import type { AnswerSegment, LabeledPassage } from '../generate/index.js';
import { accessWhereClause } from '../retrieval/index.js';

export interface ResolvedCitation {
  passage_id: string;
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  quote: string;
}

export interface ValidateCitationsParams {
  db: DbQueryable;
  ctx: AccessContext;
  segments: readonly AnswerSegment[];
  labeledPassages: readonly LabeledPassage[];
}

export interface ValidateCitationsResult {
  validSegments: AnswerSegment[];
  citations: ResolvedCitation[];
  rejectedPassageIds: string[];
}

interface DbCitationRow {
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  quote: string;
}

/**
 * Validates generated passage_ids against the retrieved labeled passages, drops any segment
 * with zero valid passage_ids, and resolves citation metadata strictly from PostgreSQL.
 */
export async function validateAndResolveCitations(
  params: ValidateCitationsParams,
): Promise<ValidateCitationsResult> {
  const passageMap = new Map<string, LabeledPassage>(
    params.labeledPassages.map((p) => [p.passageId, p]),
  );

  const rejectedSet = new Set<string>();
  const preliminarySegments: AnswerSegment[] = [];
  const referencedChunkIds = new Set<number>();

  for (const segment of params.segments) {
    const validIds: string[] = [];
    for (const pid of segment.passage_ids) {
      const matched = passageMap.get(pid);
      if (!matched) {
        rejectedSet.add(pid);
        continue;
      }
      if (!validIds.includes(pid)) {
        validIds.push(pid);
        referencedChunkIds.add(matched.chunkId);
      }
    }

    if (validIds.length > 0) {
      preliminarySegments.push({
        text: segment.text,
        passage_ids: validIds,
      });
    }
  }

  if (referencedChunkIds.size === 0 || preliminarySegments.length === 0) {
    return {
      validSegments: [],
      citations: [],
      rejectedPassageIds: Array.from(rejectedSet),
    };
  }

  const chunkIds = Array.from(referencedChunkIds);
  const access = accessWhereClause(params.ctx, 'd', 2);
  const sql = `
    SELECT
      c.id AS chunk_id,
      c.document_id,
      d.title AS document_title,
      c.page,
      c.clause_number,
      COALESCE(c.source_text, c.content) AS quote
    FROM chunks c
    INNER JOIN documents d ON d.id = c.document_id
    WHERE c.id = ANY($1::int[])
      AND ${access.sql}
  `;
  const dbRes = await params.db.query<DbCitationRow>(sql, [chunkIds, ...access.params]);
  const dbRowByChunkId = new Map<number, DbCitationRow>(
    dbRes.rows.map((row) => [row.chunk_id, row]),
  );

  const validSegments: AnswerSegment[] = [];
  const citations: ResolvedCitation[] = [];
  const emittedChunkIds = new Set<number>();

  for (const segment of preliminarySegments) {
    const dbConfirmedIds: string[] = [];
    for (const pid of segment.passage_ids) {
      const labeled = passageMap.get(pid);
      const dbRow = labeled ? dbRowByChunkId.get(labeled.chunkId) : undefined;
      if (!labeled || !dbRow) {
        rejectedSet.add(pid);
        continue;
      }
      dbConfirmedIds.push(pid);

      if (!emittedChunkIds.has(dbRow.chunk_id)) {
        emittedChunkIds.add(dbRow.chunk_id);
        citations.push({
          passage_id: pid,
          chunk_id: dbRow.chunk_id,
          document_id: dbRow.document_id,
          document_title: dbRow.document_title,
          page: dbRow.page,
          clause_number: dbRow.clause_number,
          quote: dbRow.quote,
        });
      }
    }

    if (dbConfirmedIds.length > 0) {
      validSegments.push({
        text: segment.text,
        passage_ids: dbConfirmedIds,
      });
    }
  }

  return {
    validSegments,
    citations,
    rejectedPassageIds: Array.from(rejectedSet),
  };
}
