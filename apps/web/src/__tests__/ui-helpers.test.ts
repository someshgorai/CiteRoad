import { describe, expect, it } from 'vitest';
import { type MatchedTableRow, parseSseFrames } from '../api/client';
import { groupMatchedTableRows } from '../components/MatchedTableRowsCard';
import { findHighlightSpanIndices, normalizeWhitespace } from '../utils/highlightMatch';

describe('highlightMatch', () => {
  it('normalizes whitespace and matches cited quote across split PDF text-layer spans', () => {
    expect(normalizeWhitespace('  4.2\n  Retention   Money  ')).toBe('4.2 retention money');

    const spans = [
      'Section 4',
      '4.2   Retention Money',
      'The contractor shall furnish',
      'retention   5%  of',
      'interim bills.',
      '4.3 Other clause',
    ];

    const result = findHighlightSpanIndices(
      spans,
      'Circular amending 4.2: Retention Money\nThe contractor shall furnish retention 5% of interim bills.',
      '4.2',
    );

    expect(result.mode).toBe('quote');
    expect(result.matchedIndices).toEqual([1, 2, 3, 4]);
  });

  it('falls back to highlighting the clause number line when exact quote does not match', () => {
    const spans = [
      'General Conditions',
      '13.3 Defect Liability Period',
      'OCR garbled text here',
      'End of page',
    ];

    const result = findHighlightSpanIndices(
      spans,
      'Completely different unmatchable excerpt text',
      '13.3',
    );

    expect(result.mode).toBe('clause_fallback');
    expect(result.matchedIndices).toContain(1);
  });
});

describe('parseSseFrames', () => {
  it('parses complete SSE event frames and retains partial trailing buffer', () => {
    const chunk1 = 'event: meta\ndata: {"conversationId":7}\n\nevent: token\ndata: {"token":"Hello';
    const first = parseSseFrames(chunk1);
    expect(first.frames).toEqual([{ event: 'meta', data: '{"conversationId":7}' }]);
    expect(first.rest).toBe('event: token\ndata: {"token":"Hello');

    const second = parseSseFrames(`${first.rest}"}\n\n`);
    expect(second.frames).toEqual([{ event: 'token', data: '{"token":"Hello"}' }]);
    expect(second.rest).toBe('');
  });
});

describe('groupMatchedTableRows', () => {
  it('groups matched rows by table chunk and preserves headers and matched columns', () => {
    const matchedRows: MatchedTableRow[] = [
      {
        chunk_id: 50,
        document_id: 3,
        document_title: 'Quality Assurance & Testing Manual',
        page: 1,
        clause_number: '5.2.1',
        headers: ['Layer', 'Primary Test', 'Test Frequency', 'Acceptance Criterion'],
        row: {
          Layer: 'DBM',
          'Primary Test': 'Core Density & Bitumen Content',
          'Test Frequency': '1 per 700 sqm',
          'Acceptance Criterion': '97% Marshall',
        },
        matched_columns: ['Primary Test'],
        score: 6,
      },
      {
        chunk_id: 50,
        document_id: 3,
        document_title: 'Quality Assurance & Testing Manual',
        page: 1,
        clause_number: '5.2.1',
        headers: ['Layer', 'Primary Test', 'Test Frequency', 'Acceptance Criterion'],
        row: {
          Layer: 'Subgrade',
          'Primary Test': 'Field Dry Density & CBR',
          'Test Frequency': '1 per 1500 sqm',
          'Acceptance Criterion': '97% MDD',
        },
        matched_columns: ['Acceptance Criterion'],
        score: 6,
      },
    ];

    const grouped = groupMatchedTableRows(matchedRows);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.rows).toHaveLength(2);
    expect(grouped[0]?.headers).toEqual([
      'Layer',
      'Primary Test',
      'Test Frequency',
      'Acceptance Criterion',
    ]);
    expect(grouped[0]?.matchedColumns).toEqual(['Primary Test', 'Acceptance Criterion']);
  });
});
