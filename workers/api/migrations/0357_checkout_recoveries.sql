-- Automatic recovery of an abandoned, blocking checkout (#1755): one row per (repo, blocker). The UNIQUE key is the
-- "one automatic attempt per blocker" rule: a second claim of the same blocker is refused by the database, not by a
-- read-then-write. `lock_key` (node + workdir) keeps two instances that share a checkout from recovering it at once.
-- This is maintenance, not delivery: nothing here is a run, a commit or a push.
CREATE TABLE IF NOT EXISTS checkout_recoveries (
  id             TEXT PRIMARY KEY,
  instance_id    TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  repo_id        TEXT NOT NULL,
  fingerprint    TEXT NOT NULL,
  lock_key       TEXT,
  state          TEXT NOT NULL,  -- claimed | preserved | refused | changed | uncertain | failed
  reason         TEXT,
  backup_ref     TEXT,
  backup_commit  TEXT,
  head           TEXT,
  files          INTEGER,
  machine        TEXT,
  blocker_run_id TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (instance_id, repo_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_checkout_recoveries_instance ON checkout_recoveries(instance_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_checkout_recoveries_lock ON checkout_recoveries(lock_key, state, updated_at);
