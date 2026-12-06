import type { AddressInfo } from 'node:net';
import { AIMessage, AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import type { Runnable } from '@langchain/core/runnables';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../app.js';
import { calculateCostUsd, loadConfig, MODEL_PRICE_TABLE } from '../../config.js';
import {
  type ChatModelAdapter,
  checkLlmStartup,
  createLLMProvider,
  deterministicHashEmbedding,
  type EmbeddingsAdapter,
  FakeLLM,
  GeminiLLMProvider,
  LlmKeyNotConfiguredError,
  LlmStructuredOutputError,
  OllamaLLMProvider,
  OpenRouterLLMProvider,
  type StructuredRunOutput,
  type TokenUsage,
} from '../index.js';

describe('LLM provider selection and startup check', () => {
  it('selects GeminiLLMProvider or OllamaLLMProvider based on LLM_PROVIDER', () => {
    const base = {
      DATABASE_URL: 'postgresql://citeroad:citeroad@localhost:5432/citeroad',
      JWT_SECRET: 'test-jwt-secret',
    };

    const geminiConfig = loadConfig({
      ...base,
      LLM_PROVIDER: 'gemini',
      GOOGLE_API_KEY: 'test-key',
      EMBEDDING_DIM: '512',
    });
    const gemini = createLLMProvider(geminiConfig);
    expect(gemini).toBeInstanceOf(GeminiLLMProvider);
    expect(gemini.providerName).toBe('gemini');
    expect(gemini.chatModelName).toBe('gemini-2.5-flash');
    expect(gemini.embedModelName).toBe('text-embedding-004');
    expect(gemini.isConfigured()).toBe(true);

    const ollamaConfig = loadConfig({
      ...base,
      LLM_PROVIDER: 'ollama',
      OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
      OLLAMA_CHAT_MODEL: 'llama3.2',
      OLLAMA_EMBED_MODEL: 'nomic-embed-text',
    });
    const ollama = createLLMProvider(ollamaConfig);
    expect(ollama).toBeInstanceOf(OllamaLLMProvider);
    expect(ollama.providerName).toBe('ollama');
    expect(ollama.chatModelName).toBe('llama3.2');
    expect(ollama.embedModelName).toBe('nomic-embed-text');
    expect(ollama.isConfigured()).toBe(true);
  });

  it('allows API startup when GOOGLE_API_KEY is missing, while chat throws "LLM key not configured"', async () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://citeroad:citeroad@localhost:5432/citeroad',
      JWT_SECRET: 'test-jwt-secret',
      LLM_PROVIDER: 'gemini',
      GOOGLE_API_KEY: '',
    });

    const startupStatus = checkLlmStartup(config);
    expect(startupStatus).toEqual({
      configured: false,
      error: 'LLM key not configured',
    });

    const provider = createLLMProvider(config);
    expect(provider.isConfigured()).toBe(false);

    await expect(provider.embedTexts(['clause 1'])).rejects.toThrow('LLM key not configured');
    await expect(provider.chatJson([{ role: 'user', content: 'hi' }], z.object({ ok: z.boolean() }))).rejects.toThrow(
      'LLM key not configured',
    );
    await expect(provider.chatStream([{ role: 'user', content: 'hi' }]).next()).rejects.toThrow(
      LlmKeyNotConfiguredError,
    );

    const app = createApp({
      llm: provider,
      mountRoutes: (expressApp) => {
        expressApp.post('/api/test/chat', async (_req, res, next) => {
          try {
            const llm = expressApp.locals.llm as typeof provider;
            const stream = llm.chatStream([{ role: 'user', content: 'Hello' }]);
            const tokens: string[] = [];
            for await (const tok of stream) {
              tokens.push(tok);
            }
            res.json({ reply: tokens.join('') });
          } catch (err) {
            next(err);
          }
        });
      },
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const healthRes = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(healthRes.status).toBe(200);

      const chatRes = await fetch(`http://127.0.0.1:${address.port}/api/test/chat`, {
        method: 'POST',
      });
      expect(chatRes.status).toBe(503);
      expect(await chatRes.json()).toEqual({ error: 'LLM key not configured' });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    }
  });
});

describe('embedTexts batching, concurrency, and 429 retry', () => {
  it('batches texts, respects concurrency limit, preserves order, and retries 429 with exponential backoff', async () => {
    const fake = new FakeLLM({ embeddingDim: 16 });
    const sleepDelays: number[] = [];

    // Also test concurrency & ordering via GeminiLLMProvider adapter
    let activeCount = 0;
    let maxActiveCount = 0;
    let batch0FailuresLeft = 2;
    const seenBatchSizes: number[] = [];

    const mockEmbeddings: EmbeddingsAdapter = {
      async embedDocuments(texts: string[]): Promise<number[][]> {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        seenBatchSizes.push(texts.length);

        try {
          if (texts[0] === 't0' && batch0FailuresLeft > 0) {
            batch0FailuresLeft -= 1;
            // Simulate @langchain/google-genai returning empty vectors on batch failure
            return texts.map(() => []);
          }

          // Reverse delay so later batches finish earlier; order must still be preserved
          const delayMs = texts[0] === 't0' ? 25 : 5;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return texts.map((t) => deterministicHashEmbedding(t, 16));
        } finally {
          activeCount -= 1;
        }
      },
      async embedQuery(): Promise<number[]> {
        const err = new Error('429 Resource Exhausted') as Error & { status: number };
        err.status = 429;
        throw err;
      },
    };

    let capturedGeminiEmbedOpts:
      | { apiKey: string; model: string; outputDimensionality: number }
      | undefined;
    const gemini = new GeminiLLMProvider({
      apiKey: 'fake-key',
      chatModelName: 'gemini-2.5-flash',
      embedModelName: 'gemini-embedding-001',
      embeddingDim: 16,
      createEmbeddingsModel: (opts) => {
        capturedGeminiEmbedOpts = opts;
        return mockEmbeddings;
      },
    });

    const inputs = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const vectors = await gemini.embedTexts(inputs, {
      batchSize: 2,
      concurrency: 2,
      maxRetries: 3,
      initialDelayMs: 100,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    expect(capturedGeminiEmbedOpts).toEqual({
      apiKey: 'fake-key',
      model: 'gemini-embedding-001',
      outputDimensionality: 16,
    });
    expect(vectors).toHaveLength(10);
    expect(maxActiveCount).toBeLessThanOrEqual(2);
    expect(sleepDelays).toEqual([100, 200]);

    for (let i = 0; i < inputs.length; i += 1) {
      expect(vectors[i]).toEqual(deterministicHashEmbedding(inputs[i]!, 16));
    }

    // Also verify FakeLLM's built-in 429 simulation
    const retryDelays: number[] = [];
    const retryFake = new FakeLLM({ embeddingDim: 8, failEmbedAttemptsWith429: 2 });
    const fakeVecs = await retryFake.embedTexts(['a', 'b', 'c'], {
      batchSize: 3,
      initialDelayMs: 50,
      sleep: async (ms) => {
        retryDelays.push(ms);
      },
    });
    expect(fakeVecs).toHaveLength(3);
    expect(retryDelays).toEqual([50, 100]);
    expect(fake.isConfigured()).toBe(true);
  });

  it('does not retry non-429 errors', async () => {
    const sleepDelays: number[] = [];
    const gemini = new GeminiLLMProvider({
      apiKey: 'fake-key',
      chatModelName: 'gemini-2.5-flash',
      embedModelName: 'text-embedding-004',
      embeddingDim: 8,
      createEmbeddingsModel: () => ({
        async embedDocuments(): Promise<number[][]> {
          throw new Error('500 Internal Server Error');
        },
        async embedQuery(): Promise<number[]> {
          return [];
        },
      }),
    });

    await expect(
      gemini.embedTexts(['hello'], {
        maxRetries: 3,
        initialDelayMs: 100,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      }),
    ).rejects.toThrow('500 Internal Server Error');

    expect(sleepDelays).toEqual([]);
  });

  it('retries with 429 backoff when batch has partial empty vectors even if probe embedQuery succeeds', async () => {
    const sleepDelays: number[] = [];
    let attempt = 0;

    const gemini = new GeminiLLMProvider({
      apiKey: 'fake-key',
      chatModelName: 'gemini-2.5-flash',
      embedModelName: 'text-embedding-004',
      embeddingDim: 8,
      createEmbeddingsModel: () => ({
        async embedDocuments(texts: string[]): Promise<number[][]> {
          attempt += 1;
          if (attempt === 1) {
            return [deterministicHashEmbedding(texts[0]!, 8), []];
          }
          return texts.map((t) => deterministicHashEmbedding(t, 8));
        },
        async embedQuery(text: string): Promise<number[]> {
          return deterministicHashEmbedding(text, 8);
        },
      }),
    });

    const vectors = await gemini.embedTexts(['first', 'second'], {
      batchSize: 2,
      maxRetries: 3,
      initialDelayMs: 100,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    expect(attempt).toBe(2);
    expect(sleepDelays).toEqual([100]);
    expect(vectors).toEqual([
      deterministicHashEmbedding('first', 8),
      deterministicHashEmbedding('second', 8),
    ]);
  });
});

describe('chatStream, usage tracking, and cost calculation', () => {
  it('yields tokens and calculates cost_usd from MODEL_PRICE_TABLE', async () => {
    expect(calculateCostUsd('gemini-2.5-flash', 1_000_000, 1_000_000)).toBe(0.75);
    expect(calculateCostUsd('models/gemini-2.5-flash', 2_000, 1_000, MODEL_PRICE_TABLE)).toBe(
      0.0009,
    );
    expect(calculateCostUsd('llama3.2:latest', 5_000, 1_000)).toBe(0);

    const gemini = new GeminiLLMProvider({
      apiKey: 'fake-key',
      chatModelName: 'gemini-2.5-flash',
      embedModelName: 'text-embedding-004',
      embeddingDim: 768,
      createChatModel: () => ({
        async stream(): Promise<AsyncIterable<AIMessageChunk>> {
          async function* gen(): AsyncGenerator<AIMessageChunk> {
            yield new AIMessageChunk({
              content: 'Pavement ',
              usage_metadata: { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 },
            });
            yield new AIMessageChunk({
              content: 'thickness is 150 mm.',
              usage_metadata: { input_tokens: 0, output_tokens: 499, total_tokens: 499 },
            });
          }
          return gen();
        },
        withStructuredOutput(): Runnable<BaseMessage[], StructuredRunOutput> {
          throw new Error('unused');
        },
      }),
    });

    const recorded: TokenUsage[] = [];
    const tokens: string[] = [];
    const stream = gemini.chatStream([{ role: 'user', content: 'What is pavement thickness?' }], {
      onUsage: (u) => recorded.push(u),
    });

    while (true) {
      const next = await stream.next();
      if (next.done) {
        expect(next.value).toEqual({
          tokensIn: 1000,
          tokensOut: 500,
          costUsd: 0.00045,
          model: 'gemini-2.5-flash',
        });
        break;
      }
      tokens.push(next.value);
    }

    expect(tokens).toEqual(['Pavement ', 'thickness is 150 mm.']);
    expect(recorded).toHaveLength(1);
    expect(gemini.getUsageSummary()).toEqual({
      tokensIn: 1000,
      tokensOut: 500,
      costUsd: 0.00045,
      calls: 1,
    });
  });

  it('supports OllamaLLMProvider streaming and embeddings via configured adapters', async () => {
    let capturedChatOpts: { baseUrl: string; model: string } | undefined;
    let capturedEmbedOpts: { baseUrl: string; model: string; dimensions: number } | undefined;

    const ollama = new OllamaLLMProvider({
      baseUrl: 'http://localhost:11434',
      chatModelName: 'llama3.2',
      embedModelName: 'nomic-embed-text',
      embeddingDim: 768,
      createChatModel: (opts) => {
        capturedChatOpts = opts;
        return {
          async stream(): Promise<AsyncIterable<AIMessageChunk>> {
            async function* gen(): AsyncGenerator<AIMessageChunk> {
              yield new AIMessageChunk({ content: 'IRC ' });
              yield new AIMessageChunk({ content: '37' });
            }
            return gen();
          },
          withStructuredOutput(): Runnable<BaseMessage[], StructuredRunOutput> {
            throw new Error('unused');
          },
        };
      },
      createEmbeddingsModel: (opts) => {
        capturedEmbedOpts = opts;
        return {
          async embedDocuments(texts: string[]): Promise<number[][]> {
            return texts.map((t) => deterministicHashEmbedding(t, opts.dimensions));
          },
          async embedQuery(text: string): Promise<number[]> {
            return deterministicHashEmbedding(text, opts.dimensions);
          },
        };
      },
    });

    const vecs = await ollama.embedTexts(['IRC:37']);
    expect(capturedEmbedOpts).toEqual({
      baseUrl: 'http://localhost:11434',
      model: 'nomic-embed-text',
      dimensions: 768,
    });
    expect(vecs[0]).toHaveLength(768);

    const out: string[] = [];
    for await (const tok of ollama.chatStream([{ role: 'user', content: 'Which code?' }])) {
      out.push(tok);
    }
    expect(capturedChatOpts).toEqual({
      baseUrl: 'http://localhost:11434',
      model: 'llama3.2',
    });
    expect(out.join('')).toBe('IRC 37');
    expect(ollama.getUsageSummary().costUsd).toBe(0);
  });
});

describe('chatJson structured output and repair retry', () => {
  const gradeSchema = z.object({
    relevant: z.boolean(),
    score: z.number().min(0).max(1),
    reason: z.string(),
  });

  it('repairs invalid JSON or schema mismatch with exactly one repair retry', async () => {
    const fake = new FakeLLM({
      replies: [
        '{"relevant": true, "score": 1.8}', // fails Zod (score > 1 and missing reason)
        { relevant: true, score: 0.92, reason: 'Matches Clause 4.2 directly.' },
      ],
    });

    const parsed = await fake.chatJson(
      [{ role: 'user', content: 'Grade chunk 42' }],
      gradeSchema,
    );

    expect(parsed).toEqual({
      relevant: true,
      score: 0.92,
      reason: 'Matches Clause 4.2 directly.',
    });
    expect(fake.chatHistory).toHaveLength(2);
    expect(fake.chatHistory[1]?.[fake.chatHistory[1]!.length - 1]?.content).toContain(
      'failed schema validation',
    );
    expect(fake.getUsageSummary().calls).toBe(2);
  });

  it('throws LlmStructuredOutputError after 1 failed repair retry', async () => {
    const fake = new FakeLLM({
      replies: ['not-json', '{"relevant": "yes"}'],
    });

    await expect(
      fake.chatJson([{ role: 'user', content: 'Grade chunk' }], gradeSchema),
    ).rejects.toThrow(LlmStructuredOutputError);

    expect(fake.chatHistory).toHaveLength(2);
  });

  it('handles LangChain includeRaw parsed=null fallback and runs repair retry in GeminiLLMProvider', async () => {
    let invokeCount = 0;
    const chatAdapter: ChatModelAdapter = {
      async stream(): Promise<AsyncIterable<AIMessageChunk>> {
        throw new Error('unused');
      },
      withStructuredOutput(): Runnable<BaseMessage[], StructuredRunOutput> {
        return {
          async invoke(): Promise<StructuredRunOutput> {
            invokeCount += 1;
            if (invokeCount === 1) {
              return {
                raw: new AIMessage({
                  content: '{bad json',
                  usage_metadata: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
                }),
                parsed: null,
              };
            }
            return {
              raw: new AIMessage({
                content: '{"relevant": true, "score": 0.85, "reason": "ok"}',
                usage_metadata: { input_tokens: 150, output_tokens: 20, total_tokens: 170 },
              }),
              parsed: { relevant: true, score: 0.85, reason: 'ok' },
            };
          },
        } as unknown as Runnable<BaseMessage[], StructuredRunOutput>;
      },
    };

    const gemini = new GeminiLLMProvider({
      apiKey: 'fake-key',
      chatModelName: 'gemini-2.5-flash',
      embedModelName: 'text-embedding-004',
      embeddingDim: 768,
      createChatModel: () => chatAdapter,
    });

    const result = await gemini.chatJson(
      [{ role: 'user', content: 'Grade chunk' }],
      gradeSchema,
    );

    expect(result).toEqual({ relevant: true, score: 0.85, reason: 'ok' });
    expect(invokeCount).toBe(2);
    expect(gemini.getUsageSummary()).toMatchObject({
      tokensIn: 250,
      tokensOut: 30,
      calls: 2,
    });
  });
});

describe('FakeLLM deterministic embeddings and scripted chat replies', () => {
  it('generates deterministic L2-normalized embeddings and replays scripted stream replies', async () => {
    const fake = new FakeLLM({ embeddingDim: 64 });
    const [v1, v2, v3] = await fake.embedTexts(['Clause 5.1', 'Clause 5.1', 'Clause 9.4']);

    expect(v1).toHaveLength(64);
    expect(v1).toEqual(v2);
    expect(v1).not.toEqual(v3);

    const norm = Math.sqrt(v1!.reduce((sum, x) => sum + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);

    fake.enqueueReply('Bituminous macadam thickness is 50 mm.');
    const streamed: string[] = [];
    for await (const tok of fake.chatStream([{ role: 'user', content: 'Thickness?' }])) {
      streamed.push(tok);
    }
    expect(streamed.length).toBeGreaterThan(1);
    expect(streamed.join('')).toBe('Bituminous macadam thickness is 50 mm.');
  });
});

describe('OpenRouterLLMProvider', () => {
  it('selects OpenRouterLLMProvider and checks missing OPENROUTER_API_KEY gracefully', async () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://citeroad:citeroad@localhost:5432/citeroad',
      JWT_SECRET: 'test-jwt-secret',
      LLM_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: '',
    });

    expect(checkLlmStartup(config)).toEqual({
      configured: false,
      error: 'LLM key not configured',
    });

    const provider = createLLMProvider(config);
    expect(provider).toBeInstanceOf(OpenRouterLLMProvider);
    expect(provider.providerName).toBe('openrouter');
    expect(provider.isConfigured()).toBe(false);
    await expect(provider.embedTexts(['clause'])).rejects.toThrow(LlmKeyNotConfiguredError);
  });

  it('embeds batches with 429 retry, streams SSE chat, and validates chatJson with $0 cost on free models', async () => {
    let embedAttempts = 0;
    const sleepDelays: number[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/embeddings')) {
        embedAttempts += 1;
        if (embedAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[]; dimensions: number };
        return new Response(
          JSON.stringify({
            data: body.input.map((t, index) => ({
              index,
              embedding: deterministicHashEmbedding(t, body.dimensions),
            })),
            usage: { prompt_tokens: 42, total_tokens: 42 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
      if (body.stream) {
        const sse = [
          'data: {"choices":[{"delta":{"content":"Minimum "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"thickness is 50 mm."}}],"usage":{"prompt_tokens":20,"completion_tokens":8}}\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"relevant": true, "score": 0.9, "reason": "direct match"}\n```' } }],
          usage: { prompt_tokens: 30, completion_tokens: 12 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const provider = new OpenRouterLLMProvider({
      apiKey: 'test-or-key',
      chatModelName: 'nvidia/nemotron-3-ultra-550b-a55b:free',
      embedModelName: 'nvidia/nemotron-3.5-embed-1b:free',
      embeddingDim: 16,
      fetchFn: mockFetch,
    });

    const vecs = await provider.embedTexts(['clause 1', 'clause 2'], {
      batchSize: 2,
      initialDelayMs: 50,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });
    expect(embedAttempts).toBe(2);
    expect(sleepDelays).toEqual([50]);
    expect(vecs).toHaveLength(2);
    expect(vecs[0]).toEqual(deterministicHashEmbedding('clause 1', 16));

    const streamed: string[] = [];
    const gen = provider.chatStream([{ role: 'user', content: 'Thickness?' }]);
    while (true) {
      const next = await gen.next();
      if (next.done) {
        expect(next.value).toEqual({
          tokensIn: 20,
          tokensOut: 8,
          costUsd: 0,
          model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        });
        break;
      }
      streamed.push(next.value);
    }
    expect(streamed.join('')).toBe('Minimum thickness is 50 mm.');

    const structured = await provider.chatJson(
      [{ role: 'user', content: 'Grade chunk' }],
      z.object({ relevant: z.boolean(), score: z.number(), reason: z.string() }),
    );
    expect(structured).toEqual({ relevant: true, score: 0.9, reason: 'direct match' });
    expect(provider.getUsageSummary()).toEqual({
      tokensIn: 92,
      tokensOut: 20,
      costUsd: 0,
      calls: 3,
    });
  });
});
