export type TableRowRecord = Record<string, string>;

export interface MatchedTableRow {
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  headers: string[];
  row: TableRowRecord;
  matched_columns: string[];
  score: number;
}

const QUERY_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'do',
  'does',
  'for',
  'from',
  'how',
  'in',
  'is',
  'it',
  'list',
  'manual',
  'of',
  'on',
  'or',
  'per',
  'row',
  'show',
  'specify',
  'specified',
  'table',
  'that',
  'the',
  'this',
  'to',
  'under',
  'what',
  'which',
  'with',
]);

function tokenizeMeaningful(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !QUERY_STOPWORDS.has(tok));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countWholeWordMatches(haystackLower: string, tokens: readonly string[]): number {
  let score = 0;
  for (const tok of tokens) {
    const wordRe = new RegExp(`\\b${escapeRegExp(tok)}\\b`, 'i');
    if (wordRe.test(haystackLower)) {
      score += 2;
    } else if (tok.length >= 4 && haystackLower.includes(tok)) {
      score += 1;
    }
  }
  return score;
}

/**
 * Normalizes a persisted `chunks.table_row` JSONB value into an array of keyed row records.
 */
export function normalizeTableRows(raw: unknown): TableRowRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const rows: TableRowRecord[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const record: TableRowRecord = {};
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      const key = k.trim();
      if (key.length > 0) {
        record[key] = typeof v === 'string' ? v : String(v ?? '');
      }
    }
    if (Object.keys(record).length > 0) {
      rows.push(record);
    }
  }
  return rows;
}

export interface TableChunkCandidate {
  id: number;
  document_id: number;
  title: string;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  table_row?: unknown;
}

/**
 * Matches query row labels and column headers against stored `table_row` JSONB objects,
 * returning the highest-scoring matching rows (with column labels highlighted) in row order.
 */
export function matchTableRows(
  query: string,
  chunk: TableChunkCandidate,
  maxRows = 2,
): MatchedTableRow[] {
  if (chunk.chunk_type !== 'table') {
    return [];
  }

  const rows = normalizeTableRows(chunk.table_row);
  if (rows.length === 0) {
    return [];
  }

  const queryTokens = tokenizeMeaningful(query);
  if (queryTokens.length === 0) {
    return [];
  }

  // Match requested column headers against the table's header list cleanly:
  // A header matches if its full phrase appears, all its tokens match, or a unique header token matches.
  const queryLower = query.toLowerCase();
  const firstRowHeaders = Object.keys(rows[0]!);
  const headerTokenLists = firstRowHeaders.map((header) =>
    header
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );
  const headerCountPerToken = new Map<string, number>();
  for (const hTokens of headerTokenLists) {
    for (const t of new Set(hTokens)) {
      headerCountPerToken.set(t, (headerCountPerToken.get(t) ?? 0) + 1);
    }
  }

  const queryTokenSet = new Set(queryTokens);
  const matchedColumns: string[] = [];
  firstRowHeaders.forEach((header, idx) => {
    const headerLower = header.toLowerCase();
    const hTokens = headerTokenLists[idx] ?? [];
    const exactPhrase = queryLower.includes(headerLower);
    const allTokensPresent = hTokens.length > 0 && hTokens.every((t) => queryTokenSet.has(t));
    const uniqueDiscriminator = hTokens.some(
      (t) => queryTokenSet.has(t) && (headerCountPerToken.get(t) ?? 0) === 1,
    );
    if (exactPhrase || allTokensPresent || uniqueDiscriminator) {
      matchedColumns.push(header);
    }
  });

  const scoredRows: Array<{
    index: number;
    row: TableRowRecord;
    headers: string[];
    rowMatchScore: number;
  }> = [];

  rows.forEach((row, idx) => {
    const headers = Object.keys(row);
    const keyCellValue = headers[0] ? (row[headers[0]] ?? '') : '';
    const keyColScore = countWholeWordMatches(keyCellValue.toLowerCase(), queryTokens);
    const fullRowValuesText = headers.map((h) => row[h] ?? '').join(' ').toLowerCase();
    const fullValuesScore = countWholeWordMatches(fullRowValuesText, queryTokens);

    // Prioritize matches against the primary identifier column (e.g., Layer = DBM / Subgrade)
    const rowMatchScore = keyColScore * 2 + fullValuesScore;
    if (rowMatchScore > 0) {
      scoredRows.push({
        index: idx,
        row,
        headers,
        rowMatchScore,
      });
    }
  });

  if (scoredRows.length === 0) {
    return [];
  }

  const maxRowScore = Math.max(...scoredRows.map((entry) => entry.rowMatchScore));
  // Keep rows tied near the top score (e.g. "DBM and Subgrade" both matching strongly)
  const threshold = Math.max(2, Math.ceil(maxRowScore * 0.75));

  return scoredRows
    .filter((entry) => entry.rowMatchScore >= threshold)
    .sort((a, b) => b.rowMatchScore - a.rowMatchScore || a.index - b.index)
    .slice(0, maxRows)
    .map((entry) => ({
      chunk_id: chunk.id,
      document_id: chunk.document_id,
      document_title: chunk.title,
      page: chunk.page,
      clause_number: chunk.clause_number,
      headers: entry.headers,
      row: entry.row,
      matched_columns: matchedColumns,
      score: entry.rowMatchScore + matchedColumns.length,
    }));
}
