import fs from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasEOL: boolean;
}

export interface RawPdfPage {
  pageNumber: number;
  text: string;
  items: PdfTextItem[];
}

const ROW_Y_TOLERANCE = 3;

/**
 * Reconstructs readable lines from positioned PDF text items while preserving wide
 * horizontal gaps (`  `) so tabular columns remain detectable downstream.
 */
export function reconstructPageText(items: readonly PdfTextItem[]): string {
  const nonEmpty = items.filter((item) => item.str.trim().length > 0);
  if (nonEmpty.length === 0) {
    return '';
  }

  const rows: PdfTextItem[][] = [];
  const sortedByY = [...nonEmpty].sort((a, b) => {
    const dy = b.y - a.y;
    if (Math.abs(dy) > ROW_Y_TOLERANCE) {
      return dy;
    }
    return a.x - b.x;
  });

  for (const item of sortedByY) {
    const currentRow = rows[rows.length - 1];
    const anchor = currentRow?.[0];
    if (!currentRow || !anchor || Math.abs(item.y - anchor.y) > ROW_Y_TOLERANCE) {
      rows.push([item]);
    } else {
      currentRow.push(item);
    }
  }

  const lines: string[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let line = '';
    let prevRight: number | null = null;
    let prevHeight = 10;

    for (const item of row) {
      const piece = item.str;
      if (prevRight !== null) {
        const gap = item.x - prevRight;
        const columnThreshold = Math.max(10, prevHeight * 1.4);
        if (gap > columnThreshold && !line.endsWith('  ')) {
          line += '  ';
        } else if (gap > 1.5 && !line.endsWith(' ') && !piece.startsWith(' ')) {
          line += ' ';
        }
      }
      line += piece;
      prevRight = item.x + Math.max(0, item.width);
      if (item.height > 0) {
        prevHeight = item.height;
      }
    }

    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.length > 0) {
      lines.push(trimmedEnd);
    }
  }

  return lines.join('\n');
}

/**
 * Extracts text and positioned text items per page from a PDF file using pdfjs-dist.
 */
export async function extractPdfPages(filePath: string): Promise<{
  pageCount: number;
  pages: RawPdfPage[];
}> {
  const buffer = await fs.readFile(filePath);
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    const pageCount = pdfDoc.numPages;
    const pages: RawPdfPage[] = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await pdfDoc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const items: PdfTextItem[] = [];

      for (const rawItem of textContent.items) {
        if (typeof rawItem === 'object' && rawItem !== null && 'str' in rawItem) {
          const typedItem = rawItem as {
            str: string;
            transform: number[];
            width: number;
            height: number;
            hasEOL: boolean;
          };
          items.push({
            str: typedItem.str,
            x: Number(typedItem.transform[4] ?? 0),
            y: Number(typedItem.transform[5] ?? 0),
            width: Number(typedItem.width ?? 0),
            height: Number(typedItem.height ?? 0),
            hasEOL: Boolean(typedItem.hasEOL),
          });
        }
      }

      pages.push({
        pageNumber,
        text: reconstructPageText(items),
        items,
      });
    }

    return { pageCount, pages };
  } finally {
    await pdfDoc.destroy();
  }
}
