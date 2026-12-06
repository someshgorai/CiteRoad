import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { calculateCostUsd, MODEL_PRICE_TABLE, type ModelPriceEntry } from '../config.js';
import {
  type ChatMessage,
  type ChatOptions,
  type EmbedTextsOptions,
  type LLMProvider,
  type TokenUsage,
  type UsageSummary,
} from './types.js';
import {
  estimateTokens,
  executeBatchedEmbeddings,
  executeStructuredWithRepair,
  UsageTracker,
  withRetryOn429,
} from './utils.js';

export type FakeScriptedReply =
  | string
  | Record<string, unknown>
  | Error
  | ((messages: ChatMessage[]) => string | Record<string, unknown>);

export interface FakeLLMOptions {
  embeddingDim?: number;
  chatModelName?: string;
  embedModelName?: string;
  replies?: FakeScriptedReply[];
  priceTable?: Readonly<Record<string, ModelPriceEntry>>;
  failEmbedAttemptsWith429?: number;
}

/**
 * Generates a deterministic L2-normalized embedding vector of length `dimensions`
 * from SHA-256 hashes of `text`.
 */
export function deterministicHashEmbedding(text: string, dimensions = 768): number[] {
  if (!Number.isInteger(dimensions) || dimensions < 1) {
    throw new RangeError(`dimensions must be a positive integer; received ${String(dimensions)}`);
  }

  const raw = new Array<number>(dimensions);
  let idx = 0;
  let blockCounter = 0;

  while (idx < dimensions) {
    const digest = createHash('sha256').update(`${text}:${blockCounter}`).digest();
    for (let offset = 0; offset + 4 <= digest.length && idx < dimensions; offset += 4) {
      const uint32 = digest.readUInt32BE(offset);
      // Map uint32 [0, 2^32 - 1] to [-1, 1]
      raw[idx] = (uint32 / 0xffffffff) * 2 - 1;
      idx += 1;
    }
    blockCounter += 1;
  }

  const norm = Math.sqrt(raw.reduce((sum, val) => sum + val * val, 0));
  if (norm === 0) {
    return raw.map((_, i) => (i === 0 ? 1 : 0));
  }

  return raw.map((val) => val / norm);
}

/**
 * Deterministic test double implementing LLMProvider with hash embeddings and scripted replies.
 */
export class FakeLLM implements LLMProvider {
  readonly providerName = 'fake' as const;
  readonly chatModelName: string;
  readonly embedModelName: string;
  readonly chatHistory: ChatMessage[][] = [];
  readonly embedBatches: string[][] = [];

  private readonly embeddingDim: number;
  private readonly priceTable: Readonly<Record<string, ModelPriceEntry>>;
  private readonly replyQueue: FakeScriptedReply[];
  private readonly tracker = new UsageTracker();
  private remainingEmbed429Failures: number;

  constructor(options: FakeLLMOptions = {}) {
    this.embeddingDim = options.embeddingDim ?? 768;
    this.chatModelName = options.chatModelName ?? 'gemini-2.5-flash';
    this.embedModelName = options.embedModelName ?? 'text-embedding-004';
    this.priceTable = options.priceTable ?? MODEL_PRICE_TABLE;
    this.replyQueue = [...(options.replies ?? [])];
    this.remainingEmbed429Failures = options.failEmbedAttemptsWith429 ?? 0;
  }

  isConfigured(): boolean {
    return true;
  }

  enqueueReply(reply: FakeScriptedReply): void {
    this.replyQueue.push(reply);
  }

  private resolveNextReply(messages: ChatMessage[]): string {
    const entry = this.replyQueue.shift();
    if (entry === undefined) {
      return 'FakeLLM default reply';
    }
    if (entry instanceof Error) {
      throw entry;
    }
    const resolved = typeof entry === 'function' ? entry(messages) : entry;
    return typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
  }

  async embedTexts(texts: string[], options: EmbedTextsOptions = {}): Promise<number[][]> {
    return executeBatchedEmbeddings(
      texts,
      async (batch) => {
        this.embedBatches.push([...batch]);
        if (this.remainingEmbed429Failures > 0) {
          this.remainingEmbed429Failures -= 1;
          const err = new Error('429 Too Many Requests (FakeLLM)');
          (err as Error & { status: number }).status = 429;
          throw err;
        }
        return {
          vectors: batch.map((text) => deterministicHashEmbedding(text, this.embeddingDim)),
        };
      },
      {
        embedModelName: this.embedModelName,
        priceTable: this.priceTable,
        tracker: this.tracker,
      },
      options,
    );
  }

  async *chatStream(
    messages: ChatMessage[],
    options: ChatOptions = {},
  ): AsyncGenerator<string, TokenUsage, void> {
    const snapshot = messages.map((m) => ({ ...m }));
    this.chatHistory.push(snapshot);

    const replyText = await withRetryOn429(
      async () => this.resolveNextReply(snapshot),
      {
        maxRetries: options.maxRetries,
        initialDelayMs: options.initialDelayMs,
        sleep: options.sleep,
      },
    );

    const tokens = replyText.match(/\S+\s*|\s+/g) ?? [];
    for (const token of tokens) {
      if (options.signal?.aborted) {
        break;
      }
      yield token;
    }

    const tokensIn = estimateTokens(snapshot.map((m) => m.content).join(' '));
    const tokensOut = estimateTokens(replyText);
    const usage: TokenUsage = {
      tokensIn,
      tokensOut,
      costUsd: calculateCostUsd(this.chatModelName, tokensIn, tokensOut, this.priceTable),
      model: this.chatModelName,
    };
    this.tracker.record(usage);
    options.onUsage?.(usage);

    return usage;
  }

  async chatJson<T>(
    messages: ChatMessage[],
    schema: z.ZodType<T>,
    options: ChatOptions = {},
  ): Promise<T> {
    return executeStructuredWithRepair({
      messages,
      schema,
      chatModelName: this.chatModelName,
      priceTable: this.priceTable,
      tracker: this.tracker,
      options,
      attemptInvoke: async (attemptMessages) => {
        const snapshot = attemptMessages.map((m) => ({ ...m }));
        this.chatHistory.push(snapshot);
        const rawText = this.resolveNextReply(snapshot);
        const tokensIn = estimateTokens(snapshot.map((m) => m.content).join(' '));
        const tokensOut = estimateTokens(rawText);

        return {
          candidate: undefined,
          rawText,
          tokensIn,
          tokensOut,
        };
      },
    });
  }

  getUsageSummary(): UsageSummary {
    return this.tracker.getSummary();
  }

  resetUsageSummary(): void {
    this.tracker.reset();
  }
}
