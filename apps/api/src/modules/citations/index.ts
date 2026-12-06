/**
 * Citations module boundary — resolves page-level citations strictly from retrieved chunk IDs in PostgreSQL.
 */
export {
  validateAndResolveCitations,
  type ResolvedCitation,
  type ValidateCitationsParams,
  type ValidateCitationsResult,
} from './citations.js';
