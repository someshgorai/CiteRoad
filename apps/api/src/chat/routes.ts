import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../auth/middleware.js';
import type { DbQueryable } from '../db/pool.js';
import { NOT_FOUND_ANSWER, runQueryGraph } from '../graph/queryGraph.js';
import { FakeLLM } from '../llm/fake.js';
import { type ChatMessage, LlmKeyNotConfiguredError, type LLMProvider } from '../llm/types.js';
import { logger } from '../logger.js';
import { containsDevanagari, translateHindiForRetrieval } from '../modules/language/index.js';
import { hybridSearch } from '../modules/retrieval/index.js';

export const chatStreamBodySchema = z.object({
  conversationId: z.number().int().positive().optional(),
  question: z.string().trim().min(1, 'question is required').max(4000),
  asOnDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'asOnDate must use YYYY-MM-DD format')
    .refine((value) => {
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
    }, 'Invalid calendar date')
    .optional(),
});

export const retrieveBodySchema = z.object({
  question: z.string().trim().min(1, 'question is required').max(4000),
  topK: z.number().int().min(1).max(20).optional().default(5),
  mode: z.enum(['hybrid', 'vector', 'keyword']).optional().default('hybrid'),
  asOnDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'asOnDate must use YYYY-MM-DD format')
    .refine((value) => {
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
    }, 'Invalid calendar date')
    .optional(),
});

export const feedbackBodySchema = z.object({
  rating: z.enum(['up', 'down']),
  comment: z.string().trim().max(2000).optional(),
});

export interface ChatRouterDeps {
  db: DbQueryable;
  jwtSecret: string;
  llm: LLMProvider;
  embeddingDim?: number;
  relevanceThreshold?: number;
  chatRateLimitMax?: number;
  chatRateLimitWindowMs?: number;
  runGraphFn?: typeof runQueryGraph;
  hybridSearchFn?: typeof hybridSearch;
}

export interface ConversationsRouterDeps {
  db: DbQueryable;
  jwtSecret: string;
}

interface ConversationRow {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  role: 'user' | 'assistant';
  content: string;
  citations: unknown;
  answer_meta: unknown;
  created_at: string;
}

interface HistoryRow {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Builds `/api/chat` router (`POST /stream` SSE).
 */
export function createChatRouter(deps: ChatRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });
  const executeGraph = deps.runGraphFn ?? runQueryGraph;
  const runHybridSearch = deps.hybridSearchFn ?? hybridSearch;
  const fallbackEmbedder = new FakeLLM({ embeddingDim: deps.embeddingDim ?? 768 });

  router.post('/retrieve', auth, async (req, res, next) => {
    try {
      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const parsed = retrieveBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid retrieve request',
          code: 'VALIDATION_ERROR',
          issues: parsed.error.issues,
        });
        return;
      }

      const llmConfigured = deps.llm.isConfigured();
      const retrievalLlm = llmConfigured ? deps.llm : fallbackEmbedder;
      const activeDate = parsed.data.asOnDate ?? new Date().toISOString().slice(0, 10);
      let searchQuery = parsed.data.question;
      if (llmConfigured && containsDevanagari(searchQuery)) {
        searchQuery = await translateHindiForRetrieval({
          question: searchQuery,
          llm: deps.llm,
        });
      }
      const chunks = await runHybridSearch(searchQuery, ctx, {
        db: deps.db,
        llm: retrievalLlm,
        asOnDate: activeDate,
        topK: parsed.data.topK,
        mode: parsed.data.mode,
      });

      res.status(200).json({
        chunks: chunks.slice(0, parsed.data.topK),
        llmConfigured,
        activeDate,
        searchQuery,
      });
    } catch (err) {
      next(err);
    }
  });

  const chatLimiter = rateLimit({
    windowMs: deps.chatRateLimitWindowMs ?? 60_000,
    limit: deps.chatRateLimitMax ?? 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many chat requests, please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  router.post('/stream', auth, chatLimiter, async (req, res, next) => {
    try {
      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const parsed = chatStreamBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid chat request',
          code: 'VALIDATION_ERROR',
          issues: parsed.error.issues,
        });
        return;
      }

      const { question, asOnDate } = parsed.data;
      let conversationId = parsed.data.conversationId;
      let history: ChatMessage[] = [];

      if (conversationId !== undefined) {
        const convCheck = await deps.db.query<ConversationRow>(
          'SELECT id, user_id, title, created_at FROM conversations WHERE id = $1 AND user_id = $2',
          [conversationId, ctx.userId],
        );
        if (convCheck.rows.length === 0) {
          res.status(404).json({ error: 'Conversation not found', code: 'NOT_FOUND' });
          return;
        }

        // Load last 6 turns (12 messages) chronologically
        const histRes = await deps.db.query<HistoryRow>(
          `SELECT role, content
           FROM (
             SELECT id, role, content, created_at
             FROM messages
             WHERE conversation_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT 12
           ) recent
           ORDER BY created_at ASC, id ASC`,
          [conversationId],
        );
        history = histRes.rows.map((row) => ({ role: row.role, content: row.content }));
      } else {
        const title = question.slice(0, 80);
        const convInsert = await deps.db.query<{ id: number }>(
          'INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id',
          [ctx.userId, title],
        );
        const createdConv = convInsert.rows[0];
        if (!createdConv) {
          res.status(500).json({ error: 'Failed to create conversation', code: 'INTERNAL_ERROR' });
          return;
        }
        conversationId = createdConv.id;
      }

      await deps.db.query<{ id: number }>(
        `INSERT INTO messages (conversation_id, role, content)
         VALUES ($1, 'user', $2)
         RETURNING id`,
        [conversationId, question],
      );

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      let closed = false;
      req.on('close', () => {
        closed = true;
      });

      const sendEvent = (event: string, data: unknown): void => {
        if (closed || res.writableEnded) {
          return;
        }
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent('meta', { conversationId });

      try {
        let emittedTokenCount = 0;

        const finalState = await executeGraph(
          {
            db: deps.db,
            llm: deps.llm,
            relevanceThreshold: deps.relevanceThreshold,
            onToken: (token) => {
              emittedTokenCount += 1;
              sendEvent('token', { token });
            },
          },
          {
            ctx,
            question,
            history,
            asOnDate,
          },
        );

        if (finalState.outcome === 'not_found' && emittedTokenCount === 0) {
          sendEvent('token', { token: NOT_FOUND_ANSWER });
        }

        const assistantContent =
          finalState.answerSegments.map((seg) => seg.text).join('\n\n') || NOT_FOUND_ANSWER;

        const activeDate =
          finalState.activeDate ?? asOnDate ?? new Date().toISOString().slice(0, 10);
        const conflict = finalState.conflict?.detected ? finalState.conflict : null;

        sendEvent('citations', {
          citations: finalState.citations,
          matchedRows: finalState.matchedRows ?? [],
          suggestions: finalState.suggestions,
          changedNote: finalState.changedNote,
          segments: finalState.answerSegments,
          activeDate,
          conflict,
        });

        const answerMeta = {
          segments: finalState.answerSegments,
          matchedRows: finalState.matchedRows ?? [],
          changedNote: finalState.changedNote,
          suggestions: finalState.suggestions,
          activeDate,
          conflict,
          outcome: finalState.outcome,
          usage: finalState.usage,
        };

        const msgInsert = await deps.db.query<{ id: number }>(
          `INSERT INTO messages (conversation_id, role, content, citations, answer_meta)
           VALUES ($1, 'assistant', $2, $3::jsonb, $4::jsonb)
           RETURNING id`,
          [
            conversationId,
            assistantContent,
            JSON.stringify(finalState.citations),
            JSON.stringify(answerMeta),
          ],
        );

        const assistantMessageId = msgInsert.rows[0]?.id ?? null;
        const retrievedIds = finalState.retrieved.map((r) => r.id);

        const stageLatencies = finalState.stageLatencies ?? {
          rewrite: 0,
          retrieve: 0,
          grade: 0,
          generate: 0,
        };

        await deps.db.query(
          `INSERT INTO query_log (
             user_id, conversation_id, question, rewritten_question,
             latency_ms, stage_latencies, tokens_in, tokens_out, cost_usd,
             retrieved_chunk_ids, outcome
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::int[], $11)`,
          [
            ctx.userId,
            conversationId,
            question,
            finalState.standalone || question,
            finalState.usage.latencyMs,
            JSON.stringify(stageLatencies),
            finalState.usage.tokensIn,
            finalState.usage.tokensOut,
            finalState.usage.costUsd,
            retrievedIds,
            finalState.outcome,
          ],
        );

        sendEvent('done', {
          messageId: assistantMessageId,
          outcome: finalState.outcome,
          latency_ms: finalState.usage.latencyMs,
        });
      } catch (streamErr) {
        logger.error({ err: streamErr, conversationId }, 'Chat SSE stream error');
        if (streamErr instanceof LlmKeyNotConfiguredError) {
          sendEvent('error', {
            error: streamErr.message,
            code: 'LLM_KEY_NOT_CONFIGURED',
          });
        } else {
          sendEvent('error', {
            error: 'Failed to generate answer',
            code: 'CHAT_STREAM_ERROR',
          });
        }
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Builds `/api/conversations` router (`GET /`, `GET /:id/messages`).
 */
export function createConversationsRouter(deps: ConversationsRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });

  router.get('/', auth, async (req, res, next) => {
    try {
      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const result = await deps.db.query<ConversationRow>(
        `SELECT id, user_id, title, created_at
         FROM conversations
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC`,
        [ctx.userId],
      );

      res.status(200).json({ conversations: result.rows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/messages', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid conversation id', code: 'VALIDATION_ERROR' });
        return;
      }

      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const conversationId = Number(rawId);
      const convCheck = await deps.db.query<{ id: number }>(
        'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
        [conversationId, ctx.userId],
      );
      if (convCheck.rows.length === 0) {
        res.status(404).json({ error: 'Conversation not found', code: 'NOT_FOUND' });
        return;
      }

      const messagesRes = await deps.db.query<MessageRow>(
        `SELECT id, conversation_id, role, content, citations, answer_meta, created_at
         FROM messages
         WHERE conversation_id = $1
         ORDER BY created_at ASC, id ASC`,
        [conversationId],
      );

      res.status(200).json({
        conversationId,
        messages: messagesRes.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Builds `/api/messages` router (`POST /:id/feedback`).
 */
export function createMessagesRouter(deps: ConversationsRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });

  router.post('/:id/feedback', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid message id', code: 'VALIDATION_ERROR' });
        return;
      }

      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const parsed = feedbackBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid feedback payload',
          code: 'VALIDATION_ERROR',
          issues: parsed.error.issues,
        });
        return;
      }

      const messageId = Number(rawId);
      const ownershipRes = await deps.db.query<{ id: number; user_id: number }>(
        `SELECT m.id, c.user_id
         FROM messages m
         INNER JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = $1`,
        [messageId],
      );

      const ownerRow = ownershipRes.rows[0];
      if (!ownerRow) {
        res.status(404).json({ error: 'Message not found', code: 'NOT_FOUND' });
        return;
      }

      if (ownerRow.user_id !== ctx.userId) {
        res.status(403).json({
          error: 'Forbidden: cannot submit feedback on another user conversation',
          code: 'FORBIDDEN',
        });
        return;
      }

      const insertRes = await deps.db.query<{
        id: number;
        message_id: number;
        user_id: number;
        rating: 'up' | 'down';
        comment: string | null;
        created_at: string;
      }>(
        `INSERT INTO feedback (message_id, user_id, rating, comment)
         VALUES ($1, $2, $3, $4)
         RETURNING id, message_id, user_id, rating, comment, created_at`,
        [messageId, ctx.userId, parsed.data.rating, parsed.data.comment ?? null],
      );

      res.status(201).json({ feedback: insertRes.rows[0] });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
