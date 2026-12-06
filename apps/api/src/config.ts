import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const monorepoRootDir = path.resolve(__dirname, '../../..');

/**
 * Loads `.env` from `cwd` first, then falls back to the monorepo root `.env` so workspace
 * commands (`npm run dev`, `npm run seed`, etc.) work even when launched inside `apps/api`.
 * Never overrides environment variables already present in `process.env`.
 */
export function loadEnvFiles(cwd: string = process.cwd(), rootDir: string = monorepoRootDir): void {
  const candidates = [path.resolve(cwd, '.env'), path.resolve(rootDir, '.env')];
  const seen = new Set<string>();

  for (const envPath of candidates) {
    if (seen.has(envPath)) {
      continue;
    }
    seen.add(envPath);
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath, override: false });
    }
  }
}

export const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),
  LLM_PROVIDER: z.enum(['gemini', 'ollama', 'openrouter']).default('gemini'),
  GOOGLE_API_KEY: z.string().optional().default(''),
  GEMINI_CHAT_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  GEMINI_EMBED_MODEL: z.string().min(1).default('text-embedding-004'),
  EMBEDDING_DIM: z.coerce.number().int().min(1).max(2000).default(768),
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
  OLLAMA_CHAT_MODEL: z.string().min(1).default('llama3.2'),
  OLLAMA_EMBED_MODEL: z.string().min(1).default('nomic-embed-text'),
  OPENROUTER_API_KEY: z.string().optional().default(''),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENROUTER_CHAT_MODEL: z.string().min(1).default('nvidia/nemotron-3-ultra-550b-a55b:free'),
  OPENROUTER_EMBED_MODEL: z.string().min(1).default('nvidia/nemotron-3.5-embed-1b:free'),
  RELEVANCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.65),
  UPLOAD_DIR: z.string().min(1).default('./uploads'),
  SEED_USER_PASSWORD: z.string().min(8).default('citeroad123'),
  WEB_ORIGIN: z.string().min(1).default('http://localhost:5173'),
});

export type AppConfig = z.infer<typeof envSchema>;

export interface ModelPriceEntry {
  inputPer1MUsd: number;
  outputPer1MUsd: number;
}

/**
 * Per-model USD pricing per 1M tokens for calculating query_log.cost_usd.
 */
export const MODEL_PRICE_TABLE: Readonly<Record<string, ModelPriceEntry>> = {
  'gemini-2.5-flash': { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
  'gemini-2.5-pro': { inputPer1MUsd: 1.25, outputPer1MUsd: 10.0 },
  'gemini-2.0-flash': { inputPer1MUsd: 0.1, outputPer1MUsd: 0.4 },
  'gemini-1.5-flash': { inputPer1MUsd: 0.075, outputPer1MUsd: 0.3 },
  'gemini-1.5-pro': { inputPer1MUsd: 1.25, outputPer1MUsd: 5.0 },
  'text-embedding-004': { inputPer1MUsd: 0.0, outputPer1MUsd: 0.0 },
  'gemini-embedding-001': { inputPer1MUsd: 0.15, outputPer1MUsd: 0.0 },
  'llama3.2': { inputPer1MUsd: 0.0, outputPer1MUsd: 0.0 },
  'llama3.1': { inputPer1MUsd: 0.0, outputPer1MUsd: 0.0 },
  'nomic-embed-text': { inputPer1MUsd: 0.0, outputPer1MUsd: 0.0 },
  'mxbai-embed-large': { inputPer1MUsd: 0.0, outputPer1MUsd: 0.0 },
};

/**
 * Calculates estimated USD cost for a model invocation using MODEL_PRICE_TABLE.
 */
export function calculateCostUsd(
  model: string,
  tokensIn: number,
  tokensOut: number,
  priceTable: Readonly<Record<string, ModelPriceEntry>> = MODEL_PRICE_TABLE,
): number {
  const normalized = model.replace(/^models\//, '');
  const entry =
    priceTable[normalized] ??
    priceTable[normalized.replace(/:latest$/, '')] ??
    { inputPer1MUsd: 0, outputPer1MUsd: 0 };

  const safeIn = Math.max(0, tokensIn);
  const safeOut = Math.max(0, tokensOut);
  const usd = (safeIn * entry.inputPer1MUsd + safeOut * entry.outputPer1MUsd) / 1_000_000;
  return Number(usd.toFixed(8));
}

/**
 * Validates and returns runtime configuration from environment variables.
 */
export function loadConfig(rawEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(rawEnv);
}
