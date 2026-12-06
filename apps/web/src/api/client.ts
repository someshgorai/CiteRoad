export type UserRole = 'admin' | 'engineer' | 'head_office';

export interface UserProfile {
  id: number;
  email: string;
  name: string;
  role: UserRole;
  packages: string[];
}

export interface ApiErrorPayload {
  error: string;
  code?: string;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

export interface ConversationSummary {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
}

export interface CitationItem {
  passage_id: string;
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  quote: string;
}

export interface AnswerSegment {
  text: string;
  passage_ids: string[];
}

export interface SuggestedPassage {
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  content: string;
  score: number;
}

export interface MatchedTableRow {
  chunk_id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  headers: string[];
  row: Record<string, string>;
  matched_columns: string[];
  score: number;
}

export interface ConflictDocumentInfo {
  document_id: number;
  title: string;
  doc_type: string;
  issue_date: string | null;
  effective_date: string | null;
  page: number;
  clause_number: string | null;
  chunk_id: number;
  excerpt: string;
}

export interface ConflictInfo {
  detected: boolean;
  message: string | null;
  explanation: string | null;
  documents: ConflictDocumentInfo[];
}

export interface AnswerMeta {
  segments?: AnswerSegment[];
  matchedRows?: MatchedTableRow[];
  changedNote?: string | null;
  suggestions?: SuggestedPassage[];
  activeDate?: string;
  conflict?: ConflictInfo | null;
  outcome?: 'answered' | 'not_found';
  usage?: {
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
    latencyMs: number;
  };
}

export interface ConversationMessage {
  id: number;
  conversation_id: number;
  role: 'user' | 'assistant';
  content: string;
  citations: CitationItem[];
  answer_meta: AnswerMeta | null;
  created_at: string;
}

export interface ChunkDetail {
  id: number;
  document_id: number;
  document_title: string;
  page: number;
  clause_number: string | null;
  chunk_type: 'text' | 'table';
  text: string;
  source_text: string | null;
  content: string;
  source: 'text' | 'ocr';
}

export type DocumentType =
  | 'contract'
  | 'spec'
  | 'quality_manual'
  | 'circular'
  | 'minutes'
  | 'other';

export type DocumentStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'superseded';

export interface DocumentRecord {
  id: number;
  title: string;
  doc_type: DocumentType;
  issue_date: string | null;
  effective_date: string | null;
  package_code: string;
  amends_document_id: number | null;
  amends_clause: string | null;
  version: number;
  status: DocumentStatus;
  failure_reason: string | null;
  page_count: number | null;
  replaced_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface AdminFeedbackItem {
  id: number;
  message_id: number;
  rating: 'up' | 'down';
  comment: string | null;
  created_at: string;
  user_id: number;
  user_email: string;
  user_name: string;
  user_role: UserRole;
  question: string | null;
  answer: string;
  conversation_id: number;
}

export interface StageLatenciesMs {
  rewrite: number;
  retrieve: number;
  grade: number;
  generate: number;
}

export interface AdminQueryStatItem {
  id: number;
  user_id: number | null;
  conversation_id: number | null;
  question: string;
  latency_ms: number | null;
  stage_latencies?: StageLatenciesMs;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number;
  outcome: 'answered' | 'not_found';
  created_at: string;
}

export interface AdminStatsResponse {
  queries: AdminQueryStatItem[];
  averages: {
    total_queries: number;
    avg_latency_ms: number;
    total_latency_ms?: number;
    avg_tokens_in: number;
    avg_tokens_out: number;
    total_tokens_in?: number;
    total_tokens_out?: number;
    avg_cost_usd: number;
    total_cost_usd: number;
    stage_totals_ms?: StageLatenciesMs;
    avg_stage_latencies_ms?: StageLatenciesMs;
    answered_count: number;
    not_found_count: number;
  };
}

export interface ChatStreamCallbacks {
  onMeta?: (data: { conversationId: number }) => void;
  onToken?: (data: { token: string }) => void;
  onCitations?: (data: {
    citations: CitationItem[];
    matchedRows?: MatchedTableRow[];
    suggestions: SuggestedPassage[];
    changedNote: string | null;
    segments: AnswerSegment[];
    activeDate?: string;
    conflict?: ConflictInfo | null;
  }) => void;
  onDone?: (data: {
    messageId: number | null;
    outcome: 'answered' | 'not_found';
    latency_ms: number;
  }) => void;
  onError?: (data: { error: string; code?: string }) => void;
}

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

function buildHeaders(token: string | null, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

async function parseErrorResponse(res: Response): Promise<ApiRequestError> {
  try {
    const body = (await res.json()) as Partial<ApiErrorPayload>;
    return new ApiRequestError(
      res.status,
      body.error ?? `Request failed (${res.status})`,
      body.code,
    );
  } catch {
    return new ApiRequestError(res.status, `Request failed (${res.status})`);
  }
}

async function requestJson<T>(
  path: string,
  options: { method?: string; token: string | null; body?: unknown },
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: buildHeaders(
      options.token,
      options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    ),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as T;
}

export async function loginRequest(
  email: string,
  password: string,
): Promise<{ token: string; user: UserProfile }> {
  return requestJson('/api/auth/login', {
    method: 'POST',
    token: null,
    body: { email, password },
  });
}

export async function fetchMe(token: string): Promise<{ user: UserProfile }> {
  return requestJson('/api/auth/me', { token });
}

export async function fetchConversations(
  token: string,
): Promise<{ conversations: ConversationSummary[] }> {
  return requestJson('/api/conversations', { token });
}

export async function fetchConversationMessages(
  token: string,
  conversationId: number,
): Promise<{ conversationId: number; messages: ConversationMessage[] }> {
  return requestJson(`/api/conversations/${conversationId}/messages`, { token });
}

export async function submitMessageFeedback(
  token: string,
  messageId: number,
  rating: 'up' | 'down',
  comment?: string,
): Promise<void> {
  await requestJson(`/api/messages/${messageId}/feedback`, {
    method: 'POST',
    token,
    body: { rating, comment: comment?.trim() ? comment.trim() : undefined },
  });
}

export async function fetchChunkDetail(token: string, chunkId: number): Promise<ChunkDetail> {
  return requestJson(`/api/chunks/${chunkId}`, { token });
}

export async function fetchDocumentPdfBlobUrl(
  token: string,
  documentId: number,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(`${API_BASE}/api/documents/${documentId}/file`, {
    headers: buildHeaders(token),
    signal,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/**
 * Parses a raw SSE chunk buffer into complete `{ event, data }` frames and returns any trailing partial frame.
 */
export function parseSseFrames(buffer: string): {
  frames: Array<{ event: string; data: string }>;
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() ?? '';
  const frames: Array<{ event: string; data: string }> = [];

  for (const part of parts) {
    if (part.trim().length === 0) {
      continue;
    }
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of part.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join('\n') });
    }
  }

  return { frames, rest };
}

export async function streamChatMessage(
  token: string,
  payload: { conversationId?: number; question: string; asOnDate?: string },
  callbacks: ChatStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`${API_BASE}/api/chat/stream`, {
    method: 'POST',
    headers: buildHeaders(token, { 'content-type': 'application/json' }),
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  if (!res.body) {
    throw new ApiRequestError(500, 'Streaming response body unavailable');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchFrame = (frame: { event: string; data: string }): void => {
    const parsed = JSON.parse(frame.data) as Record<string, unknown>;
    if (frame.event === 'meta') {
      callbacks.onMeta?.(parsed as { conversationId: number });
    } else if (frame.event === 'token') {
      callbacks.onToken?.(parsed as { token: string });
    } else if (frame.event === 'citations') {
      callbacks.onCitations?.(
        parsed as {
          citations: CitationItem[];
          matchedRows?: MatchedTableRow[];
          suggestions: SuggestedPassage[];
          changedNote: string | null;
          segments: AnswerSegment[];
          activeDate?: string;
          conflict?: ConflictInfo | null;
        },
      );
    } else if (frame.event === 'done') {
      callbacks.onDone?.(
        parsed as {
          messageId: number | null;
          outcome: 'answered' | 'not_found';
          latency_ms: number;
        },
      );
    } else if (frame.event === 'error') {
      callbacks.onError?.(parsed as { error: string; code?: string });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const { frames, rest } = parseSseFrames(buffer);
    buffer = rest;
    for (const frame of frames) {
      dispatchFrame(frame);
    }
  }

  if (buffer.trim().length > 0) {
    const { frames } = parseSseFrames(`${buffer}\n\n`);
    for (const frame of frames) {
      dispatchFrame(frame);
    }
  }
}

export async function fetchAdminDocuments(
  token: string,
): Promise<{ documents: DocumentRecord[] }> {
  return requestJson('/api/documents', { token });
}

export async function uploadDocument(
  token: string,
  formData: FormData,
): Promise<{ document: DocumentRecord }> {
  const res = await fetch(`${API_BASE}/api/documents`, {
    method: 'POST',
    headers: buildHeaders(token),
    body: formData,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as { document: DocumentRecord };
}

export async function replaceDocument(
  token: string,
  documentId: number,
  formData: FormData,
): Promise<{ document: DocumentRecord }> {
  const res = await fetch(`${API_BASE}/api/documents/${documentId}/replace`, {
    method: 'POST',
    headers: buildHeaders(token),
    body: formData,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as { document: DocumentRecord };
}

export async function fetchAdminFeedback(
  token: string,
): Promise<{ feedback: AdminFeedbackItem[] }> {
  return requestJson('/api/admin/feedback', { token });
}

export async function fetchAdminStats(token: string): Promise<AdminStatsResponse> {
  return requestJson('/api/admin/stats', { token });
}
