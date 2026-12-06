import { describe, expect, it } from 'vitest';
import { FakeLLM } from '../../../llm/index.js';
import type { HybridSearchResult } from '../../retrieval/index.js';
import { gradePassages } from '../index.js';

function makeChunk(overrides: Partial<HybridSearchResult> = {}): HybridSearchResult {
  return {
    id: 1,
    document_id: 1,
    title: 'Spec',
    doc_type: 'spec',
    issue_date: '2025-01-01',
    effective_date: '2025-01-01',
    package_code: 'all',
    page: 1,
    clause_number: '4.1',
    chunk_type: 'text',
    content: 'Dense Bituminous Macadam thickness is 90 mm.',
    source_text: 'Dense Bituminous Macadam thickness is 90 mm.',
    score: 0.85,
    exact_match: false,
    ...overrides,
  };
}

describe('gradePassages', () => {
  it('routes to notFound (passed=false) without calling LLM when bestScore < RELEVANCE_THRESHOLD', async () => {
    const fakeLlm = new FakeLLM({ replies: [{ canAnswer: true }] });
    const result = await gradePassages({
      question: 'What is DBM thickness?',
      retrieved: [makeChunk({ score: 0.4, similarity_score: 0.4 })],
      llm: fakeLlm,
      relevanceThreshold: 0.65,
    });

    expect(result.passed).toBe(false);
    expect(result.bestScore).toBe(0.4);
    expect(fakeLlm.chatHistory).toHaveLength(0);
  });

  it('routes to notFound when LLM yes/no check returns canAnswer=false', async () => {
    const fakeLlm = new FakeLLM({
      replies: [{ canAnswer: false, reason: 'Passages discuss WMM, not DBM.' }],
    });
    const result = await gradePassages({
      question: 'What is DBM thickness?',
      retrieved: [makeChunk({ score: 0.9 })],
      llm: fakeLlm,
      relevanceThreshold: 0.65,
    });

    expect(result.passed).toBe(false);
    expect(result.reason).toContain('not DBM');
    expect(fakeLlm.chatHistory).toHaveLength(1);
  });

  it('passes when score >= RELEVANCE_THRESHOLD and LLM returns canAnswer=true', async () => {
    const fakeLlm = new FakeLLM({
      replies: [{ canAnswer: true, reason: 'Clause 4.1 answers DBM thickness.' }],
    });
    const result = await gradePassages({
      question: 'What is DBM thickness?',
      retrieved: [makeChunk({ score: 0.88 })],
      llm: fakeLlm,
      relevanceThreshold: 0.65,
    });

    expect(result.passed).toBe(true);
    expect(result.bestScore).toBe(0.88);
  });
});
