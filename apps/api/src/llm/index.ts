import type { z } from 'zod';
import type { AppConfig, ModelPriceEntry } from '../config.js';
import { logger } from '../logger.js';
import { GeminiLLMProvider } from './gemini.js';
import { OllamaLLMProvider } from './ollama.js';
import { OpenRouterLLMProvider } from './openrouter.js';
import {
  type ChatMessage,
  type ChatOptions,
  type EmbedTextsOptions,
  type LLMProvider,
  type TokenUsage,
} from './types.js';

export type LlmProviderConfig = Pick<
  AppConfig,
  | 'LLM_PROVIDER'
  | 'GOOGLE_API_KEY'
  | 'GEMINI_CHAT_MODEL'
  | 'GEMINI_EMBED_MODEL'
  | 'EMBEDDING_DIM'
  | 'OLLAMA_BASE_URL'
  | 'OLLAMA_CHAT_MODEL'
  | 'OLLAMA_EMBED_MODEL'
  | 'OPENROUTER_API_KEY'
  | 'OPENROUTER_BASE_URL'
  | 'OPENROUTER_CHAT_MODEL'
  | 'OPENROUTER_EMBED_MODEL'
>;

export type LlmStartupCheckConfig = Pick<
  AppConfig,
  | 'LLM_PROVIDER'
  | 'GOOGLE_API_KEY'
  | 'GEMINI_CHAT_MODEL'
  | 'OLLAMA_CHAT_MODEL'
  | 'OPENROUTER_API_KEY'
  | 'OPENROUTER_CHAT_MODEL'
>;

export interface LlmStartupStatus {
  configured: boolean;
  error?: string;
}

/**
 * Checks LLM readiness on API startup. If a required API key is missing, logs a warning
 * without aborting startup so health/auth stay up while chat returns 'LLM key not configured'.
 */
export function checkLlmStartup(config: LlmStartupCheckConfig): LlmStartupStatus {
  if (config.LLM_PROVIDER === 'gemini' && config.GOOGLE_API_KEY.trim() === '') {
    logger.warn(
      { provider: 'gemini', model: config.GEMINI_CHAT_MODEL },
      'LLM key not configured: GOOGLE_API_KEY is empty. API will start, but chat requests will return "LLM key not configured".',
    );
    return {
      configured: false,
      error: 'LLM key not configured',
    };
  }

  if (config.LLM_PROVIDER === 'openrouter' && config.OPENROUTER_API_KEY.trim() === '') {
    logger.warn(
      { provider: 'openrouter', model: config.OPENROUTER_CHAT_MODEL },
      'LLM key not configured: OPENROUTER_API_KEY is empty. API will start, but chat requests will return "LLM key not configured".',
    );
    return {
      configured: false,
      error: 'LLM key not configured',
    };
  }

  const model =
    config.LLM_PROVIDER === 'gemini'
      ? config.GEMINI_CHAT_MODEL
      : config.LLM_PROVIDER === 'openrouter'
        ? config.OPENROUTER_CHAT_MODEL
        : config.OLLAMA_CHAT_MODEL;

  logger.info(
    {
      provider: config.LLM_PROVIDER,
      model,
    },
    'LLM provider configured',
  );

  return { configured: true };
}

/**
 * Creates the configured LLMProvider selected by LLM_PROVIDER (`gemini` | `ollama` | `openrouter`).
 */
export function createLLMProvider(
  config: LlmProviderConfig,
  priceTable?: Readonly<Record<string, ModelPriceEntry>>,
): LLMProvider {
  if (config.LLM_PROVIDER === 'gemini') {
    return new GeminiLLMProvider({
      apiKey: config.GOOGLE_API_KEY,
      chatModelName: config.GEMINI_CHAT_MODEL,
      embedModelName: config.GEMINI_EMBED_MODEL,
      embeddingDim: config.EMBEDDING_DIM,
      priceTable,
    });
  }

  if (config.LLM_PROVIDER === 'openrouter') {
    return new OpenRouterLLMProvider({
      apiKey: config.OPENROUTER_API_KEY,
      baseUrl: config.OPENROUTER_BASE_URL,
      chatModelName: config.OPENROUTER_CHAT_MODEL,
      embedModelName: config.OPENROUTER_EMBED_MODEL,
      embeddingDim: config.EMBEDDING_DIM,
      priceTable,
    });
  }

  return new OllamaLLMProvider({
    baseUrl: config.OLLAMA_BASE_URL,
    chatModelName: config.OLLAMA_CHAT_MODEL,
    embedModelName: config.OLLAMA_EMBED_MODEL,
    embeddingDim: config.EMBEDDING_DIM,
    priceTable,
  });
}

export function embedTexts(
  provider: LLMProvider,
  texts: string[],
  options?: EmbedTextsOptions,
): Promise<number[][]> {
  return provider.embedTexts(texts, options);
}

export function chatStream(
  provider: LLMProvider,
  messages: ChatMessage[],
  options?: ChatOptions,
): AsyncGenerator<string, TokenUsage, void> {
  return provider.chatStream(messages, options);
}

export function chatJson<T>(
  provider: LLMProvider,
  messages: ChatMessage[],
  schema: z.ZodType<T>,
  options?: ChatOptions,
): Promise<T> {
  return provider.chatJson(messages, schema, options);
}

export { deterministicHashEmbedding, FakeLLM, type FakeLLMOptions, type FakeScriptedReply } from './fake.js';
export {
  GeminiLLMProvider,
  type ChatModelAdapter,
  type EmbeddingsAdapter,
  type GeminiProviderOptions,
  type StructuredRunOutput,
} from './gemini.js';
export { OllamaLLMProvider, type OllamaProviderOptions } from './ollama.js';
export { OpenRouterLLMProvider, type OpenRouterProviderOptions } from './openrouter.js';
export {
  LlmKeyNotConfiguredError,
  LlmStructuredOutputError,
  type ChatMessage,
  type ChatMessageRole,
  type ChatOptions,
  type EmbedTextsOptions,
  type LLMProvider,
  type SleepFn,
  type TokenUsage,
  type UsageSummary,
} from './types.js';
export {
  chunkIntoBatches,
  estimateTokens,
  isRateLimit429Error,
  mapWithConcurrency,
  UsageTracker,
  withRetryOn429,
} from './utils.js';
