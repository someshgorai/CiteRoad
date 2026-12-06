import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, loadEnvFiles } from '../config.js';

const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://citeroad:citeroad@localhost:5432/citeroad',
  JWT_SECRET: 'test-jwt-secret',
};

describe('loadConfig', () => {
  it('applies defaults including EMBEDDING_DIM=768, LLM_PROVIDER=gemini, and SEED_USER_PASSWORD', () => {
    const config = loadConfig(baseEnv);
    expect(config.PORT).toBe(4000);
    expect(config.LLM_PROVIDER).toBe('gemini');
    expect(config.EMBEDDING_DIM).toBe(768);
    expect(config.RELEVANCE_THRESHOLD).toBe(0.65);
    expect(config.UPLOAD_DIR).toBe('./uploads');
    expect(config.SEED_USER_PASSWORD).toBe('citeroad123');
  });

  it('rejects EMBEDDING_DIM outside 1..2000', () => {
    expect(() => loadConfig({ ...baseEnv, EMBEDDING_DIM: '0' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, EMBEDDING_DIM: '2001' })).toThrow();
  });

  it('accepts ollama and openrouter as LLM_PROVIDER', () => {
    const ollamaConfig = loadConfig({ ...baseEnv, LLM_PROVIDER: 'ollama' });
    expect(ollamaConfig.LLM_PROVIDER).toBe('ollama');

    const openrouterConfig = loadConfig({ ...baseEnv, LLM_PROVIDER: 'openrouter' });
    expect(openrouterConfig.LLM_PROVIDER).toBe('openrouter');
    expect(openrouterConfig.OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api/v1');
  });

  it('rejects unsupported LLM_PROVIDER values', () => {
    expect(() => loadConfig({ ...baseEnv, LLM_PROVIDER: 'openai' })).toThrow();
  });

  it('rejects out-of-range RELEVANCE_THRESHOLD values', () => {
    expect(() => loadConfig({ ...baseEnv, RELEVANCE_THRESHOLD: '1.5' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, RELEVANCE_THRESHOLD: '-0.1' })).toThrow();
  });

  it('requires DATABASE_URL and JWT_SECRET', () => {
    expect(() => loadConfig({ JWT_SECRET: 'only-secret' })).toThrow();
    expect(() => loadConfig({ DATABASE_URL: baseEnv.DATABASE_URL })).toThrow();
  });

  it('loads monorepo root .env when cwd is a workspace subdirectory without overriding existing env vars', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'citeroad-env-'));
    const subDir = path.join(tmpRoot, 'apps', 'api');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(
      path.join(tmpRoot, '.env'),
      'CITEROAD_TEST_ENV_KEY=from-root\nCITEROAD_TEST_PRESET_KEY=from-root\n',
      'utf8',
    );

    const prevKey = process.env.CITEROAD_TEST_ENV_KEY;
    const prevPreset = process.env.CITEROAD_TEST_PRESET_KEY;
    try {
      delete process.env.CITEROAD_TEST_ENV_KEY;
      process.env.CITEROAD_TEST_PRESET_KEY = 'already-set';

      loadEnvFiles(subDir, tmpRoot);
      expect(process.env.CITEROAD_TEST_ENV_KEY).toBe('from-root');
      expect(process.env.CITEROAD_TEST_PRESET_KEY).toBe('already-set');
    } finally {
      if (prevKey === undefined) delete process.env.CITEROAD_TEST_ENV_KEY;
      else process.env.CITEROAD_TEST_ENV_KEY = prevKey;

      if (prevPreset === undefined) delete process.env.CITEROAD_TEST_PRESET_KEY;
      else process.env.CITEROAD_TEST_PRESET_KEY = prevPreset;

      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
