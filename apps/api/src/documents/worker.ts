import type PgBoss from 'pg-boss';
import type { MigrationPool } from '../db/migrate.js';
import type { EmbedTextsOptions, LLMProvider } from '../llm/types.js';
import { logger } from '../logger.js';
import { chunkDocument, type DocumentChunk, type DocumentType } from '../modules/chunker/index.js';
import { embedChunkTexts, toPgVector } from '../modules/embeddings/index.js';
import { extractDocumentPages, type ExtractedPage } from '../modules/ocr/index.js';

export const INGEST_QUEUE = 'ingest-document';
export const INGEST_RETRY_LIMIT = 2;

export interface IngestJobPayload {
  documentId: number;
}

interface DocumentJobRow {
  id: number;
  file_path: string;
  doc_type: DocumentType;
  amends_clause: string | null;
}

export interface DocumentWorkerDeps {
  pool: MigrationPool;
  llm: LLMProvider;
  extractPages?: (filePath: string) => Promise<{ pageCount: number; pages: ExtractedPage[] }>;
  chunker?: (input: {
    pages: readonly ExtractedPage[];
    docType: DocumentType;
    amendsClause?: string | null;
  }) => DocumentChunk[];
  embedder?: (
    llm: LLMProvider,
    texts: string[],
    options?: EmbedTextsOptions,
  ) => Promise<number[][]>;
}

function toReadableFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cleaned = message.trim() || 'Unknown document ingestion error';
  return cleaned.slice(0, 1000);
}

/**
 * Processes a single document ingestion job:
 * 1. Marks status = 'processing' and extracts pages with pdfjs-dist (+ pdftoppm/tesseract OCR if <20 non-ws chars).
 * 2. Chunks pages using the pure chunker module.
 * 3. Embeds all chunk contents in batches.
 * 4. Inserts chunks and marks document 'ready' with page_count inside one transaction.
 * Any error sets status = 'failed' with a readable failure_reason and rethrows so pg-boss retries.
 */
export async function processDocumentJob(
  deps: DocumentWorkerDeps,
  documentId: number,
): Promise<void> {
  const extractPages = deps.extractPages ?? ((filePath: string) => extractDocumentPages(filePath));
  const runChunker = deps.chunker ?? chunkDocument;
  const runEmbedder =
    deps.embedder ??
    ((llm: LLMProvider, texts: string[], options?: EmbedTextsOptions) =>
      embedChunkTexts(llm, texts, options));

  try {
    const docResult = await deps.pool.query<DocumentJobRow>(
      'SELECT id, file_path, doc_type, amends_clause FROM documents WHERE id = $1',
      [documentId],
    );
    const doc = docResult.rows[0];
    if (!doc) {
      throw new Error(`Document ${documentId} not found`);
    }

    await deps.pool.query(
      `UPDATE documents
       SET status = 'processing', failure_reason = NULL, updated_at = NOW()
       WHERE id = $1`,
      [doc.id],
    );

    const { pageCount, pages } = await extractPages(doc.file_path);

    const chunks = runChunker({
      pages,
      docType: doc.doc_type,
      amendsClause: doc.amends_clause,
    });

    if (chunks.length === 0) {
      throw new Error('No extractable text or OCR content found in PDF');
    }

    const vectors = await runEmbedder(
      deps.llm,
      chunks.map((chunk) => chunk.content),
      {
        batchSize: 16,
        concurrency: 1,
        maxRetries: 6,
        initialDelayMs: 1500,
      },
    );
    if (vectors.length !== chunks.length) {
      throw new Error(
        `Embedding count mismatch: expected ${chunks.length}, received ${vectors.length}`,
      );
    }

    const client = await deps.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM chunks WHERE document_id = $1', [doc.id]);

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const vector = vectors[i]!;
        await client.query(
          `INSERT INTO chunks (
             document_id, page, clause_number, chunk_type, table_row,
             content, source_text, embedding, source
           )
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::vector, $9)`,
          [
            doc.id,
            chunk.page,
            chunk.clauseNumber,
            chunk.chunkType,
            chunk.tableRow !== null ? JSON.stringify(chunk.tableRow) : null,
            chunk.content,
            chunk.sourceText,
            toPgVector(vector),
            chunk.source,
          ],
        );
      }

      await client.query(
        `UPDATE documents
         SET status = 'ready', page_count = $2, failure_reason = NULL, updated_at = NOW()
         WHERE id = $1`,
        [doc.id, pageCount],
      );

      await client.query('COMMIT');
      logger.info(
        { documentId: doc.id, pageCount, chunkCount: chunks.length },
        'Document ingestion completed',
      );
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    const failureReason = toReadableFailureReason(err);
    await deps.pool
      .query(
        `UPDATE documents
         SET status = 'failed', failure_reason = $2, updated_at = NOW()
         WHERE id = $1`,
        [documentId, failureReason],
      )
      .catch((updateErr: unknown) => {
        logger.error({ err: updateErr, documentId }, 'Failed to persist document failure_reason');
      });

    logger.error({ err, documentId, failureReason }, 'Document ingestion failed');
    throw err;
  }
}

/**
 * Registers the pg-boss queue (with 2 retries) and worker handler for document ingestion.
 */
export async function registerDocumentWorker(
  boss: PgBoss,
  deps: DocumentWorkerDeps,
): Promise<string> {
  await boss.createQueue(INGEST_QUEUE, {
    name: INGEST_QUEUE,
    retryLimit: INGEST_RETRY_LIMIT,
    retryDelay: 5,
    retryBackoff: true,
  });

  return boss.work<IngestJobPayload>(INGEST_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processDocumentJob(deps, job.data.documentId);
    }
  });
}
