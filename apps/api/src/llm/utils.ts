import { AIMessage, type BaseMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import type { z } from 'zod';
import { calculateCostUsd, MODEL_PRICE_TABLE, type ModelPriceEntry } from '../config.js';
import {
  type ChatMessage,
  type ChatOptions,
  type EmbedTextsOptions,
  LlmKeyNotConfiguredError,
  LlmStructuredOutputError,
  type SleepFn,
  type TokenUsage,
  type UsageSummary,
} from './types.js';

export const DEFAULT_EMBED_BATCH_SIZE = 32;
export const DEFAULT_EMBED_CONCURRENCY = 4;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_INITIAL_DELAY_MS = 500;

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Tracks cumulative token usage and USD cost across provider calls.
 */
export class UsageTracker {
  private tokensIn = 0;
  private tokensOut = 0;
  private costUsd = 0;
  private calls = 0;

  record(usage: TokenUsage): void {
    this.tokensIn += Math.max(0, usage.tokensIn);
    this.tokensOut += Math.max(0, usage.tokensOut);
    this.costUsd = Number((this.costUsd + Math.max(0, usage.costUsd)).toFixed(8));
    this.calls += 1;
  }

  getSummary(): UsageSummary {
    return {
      tokensIn: this.tokensIn,
      tokensOut: this.tokensOut,
      costUsd: this.costUsd,
      calls: this.calls,
    };
  }

  reset(): void {
    this.tokensIn = 0;
    this.tokensOut = 0;
    this.costUsd = 0;
    this.calls = 0;
  }
}

/**
 * Detects HTTP 429 / rate-limit / quota-exhaustion errors across Google GenAI, Ollama, and Fetch errors.
 */
export function isRateLimit429Error(err: unknown): boolean {
  if (err instanceof LlmKeyNotConfiguredError) {
    return false;
  }

  if (typeof err === 'object' && err !== null) {
    const record = err as Record<string, unknown>;
    if (record.status === 429 || record.statusCode === 429 || record.code === 429) {
      return true;
    }

    const response = record.response;
    if (typeof response === 'object' && response !== null) {
      const respStatus = (response as Record<string, unknown>).status;
      if (respStatus === 429) {
        return true;
      }
    }
  }

  if (err instanceof Error) {
    return /\b429\b|too many requests|resource_exhausted|rate limit/i.test(err.message);
  }

  return false;
}

/**
 * Retries an async operation with exponential backoff when HTTP 429 rate limits occur.
 */
export async function withRetryOn429<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    initialDelayMs?: number;
    sleep?: SleepFn;
  } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;

  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError(`maxRetries must be a non-negative integer; received ${String(maxRetries)}`);
  }

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRateLimit429Error(err)) {
        throw err;
      }
      const delayMs = initialDelayMs * 2 ** attempt;
      attempt += 1;
      await sleep(delayMs);
    }
  }
}

/**
 * Splits items into fixed-size batches.
 */
export function chunkIntoBatches<T>(items: readonly T[], batchSize: number): T[][] {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer; received ${String(batchSize)}`);
  }

  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * Executes an async worker across items with a bounded concurrency pool while preserving output order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer; received ${String(concurrency)}`);
  }

  if (items.length === 0) {
    return [];
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  async function runWorker(): Promise<void> {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      const item = items[currentIndex]!;
      results[currentIndex] = await worker(item, currentIndex);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

export async function executeBatchedEmbeddings(
  texts: readonly string[],
  embedBatchFn: (batch: string[]) => Promise<{ vectors: number[][]; tokensIn?: number }>,
  meta: {
    embedModelName: string;
    priceTable?: Readonly<Record<string, ModelPriceEntry>>;
    tracker: UsageTracker;
  },
  options: EmbedTextsOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const batchSize = options.batchSize ?? DEFAULT_EMBED_BATCH_SIZE;
  const concurrency = options.concurrency ?? DEFAULT_EMBED_CONCURRENCY;
  const batches = chunkIntoBatches(texts, batchSize);
  const priceTable = meta.priceTable ?? MODEL_PRICE_TABLE;

  const batchResults = await mapWithConcurrency(batches, concurrency, async (batch) => {
    const result = await withRetryOn429(() => embedBatchFn(batch), {
      maxRetries: options.maxRetries,
      initialDelayMs: options.initialDelayMs,
      sleep: options.sleep,
    });

    const tokensIn = result.tokensIn ?? estimateTokens(batch.join(' '));
    const usage: TokenUsage = {
      tokensIn,
      tokensOut: 0,
      costUsd: calculateCostUsd(meta.embedModelName, tokensIn, 0, priceTable),
      model: meta.embedModelName,
    };
    meta.tracker.record(usage);
    options.onUsage?.(usage);

    return result.vectors;
  });

  return batchResults.flat();
}

export function toLangChainMessages(messages: readonly ChatMessage[]): BaseMessage[] {
  return messages.map((msg) => {
    if (msg.role === 'system') {
      return new SystemMessage(msg.content);
    }
    if (msg.role === 'assistant') {
      return new AIMessage(msg.content);
    }
    return new HumanMessage(msg.content);
  });
}

export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        if (typeof part === 'object' && part !== null) {
          const text = (part as Record<string, unknown>).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .join('');
  }

  return '';
}

export function extractUsageFromMetadata(meta: unknown): { tokensIn: number; tokensOut: number } {
  if (typeof meta !== 'object' || meta === null) {
    return { tokensIn: 0, tokensOut: 0 };
  }

  const record = meta as Record<string, unknown>;
  const inputTokens =
    typeof record.input_tokens === 'number' && Number.isFinite(record.input_tokens)
      ? Math.max(0, record.input_tokens)
      : 0;
  const outputTokens =
    typeof record.output_tokens === 'number' && Number.isFinite(record.output_tokens)
      ? Math.max(0, record.output_tokens)
      : 0;

  return { tokensIn: inputTokens, tokensOut: outputTokens };
}

function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

function parseCandidateOrRawText<T>(
  candidate: unknown,
  rawText: string,
  schema: z.ZodType<T>,
): { success: true; data: T } | { success: false; errorMessage: string } {
  let valueToValidate: unknown = candidate;

  if (valueToValidate === undefined) {
    const cleaned = stripMarkdownJsonFence(rawText);
    try {
      valueToValidate = JSON.parse(cleaned) as unknown;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON syntax';
      return { success: false, errorMessage: `JSON parse failed: ${msg}` };
    }
  }

  const parsed = schema.safeParse(valueToValidate);
  if (parsed.success) {
    return { success: true, data: parsed.data };
  }

  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
  return { success: false, errorMessage: `Zod validation failed: ${issues}` };
}

export interface StructuredAttemptResult {
  candidate: unknown;
  rawText: string;
  tokensIn: number;
  tokensOut: number;
}

/**
 * Executes a structured JSON model call and performs at most one repair retry on parse/schema failure.
 */
export async function executeStructuredWithRepair<T>(params: {
  messages: readonly ChatMessage[];
  schema: z.ZodType<T>;
  attemptInvoke: (
    messages: ChatMessage[],
    jsonSchema: Record<string, unknown>,
  ) => Promise<StructuredAttemptResult>;
  chatModelName: string;
  priceTable?: Readonly<Record<string, ModelPriceEntry>>;
  tracker: UsageTracker;
  options?: ChatOptions;
}): Promise<T> {
  const jsonSchema = toJsonSchema(params.schema) as Record<string, unknown>;
  const priceTable = params.priceTable ?? MODEL_PRICE_TABLE;

  const runAttempt = async (attemptMessages: ChatMessage[]): Promise<StructuredAttemptResult> => {
    const result = await withRetryOn429(
      () => params.attemptInvoke(attemptMessages, jsonSchema),
      {
        maxRetries: params.options?.maxRetries,
        initialDelayMs: params.options?.initialDelayMs,
        sleep: params.options?.sleep,
      },
    );

    const usage: TokenUsage = {
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      costUsd: calculateCostUsd(
        params.chatModelName,
        result.tokensIn,
        result.tokensOut,
        priceTable,
      ),
      model: params.chatModelName,
    };
    params.tracker.record(usage);
    params.options?.onUsage?.(usage);

    return result;
  };

  const firstAttempt = await runAttempt([...params.messages]);
  const firstValidation = parseCandidateOrRawText(
    firstAttempt.candidate,
    firstAttempt.rawText,
    params.schema,
  );
  if (firstValidation.success) {
    return firstValidation.data;
  }

  const repairMessages: ChatMessage[] = [
    ...params.messages,
    ...(firstAttempt.rawText
      ? [{ role: 'assistant' as const, content: firstAttempt.rawText }]
      : []),
    {
      role: 'user',
      content: `Your previous response failed schema validation: ${firstValidation.errorMessage}. Return ONLY valid JSON matching this schema: ${JSON.stringify(jsonSchema)}`,
    },
  ];

  const repairAttempt = await runAttempt(repairMessages);
  const repairValidation = parseCandidateOrRawText(
    repairAttempt.candidate,
    repairAttempt.rawText,
    params.schema,
  );
  if (repairValidation.success) {
    return repairValidation.data;
  }

  throw new LlmStructuredOutputError(
    `Structured output failed after repair retry: ${repairValidation.errorMessage}`,
    { rawOutput: repairAttempt.rawText },
  );
}
