<p align="center">
  <img src="apps/web/public/citeroad-logo.svg" alt="CiteRoad Logo" width="240" />
</p>

<h1 align="center">CiteRoad</h1>
<p align="center"><strong>Every answer, cited to the page.</strong></p>

CiteRoad is an access-controlled Retrieval-Augmented Generation (RAG) workspace for road and highway engineering corridors (Concession Agreements, Technical Specifications, Quality Assurance Manuals, DPRs, circulars/amendments, meeting minutes, and scanned inspection memos). Every answer is grounded strictly in PostgreSQL-persisted chunks, respects circular amendment effective dates and package permissions, and links each statement directly to the highlighted page inside the source PDF.

---

## One-Command Run (`docker compose up`)

```bash
cp .env.example .env
# Add GOOGLE_API_KEY (for gemini) or OPENROUTER_API_KEY (for openrouter) in .env
docker compose up --build
```

`docker compose up` starts `db` (`pgvector/pgvector:pg16`), waits for health checks, applies SQL migrations in [apps/api/migrations/](apps/api/migrations/), seeds demo users/packages, ingests the 25 sample PDFs, and exposes:

- **Web UI:** http://localhost:5173
- **API:** http://localhost:4000 (`GET /health`)

### Local Development Run (Without Docker API/Web Containers)

```bash
docker compose up -d db
cp .env.example .env   # configure LLM_PROVIDER & key
npm install
npm run seed
npm run dev            # starts API (:4000) + Vite Web UI (:5173)
```

---

## Demo Accounts & Passwords

All accounts are seeded by `npm run seed` (`SEED_USER_PASSWORD=citeroad123` by default, hashed with `bcrypt`):

| Email | Role | Package Access | Password |
| :--- | :--- | :--- | :--- |
| `admin@citeroad.dev` | `admin` | All packages + Admin UI (`Documents`, `Replace`, `Stats`, `Logs`) | `citeroad123` |
| `eng1@citeroad.dev` | `engineer` | `all` + `PKG1` only | `citeroad123` |
| `eng2@citeroad.dev` | `engineer` | `all` + `PKG2` only | `citeroad123` |
| `ho@citeroad.dev` | `head_office` | All packages (`all`, `PKG1`, `PKG2`, `PKG3`) | `citeroad123` |

---

## LLM Models & How to Plug In an API Key

CiteRoad selects its chat and embedding provider through `LLM_PROVIDER` in `.env` ([apps/api/src/config.ts](apps/api/src/config.ts), [apps/api/src/llm/index.ts](apps/api/src/llm/index.ts)):

| Provider (`LLM_PROVIDER`) | Chat Model (`ENV`) | Embedding Model (`ENV`) | Cost / Notes |
| :--- | :--- | :--- | :--- |
| **`openrouter`** (active in local `.env`) | `nvidia/nemotron-3-ultra-550b-a55b:free` (`OPENROUTER_CHAT_MODEL`) | `nvidia/nemotron-3.5-embed-1b:free` (`OPENROUTER_EMBED_MODEL`) | Free tier (`$0`); 768-dim embeddings |
| **`gemini`** (Docker/schema default) | `gemini-2.5-flash` (`GEMINI_CHAT_MODEL`) | `text-embedding-004` (`GEMINI_EMBED_MODEL`) | Google GenAI (`@langchain/google-genai`) |
| **`ollama`** (fully offline) | `llama3.2` (`OLLAMA_CHAT_MODEL`) | `nomic-embed-text` (`OLLAMA_EMBED_MODEL`) | Local Ollama server (`OLLAMA_BASE_URL`) |

### Plugging In a Key

1. **OpenRouter (free tier or paid models):**
   ```env
   LLM_PROVIDER=openrouter
   OPENROUTER_API_KEY=sk-or-v1-...
   OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
   OPENROUTER_CHAT_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free
   OPENROUTER_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b:free
   EMBEDDING_DIM=768
   ```
2. **Google Gemini:**
   ```env
   LLM_PROVIDER=gemini
   GOOGLE_API_KEY=AIza...
   GEMINI_CHAT_MODEL=gemini-2.5-flash
   GEMINI_EMBED_MODEL=text-embedding-004
   EMBEDDING_DIM=768
   ```
3. **Local Ollama (no cloud key required):**
   ```env
   LLM_PROVIDER=ollama
   OLLAMA_BASE_URL=http://localhost:11434
   OLLAMA_CHAT_MODEL=llama3.2
   OLLAMA_EMBED_MODEL=nomic-embed-text
   EMBEDDING_DIM=768
   ```

> **Important:** Because vector embeddings from different providers live in different vector spaces, re-run `npm run seed` (after clearing old chunks if needed) whenever you switch embedding models (`OPENROUTER_EMBED_MODEL` <-> `GEMINI_EMBED_MODEL` <-> `OLLAMA_EMBED_MODEL`). If a cloud API key is left blank, `/health` and authentication still start while chat requests return `503 LLM key not configured`.

---

## Why This Stack Was Chosen

- **PostgreSQL 16 + `pgvector` + `TSVECTOR` + `pg_trgm`:** Keeps access-controlled structured metadata, HNSW cosine vector search, English full-text search, `JSONB` table rows, audit logs, and job state inside one ACID relational database—avoiding cross-store ACL synchronization bugs between an external vector store and SQL permissions.
- **`pg-boss` inside PostgreSQL:** Provides durable retries (`retryLimit: 2`, exponential backoff) and transactional ingestion queuing without adding Redis or RabbitMQ to local/Docker operations.
- **Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) + Modular Pipeline:** Separates `chunker`, `ocr`, `embeddings`, `retrieval`, `amendments`, `conflicts`, `grade`, `generate`, `language`, and `citations` under [apps/api/src/modules/](apps/api/src/modules/) so business rules stay pure and unit-testable.
- **LangGraph (`@langchain/langgraph`):** Models multi-branch RAG control flow explicitly—handling Hindi translation, clause fast-paths, conflict detection, relevance grading fallback, and database citation verification as inspectable state transitions.
- **`pdfjs-dist` + Poppler (`pdftoppm`) + `tesseract.js` (`eng+hin`):** Extracts coordinate-aligned text from digital PDFs and automatically falls back to `200 DPI` OCR rendering when a page has fewer than `20` non-whitespace characters.
- **React + Vite + Tailwind + `react-pdf`:** Streams Server-Sent Events (SSE) token-by-token alongside an interactive PDF citation viewer that highlights the exact matched text/OCR page on click.

---

## Architecture Diagram

```mermaid
flowchart LR
    U[Engineer / Head Office / Admin Browser] --> W[React + Vite Web UI :5173\nSSE Chat + react-pdf Viewer]
    W -->|/api/* + /health proxy| A[Express API :4000\nAuth, Docs, Chat SSE, Chunks, Admin]
    A -->|enqueue ingest job| Q[(pg-boss Queue\nPostgres pgboss schema)]
    Q -->|poll & process| WK[Document Worker\nOCR -> Chunker -> Embedder]
    WK -->|PDF text / 200 DPI image| OCR[pdfjs-dist + pdftoppm + tesseract.js]
    WK -->|write chunks + HNSW vectors| DB[(PostgreSQL 16 + pgvector\ndocuments, chunks, query_log)]
    A -->|accessWhereClause SQL + RRF| DB
    A -->|LangGraph RAG + SSE stream| LG[Query Graph]
    LG -->|embed / chatJson / chatStream| LLM[LLMProvider\nOpenRouter / Gemini / Ollama]
    WK -->|batch embeddings| LLM
```

---

## LangGraph Flow Diagram

Implemented in [apps/api/src/graph/queryGraph.ts](apps/api/src/graph/queryGraph.ts):

```mermaid
flowchart TD
    S([START]) --> RW[rewrite_question\nDetect Devanagari / translate to EN\nContextualize follow-ups]
    RW --> RT[retrieve_passages\nExact Clause + Hybrid RRF k=60\naccessWhereClause + asOnDate + table_row]
    RT --> DC[detect_conflict\nCompare same-doc_type passages]
    DC -->|conflict detected| VC[validate_citations\nResolve chunk IDs from Postgres]
    DC -->|no conflict| AM[resolve_amendments\nLatest circular effective <= asOnDate]
    AM -->|exact clause match & EN| FP[exact_clause_fast_path\nVerbatim text + amendment note]
    AM -->|exact clause match & HI| GN[generate_answer\nGrounded Hindi/EN prose]
    AM -->|no exact clause match| GR[grade_passages\nScore vs RELEVANCE_THRESHOLD=0.65]
    FP --> VC
    GR -->|passed| GN
    GR -->|failed| NF[not_found\n'I could not find this in the documents.'\n+ top 3 suggestions]
    GN --> VC
    VC -->|valid segments >= 1| E([END])
    VC -->|0 grounded segments| NF
    NF --> E
```

---

## Data Model (ER Diagram)

Defined in [apps/api/migrations/002_schema.sql](apps/api/migrations/002_schema.sql), [003_chunk_source_text.sql](apps/api/migrations/003_chunk_source_text.sql), and [004_stage_latencies.sql](apps/api/migrations/004_stage_latencies.sql):

```mermaid
erDiagram
    users ||--o{ user_packages : assigned
    packages ||--o{ user_packages : grants
    users ||--o{ documents : uploads
    users ||--o{ conversations : owns
    users ||--o{ feedback : submits
    users ||--o{ query_log : triggers
    documents ||--o{ chunks : contains
    documents ||--o| documents : "amends (amends_document_id)"
    documents ||--o| documents : "supersedes (replaced_by)"
    conversations ||--o{ messages : contains
    conversations ||--o{ query_log : tracks
    messages ||--o{ feedback : receives

    users {
      serial id PK
      text email UK
      text name
      text role "admin | engineer | head_office"
    }
    documents {
      serial id PK
      text title
      text doc_type "contract | spec | quality_manual | circular | minutes | other"
      date effective_date
      text package_code
      int amends_document_id FK
      text amends_clause
      int version
      text status "queued | processing | ready | failed | superseded"
      int replaced_by FK
    }
    chunks {
      serial id PK
      int document_id FK
      int page
      text clause_number
      text chunk_type "text | table"
      jsonb table_row
      text content
      text source_text
      vector embedding
      tsvector tsv
      text source "text | ocr"
    }
    query_log {
      serial id PK
      int user_id FK
      text question
      int latency_ms
      jsonb stage_latencies
      int tokens_in
      int tokens_out
      numeric cost_usd
      int[] retrieved_chunk_ids
      text outcome "answered | not_found"
    }
```

---

## Access-Control Design

Authorization is enforced uniformly at the database boundary—never via post-retrieval filtering in Node memory:

1. **Single SQL Predicate (`accessWhereClause(ctx)`):** Every retrieval query (vector, keyword, exact clause, table-row match, amendment lookup, conflict check, and citation verification) calls `accessWhereClause(ctx)` in [apps/api/src/modules/retrieval/access.ts](apps/api/src/modules/retrieval/access.ts):
   - `admin` / `head_office`: `d.status = 'ready'`
   - `engineer`: `d.status = 'ready' AND (d.package_code = 'all' OR d.package_code = ANY($n::text[]))`
   - Any `queued`, `processing`, `failed`, or `superseded` document is excluded from all roles.
2. **File Endpoint (`GET /api/documents/:id/file`):** Queries `documents` filtered with `accessWhereClause(ctx)` in [apps/api/src/documents/routes.ts](apps/api/src/documents/routes.ts#L720-L738). Unauthorized, non-ready, or superseded documents return `404 Not Found` (never `403`) so protected document existence cannot be probed.
3. **Chunk Endpoint (`GET /api/chunks/:id`):** Joins `chunks` to `documents` filtered with `accessWhereClause(ctx)` in [apps/api/src/chunks/routes.ts](apps/api/src/chunks/routes.ts#L45-L67), returning `404 Not Found` if the user lacks access or the parent document is not `ready`.

---

## Core Domain Rules

### Amendment Rule
Implemented in [apps/api/src/modules/amendments/amendments.ts](apps/api/src/modules/amendments/amendments.ts):
- Circulars (`doc_type = 'circular'`) link to a target document (`amends_document_id`) and clause (`amends_clause`), filtered by `effective_date <= asOnDate` (circulars effective after `asOnDate` do not apply).
- When multiple circulars amend the same document + clause up to `asOnDate`, the **latest effective circular wins** (`ORDER BY effective_date DESC NULLS LAST, id DESC`).
- The original passage is annotated `AMENDED by <circular>, effective <date>`, surfaced alongside the superseding circular, and accompanied by a **What changed** summary.

### Replace-Document Rule
Implemented in `POST /api/documents/:id/replace` ([apps/api/src/documents/routes.ts](apps/api/src/documents/routes.ts#L356-L565)):
- Runs inside an ACID transaction (`BEGIN ... COMMIT`, `SELECT ... FOR UPDATE` on the old document):
  1. Immediately deletes all chunks belonging to the old document (`DELETE FROM chunks WHERE document_id = old.id`).
  2. Inserts the replacement document at `version + 1` with `status = 'queued'`.
  3. Marks the old row `status = 'superseded'` and `replaced_by = new.id`, while retaining the old PDF file on disk for the version audit endpoint (`GET /api/documents/:id/versions`).
  4. Re-points any circulars referencing the old document (`SET amends_document_id = new.id WHERE amends_document_id = old.id`).
- Neither v1 nor v2 is retrievable until v2 completes ingestion (`status = 'ready'`).

### Citation Guarantee
Implemented in [apps/api/src/modules/citations/citations.ts](apps/api/src/modules/citations/citations.ts):
- LLM-generated answers reference retrieved passages only by abstract IDs (`[P1]`, `[P2]`).
- `validateAndResolveCitations` rejects any hallucinated/out-of-scope ID, strips any ungrounded segment, and queries PostgreSQL (`chunks INNER JOIN documents WHERE c.id = ANY($1) AND ${access.sql}`) to attach authoritative `document_id`, `document_title`, `page`, `clause_number`, and `quote` (`COALESCE(c.source_text, c.content)`). If zero segments survive validation, CiteRoad falls back to `"I could not find this in the documents."`.

---

## Implemented Variants & Enhancements

All four architectural variants plus bilingual Hindi support and stage-level telemetry are built into the pipeline:

| Feature / Variant | Implementation Summary | Key Files |
| :--- | :--- | :--- |
| **Variant A — Exact Clause** | Extended clause/sub-clause/section/Hindi (`धारा`) regex detection; verbatim fast-path skipping LLM generation when exact English clause matches exist, preserving amendment notes. | [retrieval.ts](apps/api/src/modules/retrieval/retrieval.ts), [queryGraph.ts](apps/api/src/graph/queryGraph.ts) |
| **Variant B — Structured Tables** | Stores table rows as `JSONB` with column headers, matches row/column labels during retrieval, passes matched rows to generation, and renders structured row tables above the answer in the UI. | [chunker](apps/api/src/modules/chunker/), [tableMatch.ts](apps/api/src/modules/retrieval/tableMatch.ts) |
| **Variant C — As-On Date** | Filters eligible documents and circulars by `effective_date <= asOnDate` across retrieval and amendment resolution, surfacing the active effective date on every reply. | [retrieval.ts](apps/api/src/modules/retrieval/retrieval.ts), [amendments.ts](apps/api/src/modules/amendments/amendments.ts) |
| **Variant D — Conflict Detection** | `detect_conflict` compares passages across distinct documents sharing the same `doc_type` rank (without an amendment link) and emits `"These documents disagree; I am not choosing between them."` with both dated citations. | [detectConflict.ts](apps/api/src/modules/conflicts/detectConflict.ts) |
| **Hindi + Cost/Latency Telemetry** | Detects Devanagari queries (`translateHindiForRetrieval`), answers in Hindi with DB citations intact, logs `stage_latencies` (`rewrite`, `retrieve`, `grade`, `generate`) and `cost_usd`, and exposes Admin stats + retrieval-mode comparison. | [language](apps/api/src/modules/language/), [runner.ts](apps/api/src/eval/runner.ts) |

---

## Assumptions

- PostgreSQL (`pgvector/pgvector:pg16`) is available with `vector` and `pg_trgm` extensions enabled (handled automatically by migrations).
- `EMBEDDING_DIM` matches across `.env`, SQL migration (`vector(768)`), and all indexed document chunks.
- Scanned PDFs require Poppler (`pdftoppm`) on `PATH` and Tesseract language files (`eng.traineddata`, `hin.traineddata`) locally or via CDN.
- Circulars specify `amends_document_id`, `amends_clause`, and `effective_date` at upload time so temporal precedence and `asOnDate` cutoffs stay deterministic.

---

## Known Limits

- **OpenRouter `:free` Tier Daily Limit:** Accounts without credits are capped by OpenRouter at **50 `:free` requests/day** (`free-models-per-day`). Seeding all 25 sample PDFs consumes ~38 requests; heavy interactive querying requires either adding OpenRouter credits, swapping to Gemini (`LLM_PROVIDER=gemini`), or running Ollama locally (`LLM_PROVIDER=ollama`).
- **Single-Process Worker Scale:** `pg-boss` runs in-process with the API server by default, which is simple for single-node Docker/local deployments but would need a standalone worker process for multi-replica autoscaling.
- **Scanned PDF Dependencies:** Windows hosts without Poppler (`pdftoppm`) on `PATH` cannot rasterize image-only PDF pages until `oschwartz10612.Poppler` is installed.
- **Embedding Model Coupling:** Changing embedding models changes the vector space; previously indexed chunks must be re-embedded (`npm run seed` after truncating `documents`/`chunks`).

---

## Test & Evaluation Commands

```bash
# Lint + strict TypeScript checks across all workspaces
npm run lint

# Unit + API/DB Vitest test suites (runs FakeLLM; Postgres tests use live DB)
npm test

# Vitest v8 code coverage report (apps/api/coverage/)
npm run test:coverage

# Dedicated Docker Postgres integration test suite
npm run test:integration

# Full 42-question RAG & citation evaluation harness + retrieval mode comparison
# Writes eval/results.json & eval/results.md
npm run eval

# Production TypeScript + Vite builds
npm run build
```

---

## Documentation

- [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) — Timed presenter script for live walkthroughs.
- [docs/DEMO_QUESTIONS.md](docs/DEMO_QUESTIONS.md) — Curated Q&A verification set for the seeded NH-48 corridor corpus.
- [docs/architecture.md](docs/architecture.md) — Short module-boundary architecture reference.
