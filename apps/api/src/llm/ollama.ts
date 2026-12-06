import { ChatOllama, OllamaEmbeddings } from '@langchain/ollama';
import type { z } from 'zod';
import { calculateCostUsd, MODEL_PRICE_TABLE, type ModelPriceEntry } from '../config.js';
import type { ChatModelAdapter, EmbeddingsAdapter } from './gemini.js';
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
  extractMessageText,
  extractUsageFromMetadata,
  toLangChainMessages,
  UsageTracker,
  withRetryOn429,
} from './utils.js';

export interface OllamaProviderOptions {
  baseUrl: string;
  chatModelName: string;
  embedModelName: string;
  embeddingDim: number;
  priceTable?: Readonly<Record<string, ModelPriceEntry>>;
  createChatModel?: (opts: { baseUrl: string; model: string }) => ChatModelAdapter;
  createEmbeddingsModel?: (opts: {
    baseUrl: string;
    model: string;
    dimensions: number;
  }) => EmbeddingsAdapter;
}

/**
 * Local Ollama LLM and embedding provider backed by @langchain/ollama.
 */
export class OllamaLLMProvider implements LLMProvider {
  readonly providerName = 'ollama' as const;
  readonly chatModelName: string;
  readonly embedModelName: string;

  private readonly baseUrl: string;
  private readonly embeddingDim: number;
  private readonly priceTable: Readonly<Record<string, ModelPriceEntry>>;
  private readonly createChatModel: (opts: { baseUrl: string; model: string }) => ChatModelAdapter;
  private readonly createEmbeddingsModel: (opts: {
    baseUrl: string;
    model: string;
    dimensions: number;
  }) => EmbeddingsAdapter;
  private readonly tracker = new UsageTracker();

  private chatModelInstance?: ChatModelAdapter;
  private embeddingsModelInstance?: EmbeddingsAdapter;

  constructor(options: OllamaProviderOptions) {
    this.baseUrl = options.baseUrl;
    this.chatModelName = options.chatModelName;
    this.embedModelName = options.embedModelName;
    this.embeddingDim = options.embeddingDim;
    this.priceTable = options.priceTable ?? MODEL_PRICE_TABLE;

    this.createChatModel =
      options.createChatModel ??
      ((opts) =>
        new ChatOllama({
          baseUrl: opts.baseUrl,
          model: opts.model,
          maxRetries: 0,
        }) as unknown as ChatModelAdapter);

    this.createEmbeddingsModel =
      options.createEmbeddingsModel ??
      ((opts) =>
        new OllamaEmbeddings({
          baseUrl: opts.baseUrl,
          model: opts.model,
          dimensions: opts.dimensions,
        }));
  }

  isConfigured(): boolean {
    return this.baseUrl.trim().length > 0;
  }

  private getChatModel(): ChatModelAdapter {
    if (!this.chatModelInstance) {
      this.chatModelInstance = this.createChatModel({
        baseUrl: this.baseUrl,
        model: this.chatModelName,
      });
    }
    return this.chatModelInstance;
  }

  private getEmbeddingsModel(): EmbeddingsAdapter {
    if (!this.embeddingsModelInstance) {
      this.embeddingsModelInstance = this.createEmbeddingsModel({
        baseUrl: this.baseUrl,
        model: this.embedModelName,
        dimensions: this.embeddingDim,
      });
    }
    return this.embeddingsModelInstance;
  }

  async embedTexts(texts: string[], options: EmbedTextsOptions = {}): Promise<number[][]> {
    const embeddings = this.getEmbeddingsModel();

    return executeBatchedEmbeddings(
      texts,
      async (batch) => {
        const vectors = await embeddings.embedDocuments(batch);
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
