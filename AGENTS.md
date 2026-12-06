# CiteRoad Project Rules

**CiteRoad** — *Every answer, cited to the page.*

All future work in this repository MUST follow these rules without exception:

1. **TypeScript strict, no `any` without a comment.**
   - All TypeScript packages extend `tsconfig.base.json` (`strict: true`, `noImplicitAny: true`, `strictNullChecks: true`, `noUncheckedIndexedAccess: true`).
   - ESLint enforces `@typescript-eslint/no-explicit-any`. Any unavoidable `any` requires an inline `eslint-disable-next-line` with a written justification comment explaining why a safer type cannot be used.

2. **Every retrieval SQL query MUST use `accessWhereClause(ctx)`. Never build access filters anywhere else.**
   - Authorization and document/project visibility filtering for retrieval must flow exclusively through `accessWhereClause(ctx)`.
   - Never duplicate or inline visibility/access predicates in routes, services, or ad-hoc SQL queries.

3. **Citations are resolved from retrieved chunk IDs in the database, never from model text.**
   - Page numbers, document IDs, and source spans shown in citations must always be looked up from the persisted chunk records in PostgreSQL using the retrieved chunk IDs, never parsed or trusted from LLM-generated strings.

4. **Modules stay small and separate: `chunker`, `ocr`, `embeddings`, `retrieval`, `amendments`, `grade`, `generate`, `citations`.**
   - Each domain responsibility lives in its own focused module under `apps/api/src/modules/<name>/` with clear interfaces and minimal cross-coupling.

5. **Every module that has rules gets Vitest tests.**
   - Any module containing business logic, validation, parsing, access filtering, grading, amendment resolution, or citation resolution must have corresponding Vitest unit tests.

6. **No secrets in the repo. Config only via env.**
   - Never commit API keys, JWT secrets, passwords, tokens, or `.env` files.
   - All runtime configuration is read and validated from environment variables (documented in `.env.example`).
