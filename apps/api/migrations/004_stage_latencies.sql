ALTER TABLE query_log
  ADD COLUMN IF NOT EXISTS stage_latencies JSONB NOT NULL DEFAULT '{}'::jsonb;
