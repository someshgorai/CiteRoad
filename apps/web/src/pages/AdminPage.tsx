import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  type AdminFeedbackItem,
  type AdminStatsResponse,
  ApiRequestError,
  type DocumentRecord,
  type DocumentStatus,
  type DocumentType,
  fetchAdminDocuments,
  fetchAdminFeedback,
  fetchAdminStats,
  replaceDocument,
  uploadDocument,
} from '../api/client';
import { AppHeader } from '../components/AppHeader';
import { useAuth } from '../context/AuthContext';

type AdminTab = 'documents' | 'feedback' | 'stats';

const DOC_TYPES: ReadonlyArray<{ value: DocumentType; label: string }> = [
  { value: 'contract', label: 'Contract' },
  { value: 'spec', label: 'Specification' },
  { value: 'quality_manual', label: 'Quality Manual' },
  { value: 'circular', label: 'Circular' },
  { value: 'minutes', label: 'Minutes' },
  { value: 'other', label: 'Other' },
];

const PACKAGES = ['all', 'PKG1', 'PKG2', 'PKG3'] as const;
const MAX_PDF_BYTES = 50 * 1024 * 1024;

function StatusBadge({ status }: { status: DocumentStatus }) {
  const styles: Record<DocumentStatus, string> = {
    queued: 'border-amber-500/40 bg-amber-500/15 text-[#FBBF24]',
    processing: 'border-blue-500/40 bg-blue-500/20 text-blue-200 animate-pulse',
    ready: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    failed: 'border-red-500/40 bg-red-500/15 text-red-300',
    superseded: 'border-slate-600 bg-slate-800 text-slate-400',
  };

  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold capitalize ${styles[status]}`}
    >
      {status}
    </span>
  );
}

export function AdminPage() {
  const { token } = useAuth();
  const [activeTab, setActiveTab] = useState<AdminTab>('documents');

  // Documents state
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [docsLoading, setDocsLoading] = useState(true);
  const [docsError, setDocsError] = useState<string | null>(null);

  // Upload form state
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [docType, setDocType] = useState<DocumentType>('spec');
  const [issueDate, setIssueDate] = useState('');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [packageCode, setPackageCode] = useState<string>('all');
  const [amendsDocId, setAmendsDocId] = useState('');
  const [amendsClause, setAmendsClause] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);

  // Replace modal state
  const [replaceTarget, setReplaceTarget] = useState<DocumentRecord | null>(null);
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const [replaceTitle, setReplaceTitle] = useState('');
  const [replaceEffectiveDate, setReplaceEffectiveDate] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);

  // Feedback state
  const [feedbackList, setFeedbackList] = useState<AdminFeedbackItem[]>([]);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  // Stats state
  const [stats, setStats] = useState<AdminStatsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);

  const loadDocuments = useCallback(
    async (silent = false) => {
      if (!token) {
        return;
      }
      if (!silent) {
        setDocsLoading(true);
      }
      try {
        const res = await fetchAdminDocuments(token);
        setDocuments(res.documents);
        setDocsError(null);
      } catch (err) {
        setDocsError(err instanceof ApiRequestError ? err.message : 'Failed to load documents.');
      } finally {
        if (!silent) {
          setDocsLoading(false);
        }
      }
    },
    [token],
  );

  // Poll documents every 3 seconds while Documents tab is active
  useEffect(() => {
    if (activeTab !== 'documents') {
      return;
    }
    void loadDocuments(false);
    const intervalId = window.setInterval(() => {
      void loadDocuments(true);
    }, 3000);
    return () => window.clearInterval(intervalId);
  }, [activeTab, loadDocuments]);

  useEffect(() => {
    if (!token || activeTab !== 'feedback') {
      return;
    }
    setFeedbackLoading(true);
    setFeedbackError(null);
    fetchAdminFeedback(token)
      .then((res) => setFeedbackList(res.feedback))
      .catch((err: unknown) =>
        setFeedbackError(err instanceof ApiRequestError ? err.message : 'Failed to load feedback.'),
      )
      .finally(() => setFeedbackLoading(false));
  }, [activeTab, token]);

  useEffect(() => {
    if (!token || activeTab !== 'stats') {
      return;
    }
    setStatsLoading(true);
    setStatsError(null);
    fetchAdminStats(token)
      .then((res) => setStats(res))
      .catch((err: unknown) =>
        setStatsError(err instanceof ApiRequestError ? err.message : 'Failed to load stats.'),
      )
      .finally(() => setStatsLoading(false));
  }, [activeTab, token]);

  async function handleUploadSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!token) {
      return;
    }

    setUploadError(null);
    setUploadSuccess(null);

    if (!uploadFile) {
      setUploadError('Please select a PDF file.');
      return;
    }
    if (uploadFile.type !== 'application/pdf') {
      setUploadError('Only application/pdf files are accepted.');
      return;
    }
    if (uploadFile.size > MAX_PDF_BYTES) {
      setUploadError('PDF file must be 50 MB or smaller.');
      return;
    }
    if (docType === 'circular' && (!amendsDocId.trim() || !amendsClause.trim())) {
      setUploadError('Circulars require both amended document and amended clause.');
      return;
    }

    const formData = new FormData();
    formData.append('file', uploadFile);
    formData.append('title', title.trim());
    formData.append('doc_type', docType);
    formData.append('package_code', packageCode);
    if (issueDate) {
      formData.append('issue_date', issueDate);
    }
    if (effectiveDate) {
      formData.append('effective_date', effectiveDate);
    }
    if (docType === 'circular') {
      formData.append('amends_document_id', amendsDocId.trim());
      formData.append('amends_clause', amendsClause.trim());
    }

    setUploading(true);
    try {
      const res = await uploadDocument(token, formData);
      setUploadSuccess(`Queued "${res.document.title}" (ID #${res.document.id}) for ingestion.`);
      setUploadFile(null);
      setTitle('');
      setIssueDate('');
      setEffectiveDate('');
      setAmendsDocId('');
      setAmendsClause('');
      await loadDocuments(true);
    } catch (err) {
      setUploadError(err instanceof ApiRequestError ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  }

  function openReplaceModal(doc: DocumentRecord): void {
    setReplaceTarget(doc);
    setReplaceFile(null);
    setReplaceTitle(doc.title);
    setReplaceEffectiveDate(doc.effective_date ? doc.effective_date.slice(0, 10) : '');
    setReplaceError(null);
  }

  async function handleReplaceSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!token || !replaceTarget) {
      return;
    }
    if (!replaceFile) {
      setReplaceError('Please select a replacement PDF file.');
      return;
    }

    const formData = new FormData();
    formData.append('file', replaceFile);
    if (replaceTitle.trim() && replaceTitle.trim() !== replaceTarget.title) {
      formData.append('title', replaceTitle.trim());
    }
    if (replaceEffectiveDate) {
      formData.append('effective_date', replaceEffectiveDate);
    }

    setReplacing(true);
    setReplaceError(null);
    try {
      await replaceDocument(token, replaceTarget.id, formData);
      setReplaceTarget(null);
      await loadDocuments(true);
    } catch (err) {
      setReplaceError(err instanceof ApiRequestError ? err.message : 'Replacement failed.');
    } finally {
      setReplacing(false);
    }
  }

  const nonSupersededDocs = documents.filter((d) => d.status !== 'superseded');

  return (
    <div className="min-h-screen bg-[#0F172A] text-slate-100">
      <AppHeader />

      <main className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold text-white">Administration</h1>
            <p className="mt-1 text-sm text-slate-400">
              Manage road-project PDFs, monitor ingestion status, review user feedback, and track query cost.
            </p>
          </div>

          <div role="tablist" aria-label="Admin sections" className="flex gap-2">
            {(
              [
                { id: 'documents', label: 'Documents' },
                { id: 'feedback', label: 'Feedback' },
                { id: 'stats', label: 'Stats' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`rounded-lg px-4 py-2 text-sm font-semibold transition ${
                  activeTab === tab.id
                    ? 'bg-[#1E3A8A] text-white'
                    : 'border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* DOCUMENTS TAB */}
        {activeTab === 'documents' && (
          <div className="mt-6 grid gap-6 lg:grid-cols-[380px_1fr]">
            {/* Upload form */}
            <section className="h-fit rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
              <h2 className="text-base font-semibold text-white">Upload PDF Document</h2>
              <p className="mt-1 text-xs text-slate-400">Max 50 MB, application/pdf only.</p>

              <form onSubmit={(e) => void handleUploadSubmit(e)} className="mt-4 space-y-3.5">
                {uploadError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-red-500/40 bg-red-950/60 p-2.5 text-xs text-red-200"
                  >
                    {uploadError}
                  </div>
                )}
                {uploadSuccess && (
                  <div
                    role="status"
                    className="rounded-lg border border-emerald-500/40 bg-emerald-950/60 p-2.5 text-xs text-emerald-200"
                  >
                    {uploadSuccess}
                  </div>
                )}

                <div>
                  <label htmlFor="doc-file" className="block text-xs font-medium text-slate-300">
                    PDF File
                  </label>
                  <input
                    id="doc-file"
                    type="file"
                    accept="application/pdf,.pdf"
                    required
                    onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-1.5 text-xs text-slate-200 file:mr-3 file:rounded file:border-0 file:bg-[#1E3A8A] file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-white"
                  />
                </div>

                <div>
                  <label htmlFor="doc-title" className="block text-xs font-medium text-slate-300">
                    Title
                  </label>
                  <input
                    id="doc-title"
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Concession Agreement Package 1"
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="doc-type" className="block text-xs font-medium text-slate-300">
                      Type
                    </label>
                    <select
                      id="doc-type"
                      value={docType}
                      onChange={(e) => setDocType(e.target.value as DocumentType)}
                      className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-2 text-sm text-white focus:border-[#FBBF24] focus:outline-none"
                    >
                      {DOC_TYPES.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="doc-pkg" className="block text-xs font-medium text-slate-300">
                      Package
                    </label>
                    <select
                      id="doc-pkg"
                      value={packageCode}
                      onChange={(e) => setPackageCode(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-2 text-sm text-white focus:border-[#FBBF24] focus:outline-none"
                    >
                      {PACKAGES.map((pkg) => (
                        <option key={pkg} value={pkg}>
                          {pkg}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="doc-issue" className="block text-xs font-medium text-slate-300">
                      Issue date
                    </label>
                    <input
                      id="doc-issue"
                      type="date"
                      value={issueDate}
                      onChange={(e) => setIssueDate(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-1.5 text-xs text-white focus:border-[#FBBF24] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="doc-eff" className="block text-xs font-medium text-slate-300">
                      Effective date
                    </label>
                    <input
                      id="doc-eff"
                      type="date"
                      value={effectiveDate}
                      onChange={(e) => setEffectiveDate(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-1.5 text-xs text-white focus:border-[#FBBF24] focus:outline-none"
                    />
                  </div>
                </div>

                {docType === 'circular' && (
                  <div className="space-y-3 rounded-xl border border-[#FBBF24]/40 bg-amber-950/20 p-3">
                    <p className="text-xs font-semibold text-[#FBBF24]">
                      Circular Amendment Target
                    </p>
                    <div>
                      <label
                        htmlFor="amends-doc"
                        className="block text-xs font-medium text-slate-200"
                      >
                        Amends Document
                      </label>
                      {nonSupersededDocs.length > 0 ? (
                        <select
                          id="amends-doc"
                          required
                          value={amendsDocId}
                          onChange={(e) => setAmendsDocId(e.target.value)}
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-2 text-xs text-white focus:border-[#FBBF24] focus:outline-none"
                        >
                          <option value="">Select target document...</option>
                          {nonSupersededDocs.map((d) => (
                            <option key={d.id} value={String(d.id)}>
                              #{d.id} — {d.title} ({d.package_code})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id="amends-doc"
                          type="number"
                          min={1}
                          required
                          value={amendsDocId}
                          onChange={(e) => setAmendsDocId(e.target.value)}
                          placeholder="Document ID"
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-2 text-xs text-white"
                        />
                      )}
                    </div>

                    <div>
                      <label
                        htmlFor="amends-clause"
                        className="block text-xs font-medium text-slate-200"
                      >
                        Amends Clause
                      </label>
                      <input
                        id="amends-clause"
                        type="text"
                        required
                        value={amendsClause}
                        onChange={(e) => setAmendsClause(e.target.value)}
                        placeholder="e.g. 7.1"
                        className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-2 text-xs text-white placeholder-slate-500 focus:border-[#FBBF24] focus:outline-none"
                      />
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={uploading}
                  className="w-full rounded-lg bg-[#FBBF24] px-4 py-2.5 text-sm font-semibold text-[#0F172A] shadow transition hover:bg-amber-300 disabled:opacity-60"
                >
                  {uploading ? 'Uploading...' : 'Upload & Queue Ingestion'}
                </button>
              </form>
            </section>

            {/* Documents table */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-white">
                  Documents ({documents.length})
                </h2>
                <span className="text-xs text-slate-400">Auto-refreshes every 3s</span>
              </div>

              {docsError && (
                <div
                  role="alert"
                  className="mt-3 rounded-lg border border-red-500/40 bg-red-950/60 p-3 text-xs text-red-200"
                >
                  {docsError}
                </div>
              )}

              {docsLoading ? (
                <div className="mt-4 space-y-2.5 animate-pulse" aria-label="Loading documents">
                  <div className="h-12 rounded-lg bg-slate-800" />
                  <div className="h-12 rounded-lg bg-slate-800" />
                  <div className="h-12 rounded-lg bg-slate-800" />
                </div>
              ) : documents.length === 0 ? (
                <p className="mt-6 text-center text-sm text-slate-400">
                  No documents uploaded yet.
                </p>
              ) : (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-800 text-xs uppercase tracking-wider text-slate-400">
                        <th className="py-2.5 pr-3">ID / Title</th>
                        <th className="py-2.5 pr-3">Type</th>
                        <th className="py-2.5 pr-3">Package</th>
                        <th className="py-2.5 pr-3">Ver</th>
                        <th className="py-2.5 pr-3">Status</th>
                        <th className="py-2.5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {documents.map((doc) => (
                        <tr key={doc.id} className="align-top">
                          <td className="py-3 pr-3">
                            <div className="font-medium text-white">
                              #{doc.id} {doc.title}
                            </div>
                            {doc.amends_clause && (
                              <div className="mt-0.5 text-xs text-[#FBBF24]">
                                Amends doc #{doc.amends_document_id}, clause {doc.amends_clause}
                              </div>
                            )}
                            {doc.status === 'failed' && doc.failure_reason && (
                              <div className="mt-1 rounded border border-red-500/30 bg-red-950/40 px-2 py-1 text-xs text-red-200">
                                {doc.failure_reason}
                              </div>
                            )}
                          </td>
                          <td className="py-3 pr-3 text-xs text-slate-300">{doc.doc_type}</td>
                          <td className="py-3 pr-3 text-xs text-slate-300">{doc.package_code}</td>
                          <td className="py-3 pr-3 text-xs text-slate-300">v{doc.version}</td>
                          <td className="py-3 pr-3">
                            <StatusBadge status={doc.status} />
                          </td>
                          <td className="py-3 text-right">
                            {doc.status !== 'superseded' && (
                              <button
                                type="button"
                                onClick={() => openReplaceModal(doc)}
                                className="rounded-md border border-slate-700 bg-[#0F172A] px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:border-[#FBBF24] hover:text-[#FBBF24]"
                              >
                                Replace
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}

        {/* FEEDBACK TAB */}
        {activeTab === 'feedback' && (
          <section className="mt-6 rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
            <h2 className="text-base font-semibold text-white">User Feedback</h2>

            {feedbackError && (
              <div
                role="alert"
                className="mt-3 rounded-lg border border-red-500/40 bg-red-950/60 p-3 text-xs text-red-200"
              >
                {feedbackError}
              </div>
            )}

            {feedbackLoading ? (
              <div className="mt-4 space-y-3 animate-pulse" aria-label="Loading feedback">
                <div className="h-16 rounded-lg bg-slate-800" />
                <div className="h-16 rounded-lg bg-slate-800" />
              </div>
            ) : feedbackList.length === 0 ? (
              <p className="mt-6 text-center text-sm text-slate-400">No feedback submitted yet.</p>
            ) : (
              <div className="mt-4 space-y-3">
                {feedbackList.map((fb) => (
                  <article
                    key={fb.id}
                    className="rounded-xl border border-slate-800 bg-[#0F172A]/80 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                            fb.rating === 'up'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-red-500/20 text-red-300'
                          }`}
                        >
                          {fb.rating === 'up' ? '👍 Up' : '👎 Down'}
                        </span>
                        <span className="text-xs font-medium text-slate-200">
                          {fb.user_name} ({fb.user_email})
                        </span>
                      </div>
                      <span className="text-xs text-slate-500">
                        {new Date(fb.created_at).toLocaleString()}
                      </span>
                    </div>
                    {fb.question && (
                      <p className="mt-2 text-xs text-slate-400">
                        <span className="font-semibold text-slate-300">Question: </span>
                        {fb.question}
                      </p>
                    )}
                    <p className="mt-1 text-sm text-slate-200">
                      <span className="font-semibold text-slate-300">Answer: </span>
                      {fb.answer}
                    </p>
                    {fb.comment && (
                      <p className="mt-2 rounded bg-slate-900 px-3 py-1.5 text-xs text-[#FBBF24]">
                        Comment: {fb.comment}
                      </p>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {/* STATS TAB */}
        {activeTab === 'stats' && (
          <section className="mt-6 space-y-6">
            {statsError && (
              <div
                role="alert"
                className="rounded-lg border border-red-500/40 bg-red-950/60 p-3 text-xs text-red-200"
              >
                {statsError}
              </div>
            )}

            {statsLoading ? (
              <div className="grid gap-4 sm:grid-cols-4 animate-pulse" aria-label="Loading stats">
                <div className="h-24 rounded-xl bg-slate-800" />
                <div className="h-24 rounded-xl bg-slate-800" />
                <div className="h-24 rounded-xl bg-slate-800" />
                <div className="h-24 rounded-xl bg-slate-800" />
              </div>
            ) : (
              stats && (
                <>
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
                      <p className="text-xs text-slate-400">Total Queries</p>
                      <p className="mt-1 text-2xl font-bold text-white">
                        {stats.averages.total_queries}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        {stats.averages.answered_count} answered / {stats.averages.not_found_count}{' '}
                        not found
                      </p>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
                      <p className="text-xs text-slate-400">Avg / Total Latency</p>
                      <p className="mt-1 text-2xl font-bold text-white">
                        {Math.round(stats.averages.avg_latency_ms)} ms
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        Total:{' '}
                        {Math.round(
                          stats.averages.total_latency_ms ??
                            stats.queries.reduce((s, q) => s + (q.latency_ms ?? 0), 0),
                        )}{' '}
                        ms
                      </p>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
                      <p className="text-xs text-slate-400">Tokens In / Out (Avg & Total)</p>
                      <p className="mt-1 text-2xl font-bold text-white">
                        {Math.round(stats.averages.avg_tokens_in)} /{' '}
                        {Math.round(stats.averages.avg_tokens_out)}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        Total:{' '}
                        {stats.averages.total_tokens_in ??
                          stats.queries.reduce((s, q) => s + (q.tokens_in ?? 0), 0)}{' '}
                        /{' '}
                        {stats.averages.total_tokens_out ??
                          stats.queries.reduce((s, q) => s + (q.tokens_out ?? 0), 0)}
                      </p>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
                      <p className="text-xs text-slate-400">Avg / Total Cost</p>
                      <p className="mt-1 text-2xl font-bold text-[#FBBF24]">
                        ${stats.averages.avg_cost_usd.toFixed(5)}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        Total: ${stats.averages.total_cost_usd.toFixed(5)}
                      </p>
                    </div>
                  </div>

                  {/* Stage latency breakdown */}
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    {(
                      [
                        ['Rewrite', 'rewrite'],
                        ['Retrieve', 'retrieve'],
                        ['Grade', 'grade'],
                        ['Generate', 'generate'],
                      ] as const
                    ).map(([label, key]) => {
                      const avgMs = Math.round(stats.averages.avg_stage_latencies_ms?.[key] ?? 0);
                      const totalMs = Math.round(stats.averages.stage_totals_ms?.[key] ?? 0);
                      return (
                        <div
                          key={key}
                          className="rounded-xl border border-slate-800 bg-[#0F172A]/70 px-4 py-3"
                        >
                          <p className="text-xs font-medium text-slate-400">{label} Stage</p>
                          <p className="mt-0.5 text-lg font-semibold text-white">
                            {avgMs} ms <span className="text-xs font-normal text-slate-400">avg</span>
                          </p>
                          <p className="text-[11px] text-slate-400">Total: {totalMs} ms</p>
                        </div>
                      );
                    })}
                  </div>

                  <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
                    <h2 className="text-base font-semibold text-white">Per-Answer Query Log</h2>
                    {stats.queries.length === 0 ? (
                      <p className="mt-4 text-sm text-slate-400">No queries logged yet.</p>
                    ) : (
                      <div className="mt-4 overflow-x-auto">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-slate-800 uppercase tracking-wider text-slate-400">
                              <th className="py-2 pr-3">Question</th>
                              <th className="py-2 pr-3">Outcome</th>
                              <th className="py-2 pr-3">Total</th>
                              <th className="py-2 pr-3">Rewrite</th>
                              <th className="py-2 pr-3">Retrieve</th>
                              <th className="py-2 pr-3">Grade</th>
                              <th className="py-2 pr-3">Generate</th>
                              <th className="py-2 pr-3">Tokens (In/Out)</th>
                              <th className="py-2 pr-3">Cost (USD)</th>
                              <th className="py-2">Time</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/70">
                            {stats.queries.map((q) => (
                              <tr key={q.id}>
                                <td className="max-w-xs truncate py-2.5 pr-3 text-slate-200">
                                  {q.question}
                                </td>
                                <td className="py-2.5 pr-3">
                                  <span
                                    className={`rounded-full px-2 py-0.5 font-semibold ${
                                      q.outcome === 'answered'
                                        ? 'bg-emerald-500/20 text-emerald-300'
                                        : 'bg-amber-500/20 text-[#FBBF24]'
                                    }`}
                                  >
                                    {q.outcome}
                                  </span>
                                </td>
                                <td className="py-2.5 pr-3 font-medium text-white">
                                  {q.latency_ms ?? 0} ms
                                </td>
                                <td className="py-2.5 pr-3 text-slate-300">
                                  {q.stage_latencies?.rewrite ?? 0} ms
                                </td>
                                <td className="py-2.5 pr-3 text-slate-300">
                                  {q.stage_latencies?.retrieve ?? 0} ms
                                </td>
                                <td className="py-2.5 pr-3 text-slate-300">
                                  {q.stage_latencies?.grade ?? 0} ms
                                </td>
                                <td className="py-2.5 pr-3 text-slate-300">
                                  {q.stage_latencies?.generate ?? 0} ms
                                </td>
                                <td className="py-2.5 pr-3 text-slate-300">
                                  {q.tokens_in ?? 0} / {q.tokens_out ?? 0}
                                </td>
                                <td className="py-2.5 pr-3 text-[#FBBF24]">
                                  ${q.cost_usd.toFixed(6)}
                                </td>
                                <td className="py-2.5 text-slate-400">
                                  {new Date(q.created_at).toLocaleString()}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="border-t-2 border-slate-700 bg-slate-950/60 font-semibold text-white">
                              <td className="py-2.5 pr-3" colSpan={2}>
                                Totals ({stats.averages.total_queries} queries)
                              </td>
                              <td className="py-2.5 pr-3">
                                {Math.round(
                                  stats.averages.total_latency_ms ??
                                    stats.queries.reduce((s, q) => s + (q.latency_ms ?? 0), 0),
                                )}{' '}
                                ms
                              </td>
                              <td className="py-2.5 pr-3">
                                {Math.round(
                                  stats.averages.stage_totals_ms?.rewrite ??
                                    stats.queries.reduce(
                                      (s, q) => s + (q.stage_latencies?.rewrite ?? 0),
                                      0,
                                    ),
                                )}{' '}
                                ms
                              </td>
                              <td className="py-2.5 pr-3">
                                {Math.round(
                                  stats.averages.stage_totals_ms?.retrieve ??
                                    stats.queries.reduce(
                                      (s, q) => s + (q.stage_latencies?.retrieve ?? 0),
                                      0,
                                    ),
                                )}{' '}
                                ms
                              </td>
                              <td className="py-2.5 pr-3">
                                {Math.round(
                                  stats.averages.stage_totals_ms?.grade ??
                                    stats.queries.reduce(
                                      (s, q) => s + (q.stage_latencies?.grade ?? 0),
                                      0,
                                    ),
                                )}{' '}
                                ms
                              </td>
                              <td className="py-2.5 pr-3">
                                {Math.round(
                                  stats.averages.stage_totals_ms?.generate ??
                                    stats.queries.reduce(
                                      (s, q) => s + (q.stage_latencies?.generate ?? 0),
                                      0,
                                    ),
                                )}{' '}
                                ms
                              </td>
                              <td className="py-2.5 pr-3">
                                {stats.averages.total_tokens_in ??
                                  stats.queries.reduce((s, q) => s + (q.tokens_in ?? 0), 0)}{' '}
                                /{' '}
                                {stats.averages.total_tokens_out ??
                                  stats.queries.reduce((s, q) => s + (q.tokens_out ?? 0), 0)}
                              </td>
                              <td className="py-2.5 pr-3 text-[#FBBF24]">
                                ${stats.averages.total_cost_usd.toFixed(6)}
                              </td>
                              <td className="py-2.5" />
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )
            )}
          </section>
        )}
      </main>

      {/* Replace modal */}
      {replaceTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Replace ${replaceTarget.title}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-white">
              Replace #{replaceTarget.id}: {replaceTarget.title}
            </h3>
            <p className="mt-1 text-xs text-slate-400">
              Current version v{replaceTarget.version} will be marked superseded and replaced by v
              {replaceTarget.version + 1}.
            </p>

            <form onSubmit={(e) => void handleReplaceSubmit(e)} className="mt-4 space-y-3.5">
              {replaceError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-500/40 bg-red-950/60 p-2.5 text-xs text-red-200"
                >
                  {replaceError}
                </div>
              )}

              <div>
                <label htmlFor="replace-file" className="block text-xs font-medium text-slate-300">
                  New PDF File
                </label>
                <input
                  id="replace-file"
                  type="file"
                  accept="application/pdf,.pdf"
                  required
                  onChange={(e) => setReplaceFile(e.target.files?.[0] ?? null)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-2.5 py-1.5 text-xs text-slate-200"
                />
              </div>

              <div>
                <label htmlFor="replace-title" className="block text-xs font-medium text-slate-300">
                  Title (optional override)
                </label>
                <input
                  id="replace-title"
                  type="text"
                  value={replaceTitle}
                  onChange={(e) => setReplaceTitle(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-3 py-2 text-sm text-white"
                />
              </div>

              <div>
                <label htmlFor="replace-eff" className="block text-xs font-medium text-slate-300">
                  Effective date (optional override)
                </label>
                <input
                  id="replace-eff"
                  type="date"
                  value={replaceEffectiveDate}
                  onChange={(e) => setReplaceEffectiveDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-[#0F172A] px-3 py-2 text-xs text-white"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReplaceTarget(null)}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={replacing}
                  className="rounded-lg bg-[#FBBF24] px-4 py-2 text-xs font-semibold text-[#0F172A] hover:bg-amber-300 disabled:opacity-60"
                >
                  {replacing ? 'Replacing...' : 'Confirm Replace'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
