/**
 * Retrieval module boundary — executes pgvector similarity queries filtered strictly via accessWhereClause(ctx).
 */
export { accessWhereClause, type AccessWhereClause } from './access.js';
export {
  DEFAULT_TOP_K,
  extractClausePatterns,
  HYBRID_CANDIDATE_LIMIT,
  hybridSearch,
  reciprocalRankFusion,
  RRF_K,
  type HybridSearchOptions,
  type HybridSearchResult,
  type HybridSearchRow,
  type SearchMode,
} from './retrieval.js';
export {
  retrieveChunks,
  type RetrieveChunksParams,
  type RetrievedChunk,
} from './retrieve.js';
export {
  matchTableRows,
  normalizeTableRows,
  type MatchedTableRow,
  type TableChunkCandidate,
  type TableRowRecord,
} from './tableMatch.js';
