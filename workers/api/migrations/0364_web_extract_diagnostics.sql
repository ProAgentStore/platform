-- #1773: private diagnostic artifacts are separate from audit/trace, bounded by atomic INSERT quotas.
CREATE TABLE web_extract_capture_config (
 instance_id TEXT PRIMARY KEY REFERENCES agent_instances(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)), generation INTEGER NOT NULL DEFAULT 1,
 disclosure TEXT NOT NULL, changed_at INTEGER NOT NULL
);
CREATE TABLE web_extract_diagnostics (
 task_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL, payload_until INTEGER NOT NULL, metadata_until INTEGER NOT NULL,
 capture_enabled INTEGER NOT NULL, generation INTEGER NOT NULL, purged INTEGER NOT NULL DEFAULT 0,
 recording_gap INTEGER NOT NULL DEFAULT 0, manifest TEXT NOT NULL
);
CREATE INDEX web_extract_diagnostics_user ON web_extract_diagnostics(user_id, payload_until);
CREATE TABLE web_extract_diagnostic_steps (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES web_extract_diagnostics(task_id) ON DELETE CASCADE,
 event_key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL, artifacts TEXT NOT NULL DEFAULT '[]',
 UNIQUE(task_id,event_key)
);
CREATE TABLE web_extract_diagnostic_artifacts (
 task_id TEXT NOT NULL REFERENCES web_extract_diagnostics(task_id) ON DELETE CASCADE,
 digest TEXT NOT NULL, bytes INTEGER NOT NULL, original_bytes INTEGER NOT NULL, sanitized INTEGER NOT NULL,
 body TEXT NOT NULL, PRIMARY KEY(task_id,digest)
);
