-- Retire the PAGS application record (#1772, epic #1768): applications, decisions, approvals and the
-- auto-submit policy are the Jobs app's (proappstore-online/jobs#48-#51); the documents are the CV app's.
--
-- Nothing is dropped here. The legacy `job_applications` family is only RETIRED: no code creates a row any
-- more, and the owner-triggered `migrate_legacy_applications` operation moves each remaining row into Jobs
-- (and its documents into CV), verifies it by reading it back, then deletes it. `local_artifact_runs` has a
-- foreign key to `job_applications`, so a row that still has tailoring runs cannot be deleted; it is emptied
-- of everything but its identity and keeps this one opaque reference to the Jobs application instead. A later
-- migration drops the family once the owner's rows are all moved; `jobs_synced_key`, `jobs_sync_error` and `jobs_sync_at` (0324) are unused
-- columns of that same family and go with it.
ALTER TABLE job_applications ADD COLUMN jobs_application_id TEXT;
CREATE INDEX IF NOT EXISTS idx_job_applications_unmigrated ON job_applications(user_id) WHERE jobs_application_id IS NULL;
