CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'engineer', 'head_office')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS packages (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS user_packages (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  package_code TEXT NOT NULL REFERENCES packages(code) ON DELETE CASCADE,
  PRIMARY KEY (user_id, package_code)
);

CREATE TABLE IF NOT EXISTS documents (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('contract', 'spec', 'quality_manual', 'circular', 'minutes', 'other')),
  issue_date DATE,
  effective_date DATE,
  package_code TEXT NOT NULL DEFAULT 'all',
  amends_document_id INT REFERENCES documents(id) ON DELETE SET NULL,
  amends_clause TEXT,
  version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'superseded')),
  failure_reason TEXT,
  file_path TEXT NOT NULL,
  page_count INT,
  replaced_by INT REFERENCES documents(id) ON DELETE SET NULL,
  uploaded_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chunks (
  id SERIAL PRIMARY KEY,
  document_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page INT NOT NULL,
  clause_number TEXT,
  chunk_type TEXT NOT NULL DEFAULT 'text' CHECK (chunk_type IN ('text', 'table')),
  table_row JSONB,
  content TEXT NOT NULL,
  embedding vector({{EMBEDDING_DIM}}),
  tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  source TEXT NOT NULL DEFAULT 'text' CHECK (source IN ('text', 'ocr')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin
  ON chunks USING gin (tsv);

CREATE INDEX IF NOT EXISTS idx_chunks_document_page
  ON chunks (document_id, page);

CREATE INDEX IF NOT EXISTS idx_chunks_clause_number
  ON chunks (clause_number);

CREATE INDEX IF NOT EXISTS idx_documents_status_package_type
  ON documents (status, package_code, doc_type);

CREATE INDEX IF NOT EXISTS idx_documents_amends
  ON documents (amends_document_id, amends_clause);

CREATE TABLE IF NOT EXISTS conversations (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  conversation_id INT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  citations JSONB DEFAULT '[]'::jsonb,
  answer_meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feedback (
  id SERIAL PRIMARY KEY,
  message_id INT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS query_log (
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  conversation_id INT REFERENCES conversations(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  rewritten_question TEXT,
  latency_ms INT,
  tokens_in INT,
  tokens_out INT,
  cost_usd NUMERIC,
  retrieved_chunk_ids INT[] NOT NULL DEFAULT '{}',
  outcome TEXT NOT NULL CHECK (outcome IN ('answered', 'not_found')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
