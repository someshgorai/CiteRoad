import type { AccessContext } from '../../auth/types.js';
import type { DbQueryable } from '../../db/pool.js';
import type { EmbedTextsOptions, LLMProvider } from '../../llm/types.js';
import type { DocumentType } from '../chunker/index.js';
import { toPgVector } from '../embeddings/index.js';
import { accessWhereClause } from './access.js';
import {
  type MatchedTableRow,
  matchTableRows,
  normalizeTableRows,
  type TableRowRecord,
} from './tableMatch.js';

export const HYBRID_CANDIDATE_LIMIT = 30;
export const DEFAULT_TOP_K = 8;
export const RRF_K = 60;

export type SearchMode = 'hybrid' | 'vector' | 'keyword';

export interface HybridSearchOptions {
  db: DbQueryable;
  llm?: LLMProvider;
  embedOptions?: EmbedTextsOptions;
  queryEmbedding?: readonly number[];
  asOnDate?: string;
  topK?: number;
  docTypes?: readonly DocumentType[];
  mode?: SearchMode;
}

export interface HybridSearchRow {
  id: number;
  document_id: number;
  title: string;
  doc_type: string;
  issue_date: string | Date | null;
  effective_date: string | Date | null;
  package_code: string;
  amends_document_id?: number | null;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  table_row?: unknown;
  content: string;
  source_text: string | null;
  vector_score?: number;
}

export interface HybridSearchResult {
  id: number;
  document_id: number;
  title: string;
  doc_type: string;
  issue_date: string | null;
  effective_date: string | null;
  package_code: string;
  amends_document_id?: number | null;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  table_row?: TableRowRecord[] | null;
  matched_table_rows?: MatchedTableRow[];
  content: string;
  source_text: string | null;
  score: number;
  similarity_score?: number;
  exact_match: boolean;
}

const PREFIXED_CLAUSE_RE =
  /(?:\b(?:sub[\s-]?clauses?|clauses?|cl\.?|sections?|sec\.?)|धारा)\s*(?:no\.?\s*)?(\d+(?:\.\d+)*)\b/gi;
const DOTTED_CLAUSE_RE = /(?<![\d.])(\d+(?:\.\d+)+)(?![\d.%])/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TITLE_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'from',
  'with',
  'that',
  'this',
  'what',
  'does',
  'say',
  'under',
  'clause',
  'clauses',
  'sub',
  'section',
  'sections',
  'sec',
]);

/**
 * Extracts normalized clause numbers from a user query (e.g. 'clause 13.3', '4.12.3',
 * 'sub-clause 5.2.1', 'cl. 18.4', 'section 6.4.2', with or without a document name).
 */
export function extractClausePatterns(query: string): string[] {
  const seen = new Set<string>();
  const matches: Array<{ index: number; value: string }> = [];

  // Mask table captions (e.g. "Table 5.1") so they do not trigger exact clause lookups
  const cleanedForDotted = query.replace(/\btable\s+\d+(?:\.\d+)*/gi, (m) => ' '.repeat(m.length));

  const regexPasses: Array<{ re: RegExp; input: string }> = [
    { re: PREFIXED_CLAUSE_RE, input: query },
    { re: DOTTED_CLAUSE_RE, input: cleanedForDotted },
  ];

  for (const { re, input } of regexPasses) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(input)) !== null) {
      const val = m[1];
      if (val) {
        matches.push({ index: m.index, value: val });
      }
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const result: string[] = [];
  for (const m of matches) {
    if (!seen.has(m.value)) {
      seen.add(m.value);
      result.push(m.value);
    }
  }

  return result;
}

function countDocumentTitleOverlap(query: string, title: string): number {
  const queryTerms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !TITLE_STOPWORDS.has(t));
  if (queryTerms.length === 0) {
    return 0;
  }

  const titleTerms = new Set(title.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
  let hits = 0;
  for (const term of queryTerms) {
    if (titleTerms.has(term)) {
      hits += 1;
    }
  }
  return hits;
}

function normalizeDateValue(value: string | Date | null): string | null {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return value;
}

function toHybridResult(
  row: HybridSearchRow,
  score: number,
  exactMatch: boolean,
  matchedTableRows?: MatchedTableRow[],
): HybridSearchResult {
  const normalizedRows = row.chunk_type === 'table' ? normalizeTableRows(row.table_row) : [];
  return {
    id: row.id,
    document_id: row.document_id,
    title: row.title,
    doc_type: row.doc_type,
    issue_date: normalizeDateValue(row.issue_date),
    effective_date: normalizeDateValue(row.effective_date),
    package_code: row.package_code,
    ...(row.amends_document_id !== undefined
      ? { amends_document_id: row.amends_document_id }
      : {}),
    page: row.page,
    clause_number: row.clause_number,
    chunk_type: row.chunk_type,
    ...(normalizedRows.length > 0 ? { table_row: normalizedRows } : {}),
    ...(matchedTableRows && matchedTableRows.length > 0
      ? { matched_table_rows: matchedTableRows }
      : {}),
    content: row.content,
    source_text: row.source_text ?? null,
    score,
    ...(typeof row.vector_score === 'number' ? { similarity_score: row.vector_score } : {}),
    exact_match: exactMatch,
  };
}

interface CommonFilters {
  sqlParts: string[];
  params: unknown[];
}

function buildOptionalFilters(
  startParamIndex: number,
  asOnDate?: string,
  docTypes?: readonly DocumentType[],
): CommonFilters {
  const sqlParts: string[] = [];
  const params: unknown[] = [];
  let nextIdx = startParamIndex;

  if (asOnDate !== undefined) {
    if (!ISO_DATE_RE.test(asOnDate)) {
      throw new RangeError(`asOnDate must be YYYY-MM-DD; received ${asOnDate}`);
    }
    sqlParts.push(
      `(d.effective_date IS NULL OR d.effective_date <= $${nextIdx}::date) AND (d.issue_date IS NULL OR d.issue_date <= $${nextIdx}::date)`,
    );
    params.push(asOnDate);
    nextIdx += 1;
  }

  if (docTypes !== undefined && docTypes.length > 0) {
    sqlParts.push(`d.doc_type = ANY($${nextIdx}::text[])`);
    params.push([...docTypes]);
    nextIdx += 1;
  }

  return { sqlParts, params };
}

/**
 * Merges two ranked lists with Reciprocal Rank Fusion (RRF, k = 60) and deduplicates by chunk id.
 */
export function reciprocalRankFusion(
  vectorRows: readonly HybridSearchRow[],
  keywordRows: readonly HybridSearchRow[],
  k = RRF_K,
): Array<{ row: HybridSearchRow; score: number }> {
  const byId = new Map<number, { row: HybridSearchRow; score: number }>();

  vectorRows.forEach((row, idx) => {
    const rrf = 1 / (k + idx + 1);
    const existing = byId.get(row.id);
    if (existing) {
      existing.score += rrf;
    } else {
      byId.set(row.id, { row, score: rrf });
    }
  });

  keywordRows.forEach((row, idx) => {
    const rrf = 1 / (k + idx + 1);
    const existing = byId.get(row.id);
    if (existing) {
      existing.score += rrf;
    } else {
      byId.set(row.id, { row, score: rrf });
    }
  });

  return Array.from(byId.values()).sort((a, b) => b.score - a.score || a.row.id - b.row.id);
}

const SELECT_COLUMNS = `
  c.id,
  c.document_id,
  d.title,
  d.doc_type,
  d.issue_date,
  d.effective_date,
  d.package_code,
  d.amends_document_id,
  c.page,
  c.clause_number,
  c.chunk_type,
  c.table_row,
  c.content,
  c.source_text
`;

/**
 * Hybrid retrieval combining pgvector cosine search (top 30), websearch_to_tsquery keyword search (top 30),
 * Reciprocal Rank Fusion (k = 60), exact clause lookup, optional asOnDate/docTypes filters,
 * and mandatory accessWhereClause(ctx) enforcement on every query.
 */
export async function hybridSearch(
  query: string,
  ctx: AccessContext,
  options: HybridSearchOptions,
): Promise<HybridSearchResult[]> {
  const trimmedQuery = query.trim();
  const topK = options.topK ?? DEFAULT_TOP_K;
  if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
    throw new RangeError(`topK must be an integer between 1 and 100; received ${String(topK)}`);
  }

  if (options.docTypes !== undefined && options.docTypes.length === 0) {
    return [];
  }

  const mode: SearchMode = options.mode ?? 'hybrid';

  let embedding = options.queryEmbedding;
  if (mode !== 'keyword') {
    if (!embedding) {
      if (!options.llm) {
        throw new Error('Either queryEmbedding or llm must be provided to hybridSearch');
      }
      const vectors = await options.llm.embedTexts([trimmedQuery], options.embedOptions);
      embedding = vectors[0];
    }

    if (!embedding || embedding.length === 0) {
      throw new Error('Failed to obtain query embedding vector');
    }
  }

  // 1. Vector search (pgvector cosine, top 30)
  const runVectorPromise =
    mode === 'keyword'
      ? Promise.resolve({ rows: [] as HybridSearchRow[], rowCount: 0 })
      : (() => {
          const vecAccess = accessWhereClause(ctx, 'd', 2);
          const vecFilters = buildOptionalFilters(
            2 + vecAccess.params.length,
            options.asOnDate,
            options.docTypes,
          );
          const vecLimitIdx = 2 + vecAccess.params.length + vecFilters.params.length;
          const vecWhere = [vecAccess.sql, ...vecFilters.sqlParts].join(' AND ');
          const vecSql = `
            SELECT ${SELECT_COLUMNS},
              (1 - (c.embedding <=> $1::vector)) AS vector_score
            FROM chunks c
            INNER JOIN documents d ON d.id = c.document_id
            WHERE ${vecWhere}
            ORDER BY (c.embedding <=> $1::vector) ASC, c.id ASC
            LIMIT $${vecLimitIdx}
          `;
          const vecParams: unknown[] = [
            toPgVector(embedding!),
            ...vecAccess.params,
            ...vecFilters.params,
            mode === 'vector' ? topK : HYBRID_CANDIDATE_LIMIT,
          ];
          return options.db.query<HybridSearchRow>(vecSql, vecParams);
        })();

  // 2. Keyword search (websearch_to_tsquery on tsv, top 30)
  const runKeywordPromise =
    mode === 'vector'
      ? Promise.resolve({ rows: [] as HybridSearchRow[], rowCount: 0 })
      : (() => {
          const kwAccess = accessWhereClause(ctx, 'd', 2);
          const kwFilters = buildOptionalFilters(
            2 + kwAccess.params.length,
            options.asOnDate,
            options.docTypes,
          );
          const kwLimitIdx = 2 + kwAccess.params.length + kwFilters.params.length;
          const kwWhere = [
            kwAccess.sql,
            `c.tsv @@ websearch_to_tsquery('english', $1)`,
            ...kwFilters.sqlParts,
          ].join(' AND ');
          const kwSql = `
            SELECT ${SELECT_COLUMNS}
            FROM chunks c
            INNER JOIN documents d ON d.id = c.document_id
            WHERE ${kwWhere}
            ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $1)) DESC, c.id ASC
            LIMIT $${kwLimitIdx}
          `;
          const kwParams: unknown[] = [
            trimmedQuery,
            ...kwAccess.params,
            ...kwFilters.params,
            mode === 'keyword' ? topK : HYBRID_CANDIDATE_LIMIT,
          ];
          return options.db.query<HybridSearchRow>(kwSql, kwParams);
        })();

  // 3. Exact clause lookup if query contains clause pattern(s) (hybrid mode only)
  const clausePatterns = mode === 'hybrid' ? extractClausePatterns(trimmedQuery) : [];
  const exactPromise =
    clausePatterns.length > 0
      ? (() => {
          const exAccess = accessWhereClause(ctx, 'd', 2);
          const exFilters = buildOptionalFilters(
            2 + exAccess.params.length,
            options.asOnDate,
            options.docTypes,
          );
          const exWhere = [
            exAccess.sql,
            'c.clause_number = ANY($1::text[])',
            ...exFilters.sqlParts,
          ].join(' AND ');
          const exSql = `
            SELECT ${SELECT_COLUMNS}
            FROM chunks c
            INNER JOIN documents d ON d.id = c.document_id
            WHERE ${exWhere}
            ORDER BY c.document_id ASC, c.page ASC, c.id ASC
          `;
          const exParams: unknown[] = [clausePatterns, ...exAccess.params, ...exFilters.params];
          return options.db.query<HybridSearchRow>(exSql, exParams);
        })()
      : Promise.resolve({ rows: [] as HybridSearchRow[], rowCount: 0 });

  const [vecRes, kwRes, exactRes] = await Promise.all([
    runVectorPromise,
    runKeywordPromise,
    exactPromise,
  ]);

  if (mode === 'vector') {
    return vecRes.rows
      .slice(0, topK)
      .map((row, idx) => toHybridResult(row, row.vector_score ?? 1 / (idx + 1), false));
  }

  if (mode === 'keyword') {
    return kwRes.rows.slice(0, topK).map((row, idx) => toHybridResult(row, 1 / (idx + 1), false));
  }

  const fused = reciprocalRankFusion(vecRes.rows, kwRes.rows, RRF_K);
  const matchedRowsByChunkId = new Map<number, MatchedTableRow[]>();

  // Match table row + column labels at retrieval time and boost matching table chunks
  for (const entry of fused) {
    if (entry.row.chunk_type === 'table') {
      const matched = matchTableRows(trimmedQuery, entry.row);
      if (matched.length > 0) {
        matchedRowsByChunkId.set(entry.row.id, matched);
        entry.score += 0.05 * matched[0]!.score;
      }
    }
  }
  fused.sort((a, b) => b.score - a.score || a.row.id - b.row.id);

  const fusedScoreById = new Map<number, number>(fused.map((entry) => [entry.row.id, entry.score]));

  // Place exact matches first, deduplicated by chunk id, preserving word-for-word content.
  // If the query mentions a document title, prefer exact matches from that document.
  const seenIds = new Set<number>();
  const scoredExactRows = exactRes.rows.map((row) => ({
    row,
    titleOverlap: countDocumentTitleOverlap(trimmedQuery, row.title),
    rrfBoost: fusedScoreById.get(row.id) ?? 0,
  }));
  scoredExactRows.sort(
    (a, b) =>
      b.titleOverlap - a.titleOverlap ||
      (a.row.doc_type === 'circular' ? 1 : 0) - (b.row.doc_type === 'circular' ? 1 : 0) ||
      a.row.document_id - b.row.document_id ||
      a.row.page - b.row.page ||
      a.row.id - b.row.id,
  );

  const exactResults: HybridSearchResult[] = [];
  for (const entry of scoredExactRows) {
    if (seenIds.has(entry.row.id)) {
      continue;
    }
    seenIds.add(entry.row.id);
    const matched =
      entry.row.chunk_type === 'table'
        ? matchTableRows(trimmedQuery, entry.row)
        : undefined;
    exactResults.push(
      toHybridResult(entry.row, 1 + entry.titleOverlap + entry.rrfBoost, true, matched),
    );
  }

  const nonExactResults: HybridSearchResult[] = [];
  for (const entry of fused) {
    if (seenIds.has(entry.row.id)) {
      continue;
    }
    seenIds.add(entry.row.id);
    nonExactResults.push(
      toHybridResult(
        entry.row,
        entry.score,
        false,
        matchedRowsByChunkId.get(entry.row.id),
      ),
    );
    if (nonExactResults.length >= topK) {
      break;
    }
  }

  return [...exactResults, ...nonExactResults];
}
