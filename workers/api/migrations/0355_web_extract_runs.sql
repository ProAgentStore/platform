-- #1751: `web.extract`, the locked-down read-only lookup task, and where its answer lives.
--
-- One row per run, keyed by the runner task id the run drives. It is the record `GET /v1/instances/:id/tasks/:taskId`
-- answers a `web.extract` task from — `{ status, result, sources, error }` — so the answer does not depend on the runner still
-- being attached, and is not overwritten by the next `/tasks` mirror pass. `result` is the schema-checked document (at most 64 KB,
-- enforced before it is written); `visited` is every page the run opened, for the timeline.
--
-- The partial unique index IS the concurrency limit: one queued-or-running run per instance, claimed by an INSERT that fails
-- when another is live. Rows are kept for seven days (`created_at`), then swept by the cron.
--
-- Additive and self-contained: nothing else reads it, so rolling the code back leaves it harmless.
CREATE TABLE IF NOT EXISTS web_extract_runs (
  id          TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  result      TEXT,
  sources     TEXT NOT NULL DEFAULT '[]',
  visited     TEXT NOT NULL DEFAULT '[]',
  error       TEXT,
  reason      TEXT,
  steps       INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_web_extract_runs_one_active
  ON web_extract_runs (instance_id) WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS idx_web_extract_runs_created ON web_extract_runs (created_at);
