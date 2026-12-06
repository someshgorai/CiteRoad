import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import { labelPassages } from '../../generate/index.js';
import type { ContextPassage } from '../../amendments/index.js';
import { validateAndResolveCitations } from '../index.js';

describe('validateAndResolveCitations', () => {
  it('rejects invented passage_ids, drops segments with no valid ids, and resolves quotes/pages from DB', async () => {
    const ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };

    const passages: ContextPassage[] = [
      {
        id: 55,
        document_id: 9,
        title: 'IRC:37 Pavement Design',
        doc_type: 'spec',
        issue_date: '2025-01-01',
        effective_date: '2025-01-01',
        package_code: 'PKG1',
        page: 19,
        clause_number: '4.2',
        chunk_type: 'text',
        content: 'Formatted content with prefix',
        source_text: 'Exact DB quote on page 19.',
        score: 0.9,
        exact_match: true,
        source_role: 'retrieved',
      },
    ];

    const labeledPassages = labelPassages(passages);

    const db: DbQueryable = {
      async query<Row = Record<string, unknown>>(
        sql: string,
        values: unknown[] = [],
      ): Promise<DbQueryResult<Row>> {
        expect(sql).toContain("d.status = 'ready'");
        const ids = values[0] as number[];
        expect(ids).toEqual([55]);
        return {
          rows: [
            {
              chunk_id: 55,
              document_id: 9,
              document_title: 'IRC:37 Pavement Design (DB Title)',
              page: 19,
              clause_number: '4.2',
              quote: 'Exact DB quote on page 19.',
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      },
    };

    const result = await validateAndResolveCitations({
      db,
      ctx,
      labeledPassages,
      segments: [
        { text: 'Valid statement with one hallucinated id.', passage_ids: ['P1', 'P99'] },
        { text: 'Completely fabricated claim.', passage_ids: ['P42'] },
      ],
    });

    expect(result.rejectedPassageIds).toEqual(['P99', 'P42']);
    expect(result.validSegments).toEqual([
      { text: 'Valid statement with one hallucinated id.', passage_ids: ['P1'] },
    ]);
    expect(result.citations).toEqual([
      {
        passage_id: 'P1',
        chunk_id: 55,
        document_id: 9,
        document_title: 'IRC:37 Pavement Design (DB Title)',
        page: 19,
        clause_number: '4.2',
        quote: 'Exact DB quote on page 19.',
      },
    ]);
  });
});
