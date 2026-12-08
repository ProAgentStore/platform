/** The cloud lookup outcome owns its board status; runner snapshots may arrive later (#1763). */
import type { Env } from "../../types.js";
import { sqlTimeToIso } from "../sql-time.js";
import { WEB_EXTRACT_TASK_TYPE } from "./constants.js";

interface TerminalState {
	status: string;
	error: string | null;
	reason: string | null;
	finished_at: string;
}

const terminal = "'completed', 'failed', 'cancelled'";

/** Never copy extracted result text onto the general-purpose board. */
function applyState(task: Record<string, unknown>, state: TerminalState): Record<string, unknown> {
	const { error: _oldError, ...rest } = task;
	return {
		...rest,
		status: state.status,
		updatedAt: sqlTimeToIso(state.finished_at),
		completedAt: sqlTimeToIso(state.finished_at),
		...(state.status !== "completed" && (state.reason || state.error) ? { error: state.reason || state.error } : {}),
	};
}

export async function withWebExtractTaskState(env: Env, instanceId: string, userId: string, task: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (task.type !== WEB_EXTRACT_TASK_TYPE || typeof task.id !== "string") return task;
	const state = await env.DB.prepare(
		`SELECT status, error, reason, COALESCE(finished_at, updated_at) AS finished_at FROM web_extract_runs
		 WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3 AND status IN (${terminal})`,
	).bind(task.id, instanceId, userId).first<TerminalState>();
	if (state) return applyState(task, state);
	// Run results expire after seven days; an already-terminal card must still not regress.
	const previous = await env.DB.prepare(
		`SELECT status, payload, updated_at FROM instance_runtime_tasks WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3 AND type = ?4 AND status IN (${terminal})`,
	).bind(task.id, instanceId, userId, WEB_EXTRACT_TASK_TYPE).first<{ status: string; payload: string; updated_at: string }>();
	if (!previous) return task;
	let payload: Record<string, unknown> = {};
	try {
		const value: unknown = JSON.parse(previous.payload);
		if (value && typeof value === "object" && !Array.isArray(value)) payload = value as Record<string, unknown>;
	} catch { /* status and time are still authoritative */ }
	return applyState(task, { status: previous.status, error: typeof payload.error === "string" ? payload.error : null, reason: null, finished_at: typeof payload.completedAt === "string" ? payload.completedAt : previous.updated_at });
}

/** Update existing cards only: hidden tombstones and manual board placement remain untouched. */
export async function syncFinishedWebExtractTasks(env: Env, scope: { taskId: string; instanceId?: string; userId?: string } | { instanceId: string; userId: string }): Promise<void> {
	await env.DB.prepare(`
		UPDATE instance_runtime_tasks AS task SET
		 status = (SELECT run.status FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id),
		 payload = json_patch(task.payload, (SELECT json_object(
		   'status', run.status, 'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(run.finished_at, run.updated_at)), 'completedAt', strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(run.finished_at, run.updated_at)),
		   'error', CASE WHEN run.status = 'completed' THEN NULL ELSE COALESCE(run.reason, run.error, run.status) END
		 ) FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id)),
		 updated_at = (SELECT COALESCE(run.finished_at, run.updated_at) FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id)
		WHERE task.type = ?4 AND json_valid(task.payload)
		 AND (?1 IS NULL OR task.id = ?1) AND (?2 IS NULL OR task.instance_id = ?2) AND (?3 IS NULL OR task.user_id = ?3)
		 AND EXISTS (SELECT 1 FROM web_extract_runs run WHERE run.id = task.id AND run.instance_id = task.instance_id AND run.user_id = task.user_id AND run.status IN (${terminal}))
	`).bind("taskId" in scope ? scope.taskId : null, "instanceId" in scope ? scope.instanceId : null, "userId" in scope ? scope.userId : null, WEB_EXTRACT_TASK_TYPE).run();
}
