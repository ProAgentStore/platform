-- Application Runner runs that take their work from the Jobs app's application queue (#1771, epic #1768).
--
-- The record of an application, its decisions and the single-use submit claim live in the Jobs app
-- (proappstore-online/jobs#48-#51); the documents live in the CV app. PAGS keeps only the RUN: which Jobs
-- application a run is working on (an opaque id, never a copy), the lease it holds, the runner cursor, and
-- the run-local pins below. `local_apply_runs` references `job_applications(id)`, and no `job_applications`
-- row exists for Jobs-queue work, so these runs have their own table. No document, lead or resume content is
-- stored here, and no PAGS submit-authorization row is written for this work.
CREATE TABLE jobs_apply_runs (
  id                  TEXT PRIMARY KEY,
  instance_id         TEXT NOT NULL REFERENCES agent_instances(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  jobs_application_id TEXT NOT NULL,
  -- The Jobs lease this run holds; NULL once Jobs released it (a raised decision or a status change does).
  lease_id            TEXT,
  status              TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'waiting_answer', 'completed', 'awaiting_review', 'blocked', 'failed', 'released')),
  -- Run-local pins: the application version and the sha256 of the exact documents sent to the runner. The
  -- submit claim sends these, so Jobs refuses when what is about to be sent is not what the owner approved.
  -- Cleared (NULL) the moment the run ends; they are never read again.
  application_version INTEGER NOT NULL,
  resume_sha256       TEXT,
  cover_letter_sha256 TEXT,
  -- {toolAccess, escalationLevel}: what the checkpoint policy needs, frozen as the run started.
  policy              TEXT NOT NULL,
  -- The opaque id the runner holds as the run's submit capability. It permits nothing on its own: the
  -- runner presses submit only after the cloud sends `continue` for a before_submit checkpoint, and the
  -- cloud sends that only after Jobs granted the claim below.
  gate_id             TEXT NOT NULL,
  -- The Jobs authorization this run claimed, and whether a `continue` for it reached the runner.
  authorization_id    TEXT,
  continue_delivered  INTEGER NOT NULL DEFAULT 0,
  -- {checkpointId: {directive, delivered}}: every checkpoint decision is stored before it is delivered.
  directives          TEXT NOT NULL DEFAULT '{}',
  -- The runner's live-pause key and the Jobs question decisions this run waits on: [{decision_id, question}].
  pause_key           TEXT,
  waiting_decisions   TEXT,
  max_minutes         INTEGER NOT NULL,
  runner_seq          INTEGER NOT NULL DEFAULT 0,
  last_synced_at      INTEGER,
  lease_renewed_at    INTEGER NOT NULL,
  error               TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  ended_at            INTEGER
);
CREATE INDEX idx_jobs_apply_runs_active ON jobs_apply_runs(status, instance_id);
CREATE INDEX idx_jobs_apply_runs_application ON jobs_apply_runs(user_id, jobs_application_id);
