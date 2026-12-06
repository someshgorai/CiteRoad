import type { z } from 'zod';
import { calculateCostUsd, MODEL_PRICE_TABLE, type ModelPriceEntry } from '../config.js';
import {
  type ChatMessage,
  type ChatOptions,
  type EmbedTextsOptions,
  type LLMProvider,
  LlmKeyNotConfiguredError,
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

export interface OpenRouterProviderOptions {
  apiKey: string;
  baseUrl?: string;
  chatModelName: string;
  embedModelName: string;
  embeddingDim: number;
  priceTable?: Readonly<Record<string, ModelPriceEntry>>;
  fetchFn?: typeof fetch;
}

interface OpenRouterErrorPayload {
  error?: { message?: string; code?: number };
}

interface OpenRouterEmbeddingsResponse extends OpenRouterErrorPayload {
  data?: Array<{ index?: number; embedding?: number[] }>;
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

interface OpenRouterChatCompletionResponse extends OpenRouterErrorPayload {
  choices?: Array<{
    message?: { content?: string | null };
  }>;
  usage?: OpenRouterUsage;
}

interface OpenRouterStreamChunk {
  choices?: Array<{
    delta?: { content?: string | null };
  }>;
  usage?: OpenRouterUsage | null;
}

function createHttpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const code = (cause as { code?: unknown }).code;
    if (
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'EAI_AGAIN'
    ) {
      return true;
    }
  }
  return err.name === 'TypeError' && /fetch failed/i.test(err.message);
}

/**
 * OpenRouter OpenAI-compatible LLM and embedding provider.
 */
export class OpenRouterLLMProvider implements LLMProvider {
  readonly providerName = 'openrouter' as const;
  readonly chatModelName: string;
  readonly embedModelName: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly embeddingDim: number;
  private readonly priceTable: Readonly<Record<string, ModelPriceEntry>>;
  private readonly fetchFn: typeof fetch;
  private readonly tracker = new UsageTracker();

  constructor(options: OpenRouterProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    this.chatModelName = options.chatModelName;
    this.embedModelName = options.embedModelName;
    this.embeddingDim = options.embeddingDim;
    this.priceTable = options.priceTable ?? MODEL_PRICE_TABLE;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return this.apiKey.trim().length > 0 && this.baseUrl.trim().length > 0;
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new LlmKeyNotConfiguredError();
    }
  }

  private buildHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://citeroad.local',
      'X-Title': 'CiteRoad',
    };
  }

  private async postOpenRouter(
    endpointPath: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = `${this.baseUrl}${endpointPath}`;
    let networkAttempts = 0;

    while (true) {
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw err;
        }
        if (networkAttempts < 5 && isTransientNetworkError(err)) {
          const delayMs = Math.min(8000, 1000 * 2 ** networkAttempts);
          networkAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw err;
      }

      if ((response.status === 502 || response.status === 503 || response.status === 504) && networkAttempts < 3) {
        await response.body?.cancel().catch(() => undefined);
        const delayMs = Math.min(4000, 1000 * 2 ** networkAttempts);
        networkAttempts += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let detail = text;
        try {
          const parsed = JSON.parse(text) as OpenRouterErrorPayload;
          if (parsed.error?.message) {
            detail = parsed.error.message;
          }
        } catch {
          // Preserve raw response body snippet on non-JSON error responses.
        }
        throw createHttpError(
          response.status,
          `OpenRouter HTTP ${response.status}: ${detail || response.statusText}`,
        );
      }

      return response;
    }
  }

  async embedTexts(texts: string[], options: EmbedTextsOptions = {}): Promise<number[][]> {
    this.assertConfigured();

    return executeBatchedEmbeddings(
      texts,
      async (batch) => {
        const response = await this.postOpenRouter('/embeddings', {
          model: this.embedModelName,
          input: batch,
          dimensions: this.embeddingDim,
        });

        const payload = (await response.json()) as OpenRouterEmbeddingsResponse;
        const items = [...(payload.data ?? [])].sort(
          (a, b) => (a.index ?? 0) - (b.index ?? 0),
        );
        const vectors = items.map((item) => item.embedding ?? []);

        if (vectors.length !== batch.length || vectors.some((v) => v.length === 0)) {
          throw createHttpError(429, '429 OpenRouter batch embedding returned empty vectors');
        }

        return {
          vectors,
          tokensIn: payload.usage?.prompt_tokens,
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
    this.assertConfigured();

    const response = await withRetryOn429(
      () =>
        this.postOpenRouter(
          '/chat/completions',
          {
            model: this.chatModelName,
            messages,
            stream: true,
            stream_options: { include_usage: true },
          },
          options.signal,
        ),
      {
        maxRetries: options.maxRetries,
        initialDelayMs: options.initialDelayMs,
        sleep: options.sleep,
      },
    );

    if (!response.body) {
      throw new Error('OpenRouter streaming response did not include a readable body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let tokensIn = 0;
    let tokensOut = 0;
    let outputText = '';
    let done = false;

    const processLine = (rawLine: string): string | null => {
      const line = rawLine.trim();
      if (!line || line.startsWith(':') || !line.startsWith('data:')) {
        return null;
      }
      const dataStr = line.slice(5).trim();
      if (dataStr === '[DONE]') {
        done = true;
        return null;
      }

      let chunk: OpenRouterStreamChunk;
      try {
        chunk = JSON.parse(dataStr) as OpenRouterStreamChunk;
      } catch {
        return null;
      }

      if (chunk.usage) {
        if (typeof chunk.usage.prompt_tokens === 'number') {
          tokensIn = Math.max(0, chunk.usage.prompt_tokens);
        }
        if (typeof chunk.usage.completion_tokens === 'number') {
          tokensOut = Math.max(0, chunk.usage.completion_tokens);
        }
      }

      const content = chunk.choices?.[0]?.delta?.content;
      return typeof content === 'string' && content.length > 0 ? content : null;
    };

    try {
      while (!done) {
        const readResult = await reader.read();
        if (readResult.done) {
          break;
        }
        buffer += decoder.decode(readResult.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const piece = processLine(line);
          if (piece !== null) {
            outputText += piece;
            yield piece;
          }
          if (done) {
            break;
          }
        }
      }

      buffer += decoder.decode();
      if (!done && buffer.trim().length > 0) {
        const piece = processLine(buffer);
        if (piece !== null) {
          outputText += piece;
          yield piece;
        }
      }
    } finally {
      reader.releaseLock();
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

    return executeStructuredWithRepair({
      messages,
      schema,
      chatModelName: this.chatModelName,
      priceTable: this.priceTable,
      tracker: this.tracker,
      options,
      attemptInvoke: async (attemptMessages, jsonSchema) => {
        const structuredMessages: ChatMessage[] = [
          {
            role: 'system',
            content: `Respond ONLY with a single valid JSON object matching this JSON Schema (no markdown fences, no commentary): ${JSON.stringify(jsonSchema)}`,
          },
          ...attemptMessages,
        ];

        const response = await this.postOpenRouter(
          '/chat/completions',
          {
            model: this.chatModelName,
            messages: structuredMessages,
            stream: false,
          },
          options.signal,
        );

        const payload = (await response.json()) as OpenRouterChatCompletionResponse;
        const rawText = payload.choices?.[0]?.message?.content ?? '';
        const tokensIn =
          payload.usage?.prompt_tokens ??
          estimateTokens(structuredMessages.map((m) => m.content).join(' '));
        const tokensOut = payload.usage?.completion_tokens ?? estimateTokens(rawText);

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
