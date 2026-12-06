/**
 * Conflict detection module boundary — compares same-rank documents (same doc_type, neither amending the other).
 */
export {
  CONFLICT_DISAGREE_MESSAGE,
  detectConflict,
  type ConflictDetectionResult,
  type ConflictDocumentInfo,
  type DetectConflictParams,
} from './detectConflict.js';
