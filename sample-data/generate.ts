import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSampleData } from '../apps/api/src/sample-data/generator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main(): Promise<void> {
  const manifest = await generateSampleData(__dirname);
  console.log(
    `[sample-data] Generated ${manifest.documents.length} PDFs (${manifest.total_corpus_documents} corpus docs, ${manifest.total_corpus_pages} corpus pages, ${manifest.total_scanned_pages} scanned pages) -> ${path.join(__dirname, 'manifest.json')}`,
  );
}

main().catch((err: unknown) => {
  console.error('[sample-data] Generation failed:', err);
  process.exit(1);
});
