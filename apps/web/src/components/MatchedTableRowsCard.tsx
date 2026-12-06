import type { MatchedTableRow } from '../api/client';

export interface GroupedMatchedTable {
  key: string;
  chunkId: number;
  documentTitle: string;
  page: number;
  clauseNumber: string | null;
  headers: string[];
  matchedColumns: string[];
  rows: Array<Record<string, string>>;
}

/**
 * Groups matched table rows sharing the same table chunk and header schema into compact tables.
 */
export function groupMatchedTableRows(rows: readonly MatchedTableRow[]): GroupedMatchedTable[] {
  const groups = new Map<string, GroupedMatchedTable>();

  for (const entry of rows) {
    const headersKey = entry.headers.join('|');
    const key = `${entry.chunk_id}:${headersKey}`;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(entry.row);
      for (const col of entry.matched_columns) {
        if (!existing.matchedColumns.includes(col)) {
          existing.matchedColumns.push(col);
        }
      }
      continue;
    }

    groups.set(key, {
      key,
      chunkId: entry.chunk_id,
      documentTitle: entry.document_title,
      page: entry.page,
      clauseNumber: entry.clause_number,
      headers: [...entry.headers],
      matchedColumns: [...entry.matched_columns],
      rows: [entry.row],
    });
  }

  return Array.from(groups.values());
}

interface MatchedTableRowsCardProps {
  rows: readonly MatchedTableRow[];
}

/**
 * Renders the matched table row(s) as a small table directly above the assistant answer.
 */
export function MatchedTableRowsCard({ rows }: MatchedTableRowsCardProps) {
  const grouped = groupMatchedTableRows(rows);
  if (grouped.length === 0) {
    return null;
  }

  return (
    <div className="mb-3 space-y-2" aria-label="Matched table data">
      {grouped.map((table) => {
        const matchedSet = new Set(table.matchedColumns);
        return (
          <div
            key={table.key}
            className="overflow-x-auto rounded-lg border border-blue-500/30 bg-[#0F172A]/95"
          >
            <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/80 px-3 py-1.5 text-[11px] font-medium text-slate-300">
              <span>
                Table Row — {table.documentTitle}, p.{table.page}
              </span>
              {table.clauseNumber && (
                <span className="text-[#FBBF24]">Clause {table.clauseNumber}</span>
              )}
            </div>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/50">
                  {table.headers.map((header) => {
                    const isMatched = matchedSet.has(header);
                    return (
                      <th
                        key={header}
                        scope="col"
                        className={`px-3 py-1.5 font-semibold ${
                          isMatched ? 'text-[#FBBF24]' : 'text-slate-300'
                        }`}
                      >
                        {header}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((rowObj, idx) => (
                  <tr
                    key={`${table.key}-row-${idx}`}
                    className="border-b border-slate-800/60 last:border-b-0"
                  >
                    {table.headers.map((header) => {
                      const isMatched = matchedSet.has(header);
                      return (
                        <td
                          key={header}
                          className={`px-3 py-1.5 ${
                            isMatched
                              ? 'bg-amber-400/10 font-medium text-amber-100'
                              : 'text-slate-200'
                          }`}
                        >
                          {rowObj[header] ?? ''}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}
