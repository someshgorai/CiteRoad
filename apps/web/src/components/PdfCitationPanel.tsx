import { useCallback, useEffect, useRef, useState } from 'react';
import { Document, Page } from 'react-pdf';
import 'react-pdf/dist/esm/pdf.worker.entry.js';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import {
  ApiRequestError,
  type ChunkDetail,
  fetchChunkDetail,
  fetchDocumentPdfBlobUrl,
} from '../api/client';
import { useAuth } from '../context/AuthContext';
import { findHighlightSpanIndices } from '../utils/highlightMatch';

export interface ActiveCitationTarget {
  chunkId: number;
  documentId: number;
  documentTitle: string;
  page: number;
  clauseNumber: string | null;
  quote: string;
}

interface PdfCitationPanelProps {
  target: ActiveCitationTarget | null;
  onClose: () => void;
}

export function PdfCitationPanel({ target, onClose }: PdfCitationPanelProps) {
  const { token } = useAuth();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pageContainerRef = useRef<HTMLDivElement | null>(null);

  const [chunkDetail, setChunkDetail] = useState<ChunkDetail | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [scale, setScale] = useState<number>(1.0);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [highlightMode, setHighlightMode] = useState<'quote' | 'clause_fallback' | 'none'>('none');

  useEffect(() => {
    if (!target) {
      return;
    }

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [target, onClose]);

  useEffect(() => {
    if (!target || !token) {
      return;
    }

    setCurrentPage(target.page);
    setError(null);
    setLoading(true);
    setChunkDetail(null);
    setHighlightMode('none');

    const controller = new AbortController();
    let createdBlobUrl: string | null = null;

    Promise.all([
      fetchChunkDetail(token, target.chunkId),
      fetchDocumentPdfBlobUrl(token, target.documentId, controller.signal),
    ])
      .then(([chunk, blobUrl]) => {
        if (controller.signal.aborted) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        createdBlobUrl = blobUrl;
        setChunkDetail(chunk);
        setPdfUrl((prev) => {
          if (prev) {
            URL.revokeObjectURL(prev);
          }
          return blobUrl;
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof ApiRequestError) {
          setError(err.message);
        } else {
          setError('Unable to load referenced PDF document.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
      if (createdBlobUrl) {
        URL.revokeObjectURL(createdBlobUrl);
      }
    };
  }, [target, token]);

  const applyTextLayerHighlight = useCallback(() => {
    const pageEl = pageContainerRef.current;
    if (!pageEl || !target) {
      return;
    }

    const spans = Array.from(
      pageEl.querySelectorAll<HTMLSpanElement>('.react-pdf__Page__textContent span'),
    );

    for (const span of spans) {
      span.classList.remove('citeroad-pdf-highlight');
    }

    // Highlight only on the cited page
    if (currentPage !== target.page || spans.length === 0) {
      setHighlightMode('none');
      return;
    }

    const spanTexts = spans.map((span) => span.textContent ?? '');
    const quoteToMatch = chunkDetail?.text ?? target.quote;
    const clauseToMatch = chunkDetail?.clause_number ?? target.clauseNumber;

    const { matchedIndices, mode } = findHighlightSpanIndices(
      spanTexts,
      quoteToMatch,
      clauseToMatch,
    );
    setHighlightMode(mode);

    let firstHighlighted: HTMLSpanElement | undefined;
    for (const idx of matchedIndices) {
      const span = spans[idx];
      if (span) {
        span.classList.add('citeroad-pdf-highlight');
        if (!firstHighlighted) {
          firstHighlighted = span;
        }
      }
    }

    if (firstHighlighted && typeof firstHighlighted.scrollIntoView === 'function') {
      firstHighlighted.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [target, currentPage, chunkDetail]);

  useEffect(() => {
    applyTextLayerHighlight();
  }, [applyTextLayerHighlight]);

  if (!target) {
    return null;
  }

  return (
    <aside
      ref={containerRef}
      aria-label="Cited PDF viewer"
      className="flex h-full w-full flex-col border-l border-slate-800 bg-[#0F172A] lg:w-[460px] xl:w-[540px]"
    >
      <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-white">{target.documentTitle}</p>
          <p className="mt-0.5 text-xs text-slate-400">
            Page {currentPage}
            {numPages > 0 ? ` of ${numPages}` : ''}
            {target.clauseNumber ? ` • Clause ${target.clauseNumber}` : ''}
            {highlightMode === 'clause_fallback' ? ' • Highlighted clause heading' : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close PDF viewer"
          className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800"
        >
          Close
        </button>
      </div>

      {chunkDetail?.source === 'ocr' && (
        <div
          role="status"
          className="border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs font-medium text-[#FBBF24]"
        >
          scanned page, text from OCR
        </div>
      )}

      <div className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/60 px-4 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            className="rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
          >
            Prev
          </button>
          <button
            type="button"
            disabled={numPages > 0 && currentPage >= numPages}
            onClick={() => setCurrentPage((p) => (numPages > 0 ? Math.min(numPages, p + 1) : p + 1))}
            className="rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
          >
            Next
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.15).toFixed(2))))}
            className="rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800"
          >
            −
          </button>
          <span className="min-w-[42px] text-center text-slate-300">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => setScale((s) => Math.min(2.0, Number((s + 0.15).toFixed(2))))}
            className="rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800"
          >
            +
          </button>
        </div>
      </div>

      <div ref={pageContainerRef} className="flex-1 overflow-auto bg-slate-950 p-4">
        {loading && (
          <div className="space-y-3 animate-pulse" aria-label="Loading PDF page">
            <div className="h-6 w-2/3 rounded bg-slate-800" />
            <div className="h-[420px] w-full rounded-lg bg-slate-800/80" />
          </div>
        )}

        {error && !loading && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/40 bg-red-950/60 p-4 text-sm text-red-200"
          >
            {error}
          </div>
        )}

        {!loading && !error && pdfUrl && (
          <div className="flex justify-center">
            <Document
              file={pdfUrl}
              onLoadSuccess={({ numPages: total }) => setNumPages(total)}
              loading={
                <div className="h-[420px] w-[360px] animate-pulse rounded-lg bg-slate-800/80" />
              }
              error={
                <div className="rounded-lg border border-red-500/40 bg-red-950/60 p-4 text-sm text-red-200">
                  Failed to render PDF document.
                </div>
              }
            >
              <Page
                pageNumber={currentPage}
                scale={scale}
                renderTextLayer={true}
                renderAnnotationLayer={true}
                onRenderTextLayerSuccess={applyTextLayerHighlight}
              />
            </Document>
          </div>
        )}
      </div>

      <div className="border-t border-slate-800 bg-slate-900/70 px-4 py-2.5 text-xs text-slate-300">
        <span className="font-semibold text-[#FBBF24]">Cited excerpt: </span>
        <span className="line-clamp-3">{chunkDetail?.text ?? target.quote}</span>
      </div>
    </aside>
  );
}
