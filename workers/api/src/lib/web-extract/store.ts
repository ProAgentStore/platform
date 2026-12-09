/**
 * Where a `web.extract` run's answer lives (#1751): the `web_extract_runs` table (migration 0355).
 *
 * `GET /v1/instances/:id/tasks/:taskId` answers a `web.extract` task from here, so the result does
 * not depend on the runner still being attached and is not overwritten by the next `/tasks` mirror
 * pass. Every statement is scoped to `user_id`, like every other tenant-scoped read.
 */
import { clipMarked } from "../clip-marked.js";
import { sqlTime } from "../sql-time.js";
import type { Env } from "../../types.js";
import { WEB_EXTRACT_LIMITS, WEB_EXTRACT_TASK_TYPE, type WebExtractError, type WebExtractStatus } from "./constants.js";
import { syncFinishedWebExtractTasks } from "./task-mirror.js";

interface RunRow {
	id: string;
	status: WebExtractStatus;
	result: string | null;
	sources: string;
	visited: string;
	error: string | null;
	reason: string | null;
	steps: number;
	created_at: string;
	finished_at: string | null;
}

/** A run with no sign of life for this long is dead — the Workflow died, or the Worker did. */
const STALE_RUN_MS = 10 * 60_000;

/** The shape `GET …/tasks/:taskId` returns for a `web.extract` task. */
export interface WebExtractTaskView {
	id: string;
	type: typeof WEB_EXTRACT_TASK_TYPE;
	status: WebExtractStatus;
	diagnostics: {taskId:string;version:1};
	result?: Record<string, unknown>;
	sources: string[];
	error?: WebExtractError;
	reason?: string;
	visited: string[];
	steps: number;
	createdAt: string;
	finishedAt?: string;
}

const parseList = (s: string): string[] => {
	try { const v = JSON.parse(s) as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
};

function view(row: RunRow): WebExtractTaskView {
	let result: Record<string, unknown> | undefined;
	if (row.result) { try { result = JSON.parse(row.result) as Record<string, unknown>; } catch { result = undefined; } }
	return {
		id: row.id,
		type: WEB_EXTRACT_TASK_TYPE,
		diagnostics:{taskId:row.id,version:1},
		status: row.status,
		...(result ? { result } : {}),
		sources: parseList(row.sources),
		...(row.error ? { error: row.error as WebExtractError } : {}),
		...(row.reason ? { reason: row.reason } : {}),
		visited: parseList(row.visited),
		steps: row.steps,
		createdAt: row.created_at,
		...(row.finished_at ? { finishedAt: row.finished_at } : {}),
	};
}

export async function getWebExtractRun(env: Env, instanceId: string, userId: string, taskId: string): Promise<WebExtractTaskView | null> {
	const row = await env.DB.prepare(
		"SELECT id, status, result, sources, visited, error, reason, steps, created_at, finished_at FROM web_extract_runs WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3",
	).bind(taskId, instanceId, userId).first<RunRow>();
	return row ? view(row) : null;
}

/** True when this task id is a `web.extract` run of this owner — what the dispatcher forces the sandbox on. */
export async function isWebExtractRun(env: Env, instanceId: string, userId: string, taskId: string): Promise<boolean> {
	const row = await env.DB.prepare("SELECT 1 AS one FROM web_extract_runs WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3").bind(taskId, instanceId, userId).first();
	return !!row;
}

/**
 * Claim the instance's one run slot. The partial unique index is the lock: the INSERT fails while
 * another run is queued or running. A run silent past {@link STALE_RUN_MS} is closed first, so a
 * dead one can never wedge the instance.
 */
export async function claimWebExtractRun(env: Env, instanceId: string, userId: string): Promise<string | null> {
	const now = sqlTime();
	const stale = await env.DB.prepare(
		"UPDATE web_extract_runs SET status = 'failed', error = 'failed', reason = 'The lookup stopped reporting and was closed.', updated_at = ?1, finished_at = ?1 WHERE instance_id = ?2 AND status IN ('queued', 'running') AND updated_at < ?3",
	).bind(now, instanceId, sqlTime(Date.now() - STALE_RUN_MS)).run();
	if (stale.meta?.changes) await syncFinishedWebExtractTasks(env, { instanceId, userId });
	const id = `web-extract-claim_${crypto.randomUUID()}`;
	try {
		await env.DB.prepare(
			"INSERT INTO web_extract_runs (id, instance_id, user_id, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'queued', ?4, ?4)",
		).bind(id, instanceId, userId, now).run();
		return id;
	} catch (e) {
		if (/UNIQUE|constraint/i.test(e instanceof Error ? e.message : String(e))) return null;
		throw e;
	}
}

/** The runner has issued the real task id; the claim becomes that run. */
export async function bindWebExtractRun(env: Env, claimId: string, taskId: string): Promise<void> {
	await env.DB.prepare("UPDATE web_extract_runs SET id = ?1, updated_at = ?2 WHERE id = ?3").bind(taskId, sqlTime(), claimId).run();
}

export async function dropWebExtractClaim(env: Env, claimId: string): Promise<void> {
	await env.DB.prepare("DELETE FROM web_extract_runs WHERE id = ?1 AND status = 'queued'").bind(claimId).run();
}

export async function markWebExtractRunning(env: Env, taskId: string): Promise<void> {
	await env.DB.prepare("UPDATE web_extract_runs SET status = 'running', updated_at = ?1 WHERE id = ?2 AND status = 'queued'").bind(sqlTime(), taskId).run();
}

/** A sign of life — keeps {@link claimWebExtractRun} from closing a run that is still working. */
export async function touchWebExtractRun(env: Env, taskId: string, visited: string[], steps: number): Promise<void> {
	await env.DB.prepare("UPDATE web_extract_runs SET visited = CASE WHEN json_array_length(visited)>json_array_length(?1) THEN visited ELSE ?1 END, steps = MAX(steps,?2), updated_at = ?3 WHERE id = ?4 AND status IN ('queued', 'running')").bind(JSON.stringify(visited), steps, sqlTime(), taskId).run();
}

export interface FinishedRun {
	status: Exclude<WebExtractStatus, "queued" | "running">;
	result?: Record<string, unknown>;
	sources: string[];
	error?: WebExtractError;
	reason?: string;
	steps: number;
	visited: string[];
}

/** Write the terminal state, once: a run already finished is never rewritten. */
export async function finishWebExtractRun(env: Env, taskId: string, run: FinishedRun): Promise<void> {
	const now = sqlTime();
	await env.DB.prepare(
		"UPDATE web_extract_runs SET status = ?1, result = ?2, sources = ?3, visited = ?4, error = ?5, reason = ?6, steps = ?7, updated_at = ?8, finished_at = ?8 WHERE id = ?9 AND status IN ('queued', 'running')",
	).bind(run.status, run.result ? JSON.stringify(run.result) : null, JSON.stringify(run.sources), JSON.stringify(run.visited), run.error ?? null, run.reason ? clipMarked(run.reason, 500, { within: true }) : null, run.steps, now, taskId).run();
	await syncFinishedWebExtractTasks(env, { taskId });
}

/** Results are kept only briefly: drop runs past their retention. Cron. */
export async function sweepExpiredWebExtractRuns(env: Env, now = Date.now()): Promise<number> {
	const cutoff = sqlTime(now - WEB_EXTRACT_LIMITS.retentionDays * 86_400_000);
	const res = await env.DB.prepare("DELETE FROM web_extract_runs WHERE created_at < ?1").bind(cutoff).run();
	return res.meta?.changes ?? 0;
}
