-- #1752: a scoped grant that lets one outside app (a FreeAppStore app, through the FAS backend) run `web.extract` on ONE instance.
--
-- The OAuth tokens themselves live in the MCP worker's provider (OAUTH_KV). This table is what the platform decides with, and what the owner sees and
-- revokes in the console: one row per consent. A grant is never widened after it is made; revoking sets `revoked_at` and every later refresh and call is
-- refused on it. `oauth_user_id` / `oauth_grant_id` name the provider's own grant record once the first token has been issued, so a revoke also removes it.
--
-- Additive and self-contained: nothing else reads these tables, so rolling the code back leaves them harmless.
CREATE TABLE IF NOT EXISTS instance_app_grants (
  id            TEXT PRIMARY KEY,
  instance_id   TEXT NOT NULL REFERENCES agent_instances(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app           TEXT NOT NULL,              -- 'fas:<appId>'
  app_name      TEXT NOT NULL,              -- display name shown on the consent screen; never used to decide anything
  daily_cap     INTEGER NOT NULL,
  oauth_user_id  TEXT,
  oauth_grant_id TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT,
  revoked_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_instance_app_grants_instance ON instance_app_grants(instance_id, revoked_at);

-- Runs started per grant per UTC day: the daily cap is enforced against this, atomically.
CREATE TABLE IF NOT EXISTS instance_app_grant_usage (
  grant_id TEXT NOT NULL REFERENCES instance_app_grants(id) ON DELETE CASCADE,
  day      TEXT NOT NULL,                   -- YYYY-MM-DD, UTC
  count    INTEGER NOT NULL,
  PRIMARY KEY (grant_id, day)
);

-- The tasks a grant created: the only tasks it may read back. Ids only, never content (ADR-0004).
CREATE TABLE IF NOT EXISTS instance_app_grant_tasks (
  grant_id   TEXT NOT NULL REFERENCES instance_app_grants(id) ON DELETE CASCADE,
  task_id    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (grant_id, task_id)
);
