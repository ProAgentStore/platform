-- #1779: the agent-driven sign-in (#1412) also serves Jobs-queue Runner runs, whose ids live in jobs_apply_runs, not
-- local_apply_runs. run_id therefore can no longer reference local_apply_runs; the table is otherwise unchanged
-- (SQLite cannot drop a foreign key in place, so it is rebuilt and the rows copied).
CREATE TABLE local_apply_agent_sign_ins_new (
  run_id                 TEXT PRIMARY KEY,
  instance_id            TEXT NOT NULL REFERENCES agent_instances(id),
  user_id                TEXT NOT NULL REFERENCES users(id),
  host                   TEXT NOT NULL,
  credential_id          TEXT,
  state                  TEXT NOT NULL CHECK (state IN ('signing_in', 'signed_in', 'failed')),
  code_requested_at      INTEGER,
  code_message_id        TEXT,
  failure                TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  new_password_at        INTEGER,
  pending_credential_id  TEXT,
  replaces_credential_id TEXT,
  link_requested_at      INTEGER,
  link_message_id        TEXT
);
INSERT INTO local_apply_agent_sign_ins_new (run_id, instance_id, user_id, host, credential_id, state, code_requested_at, code_message_id, failure, created_at, updated_at, new_password_at, pending_credential_id, replaces_credential_id, link_requested_at, link_message_id)
  SELECT run_id, instance_id, user_id, host, credential_id, state, code_requested_at, code_message_id, failure, created_at, updated_at, new_password_at, pending_credential_id, replaces_credential_id, link_requested_at, link_message_id FROM local_apply_agent_sign_ins;
DROP TABLE local_apply_agent_sign_ins;
ALTER TABLE local_apply_agent_sign_ins_new RENAME TO local_apply_agent_sign_ins;
CREATE INDEX IF NOT EXISTS idx_local_apply_agent_sign_ins_instance ON local_apply_agent_sign_ins(instance_id, host);
CREATE INDEX IF NOT EXISTS idx_local_apply_agent_sign_ins_code_wait ON local_apply_agent_sign_ins(code_requested_at)
  WHERE state = 'signing_in' AND code_message_id IS NULL AND code_requested_at IS NOT NULL;
