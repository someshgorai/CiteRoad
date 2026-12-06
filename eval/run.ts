import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvalCli } from '../apps/api/src/eval/runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

runEvalCli(__dirname).catch((err: unknown) => {
  console.error('[eval] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
