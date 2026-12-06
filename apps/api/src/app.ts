import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { createAdminRouter } from './admin/routes.js';
import { createAuthRouter } from './auth/routes.js';
import {
  createChatRouter,
  createConversationsRouter,
  createMessagesRouter,
} from './chat/routes.js';
import { createChunksRouter } from './chunks/routes.js';
import { type DbPool, type DbQueryable, isDbPool } from './db/pool.js';
import { createDocumentsRouter, type JobQueueClient } from './documents/routes.js';
import type { runQueryGraph } from './graph/queryGraph.js';
import { LlmKeyNotConfiguredError, type LLMProvider } from './llm/types.js';
import { logger } from './logger.js';
import type { hybridSearch } from './modules/retrieval/index.js';

export interface CreateAppOptions {
  db?: DbQueryable | DbPool;
  jwtSecret?: string;
  llm?: LLMProvider;
  uploadDir?: string;
  jobQueue?: JobQueueClient;
  webOrigin?: string;
  embeddingDim?: number;
  relevanceThreshold?: number;
  loginRateLimitMax?: number;
  loginRateLimitWindowMs?: number;
  chatRateLimitMax?: number;
  chatRateLimitWindowMs?: number;
  runGraphFn?: typeof runQueryGraph;
  hybridSearchFn?: typeof hybridSearch;
  mountRoutes?: (app: Express) => void;
}

function createCorsMiddleware(webOrigin: string): RequestHandler {
  const allowedOrigins = new Set(
    webOrigin
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  );

  return (req, res, next) => {
    const requestOrigin = req.headers.origin;
    if (!requestOrigin) {
      next();
      return;
    }

    if (allowedOrigins.has(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }

      next();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.status(403).json({ error: 'Origin not allowed', code: 'CORS_FORBIDDEN' });
      return;
    }

    next();
  };
}

/**
 * Creates the Express application with security middleware, health, auth, documents, chat, chunks, and admin routes.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  if (options.llm) {
    app.locals.llm = options.llm;
  }

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(createCorsMiddleware(options.webOrigin ?? 'http://localhost:5173'));
  app.use(express.json({ limit: '1mb' }));
  app.use(
    rateLimit({
      windowMs: 60_000,
      limit: 600,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many requests', code: 'RATE_LIMITED' },
    }),
  );

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'citeroad-api',
      tagline: 'Every answer, cited to the page.',
      timestamp: new Date().toISOString(),
    });
  });

  if (options.db && options.jwtSecret) {
    app.use(
      '/api/auth',
      createAuthRouter({
        db: options.db,
        jwtSecret: options.jwtSecret,
        loginRateLimitMax: options.loginRateLimitMax,
        loginRateLimitWindowMs: options.loginRateLimitWindowMs,
      }),
    );

    if (options.uploadDir && options.jobQueue && isDbPool(options.db)) {
      app.use(
        '/api/documents',
        createDocumentsRouter({
          db: options.db,
          jwtSecret: options.jwtSecret,
          uploadDir: options.uploadDir,
          jobQueue: options.jobQueue,
        }),
      );
    }

    if (options.llm) {
      app.use(
        '/api/chat',
        createChatRouter({
          db: options.db,
          jwtSecret: options.jwtSecret,
          llm: options.llm,
          embeddingDim: options.embeddingDim,
          relevanceThreshold: options.relevanceThreshold,
          chatRateLimitMax: options.chatRateLimitMax,
          chatRateLimitWindowMs: options.chatRateLimitWindowMs,
          runGraphFn: options.runGraphFn,
          hybridSearchFn: options.hybridSearchFn,
        }),
      );
    }

    app.use(
      '/api/conversations',
      createConversationsRouter({
        db: options.db,
        jwtSecret: options.jwtSecret,
      }),
    );

    app.use(
      '/api/messages',
      createMessagesRouter({
        db: options.db,
        jwtSecret: options.jwtSecret,
      }),
    );

    app.use(
      '/api/chunks',
      createChunksRouter({
        db: options.db,
        jwtSecret: options.jwtSecret,
      }),
    );

    app.use(
      '/api/admin',
      createAdminRouter({
        db: options.db,
        jwtSecret: options.jwtSecret,
      }),
    );
  }

  options.mountRoutes?.(app);

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON request body', code: 'INVALID_JSON' });
      return;
    }

    if (err instanceof LlmKeyNotConfiguredError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }

    logger.error({ err }, 'Unhandled Express error');
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  };

  app.use(errorHandler);

  return app;
}
