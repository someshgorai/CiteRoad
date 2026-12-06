import type { EmbedTextsOptions, LLMProvider } from '../../llm/types.js';

/**
 * Formats a numeric embedding vector into pgvector text literal syntax `[v1,v2,...]`.
 */
export function toPgVector(vector: readonly number[]): string {
  if (vector.length === 0) {
    throw new Error('Cannot format an empty embedding vector');
  }
  return `[${vector.join(',')}]`;
}

/**
 * Embeds a list of chunk texts in batches via the configured LLMProvider.
 */
export async function embedChunkTexts(
  llm: LLMProvider,
  texts: string[],
  options?: EmbedTextsOptions,
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }
  return llm.embedTexts(texts, options);
}
