import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import { deterministicHashEmbedding, FakeLLM } from '../../../llm/index.js';
import {
  accessWhereClause,
  extractClausePatterns,
  hybridSearch,
  type HybridSearchRow,
  reciprocalRankFusion,
} from '../index.js';

interface TestDoc {
  id: number;
  title: string;
  doc_type: 'contract' | 'spec' | 'quality_manual' | 'circular' | 'minutes' | 'other';
  issue_date: string;
  effective_date: string;
  package_code: string;
  status: 'ready' | 'superseded' | 'queued' | 'processing' | 'failed';
}

interface TestChunk {
  id: number;
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string;
  embedding: number[];
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function parsePgVector(literal: string): number[] {
  return literal
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((n) => Number(n));
}

interface RecordedSqlCall {
  sql: string;
  params: unknown[];
}

function createHybridMockDb(
  docs: readonly TestDoc[],
  chunks: readonly TestChunk[],
): { db: DbQueryable; calls: RecordedSqlCall[] } {
  const calls: RecordedSqlCall[] = [];

  const db: DbQueryable = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values: unknown[] = [],
    ): Promise<DbQueryResult<Row>> {
      calls.push({ sql: text, params: values });

      const filterBySql = (sql: string, params: unknown[]): Array<{ doc: TestDoc; chunk: TestChunk }> => {
        // Every retrieval SQL MUST enforce d.status = 'ready'
        expect(sql).toContain("d.status = 'ready'");

        let pkgList: string[] | null = null;
        let onlyAll = false;
        if (sql.includes("d.package_code = 'all' OR d.package_code = ANY($")) {
          const match = /ANY\(\$(\d+)::text\[\]\)/.exec(sql);
          const idx = Number(match?.[1]) - 1;
          pkgList = params[idx] as string[];
        } else if (sql.includes("d.package_code = 'all'")) {
          onlyAll = true;
        }

        let asOnDate: string | null = null;
        if (sql.includes('d.effective_date <= $')) {
          const match = /d\.effective_date <= \$(\d+)::date/.exec(sql);
          const idx = Number(match?.[1]) - 1;
          asOnDate = String(params[idx]);
        }

        let docTypes: string[] | null = null;
        if (sql.includes('d.doc_type = ANY($')) {
          const match = /d\.doc_type = ANY\(\$(\d+)::text\[\]\)/.exec(sql);
          const idx = Number(match?.[1]) - 1;
          docTypes = params[idx] as string[];
        }

        const joined: Array<{ doc: TestDoc; chunk: TestChunk }> = [];
        for (const chunk of chunks) {
          const doc = docs.find((d) => d.id === chunk.document_id);
          if (!doc || doc.status !== 'ready') {
            continue;
          }
          if (onlyAll && doc.package_code !== 'all') {
            continue;
          }
          if (pkgList && doc.package_code !== 'all' && !pkgList.includes(doc.package_code)) {
            continue;
          }
          if (asOnDate && (doc.effective_date > asOnDate || doc.issue_date > asOnDate)) {
            continue;
          }
          if (docTypes && !docTypes.includes(doc.doc_type)) {
            continue;
          }
          joined.push({ doc, chunk });
        }
        return joined;
      };

      const toRow = ({ doc, chunk }: { doc: TestDoc; chunk: TestChunk }): HybridSearchRow => ({
        id: chunk.id,
        document_id: doc.id,
        title: doc.title,
        doc_type: doc.doc_type,
        issue_date: doc.issue_date,
        effective_date: doc.effective_date,
        package_code: doc.package_code,
        page: chunk.page,
        clause_number: chunk.clause_number,
        chunk_type: chunk.chunk_type,
        content: chunk.content,
        source_text: chunk.source_text,
      });

      const candidates = filterBySql(text, values);

      // 1. Vector query
      if (text.includes('c.embedding <=> $1::vector')) {
        const queryVec = parsePgVector(String(values[0]));
        const limit = Number(values[values.length - 1]);
        const sorted = [...candidates]
          .map((item) => ({
            item,
            sim: cosineSimilarity(queryVec, item.chunk.embedding),
          }))
          .sort((a, b) => b.sim - a.sim || a.item.chunk.id - b.item.chunk.id)
          .slice(0, limit)
          .map(({ item }) => toRow(item));

        return { rows: sorted as unknown as Row[], rowCount: sorted.length };
      }

      // 2. Keyword query
      if (text.includes("websearch_to_tsquery('english', $1)")) {
        const queryTerms = String(values[0] ?? '')
          .toLowerCase()
          .split(/\W+/)
          .filter((t) => t.length > 2);
        const limit = Number(values[values.length - 1]);

        const scored = candidates
          .map((item) => {
            const lower = item.chunk.content.toLowerCase();
            const hits = queryTerms.reduce((acc, term) => acc + (lower.includes(term) ? 1 : 0), 0);
            return { item, hits };
          })
          .filter((entry) => entry.hits > 0)
          .sort((a, b) => b.hits - a.hits || a.item.chunk.id - b.item.chunk.id)
          .slice(0, limit)
          .map(({ item }) => toRow(item));

        return { rows: scored as unknown as Row[], rowCount: scored.length };
      }

      // 3. Exact clause query
      if (text.includes('c.clause_number = ANY($1::text[])')) {
        const targetClauses = values[0] as string[];
        const exact = candidates
          .filter(
            ({ chunk }) =>
              chunk.clause_number !== null && targetClauses.includes(chunk.clause_number),
          )
          .sort(
            (a, b) =>
              a.doc.id - b.doc.id || a.chunk.page - b.chunk.page || a.chunk.id - b.chunk.id,
          )
          .map(toRow);

        return { rows: exact as unknown as Row[], rowCount: exact.length };
      }

      throw new Error(`Unexpected SQL in hybridSearch mock: ${text}`);
    },
  };

  return { db, calls };
}

describe('extractClausePatterns & reciprocalRankFusion', () => {
  it('extracts clause numbers from clause, sub-clause, cl., section, and dotted patterns with or without a document name', () => {
    expect(
      extractClausePatterns(
        'Check clause 13.3, sub-clause 5.2.1, cl. 4.12.3, cl.6.4.2, and section 9.5 for 5.5% retention in 2026.',
      ),
    ).toEqual(['13.3', '5.2.1', '4.12.3', '6.4.2', '9.5']);

    expect(extractClausePatterns('What does Concession Agreement sec. 7 say?')).toEqual(['7']);
    expect(
      extractClausePatterns('Compare Technical Specifications Section 4.12.3 and subclause 1.1.'),
    ).toEqual(['4.12.3', '1.1']);
  });

  it('merges ranked lists using RRF with k = 60 and deduplicates by chunk id', () => {
    const mkRow = (id: number): HybridSearchRow => ({
      id,
      document_id: 1,
      title: 'Doc',
      doc_type: 'spec',
      issue_date: '2025-01-01',
      effective_date: '2025-01-01',
      package_code: 'all',
      page: 1,
      clause_number: null,
      chunk_type: 'text',
      content: `chunk ${id}`,
      source_text: `chunk ${id}`,
    });

    const fused = reciprocalRankFusion([mkRow(10), mkRow(20)], [mkRow(20), mkRow(30)], 60);
    expect(fused.map((f) => f.row.id)).toEqual([20, 10, 30]);
    expect(fused[0]?.score).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(fused[1]?.score).toBeCloseTo(1 / 61, 10);
  });
});

describe('hybridSearch', () => {
  const docs: TestDoc[] = [
    {
      id: 1,
      title: 'NHAI Concession Agreement',
      doc_type: 'contract',
      issue_date: '2025-01-01',
      effective_date: '2025-01-10',
      package_code: 'all',
      status: 'ready',
    },
    {
      id: 2,
      title: 'PKG1 Pavement Spec',
      doc_type: 'spec',
      issue_date: '2025-02-01',
      effective_date: '2025-02-15',
      package_code: 'PKG1',
      status: 'ready',
    },
    {
      id: 3,
      title: 'PKG2 Bridge Spec',
      doc_type: 'spec',
      issue_date: '2025-02-01',
      effective_date: '2025-02-15',
      package_code: 'PKG2',
      status: 'ready',
    },
    {
      id: 4,
      title: 'Future Circular 2026',
      doc_type: 'circular',
      issue_date: '2026-06-01',
      effective_date: '2026-06-15',
      package_code: 'PKG1',
      status: 'ready',
    },
    {
      id: 5,
      title: 'Superseded Contract',
      doc_type: 'contract',
      issue_date: '2024-01-01',
      effective_date: '2024-01-01',
      package_code: 'all',
      status: 'superseded',
    },
  ];

  const exactClauseContent =
    '13.3 Defect Liability Period\nThe Contractor shall rectify all pavement defects within 28 days at zero cost.';

  const chunks: TestChunk[] = [
    {
      id: 101,
      document_id: 1,
      page: 42,
      clause_number: '13.3',
      chunk_type: 'text',
      content: exactClauseContent,
      source_text: exactClauseContent,
      // Deliberately orthogonal/low vector similarity to query so exact lookup must boost it first
      embedding: [0, 0, 0, 1, 0, 0, 0, 0],
    },
    {
      id: 102,
      document_id: 2,
      page: 8,
      clause_number: '4.12.3',
      chunk_type: 'text',
      content: '4.12.3 Bituminous Concrete layer compaction shall achieve 98% Marshall density.',
      source_text: '4.12.3 Bituminous Concrete layer compaction shall achieve 98% Marshall density.',
      embedding: [1, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      id: 103,
      document_id: 2,
      page: 9,
      clause_number: '5.2.1',
      chunk_type: 'text',
      content: '5.2.1 Sub-clause requirements for wet mix macadam gradation.',
      source_text: '5.2.1 Sub-clause requirements for wet mix macadam gradation.',
      embedding: [0.9, 0.1, 0, 0, 0, 0, 0, 0],
    },
    {
      id: 104,
      document_id: 3,
      page: 12,
      clause_number: '13.3',
      chunk_type: 'text',
      content: '13.3 PKG2 Bridge bearing maintenance schedule.',
      source_text: '13.3 PKG2 Bridge bearing maintenance schedule.',
      embedding: [1, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      id: 105,
      document_id: 4,
      page: 1,
      clause_number: '13.3',
      chunk_type: 'text',
      content: 'Circular amending 13.3: Future 2026 amendment to defect liability period.',
      source_text: 'Future 2026 amendment to defect liability period.',
      embedding: [1, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      id: 106,
      document_id: 5,
      page: 42,
      clause_number: '13.3',
      chunk_type: 'text',
      content: '13.3 Old superseded defect clause.',
      source_text: '13.3 Old superseded defect clause.',
      embedding: [1, 0, 0, 0, 0, 0, 0, 0],
    },
  ];

  it('embeds accessWhereClause(ctx) in both vector and keyword SQL and isolates PKG1 from PKG2', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db, calls } = createHybridMockDb(docs, chunks);
    const expectedAccessSql = accessWhereClause(pkg1Ctx, 'd', 2).sql;

    const results = await hybridSearch('Bituminous Concrete compaction density', pkg1Ctx, {
      db,
      queryEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
      topK: 8,
    });

    // Vector query + keyword query both executed and both embedded accessWhereClause(ctx)
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain(expectedAccessSql);
      expect(call.params[1]).toEqual(['PKG1']);
    }
    expect(calls[0]?.sql).toContain('c.embedding <=> $1::vector');
    expect(calls[0]?.params[calls[0].params.length - 1]).toBe(30);
    expect(calls[1]?.sql).toContain("websearch_to_tsquery('english', $1)");
    expect(calls[1]?.params[calls[1].params.length - 1]).toBe(30);

    // Engineer of PKG1 gets zero PKG2 chunks (and zero superseded chunks)
    expect(results.some((r) => r.package_code === 'PKG2')).toBe(false);
    expect(results.some((r) => r.document_id === 5)).toBe(false);
    expect(results.some((r) => r.id === 102)).toBe(true);
  });

  it('places exact clause matches first with exact_match=true, outranks vector hits, returns word-for-word content, and dedups', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db, calls } = createHybridMockDb(docs, chunks);
    const expectedAccessSql = accessWhereClause(pkg1Ctx, 'd', 2).sql;

    const results = await hybridSearch('Explain clause 13.3 pavement rules', pkg1Ctx, {
      db,
      queryEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
      asOnDate: '2025-12-31',
      topK: 1,
    });

    // All 3 SQL queries (vector, keyword, exact clause) must contain accessWhereClause
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.sql).toContain(expectedAccessSql);
    }

    // Exact clause 13.3 (chunk 101) had 0 cosine similarity [0,0,0,1] vs query [1,0,0,0],
    // yet exact lookup places it FIRST, tagged exact_match = true, word-for-word content!
    expect(results[0]).toMatchObject({
      id: 101,
      document_id: 1,
      title: 'NHAI Concession Agreement',
      doc_type: 'contract',
      issue_date: '2025-01-01',
      effective_date: '2025-01-10',
      package_code: 'all',
      page: 42,
      clause_number: '13.3',
      chunk_type: 'text',
      content: exactClauseContent,
      exact_match: true,
    });
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);

    // Cap: 1 exact match + topK (1) = 2 max, no duplicate IDs, future 2026 doc excluded by asOnDate
    expect(results).toHaveLength(2);
    expect(new Set(results.map((r) => r.id)).size).toBe(results.length);
    expect(results.some((r) => r.document_id === 4)).toBe(false);
    expect(results.some((r) => r.package_code === 'PKG2')).toBe(false);
  });

  it('excludes documents with later issue_date or effective_date when asOnDate is set and supports docTypes + llm embedding', async () => {
    const adminCtx: AccessContext = { userId: 1, role: 'admin', packages: [] };
    const { db } = createHybridMockDb(docs, chunks);
    const fakeLlm = new FakeLLM({ embeddingDim: 8 });

    const beforeDoc4 = await hybridSearch('sub-clause 5.2.1 gradation', adminCtx, {
      db,
      llm: fakeLlm,
      asOnDate: '2025-03-01',
      docTypes: ['spec'],
      topK: 8,
    });

    expect(beforeDoc4.every((r) => r.doc_type === 'spec')).toBe(true);
    expect(beforeDoc4[0]?.id).toBe(103);
    expect(beforeDoc4[0]?.exact_match).toBe(true);
    expect(beforeDoc4.some((r) => r.document_id === 4)).toBe(false);

    // Verify deterministic embedding also works without pre-supplied queryEmbedding
    expect(deterministicHashEmbedding('sub-clause 5.2.1 gradation', 8)).toHaveLength(8);
  });

  it('prefers the document matching the named document title when multiple accessible docs share a clause', async () => {
    const adminCtx: AccessContext = { userId: 1, role: 'admin', packages: [] };
    const multiDoc: TestDoc[] = [
      ...docs,
      {
        id: 6,
        title: 'Special Bridge Annex',
        doc_type: 'spec',
        issue_date: '2025-03-01',
        effective_date: '2025-03-05',
        package_code: 'PKG1',
        status: 'ready',
      },
    ];
    const multiChunks: TestChunk[] = [
      ...chunks,
      {
        id: 107,
        document_id: 6,
        page: 3,
        clause_number: '13.3',
        chunk_type: 'text',
        content: '13.3 Special Bridge Annex expansion joint tolerance.',
        source_text: '13.3 Special Bridge Annex expansion joint tolerance.',
        embedding: [0, 0, 0, 0, 0, 0, 0, 1],
      },
    ];

    const { db } = createHybridMockDb(multiDoc, multiChunks);
    const results = await hybridSearch('Quote Special Bridge Annex cl. 13.3', adminCtx, {
      db,
      queryEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
      topK: 3,
    });

    expect(results[0]?.document_id).toBe(6);
    expect(results[0]?.exact_match).toBe(true);
    expect(results[0]?.content).toBe('13.3 Special Bridge Annex expansion joint tolerance.');
  });

  it('supports single-strategy vector and keyword modes with accessWhereClause for eval comparison', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db, calls } = createHybridMockDb(docs, chunks);

    const vecOnly = await hybridSearch('Bituminous Concrete compaction density', pkg1Ctx, {
      db,
      queryEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
      topK: 3,
      mode: 'vector',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('c.embedding <=> $1::vector');
    expect(vecOnly.some((r) => r.package_code === 'PKG2')).toBe(false);

    const kwOnly = await hybridSearch('Bituminous Concrete compaction density', pkg1Ctx, {
      db,
      topK: 3,
      mode: 'keyword',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.sql).toContain("websearch_to_tsquery('english', $1)");
    expect(kwOnly[0]?.id).toBe(102);
  });
});
