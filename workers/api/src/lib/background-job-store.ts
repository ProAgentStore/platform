/**
 * The record of a background job a coding run parked on, and what became of it (#1736).
 *
 * A completion is RECORDED first and SIGNALLED second. The run's park is only a way to be woken: the truth about the job is the row, so
 *   * a job that finished before the run parked is found when it parks (nothing is waited for, nothing is lost);
 *   * an event that never arrives is recovered at the next check, which reads the row;
 *   * a duplicate or stale report changes nothing — the update applies only while the row is `running`, so the first terminal write wins;
 *   * the result goes to the model once: `delivered_at` is claimed by exactly one resume.
 *
 * A report is scoped by the run that is RUNNING on the reporting session, the instance and the user — a report for a session with no running run,
 * or for another job, finds nothing to wake. A successful signal is not proof the run resumed; the run's own resume is what delivers the result.
 */
import { clipMarked } from "./clip-marked.js";
import { logEvent } from "./events.js";
import { type JobOutcome, type JobTerminalResult, signalBackgroundJobDone } from "./background-job-park.js";
import type { Env } from "../types.js";

export const JOB_OUTCOMES: readonly JobOutcome[] = ["succeeded", "failed", "cancelled", "unknown"];

/** Longest result text kept: enough to say what happened, not a log. */
export const JOB_SUMMARY_MAX = 500;
/** A job id is a short name, not a payload. */
export const JOB_ID_MAX = 80;

export interface JobTerminal extends JobTerminalResult {
	/** `event` (the runner reported it) or `reconcile` (read at a check). */
	source: string;
	endedAt: number;
	/** ms epoch the one resume that handed it to the model claimed it; null until then. */
	deliveredAt: number | null;
}

interface JobRow {
	status: string;
	exit_code: number | null;
	summary: string | null;
	source: string | null;
	ended_at: number | null;
	delivered_at: number | null;
}

/** Register the job a run is about to park on. Idempotent: an existing row (a result that arrived first) is left exactly as it is. */
export async function registerJob(env: Pick<Env, "DB">, i: { runId: string; instanceId: string; userId: string; sessionId: string; jobId: string; now: number }): Promise<void> {
	await env.DB.prepare(
		`INSERT OR IGNORE INTO background_jobs (run_id, job_id, instance_id, user_id, session_id, status, started_at) VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6)`,
	)
		.bind(i.runId, i.jobId, i.instanceId, i.userId, i.sessionId, i.now)
		.run();
}

/** The job's recorded result, or null while it is unregistered or still running. */
export async function readJobTerminal(env: Pick<Env, "DB">, runId: string, jobId: string): Promise<JobTerminal | null> {
	const row = await env.DB.prepare("SELECT status, exit_code, summary, source, ended_at, delivered_at FROM background_jobs WHERE run_id = ?1 AND job_id = ?2")
		.bind(runId, jobId)
		.first<JobRow>();
	if (!row || row.status === "running") return null;
	return { outcome: row.status as JobOutcome, exitCode: row.exit_code, summary: row.summary, source: row.source ?? "event", endedAt: row.ended_at ?? 0, deliveredAt: row.delivered_at };
}

/** Claim the right to hand this result to the model. True for exactly one caller; every later one (a replay, a second wake) gets false. */
export async function markJobDelivered(env: Pick<Env, "DB">, runId: string, jobId: string, now: number): Promise<boolean> {
	const r = await env.DB.prepare("UPDATE background_jobs SET delivered_at = ?3 WHERE run_id = ?1 AND job_id = ?2 AND status <> 'running' AND delivered_at IS NULL")
		.bind(runId, jobId, now)
		.run();
	return ((r.meta as { changes?: number } | undefined)?.changes ?? 0) === 1;
}

/**
 * Write a job's terminal result, once. The update applies only while the row is still `running` (or absent), so the FIRST result wins and a duplicate or
 * contradicting later one changes nothing. `source` is `event` (the runner reported it) or `reconcile` (a check-in read it off the runner).
 */
export async function writeJobResult(
	env: Pick<Env, "DB">,
	i: { runId: string; instanceId: string; userId: string; sessionId: string; jobId: string; outcome: JobOutcome; exitCode: number | null; summary: string | null; source: "event" | "reconcile"; now: number },
): Promise<boolean> {
	const r = await env.DB.prepare(
		`INSERT INTO background_jobs (run_id, job_id, instance_id, user_id, session_id, status, exit_code, summary, source, started_at, ended_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
		 ON CONFLICT (run_id, job_id) DO UPDATE SET status = excluded.status, exit_code = excluded.exit_code, summary = excluded.summary, source = excluded.source, ended_at = excluded.ended_at
		 WHERE background_jobs.status = 'running'`,
	)
		.bind(i.runId, i.jobId, i.instanceId, i.userId, i.sessionId, i.outcome, i.exitCode, i.summary, i.source, i.now)
		.run();
	return ((r.meta as { changes?: number } | undefined)?.changes ?? 0) === 1;
}

export type JobEventResult = { recorded: false; reason: string } | { recorded: true; signal: "woken" | "not_parked" | "gone" | "failed" };

/**
 * Record one reported result and wake the run that is parked on it. `signal` is injectable for tests. Never throws.
 *
 * The run is the one RUNNING on `sessionId` for this instance and user — never one named by the caller — so a report cannot reach a run that
 * is not on that session. First terminal write wins; a duplicate, or a result for a job nothing registered on a finished run, records nothing.
 */
export async function recordJobOutcome(
	env: Env,
	input: { userId: string; instanceId: string; sessionId: string; jobId: string; outcome: string; exitCode?: unknown; summary?: unknown },
	now: number = Date.now(),
	signal: typeof signalBackgroundJobDone = signalBackgroundJobDone,
): Promise<JobEventResult> {
	const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
	if (!jobId || jobId.length > JOB_ID_MAX) return { recorded: false, reason: "the job id is missing or too long" };
	if (!JOB_OUTCOMES.includes(input.outcome as JobOutcome)) return { recorded: false, reason: "the outcome is not one of succeeded, failed, cancelled or unknown" };
	const exitCode = typeof input.exitCode === "number" && Number.isSafeInteger(input.exitCode) ? input.exitCode : null;
	const summary = typeof input.summary === "string" && input.summary.trim() ? clipMarked(input.summary.trim(), JOB_SUMMARY_MAX) : null;
	try {
		const run = await env.DB.prepare(
			"SELECT run_id FROM agent_loop_runs WHERE session_id = ?1 AND instance_id = ?2 AND user_id = ?3 AND status = 'running' ORDER BY started_at DESC, run_id LIMIT 1",
		)
			.bind(input.sessionId, input.instanceId, input.userId)
			.first<{ run_id: string }>();
		if (!run) return { recorded: false, reason: "no run is running on this session" };
		const written = await writeJobResult(env, { runId: run.run_id, instanceId: input.instanceId, userId: input.userId, sessionId: input.sessionId, jobId, outcome: input.outcome as JobOutcome, exitCode, summary, source: "event", now });
		if (!written) return { recorded: false, reason: "this job's result was already recorded" };
		const woke = await signal(env, run.run_id, jobId);
		// The fact that a result arrived and what the signal did — never its text.
		await logEvent(env, {
			source: "coding",
			event: "coding.run.job_result_recorded",
			level: "info",
			userId: input.userId,
			instanceId: input.instanceId,
			traceId: run.run_id,
			message: `Background job "${jobId}" reported ${input.outcome}; the parked run was ${woke === "woken" ? "signalled" : woke === "not_parked" ? "not parked on it yet (it will find the result when it does)" : `not signalled (${woke})`}.`,
		}).catch(() => undefined);
		return { recorded: true, signal: woke };
	} catch (e) {
		return { recorded: false, reason: `could not be recorded: ${e instanceof Error ? e.message : String(e)}` };
	}
}
