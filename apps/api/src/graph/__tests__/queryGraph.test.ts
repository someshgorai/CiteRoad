import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../db/pool.js';
import { deterministicHashEmbedding, FakeLLM } from '../../llm/index.js';
import { NOT_FOUND_ANSWER, runQueryGraph } from '../index.js';
import { CONFLICT_DISAGREE_MESSAGE } from '../../modules/conflicts/index.js';

interface MockDoc {
  id: number;
  title: string;
  doc_type: 'contract' | 'spec' | 'quality_manual' | 'circular' | 'minutes' | 'other';
  issue_date: string;
  effective_date: string;
  package_code: string;
  status: string;
  amends_document_id: number | null;
  amends_clause: string | null;
}

interface MockChunk {
  id: number;
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string;
  embedding: number[];
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}

function parseVector(literal: string): number[] {
  return literal
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((n) => Number(n));
}

function createGraphMockDb(
  docs: readonly MockDoc[],
  chunks: readonly MockChunk[],
): { db: DbQueryable } {
  const isAllowed = (sql: string, values: unknown[], doc: MockDoc): boolean => {
    expect(sql).toContain("d.status = 'ready'");
    if (doc.status !== 'ready') {
      return false;
    }
    const asOnMatch = /d\.effective_date <= \$(\d+)::date/.exec(sql);
    if (asOnMatch) {
      const cutoff = String(values[Number(asOnMatch[1]) - 1]);
      if (doc.effective_date > cutoff || doc.issue_date > cutoff) {
        return false;
      }
    }
    const pkgMatch = /ANY\(\$(\d+)::text\[\]\)/.exec(sql);
    if (pkgMatch) {
      const pkgs = values[Number(pkgMatch[1]) - 1] as string[];
      return doc.package_code === 'all' || pkgs.includes(doc.package_code);
    }
    if (sql.includes("d.package_code = 'all'")) {
      return doc.package_code === 'all';
    }
    return true;
  };

  const db: DbQueryable = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      values: unknown[] = [],
    ): Promise<DbQueryResult<Row>> {
      // 1. Vector search
      if (sql.includes('c.embedding <=> $1::vector')) {
        const queryVec = parseVector(String(values[0]));
        const rows = chunks
          .map((c) => ({ chunk: c, doc: docs.find((d) => d.id === c.document_id)! }))
          .filter(({ doc }) => Boolean(doc) && isAllowed(sql, values, doc))
          .map(({ chunk, doc }) => ({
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
            vector_score: cosineSim(queryVec, chunk.embedding),
          }))
          .sort((a, b) => b.vector_score - a.vector_score || a.id - b.id)
          .slice(0, Number(values[values.length - 1]));

        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // 2. Keyword search
      if (sql.includes("websearch_to_tsquery('english', $1)")) {
        const terms = String(values[0] ?? '')
          .toLowerCase()
          .split(/\W+/)
          .filter((t) => t.length > 2);
        const rows = chunks
          .map((c) => ({ chunk: c, doc: docs.find((d) => d.id === c.document_id)! }))
          .filter(({ doc }) => Boolean(doc) && isAllowed(sql, values, doc))
          .filter(({ chunk }) => terms.some((t) => chunk.content.toLowerCase().includes(t)))
          .map(({ chunk, doc }) => ({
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
          }));

        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // 3. Exact clause lookup
      if (sql.includes('c.clause_number = ANY($1::text[])')) {
        const targets = values[0] as string[];
        const rows = chunks
          .map((c) => ({ chunk: c, doc: docs.find((d) => d.id === c.document_id)! }))
          .filter(
            ({ chunk, doc }) =>
              Boolean(doc) &&
              isAllowed(sql, values, doc) &&
              chunk.clause_number !== null &&
              targets.includes(chunk.clause_number),
          )
          .map(({ chunk, doc }) => ({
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
          }));
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // 4. Amendments circular lookup
      if (sql.includes("d.doc_type = 'circular'") && sql.includes('d.amends_document_id = $1')) {
        const targetDocId = Number(values[0]);
        const targetClause = String(values[1]);
        const cutoff = String(values[2]);
        const matching = docs
          .filter(
            (d) =>
              d.doc_type === 'circular' &&
              d.amends_document_id === targetDocId &&
              d.amends_clause === targetClause &&
              d.effective_date <= cutoff &&
              isAllowed(sql, values, d),
          )
          .sort((a, b) => b.effective_date.localeCompare(a.effective_date) || b.id - a.id)
          .slice(0, 1);

        return { rows: matching as unknown as Row[], rowCount: matching.length };
      }

      // 5. Fetch circular chunks
      if (sql.includes('FROM chunks c') && sql.includes('WHERE c.document_id = $1')) {
        const docId = Number(values[0]);
        const doc = docs.find((d) => d.id === docId);
        if (!doc || !isAllowed(sql, values, doc)) {
          return { rows: [], rowCount: 0 };
        }
        const rows = chunks
          .filter((c) => c.document_id === docId)
          .map((c) => ({
            ...c,
            title: doc.title,
            doc_type: doc.doc_type,
            issue_date: doc.issue_date,
            effective_date: doc.effective_date,
            package_code: doc.package_code,
          }));
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      // 6. Citation DB lookup by chunk IDs
      if (sql.includes('WHERE c.id = ANY($1::int[])')) {
        const ids = values[0] as number[];
        const rows = chunks
          .filter((c) => ids.includes(c.id))
          .map((c) => ({ chunk: c, doc: docs.find((d) => d.id === c.document_id)! }))
          .filter(({ doc }) => Boolean(doc) && isAllowed(sql, values, doc))
          .map(({ chunk, doc }) => ({
            chunk_id: chunk.id,
            document_id: doc.id,
            document_title: doc.title,
            page: chunk.page,
            clause_number: chunk.clause_number,
            quote: chunk.source_text ?? chunk.content,
          }));
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return { db };
}

describe('queryGraph (LangGraph RAG workflow)', () => {
  const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };

  const docs: MockDoc[] = [
    {
      id: 1,
      title: 'Concession Agreement',
      doc_type: 'contract',
      issue_date: '2025-01-01',
      effective_date: '2025-01-01',
      package_code: 'all',
      status: 'ready',
      amends_document_id: null,
      amends_clause: null,
    },
    {
      id: 2,
      title: 'Circular 2025-04 (Retention)',
      doc_type: 'circular',
      issue_date: '2025-04-01',
      effective_date: '2025-04-10',
      package_code: 'PKG1',
      status: 'ready',
      amends_document_id: 1,
      amends_clause: '7.1',
    },
    {
      id: 3,
      title: 'Highway Spec',
      doc_type: 'spec',
      issue_date: '2025-01-01',
      effective_date: '2025-01-01',
      package_code: 'PKG1',
      status: 'ready',
      amends_document_id: null,
      amends_clause: null,
    },
  ];

  const baseQuestion = 'What is the retention money percentage rule?';
  const dbmQuestion = 'What is the minimum compaction for DBM?';

  const chunks: MockChunk[] = [
    {
      id: 10,
      document_id: 1,
      page: 14,
      clause_number: '7.1',
      chunk_type: 'text',
      content: '7.1 Retention money shall be 5% of interim bills.',
      source_text: '7.1 Retention money shall be 5% of interim bills.',
      embedding: deterministicHashEmbedding(baseQuestion, 16),
    },
    {
      id: 20,
      document_id: 2,
      page: 1,
      clause_number: '7.1',
      chunk_type: 'text',
      content: 'Circular amending 7.1: Retention money is increased from 5% to 10%.',
      source_text: 'Retention money is increased from 5% to 10%.',
      embedding: deterministicHashEmbedding('unrelated circular vector', 16),
    },
    {
      id: 30,
      document_id: 3,
      page: 22,
      clause_number: '5.4',
      chunk_type: 'text',
      content: '5.4 Dense Bituminous Macadam (DBM) compaction shall achieve at least 98% density.',
      source_text: '5.4 Dense Bituminous Macadam (DBM) compaction shall achieve at least 98% density.',
      embedding: deterministicHashEmbedding(dbmQuestion, 16),
    },
  ];

  it('resolves amending circular, streams tokens, skips rewrite when history is empty, and records usage/latency', async () => {
    const { db } = createGraphMockDb(docs, chunks);
    const streamedTokens: string[] = [];

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        // 1. grade call (rewrite is skipped because history is empty!)
        { canAnswer: true, reason: 'Clause 7.1 and Circular 2025-04 answer retention.' },
        // 2. generate call
        {
          segments: [
            {
              text: 'Retention is amended to 10% (previously 5%) per Circular 2025-04.',
              passage_ids: ['P1', 'P2'],
            },
          ],
          changed_note: 'Retention changed from 5% to 10%.',
        },
      ],
    });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        relevanceThreshold: 0.65,
        onToken: (tok) => streamedTokens.push(tok),
      },
      {
        ctx: pkg1Ctx,
        question: baseQuestion,
        history: [],
        asOnDate: '2025-12-31',
      },
    );

    // Rewrite skipped when history is empty (standalone == question, only 2 LLM calls: grade + generate)
    expect(result.standalone).toBe(baseQuestion);
    expect(fakeLlm.chatHistory).toHaveLength(2);

    // Amendment resolver swapped in Circular 2025-04 (chunk 20) and annotated P1
    expect(result.context.slice(0, 2).map((c) => c.id)).toEqual([10, 20]);
    expect(result.context[0]?.amended_note).toBe(
      'AMENDED by Circular 2025-04 (Retention), effective 2025-04-10',
    );
    expect(result.labeledPassages[0]?.formattedHeader).toContain('AMENDED by Circular 2025-04');

    // Tokens streamed live during generation
    expect(streamedTokens.length).toBeGreaterThan(1);
    expect(result.outcome).toBe('answered');
    expect(result.changedNote).toBe('Retention changed from 5% to 10%.');

    // Citations resolved strictly from DB (note quote for circular is exact source_text!)
    expect(result.citations).toEqual([
      {
        passage_id: 'P1',
        chunk_id: 10,
        document_id: 1,
        document_title: 'Concession Agreement',
        page: 14,
        clause_number: '7.1',
        quote: '7.1 Retention money shall be 5% of interim bills.',
      },
      {
        passage_id: 'P2',
        chunk_id: 20,
        document_id: 2,
        document_title: 'Circular 2025-04 (Retention)',
        page: 1,
        clause_number: '7.1',
        quote: 'Retention money is increased from 5% to 10%.',
      },
    ]);

    expect(result.usage.calls).toBeGreaterThanOrEqual(3); // embed + grade + generate
    expect(result.usage.tokensIn).toBeGreaterThan(0);
    expect(result.usage.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('rejects invented passage_ids in citation validator and drops segments with zero valid ids', async () => {
    const { db } = createGraphMockDb(docs, chunks);

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        { canAnswer: true },
        {
          segments: [
            { text: 'Valid statement citing P1 and hallucinated P99.', passage_ids: ['P1', 'P99'] },
            { text: 'Invented statement citing only P88.', passage_ids: ['P88'] },
          ],
        },
      ],
    });

    const result = await runQueryGraph(
      { db, llm: fakeLlm, relevanceThreshold: 0.65 },
      { ctx: pkg1Ctx, question: baseQuestion },
    );

    expect(result.outcome).toBe('answered');
    expect(result.answerSegments).toEqual([
      { text: 'Valid statement citing P1 and hallucinated P99.', passage_ids: ['P1'] },
    ]);
    expect(result.citations.map((c) => c.passage_id)).toEqual(['P1']);
  });

  it('routes low relevance score to notFound without calling grade/generate LLM and returns 3 closest suggestions', async () => {
    const { db } = createGraphMockDb(docs, chunks);

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [],
    });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        relevanceThreshold: 0.99,
        // Force low similarity scores below 0.99
        hybridSearchFn: async () => [
          {
            id: 10,
            document_id: 1,
            title: 'Concession Agreement',
            doc_type: 'contract',
            issue_date: '2025-01-01',
            effective_date: '2025-01-01',
            package_code: 'all',
            page: 14,
            clause_number: '7.1',
            chunk_type: 'text',
            content: chunks[0]!.content,
            source_text: chunks[0]!.source_text,
            score: 0.25,
            similarity_score: 0.25,
            exact_match: false,
          },
          {
            id: 30,
            document_id: 3,
            title: 'Highway Spec',
            doc_type: 'spec',
            issue_date: '2025-01-01',
            effective_date: '2025-01-01',
            package_code: 'PKG1',
            page: 22,
            clause_number: '5.4',
            chunk_type: 'text',
            content: chunks[2]!.content,
            source_text: chunks[2]!.source_text,
            score: 0.2,
            similarity_score: 0.2,
            exact_match: false,
          },
          {
            id: 20,
            document_id: 2,
            title: 'Circular 2025-04 (Retention)',
            doc_type: 'circular',
            issue_date: '2025-04-01',
            effective_date: '2025-04-10',
            package_code: 'PKG1',
            page: 1,
            clause_number: '7.1',
            chunk_type: 'text',
            content: chunks[1]!.content,
            source_text: chunks[1]!.source_text,
            score: 0.15,
            similarity_score: 0.15,
            exact_match: false,
          },
        ],
      },
      {
        ctx: pkg1Ctx,
        question: 'Unrelated topic',
        history: [],
      },
    );

    expect(result.outcome).toBe('not_found');
    expect(result.answerSegments).toEqual([{ text: NOT_FOUND_ANSWER, passage_ids: [] }]);
    expect(result.citations).toEqual([]);
    expect(result.suggestions).toHaveLength(3);
    expect(result.suggestions.map((s) => s.chunk_id)).toEqual([10, 30, 20]);
    expect(fakeLlm.chatHistory).toHaveLength(0);
  });

  it('calls follow-up rewriter ONLY when conversation history exists and never exposes retrieved text to rewriter', async () => {
    const { db } = createGraphMockDb(docs, chunks);

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        // 1. rewrite call
        { standalone: dbmQuestion },
        // 2. grade call
        { canAnswer: true },
        // 3. generate call
        {
          segments: [
            { text: 'DBM compaction must achieve at least 98% density.', passage_ids: ['P1'] },
          ],
        },
      ],
    });

    const result = await runQueryGraph(
      { db, llm: fakeLlm, relevanceThreshold: 0.65 },
      {
        ctx: pkg1Ctx,
        question: 'and for DBM?',
        history: [
          { role: 'user', content: 'What is the minimum compaction for WMM?' },
          { role: 'assistant', content: 'WMM compaction is 98% MDD.' },
        ],
      },
    );

    expect(result.standalone).toBe(dbmQuestion);
    expect(result.outcome).toBe('answered');
    expect(result.citations[0]?.chunk_id).toBe(30);

    // Verify rewrite prompt (chatHistory[0]) saw conversation history and NOT retrieved chunk text
    const rewritePromptText = fakeLlm.chatHistory[0]!.map((m) => m.content).join('\n');
    expect(rewritePromptText).toContain('What is the minimum compaction for WMM?');
    expect(rewritePromptText).not.toContain('Concession Agreement');
    expect(rewritePromptText).not.toContain('7.1 Retention money');
  });

  it('Variant A fast path: exact clause skips generation, returns verbatim text with citation even if vector score is low', async () => {
    const lowVectorChunks: MockChunk[] = chunks.map((c) =>
      c.id === 30
        ? {
            ...c,
            // Force low/zero cosine similarity against the query embedding
            embedding: Array.from({ length: 16 }, () => 0),
          }
        : c,
    );
    const { db } = createGraphMockDb(docs, lowVectorChunks);
    const streamedTokens: string[] = [];
    const fakeLlm = new FakeLLM({ embeddingDim: 16, replies: [] });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        onToken: (tok) => streamedTokens.push(tok),
      },
      {
        ctx: pkg1Ctx,
        question: 'Return Highway Spec section 5.4 word for word.',
        history: [],
      },
    );

    // Zero LLM chat calls: both grade and generate were skipped!
    expect(fakeLlm.chatHistory).toHaveLength(0);
    expect(result.outcome).toBe('answered');
    expect(result.changedNote).toBeNull();
    expect(result.answerSegments).toEqual([
      {
        text: '5.4 Dense Bituminous Macadam (DBM) compaction shall achieve at least 98% density.',
        passage_ids: ['P1'],
      },
    ]);
    expect(streamedTokens.join('')).toBe(
      '5.4 Dense Bituminous Macadam (DBM) compaction shall achieve at least 98% density.',
    );
    expect(result.citations).toEqual([
      {
        passage_id: 'P1',
        chunk_id: 30,
        document_id: 3,
        document_title: 'Highway Spec',
        page: 22,
        clause_number: '5.4',
        quote: '5.4 Dense Bituminous Macadam (DBM) compaction shall achieve at least 98% density.',
      },
    ]);
  });

  it('Variant A fast path: exact amended clause returns verbatim text plus amendment note and respects asOnDate', async () => {
    const { db } = createGraphMockDb(docs, chunks);
    const fakeLlm = new FakeLLM({ embeddingDim: 16, replies: [] });

    const amendedResult = await runQueryGraph(
      { db, llm: fakeLlm },
      {
        ctx: pkg1Ctx,
        question: 'Quote Concession Agreement cl. 7.1 verbatim.',
        history: [],
        asOnDate: '2025-12-31',
      },
    );

    expect(fakeLlm.chatHistory).toHaveLength(0);
    expect(amendedResult.outcome).toBe('answered');
    expect(amendedResult.changedNote).toBe(
      'AMENDED by Circular 2025-04 (Retention), effective 2025-04-10',
    );
    expect(amendedResult.answerSegments).toHaveLength(2);
    expect(amendedResult.answerSegments[0]?.text).toBe(
      '7.1 Retention money shall be 5% of interim bills.',
    );
    expect(amendedResult.answerSegments[1]?.text).toContain(
      'AMENDED by Circular 2025-04 (Retention), effective 2025-04-10',
    );
    expect(amendedResult.answerSegments[1]?.text).toContain(
      'Retention money is increased from 5% to 10%.',
    );
    expect(amendedResult.citations.map((c) => c.chunk_id)).toEqual([10, 20]);

    // Before circular effective_date -> unamended, verbatim original only, still 0 LLM calls
    const beforeAmend = await runQueryGraph(
      { db, llm: fakeLlm },
      {
        ctx: pkg1Ctx,
        question: 'Quote Concession Agreement cl. 7.1 verbatim.',
        history: [],
        asOnDate: '2025-02-01',
      },
    );
    expect(fakeLlm.chatHistory).toHaveLength(0);
    expect(beforeAmend.changedNote).toBeNull();
    expect(beforeAmend.answerSegments).toEqual([
      {
        text: '7.1 Retention money shall be 5% of interim bills.',
        passage_ids: ['P1'],
      },
    ]);
    expect(beforeAmend.citations.map((c) => c.chunk_id)).toEqual([10]);
  });

  it('Variant B tables: generate node receives matching row as separate passage and returns matchedRows tied to citation', async () => {
    const tableRowData = [
      {
        Layer: 'Embankment',
        'Primary Test': 'Field Dry Density',
        'Test Frequency': '1 per 3000 sqm',
        'Acceptance Criterion': '95% MDD',
      },
      {
        Layer: 'DBM',
        'Primary Test': 'Core Density & Bitumen Content',
        'Test Frequency': '1 per 700 sqm',
        'Acceptance Criterion': '97% Marshall',
      },
    ];

    const tableChunks: MockChunk[] = [
      ...chunks,
      {
        id: 40,
        document_id: 3,
        page: 5,
        clause_number: null,
        chunk_type: 'table',
        content: 'Layer  Primary Test  Test Frequency  Acceptance Criterion\nDBM  Core Density & Bitumen Content  1 per 700 sqm  97% Marshall',
        source_text: 'Table 5.1: Test frequency per layer',
        embedding: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ];
    const { db } = createGraphMockDb(docs, tableChunks);

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        { canAnswer: true, reason: 'Matched DBM row from Table 5.1' },
        {
          segments: [
            {
              text: 'For DBM, the Test Frequency is 1 per 700 sqm and the Acceptance Criterion is 97% Marshall.',
              passage_ids: ['P1'],
            },
          ],
        },
      ],
    });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        hybridSearchFn: async () => [
          {
            id: 40,
            document_id: 3,
            title: 'Highway Spec',
            doc_type: 'spec',
            issue_date: '2025-01-01',
            effective_date: '2025-01-01',
            package_code: 'PKG1',
            page: 5,
            clause_number: null,
            chunk_type: 'table',
            table_row: tableRowData,
            matched_table_rows: [
              {
                chunk_id: 40,
                document_id: 3,
                document_title: 'Highway Spec',
                page: 5,
                clause_number: null,
                headers: ['Layer', 'Primary Test', 'Test Frequency', 'Acceptance Criterion'],
                row: tableRowData[1]!,
                matched_columns: ['Test Frequency', 'Acceptance Criterion'],
                score: 8,
              },
            ],
            content: tableChunks[3]!.content,
            source_text: tableChunks[3]!.source_text,
            score: 0.92,
            similarity_score: 0.92,
            exact_match: false,
          },
        ],
      },
      {
        ctx: pkg1Ctx,
        question: 'From Table 5.1, what is the Test Frequency and Acceptance Criterion for DBM?',
      },
    );

    expect(result.outcome).toBe('answered');
    // Generate node received the matching row as its own separate passage [P1] before full table [P2]
    expect(result.labeledPassages[0]?.passageId).toBe('P1');
    expect(result.labeledPassages[0]?.formattedHeader).toContain('ChunkType: table_row');
    expect(result.labeledPassages[0]?.passageContent).toContain('- Layer: DBM');
    expect(result.labeledPassages[0]?.passageContent).toContain('- Test Frequency: 1 per 700 sqm');
    expect(result.labeledPassages[1]?.passageId).toBe('P2');

    // Inspect generate prompt text sent to FakeLLM (chatHistory[1])
    const generatePromptText = fakeLlm.chatHistory[1]!.map((m) => m.content).join('\n');
    expect(generatePromptText).toContain('[P1] Title: Highway Spec');
    expect(generatePromptText).toContain('Matched Table Row:');

    // Returned matchedRows matches the DB-verified cited chunk 40
    expect(result.citations[0]?.chunk_id).toBe(40);
    expect(result.matchedRows).toHaveLength(1);
    expect(result.matchedRows[0]?.row).toEqual(tableRowData[1]);
    expect(result.matchedRows[0]?.matched_columns).toEqual([
      'Test Frequency',
      'Acceptance Criterion',
    ]);
  });

  it('Variant C (as on date): excludes documents and circulars effective after activeDate and shows activeDate on every answer', async () => {
    const { db } = createGraphMockDb(docs, chunks);
    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        // Request 1 (asOnDate = 2025-03-01, BEFORE Circular 2025-04 effective 2025-04-10)
        { canAnswer: true, reason: 'Base Contract answers retention rule on 2025-03-01.' },
        {
          segments: [{ text: 'Retention money is 5% as of March 1, 2025.', passage_ids: ['P1'] }],
        },
        // Request 2 (asOnDate = 2025-05-01, AFTER Circular 2025-04 effective 2025-04-10)
        { canAnswer: true, reason: 'Circular 2025-04 applies on 2025-05-01.' },
        {
          segments: [
            { text: 'Retention money is amended to 10% as of May 1, 2025.', passage_ids: ['P1', 'P2'] },
          ],
          changed_note: 'Increased from 5% to 10%.',
        },
      ],
    });

    // 1. On 2025-03-01, Circular 2025-04 (effective 2025-04-10) MUST NOT apply
    const beforeCircular = await runQueryGraph(
      { db, llm: fakeLlm },
      {
        ctx: pkg1Ctx,
        question: baseQuestion,
        asOnDate: '2025-03-01',
      },
    );
    expect(beforeCircular.activeDate).toBe('2025-03-01');
    expect(beforeCircular.changedNote).toBeNull();
    expect(beforeCircular.citations.map((c) => c.document_id)).toEqual([1]);

    // 2. On 2025-05-01, Circular 2025-04 IS in force and applies
    const afterCircular = await runQueryGraph(
      { db, llm: fakeLlm },
      {
        ctx: pkg1Ctx,
        question: baseQuestion,
        asOnDate: '2025-05-01',
      },
    );
    expect(afterCircular.activeDate).toBe('2025-05-01');
    expect(afterCircular.changedNote).toBe('Increased from 5% to 10%.');
    expect(afterCircular.citations.map((c) => c.document_id)).toEqual([1, 2]);

    // 3. Even a not_found answer carries activeDate (defaults to today when asOnDate omitted)
    const notFoundRes = await runQueryGraph(
      {
        db,
        llm: new FakeLLM({ embeddingDim: 16 }),
        hybridSearchFn: async () => [],
      },
      {
        ctx: pkg1Ctx,
        question: 'No documents match this?',
      },
    );
    expect(notFoundRes.outcome).toBe('not_found');
    expect(notFoundRes.activeDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('Variant D (conflicts): detectConflict compares same-rank docs and returns both with dates and disagreement notice', async () => {
    const conflictDocs: MockDoc[] = [
      ...docs,
      {
        id: 7,
        title: 'Highway Stormwater Drainage Design Manual',
        doc_type: 'spec',
        issue_date: '2025-02-01',
        effective_date: '2025-02-05',
        package_code: 'all',
        status: 'ready',
        amends_document_id: null,
        amends_clause: null,
      },
    ];
    const conflictQuestion = 'What backfill cover applies to longitudinal median pipe drains?';
    const conflictChunks: MockChunk[] = [
      ...chunks,
      {
        id: 70,
        document_id: 3, // Highway Spec (doc_type: 'spec', effective 2025-01-01)
        page: 2,
        clause_number: null,
        chunk_type: 'text',
        content: 'Minimum compacted filter sand backfill cover above median pipe drains shall be 300 mm.',
        source_text: 'Minimum compacted filter sand backfill cover above median pipe drains shall be 300 mm.',
        embedding: deterministicHashEmbedding(conflictQuestion, 16),
      },
      {
        id: 71,
        document_id: 7, // Drainage Manual (doc_type: 'spec', effective 2025-02-05)
        page: 2,
        clause_number: null,
        chunk_type: 'text',
        content: 'Minimum compacted coarse-aggregate backfill cover shall be 450 mm (sand backfill prohibited).',
        source_text: 'Minimum compacted coarse-aggregate backfill cover shall be 450 mm (sand backfill prohibited).',
        embedding: deterministicHashEmbedding(conflictQuestion, 16),
      },
    ];
    const { db } = createGraphMockDb(conflictDocs, conflictChunks);
    const streamedTokens: string[] = [];

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        // 1. detect_conflict LLM comparison call (skips grade and generate!)
        {
          disagree: true,
          reason: 'One spec mandates 300 mm sand backfill while the other requires 450 mm coarse aggregate and forbids sand.',
        },
      ],
    });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        onToken: (tok) => streamedTokens.push(tok),
      },
      {
        ctx: pkg1Ctx,
        question: conflictQuestion,
        asOnDate: '2025-06-01',
      },
    );

    // Only 1 LLM chat call (conflict detection), skipped grade & generate
    expect(fakeLlm.chatHistory).toHaveLength(1);
    expect(result.outcome).toBe('answered');
    expect(result.activeDate).toBe('2025-06-01');
    expect(result.conflict?.detected).toBe(true);
    expect(result.conflict?.message).toBe(CONFLICT_DISAGREE_MESSAGE);

    const fullAnswer = result.answerSegments.map((s) => s.text).join('\n\n');
    expect(fullAnswer).toContain(CONFLICT_DISAGREE_MESSAGE);
    expect(fullAnswer).toContain('2025-01-01');
    expect(fullAnswer).toContain('2025-02-05');
    expect(streamedTokens.join('')).toContain(CONFLICT_DISAGREE_MESSAGE);

    // Both conflicting documents are cited with DB-verified quotes
    expect(result.citations.map((c) => c.document_id).sort((a, b) => a - b)).toEqual([3, 7]);
  });
});
