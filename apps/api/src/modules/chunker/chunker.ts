import type { PdfTextItem } from '../ocr/pdf.js';

export type DocumentType =
  | 'contract'
  | 'spec'
  | 'quality_manual'
  | 'circular'
  | 'minutes'
  | 'other';

export interface ChunkerPageInput {
  pageNumber: number;
  text: string;
  source: 'text' | 'ocr';
  items?: readonly PdfTextItem[];
}

export interface ChunkDocumentInput {
  pages: readonly ChunkerPageInput[];
  docType: DocumentType;
  amendsClause?: string | null;
  targetMinTokens?: number;
  targetMaxTokens?: number;
  overlapTokens?: number;
}

export interface DocumentChunk {
  page: number;
  clauseNumber: string | null;
  chunkType: 'text' | 'table';
  tableRow: Array<Record<string, string>> | null;
  content: string;
  sourceText: string;
  source: 'text' | 'ocr';
}

export const DEFAULT_TARGET_MIN_TOKENS = 300;
export const DEFAULT_TARGET_MAX_TOKENS = 500;
export const DEFAULT_OVERLAP_TOKENS = 40;

const CLAUSE_LINE_RE = /^(\d+(?:\.\d+)+)(?=\s|[.):-]|$)/;
const TABLE_CAPTION_RE = /^table\s+\d*(?:\.\d+)*(?:\s*[:.-]\s*.*|\s+.*)?$/i;
const MARKDOWN_SEPARATOR_RE = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/;

interface SpanToken {
  text: string;
  start: number;
  end: number;
}

/**
 * Tokenizes text into whitespace-delimited tokens with character offsets into the original string.
 */
function tokenizeWithOffsets(text: string): SpanToken[] {
  const tokens: SpanToken[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    tokens.push({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

export function countChunkTokens(text: string): number {
  return tokenizeWithOffsets(text).length;
}

function splitTableRowCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Pipe-delimited rows: "| A | B | C |" or "A | B | C"
  if (trimmed.includes('|')) {
    const withoutOuter = trimmed.replace(/^\|/, '').replace(/\|$/, '');
    const cells = withoutOuter.split('|').map((c) => c.trim());
    if (cells.length >= 2 && cells.some((c) => c.length > 0)) {
      return cells;
    }
  }

  // Tab-delimited rows
  if (trimmed.includes('\t')) {
    const cells = trimmed
      .split(/\t+/)
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cells.length >= 2) {
      return cells;
    }
  }

  // Semicolon-delimited rows (at least 2 semicolons / 3 columns, or 2+ non-empty cells)
  const semiParts = trimmed.split(';').map((c) => c.trim());
  if (semiParts.length >= 3 && semiParts.every((c) => c.length > 0)) {
    return semiParts;
  }

  // Multi-space aligned columns (2 or more spaces separating columns)
  if (/\s{2,}/.test(trimmed)) {
    const cells = trimmed
      .split(/\s{2,}/)
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cells.length >= 2) {
      return cells;
    }
  }

  return null;
}

function isTableDataLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (MARKDOWN_SEPARATOR_RE.test(trimmed)) {
    return true;
  }
  return splitTableRowCells(trimmed) !== null;
}

interface ParsedTableBlock {
  nextLineIndex: number;
  sourceText: string;
  content: string;
  tableRow: Array<Record<string, string>>;
}

function tryParseTableAt(lines: readonly string[], startIdx: number): ParsedTableBlock | null {
  const firstLine = lines[startIdx] ?? '';
  const firstTrimmed = firstLine.trim();
  if (firstTrimmed.length === 0) {
    return null;
  }

  let cursor = startIdx;
  let captionLine: string | null = null;

  if (TABLE_CAPTION_RE.test(firstTrimmed) && !splitTableRowCells(firstTrimmed)) {
    captionLine = firstLine;
    cursor += 1;
    // Allow at most one blank line between caption and table header
    if (cursor < lines.length && (lines[cursor] ?? '').trim().length === 0) {
      cursor += 1;
    }
  }

  const tableStartCursor = cursor;
  while (cursor < lines.length && isTableDataLine(lines[cursor] ?? '')) {
    cursor += 1;
  }

  const rowCount = cursor - tableStartCursor;
  if (captionLine !== null) {
    if (rowCount < 1) {
      return null;
    }
  } else if (rowCount < 2) {
    return null;
  }

  const rawBlockLines = lines.slice(startIdx, cursor);
  const tableLines = lines.slice(tableStartCursor, cursor);
  const structuredRows = tableLines
    .filter((line) => !MARKDOWN_SEPARATOR_RE.test(line.trim()))
    .map((line) => splitTableRowCells(line))
    .filter((cells): cells is string[] => cells !== null);

  if (structuredRows.length === 0) {
    return null;
  }

  const headerCells = structuredRows[0]!;
  const headerLine =
    tableLines.find((line) => !MARKDOWN_SEPARATOR_RE.test(line.trim())) ?? headerCells.join('  ');

  const dataRows: Array<Record<string, string>> = [];
  for (let r = 1; r < structuredRows.length; r += 1) {
    const cells = structuredRows[r]!;
    const rowObj: Record<string, string> = {};
    const maxCols = Math.max(headerCells.length, cells.length);
    for (let c = 0; c < maxCols; c += 1) {
      const headerKey = headerCells[c] && headerCells[c]!.length > 0 ? headerCells[c]! : `col_${c + 1}`;
      rowObj[headerKey] = cells[c] ?? '';
    }
    dataRows.push(rowObj);
  }

  const sourceText = rawBlockLines.join('\n');
  // Repeat header row at the top when preceded by a caption; otherwise header is already line 0.
  const content =
    captionLine !== null ? `${headerLine}\n${sourceText}` : sourceText;

  return {
    nextLineIndex: cursor,
    sourceText,
    content,
    tableRow: dataRows,
  };
}

function splitPlainTextWithOverlap(
  text: string,
  targetMinTokens: number,
  targetMaxTokens: number,
  overlapTokens: number,
): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const tokens = tokenizeWithOffsets(trimmed);
  if (tokens.length <= targetMaxTokens) {
    return [trimmed];
  }

  const chunks: string[] = [];
  let startTokenIdx = 0;

  while (startTokenIdx < tokens.length) {
    const remaining = tokens.length - startTokenIdx;
    if (remaining <= targetMaxTokens) {
      const startOffset = tokens[startTokenIdx]!.start;
      const endOffset = tokens[tokens.length - 1]!.end;
      chunks.push(trimmed.slice(startOffset, endOffset));
      break;
    }

    // Prefer breaking at a sentence boundary or newline between targetMinTokens and targetMaxTokens
    let endTokenIdx = startTokenIdx + targetMaxTokens - 1;
    const minBreakIdx = Math.min(startTokenIdx + targetMinTokens - 1, endTokenIdx);

    for (let candidate = endTokenIdx; candidate >= minBreakIdx; candidate -= 1) {
      const tok = tokens[candidate]!;
      const nextTok = tokens[candidate + 1];
      const between = nextTok ? trimmed.slice(tok.end, nextTok.start) : '';
      if (/[.!?]["')\]]*$/.test(tok.text) || between.includes('\n')) {
        endTokenIdx = candidate;
        break;
      }
    }

    const startOffset = tokens[startTokenIdx]!.start;
    const endOffset = tokens[endTokenIdx]!.end;
    chunks.push(trimmed.slice(startOffset, endOffset));

    const chunkLen = endTokenIdx - startTokenIdx + 1;
    const safeOverlap = Math.min(overlapTokens, Math.max(0, chunkLen - 1));
    startTokenIdx = endTokenIdx + 1 - safeOverlap;
  }

  return chunks;
}

function applyCircularPrefix(
  rawContent: string,
  docType: DocumentType,
  amendsClause: string | null | undefined,
): string {
  const clause = amendsClause?.trim();
  if (docType === 'circular' && clause && clause.length > 0) {
    return `Circular amending ${clause}: ${rawContent}`;
  }
  return rawContent;
}

/**
 * Pure document chunker. Splits extracted pages into citation-trackable text and table chunks
 * without performing any I/O.
 */
export function chunkDocument(input: ChunkDocumentInput): DocumentChunk[] {
  const targetMinTokens = input.targetMinTokens ?? DEFAULT_TARGET_MIN_TOKENS;
  const targetMaxTokens = input.targetMaxTokens ?? DEFAULT_TARGET_MAX_TOKENS;
  const overlapTokens = input.overlapTokens ?? DEFAULT_OVERLAP_TOKENS;

  if (targetMinTokens < 1 || targetMaxTokens < targetMinTokens) {
    throw new RangeError(
      `Invalid token targets: min=${targetMinTokens}, max=${targetMaxTokens}`,
    );
  }
  if (overlapTokens < 0 || overlapTokens >= targetMaxTokens) {
    throw new RangeError(`Invalid overlapTokens=${overlapTokens} for max=${targetMaxTokens}`);
  }

  const allChunks: DocumentChunk[] = [];

  for (const page of input.pages) {
    const normalizedText = page.text.replace(/\r\n/g, '\n');
    if (normalizedText.trim().length === 0) {
      continue;
    }

    const lines = normalizedText.split('\n');
    let currentClause: string | null = null;
    let textBuffer: string[] = [];

    const flushTextBuffer = (): void => {
      const block = textBuffer.join('\n').trim();
      textBuffer = [];
      if (block.length === 0) {
        return;
      }

      const pieces = splitPlainTextWithOverlap(
        block,
        targetMinTokens,
        targetMaxTokens,
        overlapTokens,
      );
      for (const piece of pieces) {
        allChunks.push({
          page: page.pageNumber,
          clauseNumber: currentClause,
          chunkType: 'text',
          tableRow: null,
          content: applyCircularPrefix(piece, input.docType, input.amendsClause),
          sourceText: piece,
          source: page.source,
        });
      }
    };

    let lineIdx = 0;
    while (lineIdx < lines.length) {
      const line = lines[lineIdx] ?? '';
      const trimmedStart = line.trimStart();

      // 1. Table detection (takes precedence when tabular lines or Table caption appear)
      const tableBlock = tryParseTableAt(lines, lineIdx);
      if (tableBlock) {
        flushTextBuffer();
        allChunks.push({
          page: page.pageNumber,
          clauseNumber: currentClause,
          chunkType: 'table',
          tableRow: tableBlock.tableRow,
          content: applyCircularPrefix(tableBlock.content, input.docType, input.amendsClause),
          sourceText: tableBlock.sourceText,
          source: page.source,
        });
        lineIdx = tableBlock.nextLineIndex;
        continue;
      }

      // 2. Clause boundary detection: ^\d+(\.\d+)+
      const clauseMatch = CLAUSE_LINE_RE.exec(trimmedStart);
      if (clauseMatch?.[1]) {
        flushTextBuffer();
        currentClause = clauseMatch[1];
        textBuffer.push(line);
        lineIdx += 1;
        continue;
      }

      textBuffer.push(line);
      lineIdx += 1;
    }

    flushTextBuffer();
  }

  return allChunks;
}
