import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  countNonWhitespace,
  extractDocumentPages,
  extractPdfPages,
  reconstructPageText,
} from '../index.js';

function buildMinimalPdfBuffer(pageLines: string[]): Buffer {
  const textOps = pageLines
    .map((line, idx) => `BT /F1 12 Tf 20 ${700 - idx * 20} Td (${line}) Tj ET`)
    .join('\n');

  const objects: string[] = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n',
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n',
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources<< /Font<< /F1 5 0 R >> >> >>endobj\n',
    `4 0 obj<< /Length ${Buffer.byteLength(textOps, 'utf8')} >>stream\n${textOps}\nendstream\nendobj\n`,
    '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n',
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }

  const xrefStart = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(body + xref + trailer, 'utf8');
}

describe('OCR & PDF extraction module', () => {
  it('reconstructs positioned text items while preserving column gaps', () => {
    const text = reconstructPageText([
      { str: 'Layer', x: 20, y: 700, width: 30, height: 10, hasEOL: false },
      { str: 'Thickness', x: 140, y: 700, width: 50, height: 10, hasEOL: true },
      { str: 'BC', x: 20, y: 680, width: 18, height: 10, hasEOL: false },
      { str: '40 mm', x: 140, y: 680, width: 32, height: 10, hasEOL: true },
    ]);

    expect(text).toBe('Layer  Thickness\nBC  40 mm');
  });

  it('extracts per-page text and coordinates from a real PDF using pdfjs-dist', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-pdf-'));
    const pdfPath = path.join(tmpDir, 'sample.pdf');
    await fs.writeFile(
      pdfPath,
      buildMinimalPdfBuffer(['1.1 Highway Alignment', 'Minimum carriageway width is 7.0 m.']),
    );

    try {
      const result = await extractPdfPages(pdfPath);
      expect(result.pageCount).toBe(1);
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0]?.pageNumber).toBe(1);
      expect(result.pages[0]?.text).toContain('1.1 Highway Alignment');
      expect(result.pages[0]?.items.length).toBeGreaterThanOrEqual(2);
      expect(result.pages[0]?.items[0]?.x).toBe(20);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('triggers pdftoppm (200 dpi) + tesseract.js OCR only on pages with < 20 non-whitespace chars', async () => {
    const ocrCalls: Array<{ page: number; dpi: number; langs: string }> = [];

    const result = await extractDocumentPages('/fake/doc.pdf', {
      extractPdf: async () => ({
        pageCount: 2,
        pages: [
          {
            pageNumber: 1,
            text: '1.1 Dense Bituminous Macadam Specification',
            items: [],
          },
          {
            pageNumber: 2,
            text: 'Page 2   ', // only 5 non-whitespace chars (< 20)
            items: [],
          },
        ],
      }),
      renderPageToPng: async (_pdfPath, pageNumber, outPrefix, dpi) => {
        ocrCalls.push({ page: pageNumber, dpi, langs: 'eng+hin' });
        return `${outPrefix}.png`;
      },
      recognizeImage: async (_imagePath, langs) => {
        expect(langs).toBe('eng+hin');
        return '2.1 Scanned Circular Amendment Notice';
      },
    });

    expect(countNonWhitespace('Page 2   ')).toBe(5);
    expect(ocrCalls).toEqual([{ page: 2, dpi: 200, langs: 'eng+hin' }]);
    expect(result.pageCount).toBe(2);
    expect(result.pages[0]).toMatchObject({
      pageNumber: 1,
      source: 'text',
    });
    expect(result.pages[1]).toMatchObject({
      pageNumber: 2,
      source: 'ocr',
      text: '2.1 Scanned Circular Amendment Notice',
    });
  });
});
