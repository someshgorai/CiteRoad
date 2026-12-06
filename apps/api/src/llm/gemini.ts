import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import type { AIMessageChunk, BaseMessage } from '@langchain/core/messages';
import type { Runnable } from '@langchain/core/runnables';
import { ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings } from '@langchain/google-genai';
import type { z } from 'zod';
import { calculateCostUsd, MODEL_PRICE_TABLE, type ModelPriceEntry } from '../config.js';
import {
  type ChatMessage,
  type ChatOptions,
  type EmbedTextsOptions,
  LlmKeyNotConfiguredError,
  type LLMProvider,
  type TokenUsage,
  type UsageSummary,
} from './types.js';
import {
  estimateTokens,
  executeBatchedEmbeddings,
  executeStructuredWithRepair,
  extractMessageText,
  extractUsageFromMetadata,
  toLangChainMessages,
  UsageTracker,
  withRetryOn429,
} from './utils.js';

export interface StructuredRunOutput {
  raw: BaseMessage;
  parsed: Record<string, unknown> | null;
}

export interface ChatModelAdapter {
  stream(
    messages: BaseMessage[],
    options?: { signal?: AbortSignal; streamUsage?: boolean },
  ): Promise<AsyncIterable<AIMessageChunk>>;
  withStructuredOutput(
    schema: Record<string, unknown>,
    config: { includeRaw: true },
  ): Runnable<BaseLanguageModelInput, StructuredRunOutput>;
}

export interface EmbeddingsAdapter {
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export interface GeminiProviderOptions {
  apiKey: string;
  chatModelName: string;
  embedModelName: string;
  embeddingDim: number;
  priceTable?: Readonly<Record<string, ModelPriceEntry>>;
  createChatModel?: (opts: { apiKey: string; model: string }) => ChatModelAdapter;
  createEmbeddingsModel?: (opts: {
    apiKey: string;
    model: string;
    outputDimensionality: number;
  }) => EmbeddingsAdapter;
}

/**
 * Gemini LLM and embedding provider backed by @langchain/google-genai.
 */
export class GeminiLLMProvider implements LLMProvider {
  readonly providerName = 'gemini' as const;
  readonly chatModelName: string;
  readonly embedModelName: string;

  private readonly apiKey: string;
  private readonly embeddingDim: number;
  private readonly priceTable: Readonly<Record<string, ModelPriceEntry>>;
  private readonly createChatModel: (opts: { apiKey: string; model: string }) => ChatModelAdapter;
  private readonly createEmbeddingsModel: (opts: {
    apiKey: string;
    model: string;
    outputDimensionality: number;
  }) => EmbeddingsAdapter;
  private readonly tracker = new UsageTracker();

  private chatModelInstance?: ChatModelAdapter;
  private embeddingsModelInstance?: EmbeddingsAdapter;

  constructor(options: GeminiProviderOptions) {
    this.apiKey = options.apiKey;
    this.chatModelName = options.chatModelName;
    this.embedModelName = options.embedModelName;
    this.embeddingDim = options.embeddingDim;
    this.priceTable = options.priceTable ?? MODEL_PRICE_TABLE;

    this.createChatModel =
      options.createChatModel ??
      ((opts) =>
        new ChatGoogleGenerativeAI({
          apiKey: opts.apiKey,
          model: opts.model,
          streamUsage: true,
          maxRetries: 0,
        }) as unknown as ChatModelAdapter);

    this.createEmbeddingsModel =
      options.createEmbeddingsModel ??
      ((opts) =>
        new GoogleGenerativeAIEmbeddings({
          apiKey: opts.apiKey,
          model: opts.model,
          outputDimensionality: opts.outputDimensionality,
        }));
  }

  isConfigured(): boolean {
    return this.apiKey.trim().length > 0;
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new LlmKeyNotConfiguredError();
    }
  }

  private getChatModel(): ChatModelAdapter {
    this.assertConfigured();
    if (!this.chatModelInstance) {
      this.chatModelInstance = this.createChatModel({
        apiKey: this.apiKey,
        model: this.chatModelName,
      });
    }
    return this.chatModelInstance;
  }

  private getEmbeddingsModel(): EmbeddingsAdapter {
    this.assertConfigured();
    if (!this.embeddingsModelInstance) {
      this.embeddingsModelInstance = this.createEmbeddingsModel({
        apiKey: this.apiKey,
        model: this.embedModelName,
        outputDimensionality: this.embeddingDim,
      });
    }
    return this.embeddingsModelInstance;
  }

  async embedTexts(texts: string[], options: EmbedTextsOptions = {}): Promise<number[][]> {
    this.assertConfigured();
    const embeddings = this.getEmbeddingsModel();

    return executeBatchedEmbeddings(
      texts,
      async (batch) => {
        const vectors = await embeddings.embedDocuments(batch);
        // GoogleGenerativeAIEmbeddings.embedDocuments uses Promise.allSettled internally and
        // yields [] on per-batch failures (including 429). Probe embedQuery to surface the error.
        if (vectors.length !== batch.length || vectors.some((v) => v.length === 0)) {
          const emptyIdx = vectors.findIndex((v) => !v || v.length === 0);
          const probeText = batch[emptyIdx >= 0 ? emptyIdx : 0];
          if (probeText !== undefined) {
            await embeddings.embedQuery(probeText);
          }
          // If probe succeeds, empty vectors in embedDocuments were caused by transient rate limiting.
          const transientErr = new Error(
            '429 Gemini batch embedding returned empty vectors',
          ) as Error & { status?: number };
          transientErr.status = 429;
          throw transientErr;
        }
        return { vectors };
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
    this.assertConfigured();
    const chatModel = this.getChatModel();
    const lcMessages = toLangChainMessages(messages);

    const stream = await withRetryOn429(
      () =>
        chatModel.stream(lcMessages, {
          signal: options.signal,
          streamUsage: true,
        }),
      {
        maxRetries: options.maxRetries,
        initialDelayMs: options.initialDelayMs,
        sleep: options.sleep,
      },
    );

    let tokensIn = 0;
    let tokensOut = 0;
    let outputText = '';

    for await (const chunk of stream) {
      const tokenText = extractMessageText(chunk.content);
      if (tokenText.length > 0) {
        outputText += tokenText;
        yield tokenText;
      }

      const chunkUsage = extractUsageFromMetadata(chunk.usage_metadata);
      tokensIn += chunkUsage.tokensIn;
      tokensOut += chunkUsage.tokensOut;
    }

    if (tokensIn === 0 && tokensOut === 0) {
      tokensIn = estimateTokens(messages.map((m) => m.content).join(' '));
      tokensOut = estimateTokens(outputText);
    }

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
    this.assertConfigured();
    const chatModel = this.getChatModel();

    return executeStructuredWithRepair({
      messages,
      schema,
      chatModelName: this.chatModelName,
      priceTable: this.priceTable,
      tracker: this.tracker,
      options,
      attemptInvoke: async (attemptMessages, jsonSchema) => {
        const runnable = chatModel.withStructuredOutput(jsonSchema, { includeRaw: true });
        const result = await runnable.invoke(toLangChainMessages(attemptMessages), {
          signal: options.signal,
        });

        const rawText = extractMessageText(result.raw.content);
        const rawUsage = extractUsageFromMetadata(
          (result.raw as { usage_metadata?: unknown }).usage_metadata,
        );
        const tokensIn =
          rawUsage.tokensIn > 0
            ? rawUsage.tokensIn
            : estimateTokens(attemptMessages.map((m) => m.content).join(' '));
        const tokensOut = rawUsage.tokensOut > 0 ? rawUsage.tokensOut : estimateTokens(rawText);

        return {
          candidate: result.parsed === null ? undefined : result.parsed,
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
