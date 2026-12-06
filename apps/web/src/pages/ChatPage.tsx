import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  type AnswerSegment,
  ApiRequestError,
  type CitationItem,
  type ConflictInfo,
  type ConversationMessage,
  type ConversationSummary,
  fetchConversationMessages,
  fetchConversations,
  type MatchedTableRow,
  streamChatMessage,
  submitMessageFeedback,
  type SuggestedPassage,
} from '../api/client';
import { AppHeader } from '../components/AppHeader';
import { MatchedTableRowsCard } from '../components/MatchedTableRowsCard';
import {
  type ActiveCitationTarget,
  PdfCitationPanel,
} from '../components/PdfCitationPanel';
import { useAuth } from '../context/AuthContext';

interface UiMessage {
  localKey: string;
  id?: number;
  role: 'user' | 'assistant';
  content: string;
  streamingRaw?: string;
  streaming?: boolean;
  segments?: AnswerSegment[];
  matchedRows?: MatchedTableRow[];
  citations: CitationItem[];
  suggestions?: SuggestedPassage[];
  changedNote?: string | null;
  activeDate?: string;
  conflict?: ConflictInfo | null;
  outcome?: 'answered' | 'not_found';
  latencyMs?: number;
}

function getTodayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatAmendedBadge(note: string): string {
  const firstSegment = note.split(';')[0]?.trim() ?? note;
  if (/^amending\b/i.test(firstSegment)) {
    return firstSegment;
  }
  return firstSegment.replace(/^AMENDED by\b/i, 'Amended by');
}

function extractReadableStreamPreview(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('```')) {
    return raw;
  }

  const textMatches = Array.from(trimmed.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g));
  if (textMatches.length > 0) {
    return textMatches
      .map((m) =>
        (m[1] ?? '')
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\'),
      )
      .join('\n\n');
  }

  const partialMatch = /"text"\s*:\s*"((?:[^"\\]|\\.)*)$/.exec(trimmed);
  if (partialMatch?.[1]) {
    return partialMatch[1]
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }

  return '';
}

function toUiMessages(rows: readonly ConversationMessage[]): UiMessage[] {
  return rows.map((row) => ({
    localKey: `db-${row.id}`,
    id: row.id,
    role: row.role,
    content: row.content,
    segments: row.answer_meta?.segments,
    matchedRows: row.answer_meta?.matchedRows,
    citations: Array.isArray(row.citations) ? row.citations : [],
    suggestions: row.answer_meta?.suggestions,
    changedNote: row.answer_meta?.changedNote ?? null,
    activeDate: row.answer_meta?.activeDate ?? row.created_at.slice(0, 10),
    conflict: row.answer_meta?.conflict ?? null,
    outcome: row.answer_meta?.outcome,
    latencyMs: row.answer_meta?.usage?.latencyMs,
  }));
}

interface FeedbackWidgetProps {
  messageId: number;
  token: string;
}

function MessageFeedbackWidget({ messageId, token }: FeedbackWidgetProps) {
  const [selectedRating, setSelectedRating] = useState<'up' | 'down' | null>(null);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!selectedRating) {
      return;
    }
    setSubmitting(true);
    setError(null);

    try {
      await submitMessageFeedback(token, messageId, selectedRating, comment);
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Failed to submit feedback.');
    } finally {
      setSubmitting(false);
    }
  }

  if (submitted) {
    return (
      <div className="mt-3 text-xs font-medium text-emerald-400">
        Feedback recorded ({selectedRating === 'up' ? 'Helpful' : 'Needs improvement'}).
      </div>
    );
  }

  return (
    <div className="mt-3 border-t border-slate-800/80 pt-2.5">
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-400">Was this helpful?</span>
        <button
          type="button"
          aria-label="Thumbs up"
          aria-pressed={selectedRating === 'up'}
          onClick={() => setSelectedRating('up')}
          className={`rounded border px-2 py-0.5 text-xs transition ${
            selectedRating === 'up'
              ? 'border-[#FBBF24] bg-amber-400/20 text-[#FBBF24]'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          👍 Helpful
        </button>
        <button
          type="button"
          aria-label="Thumbs down"
          aria-pressed={selectedRating === 'down'}
          onClick={() => setSelectedRating('down')}
          className={`rounded border px-2 py-0.5 text-xs transition ${
            selectedRating === 'down'
              ? 'border-red-400 bg-red-500/20 text-red-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          👎 Not helpful
        </button>
      </div>

      {selectedRating && (
        <form onSubmit={(e) => void handleSubmit(e)} className="mt-2 flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Optional comment..."
            aria-label="Feedback comment"
            className="flex-1 rounded-md border border-slate-700 bg-[#0F172A] px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none"
          />
          <button
            type="submit"
            disabled={submitting}
            className="rounded-md bg-[#1E3A8A] px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-60"
          >
            {submitting ? 'Saving...' : 'Submit'}
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-1.5 text-xs text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}

export function ChatPage() {
  const { token } = useAuth();
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [convsLoading, setConvsLoading] = useState(true);
  const [activeConvId, setActiveConvId] = useState<number | undefined>(undefined);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [msgsLoading, setMsgsLoading] = useState(false);

  const [question, setQuestion] = useState('');
  const [asOnDate, setAsOnDate] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [activeCitation, setActiveCitation] = useState<ActiveCitationTarget | null>(null);

  const loadConversations = useCallback(async () => {
    if (!token) {
      return;
    }
    setConvsLoading(true);
    try {
      const res = await fetchConversations(token);
      setConversations(res.conversations);
    } catch {
      // Non-fatal sidebar error
    } finally {
      setConvsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
    };
  }, []);

  async function selectConversation(conversationId: number): Promise<void> {
    if (!token || streaming) {
      return;
    }
    setActiveConvId(conversationId);
    setChatError(null);
    setMsgsLoading(true);
    setSidebarOpen(false);
    setActiveCitation(null);

    try {
      const res = await fetchConversationMessages(token, conversationId);
      setMessages(toUiMessages(res.messages));
    } catch (err) {
      setChatError(err instanceof ApiRequestError ? err.message : 'Failed to load messages.');
    } finally {
      setMsgsLoading(false);
    }
  }

  function startNewChat(): void {
    if (streaming) {
      return;
    }
    setActiveConvId(undefined);
    setMessages([]);
    setChatError(null);
    setActiveCitation(null);
    setSidebarOpen(false);
  }

  async function sendQuestion(): Promise<void> {
    const trimmed = question.trim();
    if (!trimmed || !token || streaming) {
      return;
    }

    setChatError(null);
    setQuestion('');
    setStreaming(true);

    const userMsgKey = `user-${Date.now()}`;
    const assistantMsgKey = `assistant-${Date.now()}`;

    const effectiveActiveDate = asOnDate || getTodayIsoDate();

    setMessages((prev) => [
      ...prev,
      { localKey: userMsgKey, role: 'user', content: trimmed, citations: [] },
      {
        localKey: assistantMsgKey,
        role: 'assistant',
        content: '',
        streamingRaw: '',
        streaming: true,
        activeDate: effectiveActiveDate,
        citations: [],
      },
    ]);

    const controller = new AbortController();
    streamAbortRef.current = controller;

    let resolvedConvId = activeConvId;

    try {
      await streamChatMessage(
        token,
        {
          conversationId: activeConvId,
          question: trimmed,
          ...(asOnDate ? { asOnDate } : {}),
        },
        {
          onMeta: ({ conversationId }) => {
            resolvedConvId = conversationId;
            setActiveConvId(conversationId);
          },
          onToken: ({ token: tok }) => {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.localKey !== assistantMsgKey) {
                  return m;
                }
                const nextRaw = `${m.streamingRaw ?? ''}${tok}`;
                return {
                  ...m,
                  streamingRaw: nextRaw,
                  content: extractReadableStreamPreview(nextRaw),
                };
              }),
            );
          },
          onCitations: ({
            citations,
            matchedRows,
            suggestions,
            changedNote,
            segments,
            activeDate: returnedActiveDate,
            conflict,
          }) => {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.localKey !== assistantMsgKey) {
                  return m;
                }
                const joinedText = segments.map((s) => s.text).join('\n\n');
                return {
                  ...m,
                  content: joinedText || m.content,
                  segments,
                  matchedRows: matchedRows ?? [],
                  citations,
                  suggestions,
                  changedNote,
                  activeDate: returnedActiveDate ?? m.activeDate,
                  conflict: conflict ?? null,
                };
              }),
            );
          },
          onDone: ({ messageId, outcome, latency_ms }) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.localKey === assistantMsgKey
                  ? {
                      ...m,
                      id: messageId ?? undefined,
                      streaming: false,
                      outcome,
                      latencyMs: latency_ms,
                    }
                  : m,
              ),
            );
          },
          onError: ({ error }) => {
            setChatError(error);
            setMessages((prev) =>
              prev.map((m) =>
                m.localKey === assistantMsgKey ? { ...m, streaming: false } : m,
              ),
            );
          },
        },
        controller.signal,
      );

      if (resolvedConvId !== undefined) {
        void loadConversations();
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const errMsg = err instanceof ApiRequestError ? err.message : 'Chat request failed.';
        setChatError(errMsg);
        setMessages((prev) => prev.filter((m) => m.localKey !== assistantMsgKey));
      }
    } finally {
      setStreaming(false);
      streamAbortRef.current = null;
    }
  }

  function handleFormSubmit(e: FormEvent): void {
    e.preventDefault();
    void sendQuestion();
  }

  function handleTextareaKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendQuestion();
    }
  }

  function openCitation(citation: CitationItem): void {
    setActiveCitation({
      chunkId: citation.chunk_id,
      documentId: citation.document_id,
      documentTitle: citation.document_title,
      page: citation.page,
      clauseNumber: citation.clause_number,
      quote: citation.quote,
    });
  }

  function openSuggestion(suggestion: SuggestedPassage): void {
    setActiveCitation({
      chunkId: suggestion.chunk_id,
      documentId: suggestion.document_id,
      documentTitle: suggestion.document_title,
      page: suggestion.page,
      clauseNumber: suggestion.clause_number,
      quote: suggestion.content,
    });
  }

  return (
    <div className="flex h-screen flex-col bg-[#0F172A]">
      <AppHeader />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Conversation sidebar */}
        <aside
          aria-label="Conversation history"
          className={`${
            sidebarOpen ? 'absolute inset-y-0 left-0 z-30 flex' : 'hidden md:flex'
          } w-72 shrink-0 flex-col border-r border-slate-800 bg-slate-900/95`}
        >
          <div className="flex items-center justify-between border-b border-slate-800 p-3">
            <button
              type="button"
              onClick={startNewChat}
              disabled={streaming}
              className="flex-1 rounded-lg bg-[#1E3A8A] px-3 py-2 text-sm font-semibold text-white transition hover:bg-blue-800 disabled:opacity-60"
            >
              + New chat
            </button>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              aria-label="Close sidebar"
              className="ml-2 rounded border border-slate-700 px-2 py-1.5 text-xs text-slate-300 md:hidden"
            >
              ✕
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2">
            {convsLoading ? (
              <div className="space-y-2 p-2 animate-pulse" aria-label="Loading conversations">
                <div className="h-9 rounded-lg bg-slate-800" />
                <div className="h-9 rounded-lg bg-slate-800" />
                <div className="h-9 rounded-lg bg-slate-800" />
              </div>
            ) : conversations.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-slate-400">
                No conversations yet. Ask a question about your road-project documents.
              </p>
            ) : (
              <ul className="space-y-1">
                {conversations.map((conv) => (
                  <li key={conv.id}>
                    <button
                      type="button"
                      onClick={() => void selectConversation(conv.id)}
                      className={`w-full truncate rounded-lg px-3 py-2 text-left text-sm transition ${
                        activeConvId === conv.id
                          ? 'bg-[#1E3A8A]/70 font-medium text-white'
                          : 'text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {conv.title}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        {/* Chat main column */}
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                aria-label="Open conversations"
                className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-200 md:hidden"
              >
                Chats
              </button>
              <span className="text-xs font-medium text-slate-400">
                {activeConvId ? `Conversation #${activeConvId}` : 'New conversation'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-700/80 bg-[#0F172A] px-2.5 py-1">
              <label htmlFor="as-on-date" className="text-xs font-semibold text-[#FBBF24]">
                Rules in force as on
              </label>
              <input
                id="as-on-date"
                type="date"
                value={asOnDate}
                onChange={(e) => setAsOnDate(e.target.value)}
                className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs text-slate-100 focus:border-[#FBBF24] focus:outline-none"
              />
              <span className="text-[11px] text-slate-400">
                {asOnDate ? `Historical snapshot` : `Today (${getTodayIsoDate()})`}
              </span>
              {asOnDate && (
                <button
                  type="button"
                  onClick={() => setAsOnDate('')}
                  className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-800"
                >
                  Reset
                </button>
              )}
            </div>
          </div>

          {/* Messages area */}
          <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
            {msgsLoading ? (
              <div className="mx-auto max-w-3xl space-y-4 animate-pulse" aria-label="Loading messages">
                <div className="ml-auto h-12 w-2/3 rounded-xl bg-[#1E3A8A]/40" />
                <div className="h-28 w-4/5 rounded-xl bg-slate-800/80" />
              </div>
            ) : messages.length === 0 ? (
              <div className="mx-auto mt-12 max-w-xl rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center">
                <img
                  src="/citeroad-logo.svg"
                  alt=""
                  className="mx-auto h-12 w-12 rounded-xl"
                />
                <h2 className="mt-4 text-lg font-semibold text-white">
                  Ask anything across your project documents
                </h2>
                <p className="mt-2 text-sm text-slate-400">
                  Every answer cites the exact document and page number, resolves amending circulars,
                  and opens directly inside the PDF viewer.
                </p>
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  {[
                    'What is the retention money percentage in clause 7.1?',
                    'What is the minimum DBM compaction density?',
                    'Show the pavement crust thickness table.',
                  ].map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => setQuestion(sample)}
                      className="rounded-lg border border-slate-700 bg-[#0F172A] px-3 py-1.5 text-xs text-slate-200 hover:border-[#FBBF24]"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-6">
                {messages.map((msg) => {
                  if (msg.role === 'user') {
                    return (
                      <div key={msg.localKey} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl bg-[#1E3A8A] px-4 py-3 text-sm text-white shadow">
                          {msg.content}
                        </div>
                      </div>
                    );
                  }

                  const citationMap = new Map(msg.citations.map((c) => [c.passage_id, c]));

                  return (
                    <article
                      key={msg.localKey}
                      className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow"
                    >
                      <div className="mb-3 flex flex-wrap items-center gap-2">
                        <span
                          aria-label="Active date for answer"
                          className="inline-flex items-center rounded-full border border-blue-500/40 bg-[#1E3A8A]/40 px-2.5 py-0.5 text-[11px] font-medium text-blue-100"
                        >
                          As on {msg.activeDate ?? getTodayIsoDate()}
                        </span>
                        {msg.changedNote && (
                          <span className="inline-flex items-center rounded-full border border-[#FBBF24]/50 bg-amber-400/15 px-3 py-0.5 text-xs font-semibold text-[#FBBF24]">
                            {formatAmendedBadge(msg.changedNote)}
                          </span>
                        )}
                      </div>

                      {msg.changedNote && (
                        <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-100">
                          <span className="font-semibold text-[#FBBF24]">What changed: </span>
                          {msg.changedNote}
                        </div>
                      )}

                      {msg.conflict?.detected && (
                        <div
                          role="status"
                          className="mb-3 rounded-lg border border-red-400/40 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-100"
                        >
                          <div className="font-semibold text-red-200">
                            {msg.conflict.message ??
                              'These documents disagree; I am not choosing between them.'}
                          </div>
                          {msg.conflict.documents.length > 0 && (
                            <ul className="mt-1.5 space-y-1 text-[11px] text-red-100/90">
                              {msg.conflict.documents.map((doc) => (
                                <li key={`${msg.localKey}-conflict-${doc.chunk_id}`}>
                                  <span className="font-medium text-white">{doc.title}</span>
                                  {doc.effective_date || doc.issue_date
                                    ? ` (Effective: ${doc.effective_date ?? doc.issue_date})`
                                    : ''}{' '}
                                  — p.{doc.page}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}

                      {msg.outcome !== 'not_found' && msg.matchedRows && msg.matchedRows.length > 0 && (
                        <MatchedTableRowsCard rows={msg.matchedRows} />
                      )}

                      {msg.segments && msg.segments.length > 0 ? (
                        <div className="space-y-3 text-sm leading-relaxed text-slate-100">
                          {msg.segments.map((seg, idx) => (
                            <p key={`${msg.localKey}-seg-${idx}`}>
                              <span>{seg.text} </span>
                              {seg.passage_ids.map((pid) => {
                                const cited = citationMap.get(pid);
                                if (!cited) {
                                  return null;
                                }
                                return (
                                  <button
                                    key={`${msg.localKey}-${idx}-${pid}`}
                                    type="button"
                                    onClick={() => openCitation(cited)}
                                    className="mr-1.5 inline-flex items-center rounded-md border border-blue-500/40 bg-[#1E3A8A]/50 px-2 py-0.5 text-xs font-medium text-blue-100 transition hover:border-[#FBBF24] hover:text-[#FBBF24]"
                                  >
                                    [{cited.document_title}, p.{cited.page}]
                                  </button>
                                );
                              })}
                            </p>
                          ))}
                        </div>
                      ) : (
                        <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-100">
                          {msg.content}
                        </div>
                      )}

                      {msg.streaming && (
                        <div
                          aria-label="Assistant is typing"
                          className="mt-3 flex items-center gap-1.5 text-xs text-slate-400"
                        >
                          <span className="h-2 w-2 animate-bounce rounded-full bg-[#FBBF24]" />
                          <span className="h-2 w-2 animate-bounce rounded-full bg-[#FBBF24] [animation-delay:150ms]" />
                          <span className="h-2 w-2 animate-bounce rounded-full bg-[#FBBF24] [animation-delay:300ms]" />
                          <span className="ml-1">Searching & citing documents...</span>
                        </div>
                      )}

                      {msg.citations.length > 0 && (
                        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-slate-800/80 pt-3">
                          {msg.citations.map((cit) => (
                            <button
                              key={`${msg.localKey}-cit-${cit.chunk_id}`}
                              type="button"
                              onClick={() => openCitation(cit)}
                              className="inline-flex items-center rounded-md border border-slate-700 bg-[#0F172A] px-2.5 py-1 text-xs font-medium text-[#FBBF24] transition hover:border-[#FBBF24] hover:bg-slate-800"
                            >
                              [{cit.document_title}, p.{cit.page}]
                            </button>
                          ))}
                        </div>
                      )}

                      {msg.outcome === 'not_found' && msg.suggestions && msg.suggestions.length > 0 && (
                        <div className="mt-4 rounded-xl border border-slate-700/80 bg-[#0F172A]/80 p-3.5">
                          <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                            Closest Passages
                          </p>
                          <ul className="mt-2 space-y-2.5">
                            {msg.suggestions.map((sug) => (
                              <li
                                key={`${msg.localKey}-sug-${sug.chunk_id}`}
                                className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5 text-xs text-slate-300"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <button
                                    type="button"
                                    onClick={() => openSuggestion(sug)}
                                    className="font-semibold text-[#FBBF24] hover:underline"
                                  >
                                    [{sug.document_title}, p.{sug.page}]
                                  </button>
                                  {sug.clause_number && (
                                    <span className="text-[11px] text-slate-400">
                                      Clause {sug.clause_number}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-1 line-clamp-3 text-slate-300">{sug.content}</p>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {!msg.streaming && msg.id && token && (
                        <MessageFeedbackWidget messageId={msg.id} token={token} />
                      )}
                    </article>
                  );
                })}
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          {/* Input composer */}
          <div className="border-t border-slate-800 bg-slate-900/70 px-4 py-3 sm:px-6">
            {chatError && (
              <div
                role="alert"
                className="mx-auto mb-2.5 max-w-3xl rounded-lg border border-red-500/40 bg-red-950/60 px-3.5 py-2 text-xs text-red-200"
              >
                {chatError}
              </div>
            )}

            <form
              onSubmit={handleFormSubmit}
              className="mx-auto flex max-w-3xl items-end gap-2.5"
            >
              <textarea
                rows={2}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
                placeholder="Ask about clauses, specs, circulars, or tables... (Enter to send, Shift+Enter for newline)"
                aria-label="Ask a question"
                disabled={streaming}
                className="flex-1 resize-none rounded-xl border border-slate-700 bg-[#0F172A] px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={streaming || question.trim().length === 0}
                className="rounded-xl bg-[#FBBF24] px-5 py-2.5 text-sm font-semibold text-[#0F172A] shadow transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {streaming ? 'Sending...' : 'Send'}
              </button>
            </form>
          </div>
        </main>

        {/* Right-hand PDF citation panel */}
        {activeCitation && (
          <div className="fixed inset-0 z-40 flex justify-end bg-black/60 lg:static lg:inset-auto lg:z-auto lg:bg-transparent">
            <PdfCitationPanel target={activeCitation} onClose={() => setActiveCitation(null)} />
          </div>
        )}
      </div>
    </div>
  );
}
