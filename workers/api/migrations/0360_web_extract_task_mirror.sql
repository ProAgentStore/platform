-- #1763: the lookup result store completed, but existing board cards were left running.
-- Only update matching existing cards. Preserve hidden tombstones, titles, inputs and manual lanes.
-- Extracted result/lyrics remain exclusively in web_extract_runs.
UPDATE instance_runtime_tasks AS task SET
 status = (SELECT run.status FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id),
 payload = json_patch(task.payload, (SELECT json_object(
   'status', run.status, 'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(run.finished_at, run.updated_at)), 'completedAt', strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(run.finished_at, run.updated_at)),
   'error', CASE WHEN run.status = 'completed' THEN NULL ELSE COALESCE(run.reason, run.error, run.status) END
 ) FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id)),
 updated_at = (SELECT COALESCE(run.finished_at, run.updated_at) FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id)
WHERE task.type = 'web.extract' AND json_valid(task.payload)
 AND EXISTS (SELECT 1 FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id AND run.status IN ('completed', 'failed', 'cancelled'));
