/**
 * Chunker module boundary — splits extracted document pages into citation-trackable chunks.
 */
export {
  chunkDocument,
  countChunkTokens,
  DEFAULT_OVERLAP_TOKENS,
  DEFAULT_TARGET_MAX_TOKENS,
  DEFAULT_TARGET_MIN_TOKENS,
  type ChunkDocumentInput,
  type ChunkerPageInput,
  type DocumentChunk,
  type DocumentType,
} from './chunker.js';
