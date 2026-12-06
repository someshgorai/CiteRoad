import type { AccessContext } from '../../auth/types.js';
import type { DbQueryable } from '../../db/pool.js';
import { accessWhereClause, type HybridSearchResult } from '../retrieval/index.js';

export interface ContextPassage extends HybridSearchResult {
  amended_note?: string;
  source_role: 'retrieved' | 'amendment' | 'amended_original';
}

export interface ResolveAmendmentsParams {
  db: DbQueryable;
  ctx: AccessContext;
  retrieved: readonly HybridSearchResult[];
  asOnDate?: string;
}

export interface ResolveAmendmentsResult {
  context: ContextPassage[];
  changedNote: string | null;
}

interface CircularDocRow {
  id: number;
  title: string;
  doc_type: string;
  issue_date: string | Date | null;
  effective_date: string | Date | null;
  package_code: string;
  amends_document_id: number | null;
  amends_clause: string | null;
}

interface AmendmentChunkRow {
  id: number;
  document_id: number;
  title: string;
  doc_type: string;
  issue_date: string | Date | null;
  effective_date: string | Date | null;
  package_code: string;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string | null;
}

function normalizeDate(value: string | Date | null): string | null {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return value;
}

function formatAmendedLabel(title: string, effectiveDate: string | null): string {
  return effectiveDate
    ? `AMENDED by ${title}, effective ${effectiveDate}`
    : `AMENDED by ${title}`;
}

function chunkRowToPassage(
  row: AmendmentChunkRow,
  sourceRole: ContextPassage['source_role'],
  amendedNote?: string,
): ContextPassage {
  return {
    id: row.id,
    document_id: row.document_id,
    title: row.title,
    doc_type: row.doc_type,
    issue_date: normalizeDate(row.issue_date),
    effective_date: normalizeDate(row.effective_date),
    package_code: row.package_code,
    page: row.page,
    clause_number: row.clause_number,
    chunk_type: row.chunk_type,
    content: row.content,
    source_text: row.source_text ?? null,
    score: 1,
    exact_match: true,
    source_role: sourceRole,
    ...(amendedNote ? { amended_note: amendedNote } : {}),
  };
}

/**
 * Resolves effective amending circulars for retrieved chunks (and original clauses for retrieved
 * circulars), enforcing `accessWhereClause(ctx)` on every database query.
 */
export async function resolveAmendments(
  params: ResolveAmendmentsParams,
): Promise<ResolveAmendmentsResult> {
  const effectiveCutoff = params.asOnDate ?? new Date().toISOString().slice(0, 10);

  const contextById = new Map<number, ContextPassage>();
  for (const chunk of params.retrieved) {
    contextById.set(chunk.id, {
      ...chunk,
      source_role: 'retrieved',
    });
  }

  const amendmentNotes: string[] = [];
  const checkedOriginals = new Set<string>();
  const checkedCirculars = new Set<number>();

  // 1. For retrieved non-circular chunks with a clause_number, find latest effective circular
  for (const chunk of params.retrieved) {
    if (chunk.doc_type === 'circular' || !chunk.clause_number) {
      continue;
    }

    const key = `${chunk.document_id}:${chunk.clause_number}`;
    if (checkedOriginals.has(key)) {
      continue;
    }
    checkedOriginals.add(key);

    const docAccess = accessWhereClause(params.ctx, 'd', 4);
    const circularSql = `
      SELECT d.id, d.title, d.doc_type, d.issue_date, d.effective_date,
             d.package_code, d.amends_document_id, d.amends_clause
      FROM documents d
      WHERE d.doc_type = 'circular'
        AND d.amends_document_id = $1
        AND d.amends_clause = $2
        AND d.effective_date <= $3::date
        AND ${docAccess.sql}
      ORDER BY d.effective_date DESC NULLS LAST, d.issue_date DESC NULLS LAST, d.id DESC
      LIMIT 1
    `;
    const circularRes = await params.db.query<CircularDocRow>(circularSql, [
      chunk.document_id,
      chunk.clause_number,
      effectiveCutoff,
      ...docAccess.params,
    ]);

    const circular = circularRes.rows[0];
    if (!circular) {
      continue;
    }

    const effectiveDateStr = normalizeDate(circular.effective_date);
    const note = formatAmendedLabel(circular.title, effectiveDateStr);
    if (!amendmentNotes.includes(note)) {
      amendmentNotes.push(note);
    }

    // Mark all matching retrieved original chunks with the amendment notice
    for (const passage of contextById.values()) {
      if (
        passage.document_id === chunk.document_id &&
        passage.clause_number === chunk.clause_number &&
        passage.doc_type !== 'circular'
      ) {
        passage.amended_note = note;
      }
    }

    // Fetch circular's chunks via accessWhereClause(ctx) and add to context
    const chunkAccess = accessWhereClause(params.ctx, 'd', 2);
    const circularChunksSql = `
      SELECT c.id, c.document_id, d.title, d.doc_type, d.issue_date, d.effective_date,
             d.package_code, c.page, c.clause_number, c.chunk_type, c.content, c.source_text
      FROM chunks c
      INNER JOIN documents d ON d.id = c.document_id
      WHERE c.document_id = $1
        AND ${chunkAccess.sql}
      ORDER BY c.page ASC, c.id ASC
    `;
    const circularChunksRes = await params.db.query<AmendmentChunkRow>(circularChunksSql, [
      circular.id,
      ...chunkAccess.params,
    ]);

    for (const circChunk of circularChunksRes.rows) {
      if (!contextById.has(circChunk.id)) {
        contextById.set(circChunk.id, chunkRowToPassage(circChunk, 'amendment'));
      }
    }
  }

  // 2. If a retrieved chunk is itself from a circular, also pull in the original clause
  for (const chunk of params.retrieved) {
    if (chunk.doc_type !== 'circular' || checkedCirculars.has(chunk.document_id)) {
      continue;
    }
    checkedCirculars.add(chunk.document_id);

    const circAccess = accessWhereClause(params.ctx, 'd', 2);
    const circMetaSql = `
      SELECT d.id, d.title, d.doc_type, d.issue_date, d.effective_date,
             d.package_code, d.amends_document_id, d.amends_clause
      FROM documents d
      WHERE d.id = $1
        AND ${circAccess.sql}
      LIMIT 1
    `;
    const circMetaRes = await params.db.query<CircularDocRow>(circMetaSql, [
      chunk.document_id,
      ...circAccess.params,
    ]);
    const circMeta = circMetaRes.rows[0];
    if (!circMeta || circMeta.amends_document_id === null) {
      continue;
    }

    const effectiveDateStr = normalizeDate(circMeta.effective_date);
    const note = formatAmendedLabel(circMeta.title, effectiveDateStr);
    if (!amendmentNotes.includes(note)) {
      amendmentNotes.push(note);
    }

    const origAccess = accessWhereClause(params.ctx, 'd', 3);
    const origSql = `
      SELECT c.id, c.document_id, d.title, d.doc_type, d.issue_date, d.effective_date,
             d.package_code, c.page, c.clause_number, c.chunk_type, c.content, c.source_text
      FROM chunks c
      INNER JOIN documents d ON d.id = c.document_id
      WHERE c.document_id = $1
        AND ($2::text IS NULL OR c.clause_number = $2)
        AND ${origAccess.sql}
      ORDER BY c.page ASC, c.id ASC
    `;
    const origRes = await params.db.query<AmendmentChunkRow>(origSql, [
      circMeta.amends_document_id,
      circMeta.amends_clause,
      ...origAccess.params,
    ]);

    for (const origRow of origRes.rows) {
      const existing = contextById.get(origRow.id);
      if (existing) {
        existing.amended_note = existing.amended_note ?? note;
      } else {
        contextById.set(origRow.id, chunkRowToPassage(origRow, 'amended_original', note));
      }
    }
  }

  return {
    context: Array.from(contextById.values()),
    changedNote: amendmentNotes.length > 0 ? amendmentNotes.join('; ') : null,
  };
}
