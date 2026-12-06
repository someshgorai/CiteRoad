export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function stripCircularPrefix(quote: string): string {
  return quote.replace(/^circular amending [^:]+:\s*/i, '');
}

interface SpanRange {
  index: number;
  start: number;
  end: number;
}

function buildNormalizedTextIndex(spans: readonly string[]): {
  fullText: string;
  ranges: SpanRange[];
} {
  let fullText = '';
  const ranges: SpanRange[] = [];

  spans.forEach((raw, idx) => {
    const norm = normalizeWhitespace(raw);
    if (norm.length === 0) {
      return;
    }
    if (fullText.length > 0) {
      fullText += ' ';
    }
    const start = fullText.length;
    fullText += norm;
    const end = fullText.length;
    ranges.push({ index: idx, start, end });
  });

  return { fullText, ranges };
}

function collectOverlappingSpanIndices(
  ranges: readonly SpanRange[],
  matchStart: number,
  matchEnd: number,
): number[] {
  const indices: number[] = [];
  for (const range of ranges) {
    if (range.end > matchStart && range.start < matchEnd) {
      indices.push(range.index);
    }
  }
  return indices;
}

/**
 * Finds the indices of PDF text-layer `<span>` elements matching a cited passage quote
 * after whitespace normalization. Falls back to highlighting the clause number line
 * if an exact normalized quote match cannot be found.
 */
export function findHighlightSpanIndices(
  spanTexts: readonly string[],
  quote: string,
  clauseNumber?: string | null,
): { matchedIndices: number[]; mode: 'quote' | 'clause_fallback' | 'none' } {
  if (spanTexts.length === 0) {
    return { matchedIndices: [], mode: 'none' };
  }

  const { fullText, ranges } = buildNormalizedTextIndex(spanTexts);
  if (fullText.length === 0) {
    return { matchedIndices: [], mode: 'none' };
  }

  const cleanedQuote = normalizeWhitespace(stripCircularPrefix(quote));
  if (cleanedQuote.length > 0) {
    const directIdx = fullText.indexOf(cleanedQuote);
    if (directIdx !== -1) {
      return {
        matchedIndices: collectOverlappingSpanIndices(
          ranges,
          directIdx,
          directIdx + cleanedQuote.length,
        ),
        mode: 'quote',
      };
    }

    // Try matching a significant leading/trailing anchor window from the quote when page text wraps differently
    const words = cleanedQuote.split(' ').filter(Boolean);
    if (words.length >= 6) {
      const anchor = words.slice(0, Math.min(10, words.length)).join(' ');
      const anchorIdx = fullText.indexOf(anchor);
      if (anchorIdx !== -1) {
        const estimatedEnd = Math.min(fullText.length, anchorIdx + cleanedQuote.length);
        return {
          matchedIndices: collectOverlappingSpanIndices(ranges, anchorIdx, estimatedEnd),
          mode: 'quote',
        };
      }
    }
  }

  // Fallback: highlight the clause number line
  const normalizedClause = clauseNumber ? normalizeWhitespace(clauseNumber) : '';
  if (normalizedClause.length > 0) {
    const escaped = normalizedClause.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const clauseRe = new RegExp(`(?:^|\\s)(?:clause\\s+)?${escaped}(?=\\s|[.):-]|$)`, 'i');

    for (let i = 0; i < spanTexts.length; i += 1) {
      const spanNorm = normalizeWhitespace(spanTexts[i] ?? '');
      if (clauseRe.test(spanNorm)) {
        // Highlight this span and up to 4 neighboring spans on the same clause heading line
        const matched: number[] = [];
        for (let k = i; k < Math.min(spanTexts.length, i + 5); k += 1) {
          if (normalizeWhitespace(spanTexts[k] ?? '').length > 0) {
            matched.push(k);
          }
        }
        return { matchedIndices: matched, mode: 'clause_fallback' };
      }
    }

    const fallbackIdx = fullText.search(clauseRe);
    if (fallbackIdx !== -1) {
      return {
        matchedIndices: collectOverlappingSpanIndices(
          ranges,
          fallbackIdx,
          Math.min(fullText.length, fallbackIdx + 60),
        ),
        mode: 'clause_fallback',
      };
    }
  }

  return { matchedIndices: [], mode: 'none' };
}
