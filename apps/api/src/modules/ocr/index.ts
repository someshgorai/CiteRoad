/**
 * OCR module boundary — extracts PDF pages via pdfjs-dist and falls back to pdftoppm + tesseract.js.
 */
export {
  countNonWhitespace,
  extractDocumentPages,
  MIN_NON_WHITESPACE_CHARS,
  OCR_LANGUAGES,
  OCR_RENDER_DPI,
  recognizeImageWithTesseract,
  renderPageWithPdftoppm,
  type ExtractDocumentDeps,
  type ExtractedPage,
} from './ocr.js';
export { extractPdfPages, reconstructPageText, type PdfTextItem, type RawPdfPage } from './pdf.js';
