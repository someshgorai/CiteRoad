import { Router } from 'express';
import { requireAuth } from '../auth/middleware.js';
import type { DbQueryable } from '../db/pool.js';
import { accessWhereClause } from '../modules/retrieval/index.js';

export interface ChunksRouterDeps {
  db: DbQueryable;
  jwtSecret: string;
}

interface ChunkLookupRow {
  id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  content: string;
  source_text: string | null;
  source: 'text' | 'ocr';
}

/**
 * Builds `/api/chunks` router (`GET /:id`) strictly enforcing `accessWhereClause(ctx)`.
 */
export function createChunksRouter(deps: ChunksRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });

  router.get('/:id', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid chunk id', code: 'VALIDATION_ERROR' });
        return;
      }

      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const chunkId = Number(rawId);
      const access = accessWhereClause(ctx, 'd', 2);
      const result = await deps.db.query<ChunkLookupRow>(
        `SELECT
           c.id,
           c.document_id,
           d.title AS document_title,
           c.page,
           c.clause_number,
           c.chunk_type,
           c.content,
           c.source_text,
           c.source
         FROM chunks c
         INNER JOIN documents d ON d.id = c.document_id
         WHERE c.id = $1 AND ${access.sql}`,
        [chunkId, ...access.params],
      );

      const chunk = result.rows[0];
      if (!chunk) {
        res.status(404).json({ error: 'Chunk not found', code: 'NOT_FOUND' });
        return;
      }

      res.status(200).json({
        id: chunk.id,
        document_id: chunk.document_id,
        document_title: chunk.document_title,
        page: chunk.page,
        clause_number: chunk.clause_number,
        chunk_type: chunk.chunk_type,
        text: chunk.source_text ?? chunk.content,
        source_text: chunk.source_text,
        content: chunk.content,
        source: chunk.source,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
