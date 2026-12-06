import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import type { HybridSearchResult } from '../../retrieval/index.js';
import { resolveAmendments } from '../index.js';

interface DocRecord {
  id: number;
  title: string;
  doc_type: string;
  issue_date: string;
  effective_date: string;
  package_code: string;
  status: string;
  amends_document_id: number | null;
  amends_clause: string | null;
}

interface ChunkRecord {
  id: number;
  document_id: number;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string;
}

function createAmendmentsMockDb(
  docs: readonly DocRecord[],
  chunks: readonly ChunkRecord[],
): { db: DbQueryable; queries: string[] } {
  const queries: string[] = [];

  const isDocAllowed = (sql: string, params: unknown[], doc: DocRecord): boolean => {
    expect(sql).toContain("d.status = 'ready'");
    if (doc.status !== 'ready') {
      return false;
    }
    const pkgMatch = /ANY\(\$(\d+)::text\[\]\)/.exec(sql);
    if (pkgMatch) {
      const pkgs = params[Number(pkgMatch[1]) - 1] as string[];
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
      queries.push(sql);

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
              isDocAllowed(sql, values, d),
          )
          .sort((a, b) => b.effective_date.localeCompare(a.effective_date) || b.id - a.id)
          .slice(0, 1);

        return { rows: matching as unknown as Row[], rowCount: matching.length };
      }

      if (sql.includes('FROM chunks c') && sql.includes('WHERE c.document_id = $1')) {
        const docId = Number(values[0]);
        const clauseFilter =
          sql.includes('c.clause_number = $2') && values[1] !== null ? String(values[1]) : null;
        const doc = docs.find((d) => d.id === docId);
        if (!doc || !isDocAllowed(sql, values, doc)) {
          return { rows: [], rowCount: 0 };
        }
        const rows = chunks
          .filter(
            (c) => c.document_id === docId && (clauseFilter === null || c.clause_number === clauseFilter),
          )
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

      if (sql.includes('FROM documents d') && sql.includes('WHERE d.id = $1')) {
        const docId = Number(values[0]);
        const doc = docs.find((d) => d.id === docId);
        if (!doc || !isDocAllowed(sql, values, doc)) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [doc as unknown as Row], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return { db, queries };
}

describe('resolveAmendments', () => {
  const docs: DocRecord[] = [
    {
      id: 1,
      title: 'Base Contract',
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
      title: 'Circular No. 1 (Earlier)',
      doc_type: 'circular',
      issue_date: '2025-02-01',
      effective_date: '2025-02-15',
      package_code: 'PKG1',
      status: 'ready',
      amends_document_id: 1,
      amends_clause: '7.1',
    },
    {
      id: 3,
      title: 'Circular No. 2 (Latest PKG1)',
      doc_type: 'circular',
      issue_date: '2025-04-01',
      effective_date: '2025-04-15',
      package_code: 'PKG1',
      status: 'ready',
      amends_document_id: 1,
      amends_clause: '7.1',
    },
    {
      id: 4,
      title: 'Circular No. 3 (PKG2 Restricted)',
      doc_type: 'circular',
      issue_date: '2025-05-01',
      effective_date: '2025-05-15',
      package_code: 'PKG2',
      status: 'ready',
      amends_document_id: 1,
      amends_clause: '7.1',
    },
  ];

  const chunks: ChunkRecord[] = [
    {
      id: 10,
      document_id: 1,
      page: 14,
      clause_number: '7.1',
      chunk_type: 'text',
      content: '7.1 Retention money shall be 5%.',
      source_text: '7.1 Retention money shall be 5%.',
    },
    {
      id: 20,
      document_id: 2,
      page: 1,
      clause_number: '7.1',
      chunk_type: 'text',
      content: 'Circular amending 7.1: Retention is 7%.',
      source_text: 'Retention is 7%.',
    },
    {
      id: 30,
      document_id: 3,
      page: 1,
      clause_number: '7.1',
      chunk_type: 'text',
      content: 'Circular amending 7.1: Retention is 10%.',
      source_text: 'Retention is 10%.',
    },
    {
      id: 40,
      document_id: 4,
      page: 1,
      clause_number: '7.1',
      chunk_type: 'text',
      content: 'Circular amending 7.1: PKG2 Retention is 12%.',
      source_text: 'PKG2 Retention is 12%.',
    },
  ];

  it('picks the latest permitted circular by effective_date, marks original AMENDED, and hides unauthorized circulars', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db } = createAmendmentsMockDb(docs, chunks);

    const retrieved: HybridSearchResult[] = [
      {
        id: 10,
        document_id: 1,
        title: 'Base Contract',
        doc_type: 'contract',
        issue_date: '2025-01-01',
        effective_date: '2025-01-01',
        package_code: 'all',
        page: 14,
        clause_number: '7.1',
        chunk_type: 'text',
        content: '7.1 Retention money shall be 5%.',
        source_text: '7.1 Retention money shall be 5%.',
        score: 0.9,
        exact_match: true,
      },
    ];

    const result = await resolveAmendments({
      db,
      ctx: pkg1Ctx,
      retrieved,
      asOnDate: '2025-12-31',
    });

    // Latest accessible for PKG1 is Circular No. 2 (doc 3), NOT Circular No. 3 (PKG2) and NOT earlier Circular No. 1
    expect(result.context).toHaveLength(2);
    expect(result.context[0]?.amended_note).toBe(
      'AMENDED by Circular No. 2 (Latest PKG1), effective 2025-04-15',
    );
    expect(result.context[1]?.id).toBe(30);
    expect(result.context[1]?.source_role).toBe('amendment');
    expect(result.context.some((c) => c.id === 40)).toBe(false);
    expect(result.changedNote).toContain('Circular No. 2 (Latest PKG1)');
  });

  it('pulls in original clause chunks when a circular chunk is retrieved directly', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db } = createAmendmentsMockDb(docs, chunks);

    const retrieved: HybridSearchResult[] = [
      {
        id: 30,
        document_id: 3,
        title: 'Circular No. 2 (Latest PKG1)',
        doc_type: 'circular',
        issue_date: '2025-04-01',
        effective_date: '2025-04-15',
        package_code: 'PKG1',
        page: 1,
        clause_number: '7.1',
        chunk_type: 'text',
        content: 'Circular amending 7.1: Retention is 10%.',
        source_text: 'Retention is 10%.',
        score: 0.85,
        exact_match: false,
      },
    ];

    const result = await resolveAmendments({ db, ctx: pkg1Ctx, retrieved });
    expect(result.context.map((c) => c.id)).toEqual([30, 10]);
    expect(result.context[1]?.source_role).toBe('amended_original');
    expect(result.context[1]?.amended_note).toBe(
      'AMENDED by Circular No. 2 (Latest PKG1), effective 2025-04-15',
    );
  });

  it('respects asOnDate cutoff against circular effective_date (picks earlier circular before later effective_date, or none before first effective_date)', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const { db } = createAmendmentsMockDb(docs, chunks);

    const retrieved: HybridSearchResult[] = [
      {
        id: 10,
        document_id: 1,
        title: 'Base Contract',
        doc_type: 'contract',
        issue_date: '2025-01-01',
        effective_date: '2025-01-01',
        package_code: 'all',
        page: 14,
        clause_number: '7.1',
        chunk_type: 'text',
        content: '7.1 Retention money shall be 5%.',
        source_text: '7.1 Retention money shall be 5%.',
        score: 0.9,
        exact_match: true,
      },
    ];

    // On 2025-03-01, Circular No. 1 (effective 2025-02-15) is active, Circular No. 2 (effective 2025-04-15) is NOT active
    const midDate = await resolveAmendments({ db, ctx: pkg1Ctx, retrieved, asOnDate: '2025-03-01' });
    expect(midDate.context).toHaveLength(2);
    expect(midDate.context[0]?.amended_note).toBe(
      'AMENDED by Circular No. 1 (Earlier), effective 2025-02-15',
    );
    expect(midDate.context[1]?.id).toBe(20);
    expect(midDate.changedNote).toContain('Circular No. 1 (Earlier)');

    // On 2025-02-01, no circular is yet effective
    const preAmendment = await resolveAmendments({ db, ctx: pkg1Ctx, retrieved, asOnDate: '2025-02-01' });
    expect(preAmendment.context).toHaveLength(1);
    expect(preAmendment.context[0]?.amended_note).toBeUndefined();
    expect(preAmendment.changedNote).toBeNull();
  });
});
