# CiteRoad Live Demo Script

**Tagline:** *Every answer, cited to the page.*  
**Seeded Corpus:** NH-48 Six-Laning Bypass Corridor (25 documents: Concession Agreement, Technical Specifications, QA Manual, 3 Package DPRs, Drainage & Safety Manuals, 8 Meeting Minutes, 6 Circulars, and 2 Scanned OCR PDFs).

---

## 0. Pre-Flight Checklist (Before Presenting)

1. Confirm Docker Postgres, API (`:4000`), and Web UI (`:5173`) are healthy:
   ```bash
   curl http://localhost:4000/health
   ```
   Open **http://localhost:5173** in the browser.
2. Have the replacement PDF ready for Scene 6: `sample-data/26_technical_specifications_v2.pdf`.
3. Keep test credentials handy (password `citeroad123` for all accounts):
   - `eng1@citeroad.dev` (`PKG1` engineer)
   - `eng2@citeroad.dev` (`PKG2` engineer)
   - `ho@citeroad.dev` (Head Office — all packages)
   - `admin@citeroad.dev` (Admin — document upload/replace, stats, query logs)

---

## Scene 1 — Package Access Control (1 min)
1. Sign in as **`eng1@citeroad.dev`** (`PKG1` only).
2. Ask:
   > What concrete grade and pile depth were decided for viaduct pile caps P14 to P22 in the Package 2 meeting minutes?
3. **Point out:** `accessWhereClause(ctx)` inside PostgreSQL blocks `PKG2` documents at query time. CiteRoad replies `I could not find this in the documents.` and never leaks `PKG2` content.
4. Sign out, sign in as **`eng2@citeroad.dev`** (or **`ho@citeroad.dev`**), and ask the same question.
5. **Point out:** CiteRoad returns **`M45 sulfate-resistant concrete`** and **`20 m socketed pile depth`** with a clickable page citation to `Minutes of Package 2 Viaduct Pier Foundation Meeting`.

---

## Scene 2 — Circular Amendment + As-On Date Time Travel (Variant C) (1.5 min)
1. Stay signed in as **`eng1@citeroad.dev`** or **`ho@citeroad.dev`**.
2. Ask with today's date active:
   > What is the retention money percentage and interim payment certification period under clause 18.4?
3. **Point out:**
   - The **Active as on** date pill on the response.
   - The **`AMENDED by Circular 2025-01...`** badge and **What changed** banner explaining the shift from **5% / 28 days** to **10% retention / 14 days**.
   - Click both citations to jump directly to the highlighted pages in the Concession Agreement and Circular 2025-01.
4. Change the **As on date** picker to **`2025-02-01`** (before Circular 2025-01's `2025-04-01` effective date) and re-ask.
5. **Point out:** Circular 2025-01 is filtered out because it was not yet in force on `2025-02-01`, so CiteRoad reports the original **5% / 28 days** terms.

---

## Scene 3 — Exact Clause Verbatim Lookup (Variant A) (45 sec)
1. Ask a question explicitly naming a clause:
   > Quote clause 12.1 word for word.
2. **Point out:** The regex clause detector routes directly through `exact_clause_fast_path` (skipping prose rewrites), returning the verbatim clause text from PostgreSQL plus any applicable amendment notice and exact page citation.

---

## Scene 4 — Structured Table Row Answering (Variant B) (45 sec)
1. Ask:
   > From the Test frequency per layer table in the Quality Assurance Manual, what is the primary test and acceptance criterion for DBM and Subgrade?
2. **Point out:** The retrieved `JSONB` table rows render as a compact structured table card **above** the answer (`DBM`: *Core Density & Bitumen Content*, `1 per 700 sqm`, `97% Marshall`; `Subgrade`: *Field Dry Density & CBR*, `1 per 1500 sqm`, `97% MDD`), and clicking the citation highlights `Table 5.1` in the QA Manual PDF.

---

## Scene 5 — Scanned Image-Only PDF & OCR Fallback (45 sec)
1. As **`eng1@citeroad.dev`**, ask:
   > What is the minimum clear concrete cover required for box culvert reinforcement in Package 1?
2. **Point out:** Answered (**75 mm** on earth-facing faces) from the image-only scan ingested via `pdftoppm` (`200 DPI`) + `tesseract.js` (`eng+hin`). Clicking the citation opens the PDF viewer with the **`scanned page, text from OCR`** notice.

---

## Scene 6 — Conflicting Same-Rank Specs (Variant D) (1 min)
1. Ask:
   > What is the minimum backfill cover and catchpit spacing above longitudinal perforated median pipe drains?
2. **Point out:** Both documents have the same rank (`doc_type = 'spec'`) and neither amends the other. `detect_conflict` triggers and refuses to pick a winner:
   - Displays **`These documents disagree; I am not choosing between them.`**
   - Lists both positions (**300 mm sand cover / 50 m spacing** vs. **450 mm coarse aggregate, sand prohibited / 30 m spacing**) with both document dates and clickable citations.

---

## Scene 7 — Bilingual Hindi Support + No-Answer Honesty (1 min)
1. Ask a Hindi (Devanagari) question (from `docs/DEMO_QUESTIONS.md` or any clause query in Hindi, e.g., retention/compaction terms).
2. **Point out:** CiteRoad translates the query to English internally for hybrid retrieval while keeping the user's Hindi question intact, replies in Hindi, and preserves exact English/DB page citations.
3. Then ask an out-of-corpus question:
   > What is the maximum flight altitude permitted for commercial survey drones over the project corridor?
4. **Point out:** Relevance grading falls below `RELEVANCE_THRESHOLD=0.65`, so CiteRoad refuses to hallucinate (`I could not find this in the documents.`) and surfaces 3 clickable closest passages as suggestions.

---

## Scene 8 — Document Replace Isolation & Admin Telemetry (1.5 min)
1. First ask **`eng2@citeroad.dev`** about BC wearing course under Clause `6.4.2` (**40 mm / 9.0 kN** from v1).
2. Sign in as **`admin@citeroad.dev`**, open **Admin -> Documents**, click **Replace** on `Technical Specifications — Road and Pavement Works`, and upload `sample-data/26_technical_specifications_v2.pdf`.
3. **Point out:**
   - Old v1 chunks are immediately deleted (`status = 'superseded'`), audit PDF history remains visible under **Versions**, and circulars amending v1 automatically re-point to v2.
   - Re-asking Clause `6.4.2` once v2 reaches `ready` returns **50 mm (PMB-40) / 12.0 kN** with zero v1 leaks.
4. Open **Admin -> Stats / Query Logs** to show per-stage latency breakdowns (`rewrite`, `retrieve`, `grade`, `generate`), token counts (`tokens_in` / `tokens_out`), and `cost_usd` totals.
