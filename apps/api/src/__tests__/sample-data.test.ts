import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chunkDocument } from '../modules/chunker/index.js';
import { countNonWhitespace, extractPdfPages } from '../modules/ocr/index.js';
import { renderTextLinesToPng } from '../sample-data/bitmapPng.js';
import { generateSampleData } from '../sample-data/generator.js';
import { formatDocumentStatusTable } from '../scripts/seed-sample-data.js';

describe('sample-data generator and manifest', () => {
  it('generates 25 corpus PDFs + replace v2 PDF, 6 circulars, 8 minutes, 2 scanned pages, and Quality Manual table', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-sample-'));

    try {
      const manifest = await generateSampleData(tmpDir);

      expect(manifest.total_corpus_documents).toBe(25);
      expect(manifest.documents).toHaveLength(26);
      expect(manifest.total_scanned_pages).toBe(2);

      const corpus = manifest.documents.filter((d) => d.seed_role === 'corpus');
      const circulars = corpus.filter((d) => d.doc_type === 'circular');
      const minutes = corpus.filter((d) => d.doc_type === 'minutes');
      const pkg2Or3Minutes = minutes.filter(
        (d) => d.package_code === 'PKG2' || d.package_code === 'PKG3',
      );
      const replaceDemo = manifest.documents.find((d) => d.seed_role === 'replace_demo');

      expect(circulars).toHaveLength(6);
      expect(circulars.every((c) => Boolean(c.amends_file && c.amends_clause))).toBe(true);
      expect(minutes).toHaveLength(8);
      expect(pkg2Or3Minutes.length).toBeGreaterThanOrEqual(3);
      expect(replaceDemo?.filename).toBe('26_technical_specifications_v2.pdf');

      // Verify manifest.json was written
      const rawManifest = await fs.readFile(path.join(tmpDir, 'manifest.json'), 'utf8');
      expect(JSON.parse(rawManifest)).toMatchObject({
        total_corpus_documents: 25,
        total_scanned_pages: 2,
      });

      // Verify the 2 scanned PDFs truly have NO text layer (< 20 non-whitespace chars)
      for (const scannedFile of [
        '16_circular_06_scanned_clearance.pdf',
        '25_scanned_site_inspection_memo.pdf',
      ]) {
        const extracted = await extractPdfPages(path.join(tmpDir, scannedFile));
        expect(extracted.pageCount).toBe(1);
        expect(countNonWhitespace(extracted.pages[0]?.text ?? '')).toBe(0);
      }

      // Verify Quality Manual extracts and chunks the 6-layer 'Test frequency per layer' table
      const qaExtracted = await extractPdfPages(
        path.join(tmpDir, '03_quality_assurance_manual.pdf'),
      );
      const qaChunks = chunkDocument({
        docType: 'quality_manual',
        pages: qaExtracted.pages.map((p) => ({ ...p, source: 'text' as const })),
      });
      const tableChunk = qaChunks.find((c) => c.chunkType === 'table' && c.page === 1);
      expect(tableChunk).toBeDefined();
      expect(tableChunk?.tableRow?.map((r) => r.Layer)).toEqual([
        'Embankment',
        'Subgrade',
        'GSB',
        'WMM',
        'DBM',
        'BC',
      ]);

      // Verify pure PNG generator produces valid PNG header
      const png = renderTextLinesToPng(['HELLO CITEROAD']);
      expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      // Verify status table formatting
      const tableText = formatDocumentStatusTable([
        {
          id: 1,
          title: 'Concession Agreement',
          doc_type: 'contract',
          package_code: 'all',
          version: 1,
          status: 'ready',
          page_count: 35,
        },
      ]);
      expect(tableText).toContain('ready');
      expect(tableText).toContain('Concession Agreement');

      // Verify conflicting same-rank spec pair (02_technical_specifications.pdf vs 07_highway_drainage_manual.pdf)
      const techSpec = await extractPdfPages(path.join(tmpDir, '02_technical_specifications.pdf'));
      const drainManual = await extractPdfPages(path.join(tmpDir, '07_highway_drainage_manual.pdf'));
      expect(techSpec.pages[1]?.text).toContain('300 mm');
      expect(drainManual.pages[1]?.text).toContain('450 mm');
      expect(drainManual.pages[1]?.text).toContain('sand backfill is prohibited');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
