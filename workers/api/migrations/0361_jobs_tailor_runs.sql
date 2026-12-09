-- Tailor runs that take their work from the Jobs app's application queue (#1770, epic #1768).
--
-- The business record of an application (its status, lease, documents' hashes) lives in the Jobs app
-- (proappstore-online/jobs#48); the documents live in the CV app. PAGS keeps only the RUN: which Jobs
-- application a run is working on (an opaque id, never a copy), the lease it holds, and the runner
-- cursor. `local_artifact_runs` cannot hold this - it references `job_applications(id)`, and no
-- `job_applications` row is created for Jobs-queue work - so these runs have their own table. No
-- document, lead or résumé content is stored here.
CREATE TABLE jobs_tailor_runs (
  id                  TEXT PRIMARY KEY,
  instance_id         TEXT NOT NULL REFERENCES agent_instances(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  jobs_application_id TEXT NOT NULL,
  lease_id            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'blocked', 'failed', 'released')),
  max_minutes         INTEGER NOT NULL,
  -- {book_revision, playbook_kind, region}: what the career-book sources were built from.
  provenance          TEXT,
  runner_seq          INTEGER NOT NULL DEFAULT 0,
  last_synced_at      INTEGER,
  lease_renewed_at    INTEGER NOT NULL,
  error               TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  ended_at            INTEGER
);
CREATE INDEX idx_jobs_tailor_runs_active ON jobs_tailor_runs(status, instance_id);

-- Why a Tailor's Jobs-queue pipeline is paused right now, if it is (a missing grant, the Jobs or CV app
-- unavailable). One row per Tailor instance; cleared by the next tick that gets through. Health reads it.
CREATE TABLE jobs_pipeline_state (
  instance_id TEXT PRIMARY KEY REFERENCES agent_instances(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  problem     TEXT NOT NULL,
  detail      TEXT NOT NULL,
  checked_at  INTEGER NOT NULL
);
