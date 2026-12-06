import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { type RequestHandler, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { requireAuth, requireRole } from '../auth/middleware.js';
import type { DbPool } from '../db/pool.js';
import { logger } from '../logger.js';
import { accessWhereClause } from '../modules/retrieval/index.js';
import { INGEST_QUEUE, INGEST_RETRY_LIMIT } from './worker.js';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

export interface JobQueueClient {
  send(
    name: string,
    data: object,
    options?: {
      retryLimit?: number;
      retryDelay?: number;
      retryBackoff?: boolean;
    },
  ): Promise<string | null>;
}

export interface DocumentRow {
  id: number;
  title: string;
  doc_type: 'contract' | 'spec' | 'quality_manual' | 'circular' | 'minutes' | 'other';
  issue_date: string | null;
  effective_date: string | null;
  package_code: string;
  amends_document_id: number | null;
  amends_clause: string | null;
  version: number;
  status: 'queued' | 'processing' | 'ready' | 'failed' | 'superseded';
  failure_reason: string | null;
  file_path: string;
  page_count: number | null;
  replaced_by: number | null;
  uploaded_by: number | null;
  created_at: string;
  updated_at: string;
}

export type DocumentVersionRow = Omit<DocumentRow, 'file_path'>;

export interface DocumentsRouterDeps {
  db: DbPool;
  jwtSecret: string;
  uploadDir: string;
  jobQueue: JobQueueClient;
}

class InvalidMimeTypeError extends Error {
  constructor() {
    super('Only application/pdf files are allowed');
    this.name = 'InvalidMimeTypeError';
  }
}

class HttpRouteError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const emptyToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string' && val.trim() === '') {
    return undefined;
  }
  return val;
};

const optionalIsoDateSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must use YYYY-MM-DD format')
    .refine((value) => {
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
    }, 'Invalid calendar date')
    .optional(),
);

export const uploadDocumentBodySchema = z
  .object({
    title: z.string().trim().min(1, 'title is required'),
    doc_type: z.enum(['contract', 'spec', 'quality_manual', 'circular', 'minutes', 'other']),
    issue_date: optionalIsoDateSchema,
    effective_date: optionalIsoDateSchema,
    package_code: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default('all'),
    ),
    amends_document_id: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().positive().optional(),
    ),
    amends_clause: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).optional(),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.doc_type === 'circular') {
      if (data.amends_document_id === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['amends_document_id'],
          message: 'amends_document_id is required when doc_type is circular',
        });
      }
      if (data.amends_clause === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['amends_clause'],
          message: 'amends_clause is required when doc_type is circular',
        });
      }
    } else {
      if (data.amends_document_id !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['amends_document_id'],
          message: 'amends_document_id is only allowed when doc_type is circular',
        });
      }
      if (data.amends_clause !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['amends_clause'],
          message: 'amends_clause is only allowed when doc_type is circular',
        });
      }
    }
  });

export const replaceDocumentBodySchema = z.object({
  title: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  doc_type: z.preprocess(
    emptyToUndefined,
    z.enum(['contract', 'spec', 'quality_manual', 'circular', 'minutes', 'other']).optional(),
  ),
  issue_date: optionalIsoDateSchema,
  effective_date: optionalIsoDateSchema,
  package_code: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  amends_document_id: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
  amends_clause: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
});

async function safeUnlink(filePath: string | undefined): Promise<void> {
  if (!filePath) {
    return;
  }
  try {
    await fsp.unlink(filePath);
  } catch {
    // Ignore cleanup errors when file was never created or already removed
  }
}

async function hasPdfMagicHeader(filePath: string): Promise<boolean> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(5);
    const { bytesRead } = await handle.read(buf, 0, 5, 0);
    return bytesRead === 5 && buf.toString('ascii') === '%PDF-';
  } finally {
    await handle.close();
  }
}

function createPdfUploadMiddleware(uploadDir: string): RequestHandler {
  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      try {
        fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
      } catch (err) {
        cb(err instanceof Error ? err : new Error(String(err)), uploadDir);
      }
    },
    filename(_req, _file, cb) {
      cb(null, `${randomUUID()}.pdf`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter(_req, file, cb) {
      if (file.mimetype !== 'application/pdf') {
        cb(new InvalidMimeTypeError());
        return;
      }
      cb(null, true);
    },
  }).single('file');

  return (req, res, next) => {
    upload(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }

      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'PDF file exceeds 50 MB limit' });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }

      if (err instanceof InvalidMimeTypeError) {
        res.status(400).json({ error: err.message });
        return;
      }

      next(err);
    });
  };
}

/**
 * Builds the documents API router:
 * - POST /api/documents (admin multipart PDF upload + pg-boss enqueue)
 * - POST /api/documents/:id/replace (admin multipart atomic replacement + circular re-pointing)
 * - GET /api/documents (admin list with status & failure_reason)
 * - GET /api/documents/:id/status (authenticated status lookup)
 * - GET /api/documents/:id/versions (authenticated version chain lookup)
 */
export function createDocumentsRouter(deps: DocumentsRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });
  const uploadPdf = createPdfUploadMiddleware(deps.uploadDir);

  router.post('/', auth, requireRole('admin'), uploadPdf, async (req, res, next) => {
    const uploadedFilePath = req.file?.path;

    try {
      if (!req.file || !uploadedFilePath) {
        res.status(400).json({ error: 'PDF file field "file" is required' });
        return;
      }

      const isPdf = await hasPdfMagicHeader(uploadedFilePath);
      if (!isPdf) {
        await safeUnlink(uploadedFilePath);
        res.status(400).json({ error: 'Uploaded file is not a valid PDF' });
        return;
      }

      const parsed = uploadDocumentBodySchema.safeParse(req.body);
      if (!parsed.success) {
        await safeUnlink(uploadedFilePath);
        res.status(400).json({
          error: 'Invalid document metadata',
          issues: parsed.error.issues,
        });
        return;
      }

      const input = parsed.data;

      if (input.package_code !== 'all') {
        const pkgCheck = await deps.db.query<{ code: string }>(
          'SELECT code FROM packages WHERE code = $1',
          [input.package_code],
        );
        if (pkgCheck.rows.length === 0) {
          await safeUnlink(uploadedFilePath);
          res.status(400).json({ error: `Unknown package_code: ${input.package_code}` });
          return;
        }
      }

      if (input.amends_document_id !== undefined) {
        const docCheck = await deps.db.query<{ id: number }>(
          'SELECT id FROM documents WHERE id = $1',
          [input.amends_document_id],
        );
        if (docCheck.rows.length === 0) {
          await safeUnlink(uploadedFilePath);
          res.status(400).json({
            error: `Referenced amends_document_id does not exist: ${input.amends_document_id}`,
          });
          return;
        }
      }

      const storedPath = path.resolve(uploadedFilePath);
      const insertResult = await deps.db.query<DocumentRow>(
        `INSERT INTO documents (
           title, doc_type, issue_date, effective_date, package_code,
           amends_document_id, amends_clause, status, file_path, uploaded_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9)
         RETURNING id, title, doc_type, issue_date, effective_date, package_code,
                   amends_document_id, amends_clause, version, status, failure_reason,
                   file_path, page_count, replaced_by, uploaded_by, created_at, updated_at`,
        [
          input.title,
          input.doc_type,
          input.issue_date ?? null,
          input.effective_date ?? null,
          input.package_code,
          input.amends_document_id ?? null,
          input.amends_clause ?? null,
          storedPath,
          req.accessContext?.userId ?? null,
        ],
      );

      const document = insertResult.rows[0];
      if (!document) {
        await safeUnlink(uploadedFilePath);
        res.status(500).json({ error: 'Failed to persist document record' });
        return;
      }

      let jobId: string | null = null;
      try {
        jobId = await deps.jobQueue.send(
          INGEST_QUEUE,
          { documentId: document.id },
          { retryLimit: INGEST_RETRY_LIMIT, retryDelay: 5, retryBackoff: true },
        );
      } catch (enqueueErr) {
        logger.error({ err: enqueueErr, documentId: document.id }, 'Failed to enqueue ingestion job');
        await deps.db.query(
          `UPDATE documents
           SET status = 'failed', failure_reason = $2, updated_at = NOW()
           WHERE id = $1`,
          [document.id, 'Failed to enqueue ingestion job'],
        );
        next(enqueueErr);
        return;
      }

      res.status(201).json({ document, jobId });
    } catch (err) {
      await safeUnlink(uploadedFilePath);
      next(err);
    }
  });

  router.post('/:id/replace', auth, requireRole('admin'), uploadPdf, async (req, res, next) => {
    const uploadedFilePath = req.file?.path;

    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        await safeUnlink(uploadedFilePath);
        res.status(400).json({ error: 'Invalid document id' });
        return;
      }
      const oldDocumentId = Number(rawId);

      if (!req.file || !uploadedFilePath) {
        res.status(400).json({ error: 'PDF file field "file" is required' });
        return;
      }

      const isPdf = await hasPdfMagicHeader(uploadedFilePath);
      if (!isPdf) {
        await safeUnlink(uploadedFilePath);
        res.status(400).json({ error: 'Uploaded file is not a valid PDF' });
        return;
      }

      const parsed = replaceDocumentBodySchema.safeParse(req.body);
      if (!parsed.success) {
        await safeUnlink(uploadedFilePath);
        res.status(400).json({
          error: 'Invalid document metadata',
          issues: parsed.error.issues,
        });
        return;
      }
      const overrides = parsed.data;
      const storedPath = path.resolve(uploadedFilePath);

      const client = await deps.db.connect();
      let newDocument: DocumentRow;

      try {
        await client.query('BEGIN');

        const oldResult = await client.query<DocumentRow>(
          `SELECT id, title, doc_type, issue_date, effective_date, package_code,
                  amends_document_id, amends_clause, version, status, failure_reason,
                  file_path, page_count, replaced_by, uploaded_by, created_at, updated_at
           FROM documents
           WHERE id = $1
           FOR UPDATE`,
          [oldDocumentId],
        );

        const oldDoc = oldResult.rows[0];
        if (!oldDoc) {
          throw new HttpRouteError(404, 'Document not found');
        }

        if (oldDoc.status === 'superseded' || oldDoc.replaced_by !== null) {
          throw new HttpRouteError(409, 'Document has already been superseded');
        }

        const effectiveTitle = overrides.title ?? oldDoc.title;
        const effectiveDocType = overrides.doc_type ?? oldDoc.doc_type;
        const effectiveIssueDate =
          overrides.issue_date !== undefined ? overrides.issue_date : oldDoc.issue_date;
        const effectiveEffectiveDate =
          overrides.effective_date !== undefined ? overrides.effective_date : oldDoc.effective_date;
        const effectivePackageCode = overrides.package_code ?? oldDoc.package_code;

        if (effectivePackageCode !== 'all') {
          const pkgCheck = await client.query<{ code: string }>(
            'SELECT code FROM packages WHERE code = $1',
            [effectivePackageCode],
          );
          if (pkgCheck.rows.length === 0) {
            throw new HttpRouteError(400, `Unknown package_code: ${effectivePackageCode}`);
          }
        }

        let effectiveAmendsDocumentId: number | null = null;
        let effectiveAmendsClause: string | null = null;

        if (effectiveDocType === 'circular') {
          effectiveAmendsDocumentId = overrides.amends_document_id ?? oldDoc.amends_document_id;
          effectiveAmendsClause = overrides.amends_clause ?? oldDoc.amends_clause;

          if (effectiveAmendsDocumentId === null || effectiveAmendsClause === null) {
            throw new HttpRouteError(
              400,
              'amends_document_id and amends_clause are required when doc_type is circular',
            );
          }

          const targetCheck = await client.query<{ id: number }>(
            'SELECT id FROM documents WHERE id = $1',
            [effectiveAmendsDocumentId],
          );
          if (targetCheck.rows.length === 0) {
            throw new HttpRouteError(
              400,
              `Referenced amends_document_id does not exist: ${effectiveAmendsDocumentId}`,
            );
          }
        } else if (
          overrides.amends_document_id !== undefined ||
          overrides.amends_clause !== undefined
        ) {
          throw new HttpRouteError(
            400,
            'amends_document_id and amends_clause are only allowed when doc_type is circular',
          );
        }

        // 1. Delete old document's chunks immediately so it can never be retrieved.
        await client.query('DELETE FROM chunks WHERE document_id = $1', [oldDoc.id]);

        // 2. Insert replacement document row at version + 1 with status = 'queued'.
        const insertResult = await client.query<DocumentRow>(
          `INSERT INTO documents (
             title, doc_type, issue_date, effective_date, package_code,
             amends_document_id, amends_clause, version, status, file_path, uploaded_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $10)
           RETURNING id, title, doc_type, issue_date, effective_date, package_code,
                     amends_document_id, amends_clause, version, status, failure_reason,
                     file_path, page_count, replaced_by, uploaded_by, created_at, updated_at`,
          [
            effectiveTitle,
            effectiveDocType,
            effectiveIssueDate,
            effectiveEffectiveDate,
            effectivePackageCode,
            effectiveAmendsDocumentId,
            effectiveAmendsClause,
            oldDoc.version + 1,
            storedPath,
            req.accessContext?.userId ?? null,
          ],
        );

        const inserted = insertResult.rows[0];
        if (!inserted) {
          throw new HttpRouteError(500, 'Failed to create replacement document record');
        }
        newDocument = inserted;

        // 3. Mark old row superseded and link old.replaced_by = new.id (audit PDF remains on disk).
        await client.query(
          `UPDATE documents
           SET status = 'superseded',
               replaced_by = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [oldDoc.id, newDocument.id],
        );

        // 4. Re-point any circulars amending the old document to the replacement document (same clause).
        await client.query(
          `UPDATE documents
           SET amends_document_id = $2,
               updated_at = NOW()
           WHERE amends_document_id = $1 AND id <> $2`,
          [oldDoc.id, newDocument.id],
        );

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        await safeUnlink(uploadedFilePath);
        if (txErr instanceof HttpRouteError) {
          res.status(txErr.statusCode).json({ error: txErr.message });
          return;
        }
        throw txErr;
      } finally {
        client.release();
      }

      let jobId: string | null = null;
      try {
        jobId = await deps.jobQueue.send(
          INGEST_QUEUE,
          { documentId: newDocument.id },
          { retryLimit: INGEST_RETRY_LIMIT, retryDelay: 5, retryBackoff: true },
        );
      } catch (enqueueErr) {
        logger.error(
          { err: enqueueErr, documentId: newDocument.id },
          'Failed to enqueue replacement ingestion job',
        );
        await deps.db.query(
          `UPDATE documents
           SET status = 'failed', failure_reason = $2, updated_at = NOW()
           WHERE id = $1`,
          [newDocument.id, 'Failed to enqueue ingestion job'],
        );
        next(enqueueErr);
        return;
      }

      res.status(201).json({
        document: newDocument,
        supersededDocumentId: oldDocumentId,
        jobId,
      });
    } catch (err) {
      await safeUnlink(uploadedFilePath);
      next(err);
    }
  });

  router.get('/', auth, requireRole('admin'), async (_req, res, next) => {
    try {
      const result = await deps.db.query<DocumentRow>(
        `SELECT id, title, doc_type, issue_date, effective_date, package_code,
                amends_document_id, amends_clause, version, status, failure_reason,
                file_path, page_count, replaced_by, uploaded_by, created_at, updated_at
         FROM documents
         ORDER BY created_at DESC, id DESC`,
      );
      res.status(200).json({ documents: result.rows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/versions', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid document id' });
        return;
      }

      const documentId = Number(rawId);
      const result = await deps.db.query<DocumentVersionRow>(
        `WITH RECURSIVE ancestors AS (
           SELECT id, title, doc_type, issue_date, effective_date, package_code,
                  amends_document_id, amends_clause, version, status, failure_reason,
                  page_count, replaced_by, uploaded_by, created_at, updated_at
           FROM documents
           WHERE id = $1
           UNION
           SELECT d.id, d.title, d.doc_type, d.issue_date, d.effective_date, d.package_code,
                  d.amends_document_id, d.amends_clause, d.version, d.status, d.failure_reason,
                  d.page_count, d.replaced_by, d.uploaded_by, d.created_at, d.updated_at
           FROM documents d
           INNER JOIN ancestors a ON d.replaced_by = a.id
         ),
         descendants AS (
           SELECT id, title, doc_type, issue_date, effective_date, package_code,
                  amends_document_id, amends_clause, version, status, failure_reason,
                  page_count, replaced_by, uploaded_by, created_at, updated_at
           FROM documents
           WHERE id = $1
           UNION
           SELECT d.id, d.title, d.doc_type, d.issue_date, d.effective_date, d.package_code,
                  d.amends_document_id, d.amends_clause, d.version, d.status, d.failure_reason,
                  d.page_count, d.replaced_by, d.uploaded_by, d.created_at, d.updated_at
           FROM documents d
           INNER JOIN descendants desc_node ON d.id = desc_node.replaced_by
         )
         SELECT * FROM ancestors
         UNION
         SELECT * FROM descendants
         ORDER BY version ASC, id ASC`,
        [documentId],
      );

      if (result.rows.length === 0) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      const targetDoc = result.rows.find((row) => row.id === documentId);
      const ctx = req.accessContext;
      if (
        targetDoc &&
        ctx?.role === 'engineer' &&
        targetDoc.package_code !== 'all' &&
        !ctx.packages.includes(targetDoc.package_code)
      ) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      res.status(200).json({
        documentId,
        versions: result.rows,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/status', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid document id' });
        return;
      }

      const documentId = Number(rawId);
      const result = await deps.db.query<{
        id: number;
        title: string;
        package_code: string;
        status: DocumentRow['status'];
        failure_reason: string | null;
        page_count: number | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, title, package_code, status, failure_reason, page_count, created_at, updated_at
         FROM documents
         WHERE id = $1`,
        [documentId],
      );

      const doc = result.rows[0];
      if (!doc) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      const ctx = req.accessContext;
      if (
        ctx?.role === 'engineer' &&
        doc.package_code !== 'all' &&
        !ctx.packages.includes(doc.package_code)
      ) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      res.status(200).json({
        id: doc.id,
        title: doc.title,
        status: doc.status,
        failure_reason: doc.failure_reason,
        page_count: doc.page_count,
        created_at: doc.created_at,
        updated_at: doc.updated_at,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/file', auth, async (req, res, next) => {
    try {
      const rawId = req.params.id ?? '';
      if (!/^\d+$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid document id', code: 'VALIDATION_ERROR' });
        return;
      }

      const ctx = req.accessContext;
      if (!ctx) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      const documentId = Number(rawId);
      const access = accessWhereClause(ctx, 'd', 2);
      const result = await deps.db.query<{
        id: number;
        title: string;
        file_path: string;
      }>(
        `SELECT d.id, d.title, d.file_path
         FROM documents d
         WHERE d.id = $1 AND ${access.sql}`,
        [documentId, ...access.params],
      );

      const doc = result.rows[0];
      if (!doc) {
        // Always 404 (not 403) so existence of unauthorized/superseded docs is never revealed.
        res.status(404).json({ error: 'Document not found', code: 'NOT_FOUND' });
        return;
      }

      try {
        await fsp.access(doc.file_path);
      } catch {
        res.status(404).json({ error: 'Document not found', code: 'NOT_FOUND' });
        return;
      }

      const safeFileName = `${doc.title.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'document'}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${safeFileName}"`);

      const stream = fs.createReadStream(doc.file_path);
      stream.on('error', (streamErr) => {
        if (!res.headersSent) {
          next(streamErr);
        } else {
          res.destroy(streamErr);
        }
      });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
