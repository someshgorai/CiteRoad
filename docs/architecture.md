# CiteRoad Architecture Overview

**Tagline:** Every answer, cited to the page.

## Monorepo Layout

- `apps/api`: Node 20 + Express + strict TypeScript service.
- `apps/web`: React + Vite + TypeScript + Tailwind + `react-router` + `react-pdf` frontend.
- `eval/`: Automated RAG & citation evaluation harness (`npm run eval`).
- `sample-data/`: Road-project sample documents and seeding sources.
- `docs/`: Architecture and operational documentation.

## Module Boundaries (`apps/api/src/modules/`)

1. `chunker`: Splits extracted pages into citation-trackable chunks.
2. `ocr`: Renders scanned pages via `pdftoppm` (`poppler-utils`) and runs `tesseract.js` (`eng`, `hin`).
3. `embeddings`: Generates vector embeddings via Gemini or Ollama (`EMBEDDING_DIM`, default `768`).
4. `retrieval`: Queries `pgvector` using `accessWhereClause(ctx)` exclusively.
5. `amendments`: Resolves superseding circulars and contract amendments.
6. `grade`: Grades retrieved chunks against `RELEVANCE_THRESHOLD`.
7. `generate`: Synthesizes grounded answers via LangGraph/LangChain.
8. `citations`: Resolves page-level citations strictly from retrieved chunk IDs in PostgreSQL.

## Zero-Step Docker Startup

Running `docker compose up` starts `db` (`pgvector/pgvector:pg16`), waits for PostgreSQL readiness, runs SQL migrations, executes user seeding, runs sample-data generation/indexing, and launches `api` and `web` automatically.
