import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../../../auth/types.js';
import type { DbQueryResult, DbQueryable } from '../../../db/pool.js';
import { runQueryGraph } from '../../../graph/index.js';
import { FakeLLM } from '../../../llm/index.js';
import { containsDevanagari } from '../index.js';

describe('Hindi (Devanagari) question detection, translation for retrieval, and Hindi reply', () => {
  it('detects Devanagari text accurately', () => {
    expect(containsDevanagari('क्लॉज़ 18.4 के तहत रिटेंशन मनी कितनी है?')).toBe(true);
    expect(containsDevanagari('What is the DBM test frequency?')).toBe(false);
    expect(containsDevanagari('Check Table 5.1 (GSB)')).toBe(false);
  });

  it('translates Devanagari question to English for retrieval, answers in Hindi, keeps citations unchanged, and records stage latencies', async () => {
    const pkg1Ctx: AccessContext = { userId: 2, role: 'engineer', packages: ['PKG1'] };
    const hindiQuestion = 'डेंस बिटुमिनस मैकाडम (DBM) के लिए न्यूनतम फील्ड संघनन घनत्व कितना है?';
    const englishQuery = 'What is the minimum field compaction density for DBM?';
    const seenRetrievalQueries: string[] = [];

    const db: DbQueryable = {
      async query<Row = Record<string, unknown>>(
        sql: string,
        values: unknown[] = [],
      ): Promise<DbQueryResult<Row>> {
        expect(sql).toContain("d.status = 'ready'");
        if (sql.includes('WHERE c.id = ANY($1::int[])')) {
          return {
            rows: [
              {
                chunk_id: 55,
                document_id: 2,
                document_title: 'Technical Specifications — Road and Pavement Works',
                page: 1,
                clause_number: '4.12.3',
                quote:
                  'After final rolling, the field compaction density of BC and DBM courses shall achieve not less than 97% Marshall density.',
              } as unknown as Row,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM documents d') && sql.includes('amends_document_id = $1')) {
          return { rows: [] as Row[], rowCount: 0 };
        }
        expect(values.length).toBeGreaterThanOrEqual(0);
        return { rows: [] as Row[], rowCount: 0 };
      },
    };

    const fakeLlm = new FakeLLM({
      embeddingDim: 16,
      replies: [
        // 1. translateHindiForRetrieval JSON
        { english_query: englishQuery },
        // 2. grade JSON
        { canAnswer: true, reason: 'Passage specifies 97% Marshall density for DBM.' },
        // 3. generate Hindi answer JSON
        {
          segments: [
            {
              text: 'अंतिम रोलिंग के बाद DBM परत के लिए न्यूनतम फील्ड संघनन घनत्व प्रयोगशाला मार्शल घनत्व का कम से कम 97% होना चाहिए।',
              passage_ids: ['P1'],
            },
          ],
        },
      ],
    });

    const result = await runQueryGraph(
      {
        db,
        llm: fakeLlm,
        hybridSearchFn: async (q) => {
          seenRetrievalQueries.push(q);
          return [
            {
              id: 55,
              document_id: 2,
              title: 'Technical Specifications — Road and Pavement Works',
              doc_type: 'spec',
              issue_date: '2025-01-12',
              effective_date: '2025-01-20',
              package_code: 'all',
              amends_document_id: null,
              page: 1,
              clause_number: '4.12.3',
              chunk_type: 'text',
              content:
                'After final rolling, the field compaction density of BC and DBM courses shall achieve not less than 97% Marshall density.',
              source_text:
                'After final rolling, the field compaction density of BC and DBM courses shall achieve not less than 97% Marshall density.',
              score: 0.9,
              similarity_score: 0.9,
              exact_match: false,
            },
          ];
        },
      },
      {
        ctx: pkg1Ctx,
        question: hindiQuestion,
      },
    );

    expect(result.isHindi).toBe(true);
    // English translation used for retrieval, original Devanagari kept for question & reply prompt
    expect(seenRetrievalQueries).toEqual([englishQuery]);
    expect(result.standalone).toBe(englishQuery);
    expect(result.question).toBe(hindiQuestion);

    // Check generate prompt preserved the original Hindi question and requested Hindi output
    const generatePrompt = fakeLlm.chatHistory[2]!.map((m) => m.content).join('\n');
    expect(generatePrompt).toContain(hindiQuestion);
    expect(generatePrompt).toContain('Write `segments[].text` in natural Hindi');

    // Reply is in Hindi, citations remain unchanged English DB records
    expect(result.outcome).toBe('answered');
    expect(containsDevanagari(result.answerSegments[0]!.text)).toBe(true);
    expect(result.citations).toEqual([
      {
        passage_id: 'P1',
        chunk_id: 55,
        document_id: 2,
        document_title: 'Technical Specifications — Road and Pavement Works',
        page: 1,
        clause_number: '4.12.3',
        quote:
          'After final rolling, the field compaction density of BC and DBM courses shall achieve not less than 97% Marshall density.',
      },
    ]);

    // Stage latencies recorded cleanly
    expect(result.stageLatencies.rewrite).toBeGreaterThanOrEqual(0);
    expect(result.stageLatencies.retrieve).toBeGreaterThanOrEqual(0);
    expect(result.stageLatencies.grade).toBeGreaterThanOrEqual(0);
    expect(result.stageLatencies.generate).toBeGreaterThanOrEqual(0);
  });
});
