import { z } from 'zod';
import type { ChatMessage, ChatOptions, LLMProvider } from '../../llm/types.js';
import type { ContextPassage } from '../amendments/index.js';
import type { MatchedTableRow } from '../retrieval/index.js';

export const answerSegmentSchema = z.object({
  text: z.string().min(1),
  passage_ids: z.array(z.string().min(1)),
});

export const generateAnswerSchema = z.object({
  segments: z.array(answerSegmentSchema),
  changed_note: z.string().nullable().optional(),
});

export type AnswerSegment = z.infer<typeof answerSegmentSchema>;
export type GenerateAnswerOutput = z.infer<typeof generateAnswerSchema>;

export interface LabeledPassage {
  passageId: string;
  chunkId: number;
  passage: ContextPassage;
  formattedHeader: string;
  passageContent?: string;
  matchedTableRow?: MatchedTableRow;
}

export interface GenerateAnswerParams {
  question: string;
  context: readonly ContextPassage[];
  llm: LLMProvider;
  responseLanguage?: 'en' | 'hi';
  onToken?: (token: string) => void;
  chatOptions?: ChatOptions;
}

export interface GenerateAnswerResult {
  labeledPassages: LabeledPassage[];
  segments: AnswerSegment[];
  changedNote: string | null;
}

function formatMatchedTableRowContent(matchedRow: MatchedTableRow): string {
  const colsLabel =
    matchedRow.matched_columns.length > 0
      ? `Matched Columns: ${matchedRow.matched_columns.join(', ')}\n`
      : '';
  const rowLines = matchedRow.headers.map(
    (header) => `- ${header}: ${matchedRow.row[header] ?? ''}`,
  );
  return `Matched Table Row:\n${colsLabel}${rowLines.join('\n')}`;
}

/**
 * Labels context passages [P1..Pn] with title, type, dates, page, clause, and amendment status.
 * Matched table rows are emitted first as separate passages so the generate node sees each row isolated.
 */
export function labelPassages(context: readonly ContextPassage[]): LabeledPassage[] {
  const result: LabeledPassage[] = [];
  let counter = 1;

  for (const passage of context) {
    const dateLabel = passage.effective_date ?? passage.issue_date ?? 'N/A';
    const amendedPart = passage.amended_note ? ` | Status: ${passage.amended_note}` : '';

    if (passage.matched_table_rows && passage.matched_table_rows.length > 0) {
      for (const matchedRow of passage.matched_table_rows) {
        const rowId = `P${counter}`;
        counter += 1;
        const matchedCols =
          matchedRow.matched_columns.length > 0
            ? ` | MatchedColumns: ${matchedRow.matched_columns.join(', ')}`
            : '';
        result.push({
          passageId: rowId,
          chunkId: passage.id,
          passage,
          matchedTableRow: matchedRow,
          passageContent: formatMatchedTableRowContent(matchedRow),
          formattedHeader:
            `[${rowId}] Title: ${passage.title} | Type: ${passage.doc_type} | ` +
            `Date: ${dateLabel} | Page: ${passage.page} | ` +
            `Clause: ${passage.clause_number ?? 'N/A'} | ChunkType: table_row${matchedCols}${amendedPart}`,
        });
      }
    }

    const passageId = `P${counter}`;
    counter += 1;
    const formattedHeader =
      `[${passageId}] Title: ${passage.title} | Type: ${passage.doc_type} | ` +
      `Date: ${dateLabel} | Page: ${passage.page} | ` +
      `Clause: ${passage.clause_number ?? 'N/A'} | ChunkType: ${passage.chunk_type}${amendedPart}`;

    result.push({
      passageId,
      chunkId: passage.id,
      passage,
      formattedHeader,
    });
  }

  return result;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

/**
 * Generates grounded structured segments `{ segments: [{ text, passage_ids }], changed_note? }`
 * from labeled passages `[P1..Pn]`, streaming tokens while the answer is produced.
 */
export async function generateGroundedAnswer(
  params: GenerateAnswerParams,
): Promise<GenerateAnswerResult> {
  const labeledPassages = labelPassages(params.context);
  const passagesBlock = labeledPassages
    .map((item) => `${item.formattedHeader}\n${item.passageContent ?? item.passage.content}`)
    .join('\n\n---\n\n');

  const languageInstruction =
    params.responseLanguage === 'hi'
      ? 'The user asked in Hindi. Write `segments[].text` in natural Hindi (Devanagari script) while preserving numeric values, units, clause numbers, technical codes (e.g., DBM, WMM, GSB, BC, IPC, VG-40), and `passage_ids` unchanged. NEVER translate or alter document titles or citations.'
      : null;

  const systemPrompt = [
    'You are CiteRoad, a strict road-project document assistant ("Every answer, cited to the page.").',
    'Answer ONLY from the provided passages [P1..Pn]. Never use outside knowledge or invent facts.',
    'Every statement in `segments` MUST reference the supporting `passage_ids` (e.g. ["P1"], ["P1", "P2"]).',
    'If a passage is marked "AMENDED by ...", you MUST state the amended rule as the operative rule, cite BOTH the original clause passage and the amending circular passage in `passage_ids`, explain what changed, and summarize the change in `changed_note`.',
    'For table passages (ChunkType: table_row or ChunkType: table), answer from the exact matching row and column and quote the row values verbatim.',
    ...(languageInstruction ? [languageInstruction] : []),
    'Respond ONLY with valid JSON matching schema: {"segments": [{"text": string, "passage_ids": string[]}], "changed_note"?: string | null}.',
  ].join('\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `Question: ${params.question}\n\nPassages:\n${passagesBlock}`,
    },
  ];

  let streamedRaw = '';
  const stream = params.llm.chatStream(messages, params.chatOptions);
  for await (const token of stream) {
    streamedRaw += token;
    params.onToken?.(token);
  }

  let parsedOutput: GenerateAnswerOutput | null = null;
  try {
    const rawJson = JSON.parse(stripJsonFence(streamedRaw)) as unknown;
    const validated = generateAnswerSchema.safeParse(rawJson);
    if (validated.success) {
      parsedOutput = validated.data;
    }
  } catch {
    // Fall back to structured repair call below
  }

  if (!parsedOutput) {
    const repairMessages: ChatMessage[] = [
      ...messages,
      ...(streamedRaw.trim().length > 0
        ? [{ role: 'assistant' as const, content: streamedRaw }]
        : []),
      {
        role: 'user',
        content:
          'Return ONLY valid JSON matching {"segments": [{"text": string, "passage_ids": string[]}], "changed_note"?: string | null}.',
      },
    ];
    parsedOutput = await params.llm.chatJson(
      repairMessages,
      generateAnswerSchema,
      params.chatOptions,
    );
  }

  return {
    labeledPassages,
    segments: parsedOutput.segments,
    changedNote: parsedOutput.changed_note ?? null,
  };
}
