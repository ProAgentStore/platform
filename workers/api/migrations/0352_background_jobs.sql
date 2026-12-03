-- #1736: a background job a coding run parked on, and what became of it.
--
-- One row per (run, job). `running` is the registration the park makes; a terminal status (`succeeded`, `failed`, `cancelled`, `unknown`) is
-- recorded BEFORE the run is signalled, by exactly one writer (the update only applies while the row is still `running`), so a duplicate or stale
-- signal changes nothing and a run that was not yet parked finds the result when it parks. `delivered_at` is set by the one resume that hands the
-- result to the model, so it is delivered once however many times the run is woken.
--
-- Additive and self-contained: nothing else reads it, so rolling the code back leaves it harmless.
CREATE TABLE IF NOT EXISTS background_jobs (
  run_id       TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  instance_id  TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'unknown')),
  exit_code    INTEGER,
  summary      TEXT,
  source       TEXT,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  delivered_at INTEGER,
  PRIMARY KEY (run_id, job_id)
);

CREATE INDEX IF NOT EXISTS idx_background_jobs_session ON background_jobs (session_id, status);
