import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import { FakeLLM } from '../../../llm/index.js';
import type { HybridSearchResult } from '../../retrieval/index.js';
import { CONFLICT_DISAGREE_MESSAGE, detectConflict } from '../index.js';

describe('detectConflict (Variant D)', () => {
  const ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
  const dummyDb: DbQueryable = {
    async query<Row = Record<string, unknown>>(): Promise<DbQueryResult<Row>> {
      return { rows: [] as Row[], rowCount: 0 };
    },
  };

  const makeChunk = (
    overrides: Partial<HybridSearchResult> & { id: number; document_id: number; title: string },
  ): HybridSearchResult => ({
    doc_type: 'spec',
    issue_date: '2025-01-12',
    effective_date: '2025-01-20',
    package_code: 'all',
    amends_document_id: null,
    page: 2,
    clause_number: null,
    chunk_type: 'text',
    content: '',
    source_text: '',
    score: 0.85,
    exact_match: false,
    ...overrides,
  });

  it('skips LLM comparison when retrieved docs have distinct doc_types or when one amends the other', async () => {
    const fakeLlm = new FakeLLM({ embeddingDim: 16, replies: [] });

    const diffTypes = await detectConflict({
      db: dummyDb,
      ctx,
      question: 'What is retention money?',
      llm: fakeLlm,
      retrieved: [
        makeChunk({
          id: 1,
          document_id: 1,
          title: 'Concession Agreement',
          doc_type: 'contract',
          content: 'Retention is 5%.',
        }),
        makeChunk({
          id: 2,
          document_id: 11,
          title: 'Circular 2025-01',
          doc_type: 'circular',
          amends_document_id: 1,
          content: 'Retention is 10%.',
        }),
      ],
    });
    expect(diffTypes.detected).toBe(false);
    expect(fakeLlm.chatHistory).toHaveLength(0);

    // Same doc_type ('circular'), but doc 12 explicitly amends doc 11 -> not an unlinked conflict
    const amendingPair = await detectConflict({
      db: dummyDb,
      ctx,
      question: 'What is retention?',
      llm: fakeLlm,
      retrieved: [
        makeChunk({
          id: 11,
          document_id: 11,
          title: 'Circular A',
          doc_type: 'circular',
          amends_document_id: null,
          content: 'Retention is 7%.',
        }),
        makeChunk({
          id: 12,
          document_id: 12,
          title: 'Circular B',
          doc_type: 'circular',
          amends_document_id: 11,
          content: 'Retention is 10%.',
        }),
      ],
    });
    expect(amendingPair.detected).toBe(false);
    expect(fakeLlm.chatHistory).toHaveLength(0);
  });

  it('detects conflict between two same-rank (same doc_type) documents when neither amends the other', async () => {
    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        {
          disagree: true,
          reason:
            'Technical Specifications specifies 300 mm sand backfill while Drainage Manual specifies 450 mm coarse aggregate and prohibits sand.',
        },
      ],
    });

    const specA = makeChunk({
      id: 101,
      document_id: 2,
      title: 'Technical Specifications — Road and Pavement Works',
      doc_type: 'spec',
      issue_date: '2025-01-12',
      effective_date: '2025-01-20',
      page: 2,
      clause_number: '6.9',
      content: 'Minimum compacted filter backfill sand cover shall be 300 mm.',
      source_text: 'Minimum compacted filter backfill sand cover shall be 300 mm.',
      score: 0.88,
    });
    const specB = makeChunk({
      id: 102,
      document_id: 7,
      title: 'Highway Stormwater Drainage Design Manual',
      doc_type: 'spec',
      issue_date: '2025-02-01',
      effective_date: '2025-02-05',
      page: 2,
      clause_number: '7.1.2',
      content:
        'Minimum compacted coarse-aggregate backfill cover shall be 450 mm (sand backfill prohibited).',
      source_text:
        'Minimum compacted coarse-aggregate backfill cover shall be 450 mm (sand backfill prohibited).',
      score: 0.86,
    });

    const result = await detectConflict({
      db: dummyDb,
      ctx,
      question: 'What backfill cover is required above median pipe drains?',
      llm: fakeLlm,
      retrieved: [specA, specB],
    });

    expect(fakeLlm.chatHistory).toHaveLength(1);
    expect(result.detected).toBe(true);
    expect(result.message).toBe(CONFLICT_DISAGREE_MESSAGE);
    expect(result.documents.map((d) => ({ title: d.title, effective_date: d.effective_date }))).toEqual([
      { title: 'Technical Specifications — Road and Pavement Works', effective_date: '2025-01-20' },
      { title: 'Highway Stormwater Drainage Design Manual', effective_date: '2025-02-05' },
    ]);
  });
});
