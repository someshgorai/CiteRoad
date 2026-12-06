import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import { extractClausePatterns, hybridSearch, matchTableRows } from '../index.js';

const QA_TABLE_ROWS = [
  {
    Layer: 'Embankment',
    'Primary Test': 'Field Dry Density',
    'Test Frequency': '1 per 3000 sqm',
    'Acceptance Criterion': '95% MDD',
  },
  {
    Layer: 'Subgrade',
    'Primary Test': 'Field Dry Density & CBR',
    'Test Frequency': '1 per 1500 sqm',
    'Acceptance Criterion': '97% MDD',
  },
  {
    Layer: 'GSB',
    'Primary Test': 'Gradation & Field Density',
    'Test Frequency': '1 per 1000 sqm',
    'Acceptance Criterion': '98% MDD',
  },
  {
    Layer: 'WMM',
    'Primary Test': 'Field Density & Moisture',
    'Test Frequency': '1 per 1000 sqm',
    'Acceptance Criterion': '98% MDD',
  },
  {
    Layer: 'DBM',
    'Primary Test': 'Core Density & Bitumen Content',
    'Test Frequency': '1 per 700 sqm',
    'Acceptance Criterion': '97% Marshall',
  },
  {
    Layer: 'BC',
    'Primary Test': 'Core Density & Marshall Stability',
    'Test Frequency': '1 per 500 sqm',
    'Acceptance Criterion': '97% Marshall',
  },
];

describe('Variant B table row and column matching', () => {
  it('matches exact row key and requested column headers from stored jsonb table_row', () => {
    const matched = matchTableRows(
      'What is the test frequency and acceptance criterion for DBM in Table 5.1?',
      {
        id: 50,
        document_id: 3,
        title: 'Quality Assurance & Testing Manual',
        page: 1,
        clause_number: null,
        chunk_type: 'table',
        table_row: QA_TABLE_ROWS,
      },
    );

    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({
      chunk_id: 50,
      document_id: 3,
      page: 1,
      headers: ['Layer', 'Primary Test', 'Test Frequency', 'Acceptance Criterion'],
      row: {
        Layer: 'DBM',
        'Primary Test': 'Core Density & Bitumen Content',
        'Test Frequency': '1 per 700 sqm',
        'Acceptance Criterion': '97% Marshall',
      },
      matched_columns: ['Test Frequency', 'Acceptance Criterion'],
    });
  });

  it('supports two-character layer codes like BC and multi-row comparisons (Subgrade and GSB)', () => {
    const bcMatch = matchTableRows('What is the Test Frequency for BC?', {
      id: 50,
      document_id: 3,
      title: 'Quality Assurance & Testing Manual',
      page: 1,
      clause_number: null,
      chunk_type: 'table',
      table_row: QA_TABLE_ROWS,
    });
    expect(bcMatch).toHaveLength(1);
    expect(bcMatch[0]?.row.Layer).toBe('BC');
    expect(bcMatch[0]?.matched_columns).toContain('Test Frequency');

    const pairMatch = matchTableRows('Compare Primary Test for Subgrade and GSB', {
      id: 50,
      document_id: 3,
      title: 'Quality Assurance & Testing Manual',
      page: 1,
      clause_number: null,
      chunk_type: 'table',
      table_row: QA_TABLE_ROWS,
    });
    expect(pairMatch.map((r) => r.row.Layer)).toEqual(['Subgrade', 'GSB']);
    expect(pairMatch[0]?.matched_columns).toContain('Primary Test');
  });

  it('does not treat "Table 5.1" captions as exact clause lookups and boosts matched table chunks in hybridSearch', async () => {
    expect(
      extractClausePatterns('From Table 5.1 Test frequency per layer, what is DBM test frequency?'),
    ).toEqual([]);

    const ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const db: DbQueryable = {
      async query<Row = Record<string, unknown>>(sql: string): Promise<DbQueryResult<Row>> {
        expect(sql).toContain("d.status = 'ready'");
        expect(sql).toContain('c.table_row');

        if (sql.includes('c.embedding <=> $1::vector')) {
          return {
            rows: [
              {
                id: 1,
                document_id: 2,
                title: 'Technical Specifications',
                doc_type: 'spec',
                issue_date: '2025-01-12',
                effective_date: '2025-01-20',
                package_code: 'all',
                page: 4,
                clause_number: null,
                chunk_type: 'text',
                table_row: null,
                content: 'General DBM paving equipment note.',
                source_text: 'General DBM paving equipment note.',
                vector_score: 0.72,
              } as unknown as Row,
              {
                id: 50,
                document_id: 3,
                title: 'Quality Assurance & Testing Manual',
                doc_type: 'quality_manual',
                issue_date: '2025-01-15',
                effective_date: '2025-01-20',
                package_code: 'all',
                page: 1,
                clause_number: null,
                chunk_type: 'table',
                table_row: QA_TABLE_ROWS,
                content: 'Layer  Primary Test  Test Frequency  Acceptance Criterion\nDBM  Core Density & Bitumen Content  1 per 700 sqm  97% Marshall',
                source_text: 'Table 5.1: Test frequency per layer',
                vector_score: 0.7,
              } as unknown as Row,
            ],
            rowCount: 2,
          };
        }

        return { rows: [] as Row[], rowCount: 0 };
      },
    };

    const results = await hybridSearch(
      'From Table 5.1 what is test frequency and acceptance criterion for DBM?',
      ctx,
      { db, queryEmbedding: [1, 0, 0, 0], topK: 5 },
    );

    expect(results[0]?.id).toBe(50);
    expect(results[0]?.matched_table_rows).toHaveLength(1);
    expect(results[0]?.matched_table_rows?.[0]?.row.Layer).toBe('DBM');
    expect(results[0]?.matched_table_rows?.[0]?.matched_columns).toEqual([
      'Test Frequency',
      'Acceptance Criterion',
    ]);
  });
});
