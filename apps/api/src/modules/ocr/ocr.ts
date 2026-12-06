import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createWorker, OEM } from 'tesseract.js';
import { extractPdfPages, type PdfTextItem, type RawPdfPage } from './pdf.js';

const execFileAsync = promisify(execFile);

export const MIN_NON_WHITESPACE_CHARS = 20;
export const OCR_RENDER_DPI = 200;
export const OCR_LANGUAGES = 'eng+hin';

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  source: 'text' | 'ocr';
  items: PdfTextItem[];
}

export interface ExtractDocumentDeps {
  extractPdf?: (filePath: string) => Promise<{ pageCount: number; pages: RawPdfPage[] }>;
  renderPageToPng?: (
    pdfPath: string,
    pageNumber: number,
    outPrefix: string,
    dpi: number,
  ) => Promise<string>;
  recognizeImage?: (imagePath: string, langs: string) => Promise<string>;
  minNonWhitespaceChars?: number;
  dpi?: number;
  langs?: string;
}

export function countNonWhitespace(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/**
 * Renders a single PDF page to a PNG file using Poppler's `pdftoppm` at the given DPI.
 */
export async function renderPageWithPdftoppm(
  pdfPath: string,
  pageNumber: number,
  outPrefix: string,
  dpi = OCR_RENDER_DPI,
): Promise<string> {
  await execFileAsync('pdftoppm', [
    '-png',
    '-r',
    String(dpi),
    '-f',
    String(pageNumber),
    '-l',
    String(pageNumber),
    '-singlefile',
    pdfPath,
    outPrefix,
  ]);

  return `${outPrefix}.png`;
}

async function resolveLocalTessdataDir(): Promise<string | undefined> {
  const candidates = [
    process.env.TESSDATA_PREFIX,
    path.join(os.homedir(), '.citeroad', 'tessdata'),
    'C:\\Program Files\\Tesseract-OCR\\tessdata',
    '/usr/share/tesseract-ocr/5/tessdata',
    '/usr/share/tesseract-ocr/4.00/tessdata',
  ].filter((candidate): candidate is string => Boolean(candidate && candidate.trim().length > 0));

  for (const dir of candidates) {
    try {
      await fs.access(path.join(dir, 'eng.traineddata'));
      return dir;
    } catch {
      // Try next candidate
    }
  }

  return undefined;
}

/**
 * Runs Tesseract.js OCR against a rendered page image.
 */
export async function recognizeImageWithTesseract(
  imagePath: string,
  langs = OCR_LANGUAGES,
): Promise<string> {
  const localTessdata = await resolveLocalTessdataDir();
  const worker = localTessdata
    ? await createWorker(langs, OEM.LSTM_ONLY, {
        langPath: localTessdata,
        gzip: false,
        cacheMethod: 'none',
      })
    : await createWorker(langs, OEM.LSTM_ONLY);

  try {
    const result = await worker.recognize(imagePath);
    return result.data.text.trim();
  } finally {
    await worker.terminate();
  }
}

/**
 * Extracts per-page text from a PDF, falling back to pdftoppm (200 dpi) + tesseract.js OCR
 * on any page containing fewer than 20 non-whitespace characters.
 */
export async function extractDocumentPages(
  pdfPath: string,
  deps: ExtractDocumentDeps = {},
): Promise<{ pageCount: number; pages: ExtractedPage[] }> {
  const extractPdf = deps.extractPdf ?? extractPdfPages;
  const renderPageToPng = deps.renderPageToPng ?? renderPageWithPdftoppm;
  const recognizeImage = deps.recognizeImage ?? recognizeImageWithTesseract;
  const threshold = deps.minNonWhitespaceChars ?? MIN_NON_WHITESPACE_CHARS;
  const dpi = deps.dpi ?? OCR_RENDER_DPI;
  const langs = deps.langs ?? OCR_LANGUAGES;

  const { pageCount, pages: rawPages } = await extractPdf(pdfPath);
  const extractedPages: ExtractedPage[] = [];

  const needsOcr = rawPages.some((p) => countNonWhitespace(p.text) < threshold);
  let tempDir: string | undefined;

  if (needsOcr) {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-ocr-'));
  }

  try {
    for (const rawPage of rawPages) {
      if (countNonWhitespace(rawPage.text) >= threshold) {
        extractedPages.push({
          pageNumber: rawPage.pageNumber,
          text: rawPage.text,
          source: 'text',
          items: rawPage.items,
        });
        continue;
      }

      const outPrefix = path.join(tempDir!, `page-${rawPage.pageNumber}`);
      const pngPath = await renderPageToPng(pdfPath, rawPage.pageNumber, outPrefix, dpi);
      const ocrText = await recognizeImage(pngPath, langs);

      extractedPages.push({
        pageNumber: rawPage.pageNumber,
        text: ocrText,
        source: 'ocr',
        items: rawPage.items,
      });
    }
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  return { pageCount, pages: extractedPages };
}
