import { z } from 'zod';
import type { ChatMessage, ChatOptions, LLMProvider } from '../../llm/types.js';

const DEVANAGARI_RE = /[\u0900-\u097F]/;

const translateSchema = z.object({
  english_query: z.string().trim().min(1),
});

/**
 * Returns true if the input contains Devanagari (Hindi) script characters.
 */
export function containsDevanagari(text: string): boolean {
  return DEVANAGARI_RE.test(text);
}

export interface TranslateHindiParams {
  question: string;
  history?: readonly ChatMessage[];
  llm: LLMProvider;
  chatOptions?: ChatOptions;
}

/**
 * Translates a Hindi (Devanagari) question (and optional follow-up history) into a clean
 * standalone English retrieval query while preserving clause numbers, packages, and layer codes.
 */
export async function translateHindiForRetrieval(params: TranslateHindiParams): Promise<string> {
  const historyBlock =
    params.history && params.history.length > 0
      ? `Conversation history:\n${params.history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n')}\n\n`
      : '';

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        'Translate the user question from Hindi into concise English suitable for searching civil engineering / highway contract documents. ' +
        'If conversation history is provided and the question is a follow-up, resolve pronouns using the history. ' +
        'Preserve all clause numbers (e.g. 18.4, 4.12.3), table numbers (e.g. Table 5.1), package codes (PKG1, PKG2, PKG3), and pavement codes (GSB, WMM, DBM, BC). ' +
        'Return ONLY JSON: {"english_query": "..."}.',
    },
    {
      role: 'user',
      content: `${historyBlock}Hindi question: ${params.question}`,
    },
  ];

  const parsed = await params.llm.chatJson(messages, translateSchema, params.chatOptions);
  return parsed.english_query;
}
