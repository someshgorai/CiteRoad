# CiteRoad Demo Questions

Use these curated questions against the seeded **NH-48 Six-Laning Bypass Corridor** sample corpus (`sample-data/manifest.json`) to demonstrate every CiteRoad capability.

---

## 1. Amendment-Only Answer
- **Sign in as:** `eng1@citeroad.dev` (`PKG1`) or `ho@citeroad.dev` (`head_office`)
- **Question:**
  > What is the retention money percentage and interim payment certification period under clause 18.4?
- **Expected behavior:**
  - Retrieves Clause `18.4` from `01_concession_agreement.pdf` (originally 5% retention / 28 days).
  - Resolves `11_circular_01_retention_payment.pdf` (effective `2025-04-01`), displays the **Amended by Circular 2025-01...** badge and **What changed** note, states **10%** retention and **14 days** certification, and cites both the contract clause and the circular.
  - Setting **As on date** to `2025-02-01` before asking will return the unamended rule (5% / 28 days) instead.

---

## 2. Restricted Minutes (Engineer of Another Package)
- **Sign in as:** `eng1@citeroad.dev` (assigned only to `PKG1`)
- **Question:**
  > What concrete grade and pile depth were decided for viaduct pile caps P14 to P22 in the Package 2 meeting minutes?
- **Expected behavior:**
  - Because `21_mom_pkg2_viaduct_pier.pdf` is tagged `PKG2`, `accessWhereClause(ctx)` excludes it for `eng1@citeroad.dev`. CiteRoad answers `I could not find this in the documents.` and never reveals the `PKG2` minutes.
  - Signing in as `eng2@citeroad.dev` (`PKG2`) or `ho@citeroad.dev` (`head_office`) returns the exact answer (`M45 sulfate-resistant concrete` and `20 m socketed pile depth`) with page citation.

---

## 3. No-Answer
- **Sign in as:** Any user (`eng1@citeroad.dev`, `ho@citeroad.dev`, or `admin@citeroad.dev`)
- **Question:**
  > What is the maximum flight altitude permitted for commercial survey drones over the project corridor?
- **Expected behavior:**
  - Not present in any document; `grade` routes to `notFound`, returning `I could not find this in the documents.` along with the 3 closest access-filtered passages as clickable suggestions.

---

## 4. Scanned Page (Image-Only PDF + OCR)
- **Sign in as:** `eng1@citeroad.dev` (`PKG1`) or `admin@citeroad.dev`
- **Question:**
  > What is the minimum clear concrete cover required for box culvert reinforcement in Package 1?
- **Expected behavior:**
  - Answered from `25_scanned_site_inspection_memo.pdf` (an image-only PDF page with zero text layer, extracted via `pdftoppm` + `tesseract.js`): **75 mm** on earth-facing faces.
  - Clicking the citation chip opens the scanned page image in the PDF viewer with the **`scanned page, text from OCR`** banner.

---

## 5. Table Row
- **Sign in as:** `eng1@citeroad.dev` (`PKG1`) or `ho@citeroad.dev` (`head_office`)
- **Question:**
  > From the Test frequency per layer table in the Quality Assurance Manual, what is the primary test and acceptance criterion for DBM and Subgrade?
- **Expected behavior:**
  - Answered from `03_quality_assurance_manual.pdf` (`Table 5.1: Test frequency per layer`, `chunk_type = 'table'`), quoting the exact row values (`DBM`: `Core Density & Bitumen Content`, `1 per 700 sqm`, `97% Marshall`; `Subgrade`: `Field Dry Density & CBR`, `1 per 1500 sqm`, `97% MDD`) and highlighting the table in the PDF viewer.

---

## 6. Replace Document Case
- **Step 1 (Before Replace):** Sign in as `eng2@citeroad.dev` (`PKG2`) and ask:
  > Under clause 6.4.2, what is the minimum Bituminous Concrete (BC) wearing course thickness and Marshall stability?
  - Returns **40 mm** and **9.0 kN** from `02_technical_specifications.pdf` (v1).
- **Step 2 (Replace):** Sign in as `admin@citeroad.dev`, open **Admin -> Documents**, click **Replace** on `02_technical_specifications.pdf`, and upload `sample-data/26_technical_specifications_v2.pdf`.
- **Step 3 (Verify Isolation & New Version):**
  - While v2 is `queued`/`processing`, neither v1 nor v2 chunks are returned by retrieval.
  - Once v2 status becomes `ready`, re-ask the same Clause `6.4.2` question as `eng2@citeroad.dev`: CiteRoad returns **50 mm** (PMB-40) and **12.0 kN** from v2, and never cites v1.

---

## 7. Conflicting Same-Rank Documents (Variant D)
- **Sign in as:** `eng1@citeroad.dev` or `ho@citeroad.dev`
- **Question:**
  > What is the minimum backfill cover and catchpit spacing above longitudinal perforated median pipe drains?
- **Expected behavior:**
  - Retrieves both `02_technical_specifications.pdf` (`spec`, effective `2025-01-20`, p.2: **300 mm sand backfill cover**, **50 m** catchpit spacing) and `07_highway_drainage_manual.pdf` (`spec`, effective `2025-02-05`, p.2: **450 mm coarse-aggregate cover, sand prohibited**, **30 m** catchpit spacing).
  - Neither amends the other (`doc_type = 'spec'` for both), so `detectConflict` triggers and CiteRoad answers `"These documents disagree; I am not choosing between them."` while citing both documents with their issue/effective dates.
