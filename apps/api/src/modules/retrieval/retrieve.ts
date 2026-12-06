import type { AccessContext } from '../../auth/types.js';
import type { DbQueryable } from '../../db/pool.js';
import type { LLMProvider } from '../../llm/types.js';
import { toPgVector } from '../embeddings/index.js';
import { accessWhereClause } from './access.js';

export interface RetrievedChunk {
  chunk_id: number;
  document_id: number;
  document_title: string;
  doc_type: string;
  document_version: number;
  package_code: string;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  table_row: Array<Record<string, string>> | null;
  content: string;
  source_text: string | null;
  source: 'text' | 'ocr';
  vector_score: number;
  text_score: number;
}

export interface RetrieveChunksParams {
  db: DbQueryable;
  ctx: AccessContext;
  question: string;
  queryEmbedding?: readonly number[];
  llm?: LLMProvider;
  limit?: number;
}

const DEFAULT_RETRIEVE_LIMIT = 12;

/**
 * Queries chunks joined with documents, strictly applying `accessWhereClause(ctx, 'd', 3)`.
 */
export async function retrieveChunks(params: RetrieveChunksParams): Promise<RetrievedChunk[]> {
  const limit = params.limit ?? DEFAULT_RETRIEVE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError(`limit must be an integer between 1 and 100; received ${String(limit)}`);
  }

  let embedding = params.queryEmbedding;
  if (!embedding) {
    if (!params.llm) {
      throw new Error('Either queryEmbedding or llm must be provided to retrieveChunks');
    }
    const vectors = await params.llm.embedTexts([params.question]);
    embedding = vectors[0];
  }

  if (!embedding || embedding.length === 0) {
    throw new Error('Failed to obtain query embedding vector');
  }

  const access = accessWhereClause(params.ctx, 'd', 3);
  const limitParamIndex = 3 + access.params.length;

  const sql = `
    SELECT
      c.id AS chunk_id,
      c.document_id,
      d.title AS document_title,
      d.doc_type,
      d.version AS document_version,
      d.package_code,
      c.page,
      c.clause_number,
      c.chunk_type,
      c.table_row,
      c.content,
      c.source_text,
      c.source,
      (1 - (c.embedding <=> $1::vector)) AS vector_score,
      ts_rank_cd(c.tsv, plainto_tsquery('english', $2)) AS text_score
    FROM chunks c
    INNER JOIN documents d ON d.id = c.document_id
    WHERE ${access.sql}
    ORDER BY (1 - (c.embedding <=> $1::vector)) DESC, text_score DESC, c.id ASC
    LIMIT $${limitParamIndex}
  `;

  const values: unknown[] = [toPgVector(embedding), params.question, ...access.params, limit];
  const result = await params.db.query<RetrievedChunk>(sql, values);
  return result.rows;
}
