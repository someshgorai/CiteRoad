import type { z } from 'zod';

/**
 * Thrown when an LLM operation is invoked without a required API key configured.
 */
export class LlmKeyNotConfiguredError extends Error {
  readonly statusCode = 503;

  constructor() {
    super('LLM key not configured');
    this.name = 'LlmKeyNotConfiguredError';
  }
}

/**
 * Thrown when structured JSON output fails schema validation even after the repair retry.
 */
export class LlmStructuredOutputError extends Error {
  readonly rawOutput?: string;

  constructor(message: string, options?: { rawOutput?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LlmStructuredOutputError';
    this.rawOutput = options?.rawOutput;
  }
}

export type ChatMessageRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatMessageRole;
  content: string;
}

export interface TokenUsage {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  model: string;
}

export interface UsageSummary {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  calls: number;
}

export type SleepFn = (ms: number) => Promise<void>;

export interface EmbedTextsOptions {
  batchSize?: number;
  concurrency?: number;
  maxRetries?: number;
  initialDelayMs?: number;
  sleep?: SleepFn;
  onUsage?: (usage: TokenUsage) => void;
}

export interface ChatOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  sleep?: SleepFn;
  signal?: AbortSignal;
  onUsage?: (usage: TokenUsage) => void;
}

export interface LLMProvider {
  readonly providerName: 'gemini' | 'ollama' | 'openrouter' | 'fake';
  readonly chatModelName: string;
  readonly embedModelName: string;
  isConfigured(): boolean;
  embedTexts(texts: string[], options?: EmbedTextsOptions): Promise<number[][]>;
  chatStream(messages: ChatMessage[], options?: ChatOptions): AsyncGenerator<string, TokenUsage, void>;
  chatJson<T>(messages: ChatMessage[], schema: z.ZodType<T>, options?: ChatOptions): Promise<T>;
  getUsageSummary(): UsageSummary;
  resetUsageSummary(): void;
}
