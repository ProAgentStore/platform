/**
 * A coding run parked on a background job it started in this session (#1736).
 *
 * ── The incident
 *
 * During #1209 a test was running with a completion monitor armed. Timeline events 78087, 78090 and 78093 show one log check and then
 * two nearly identical wait messages 19 seconds apart: the loop spent model turns on "still running" with no new evidence, and
 * reached its step cap. The only verb the brain had for "nothing to do until this ends" was another message.
 *
 * ── What this is
 *
 * A VERB (`wait_for_job`), parked the way a question is (#1076): the run waits on `step.waitForEvent` — no model turn, no step
 * counted, nothing polled by the model — with the session, process and checkout left exactly as they are (unlike a question park,
 * which sets the checkout aside: the job is IN that checkout). What wakes it:
 *
 *   * the job's completion, RECORDED first (`background-job-store.ts`) and then signalled ({@link signalBackgroundJobDone});
 *   * the check-in, when no event came: the engine's own reported monitor interval or next-check time when it gave one (a scheduling
 *     HINT, bounded, never a deadline — see {@link jobCheckIntervalMs}), else {@link BACKGROUND_JOB_PARK_FALLBACK_MS}. It reads the
 *     record, then asks the runner; it is a status check, never a model prompt;
 *   * a cancel, which the park's ticks read exactly as every other park's do.
 *
 * The record is the truth and the signal is only a wake. So a job that finished before the run parked is found when it parks, a lost
 * signal is found at the next check, and a duplicate or stale one changes nothing. The result is handed to the model by exactly one resume.
 *
 * ── What it deliberately does not claim
 *
 * An `unknown` answer is never read as "finished" nor as "still running": an unverifiable job is waited on for {@link MAX_UNKNOWN_CHECKS}
 * check-ins and then the run is handed back to the brain WITH THAT SENTENCE, to look at the pane itself. Likewise a job that is
 * verifiably alive is never reported finished — the wait goes on to {@link JOB_PARK_MAX_MS} and then ends saying it was still running.
 * Nothing here compares terminal snapshots or reads a screen timer: a timer on the screen is not evidence a job ended.
 *
 * PURE except for {@link signalBackgroundJobDone}, the one effect here.
 */
import type { Env } from "../types.js";

/** The check-in used when the engine reported no interval or next-check time. */
export const BACKGROUND_JOB_PARK_FALLBACK_MS = 5 * 60_000;
/** Bounds on a REPORTED check-in time: a hint is never trusted to be sooner or later than these. */
export const JOB_CHECK_MIN_MS = 30_000;
export const JOB_CHECK_MAX_MS = 15 * 60_000;

/**
 * How long to wait before the next check-in. `hintSeconds` is a monitor interval or next-check time the engine REPORTED; it is a
 * scheduling hint (the engine's monitor may poll a file every 90 seconds while the job runs for an hour), so it is clamped and never taken as
 * a completion time. Absent, zero, negative or not a number: the default.
 */
export function jobCheckIntervalMs(hintSeconds?: unknown): number {
	if (typeof hintSeconds !== "number" || !Number.isFinite(hintSeconds) || hintSeconds <= 0) return BACKGROUND_JOB_PARK_FALLBACK_MS;
	return Math.min(JOB_CHECK_MAX_MS, Math.max(JOB_CHECK_MIN_MS, Math.round(hintSeconds * 1000)));
}

/** The longest ONE park may last, whatever the job says. Past it the run resumes and is told the job had not finished. */
export const JOB_PARK_MAX_MS = 2 * 60 * 60_000;

/** Consecutive check-ins that could not tell (no probe, or the runner unreachable) before the brain is handed the run back. */
export const MAX_UNKNOWN_CHECKS = 3;

/** The event a job's completion is sent as. Sanitised like every Workflow event type — a colon is not accepted there. */
export function backgroundJobEventType(jobId: string): string {
	return `background_job-${jobId}`.replace(/[^A-Za-z0-9_-]/g, "_");
}

export type JobOutcome = "succeeded" | "failed" | "cancelled" | "unknown";

/** What a finished job came to. Success, failure, cancellation and unknown stay distinct all the way to the model. */
export interface JobTerminalResult {
	outcome: JobOutcome;
	exitCode: number | null;
	summary: string | null;
}

/** What a check-in found: still alive, finished (with its recorded result), or could not be told. */
export type JobAlive = { alive: boolean | "unknown"; terminal?: JobTerminalResult };

/**
 * Ask the runner whether the job is still running. `probe` is whatever the runner offers; with none, or when it throws (the runner
 * is away, the relay dropped), the answer is `unknown` — never a guess either way.
 */
export async function checkJobAliveWithRunner(jobId: string, probe?: (jobId: string) => Promise<boolean | "unknown">): Promise<JobAlive> {
	if (!probe) return { alive: "unknown" };
	try {
		return { alive: await probe(jobId) };
	} catch {
		return { alive: "unknown" };
	}
}

/** What the model is told about a finished job. Success, failure, cancellation and unknown are never blurred into one another. */
export function describeJobResult(jobId: string, t: JobTerminalResult, mins: number): string {
	const code = t.exitCode === null ? "" : ` (exit code ${t.exitCode})`;
	const said = t.summary ? ` It reported: ${t.summary}` : "";
	const after = `after ${mins} minute${mins === 1 ? "" : "s"}`;
	switch (t.outcome) {
		case "succeeded":
			return `The background job "${jobId}" SUCCEEDED ${after}${code}.${said} Continue from here.`;
		case "failed":
			return `The background job "${jobId}" FAILED ${after}${code}.${said} Diagnose it before going on.`;
		case "cancelled":
			return `The background job "${jobId}" was CANCELLED ${after}${code}.${said} It did not finish its work.`;
		case "unknown":
			return `The background job "${jobId}" ended ${after}, but how it ended could not be determined${code}.${said} Look at its output yourself before relying on it.`;
	}
}

/**
 * The part of the pause machine's deps and result this loop uses, restated here so this file imports nothing from `coding-pause.ts`
 * (which imports it): the import-graph test counts type imports too. \`PauseDeps\` satisfies it structurally.
 */
export interface JobResult {
	outcome: string;
	detail?: string;
	waitJob?: { jobId: string; why: string; /** The engine's own reported monitor interval or next-check time, in seconds — a bounded hint. */ checkInSeconds?: number };
}
export interface JobPauseDeps {
	repo: string;
	now: () => number;
	stamp?: (label: string) => Promise<number>;
	announce: (message: string) => Promise<void>;
	tick: (park?: { until?: number | null }) => Promise<boolean>;
	/** One structured fact on the run's durable timeline, once however often the park replays. */
	trace?: (name: string, message: string, data: Record<string, unknown>) => Promise<void>;
	jobPark?: {
		/** Register the job and say what is already known: a result recorded BEFORE the run parked comes back here and nothing is waited for. */
		begin: (jobId: string, until: number) => Promise<JobTerminalResult | null>;
		wait: (jobId: string, k: number, timeoutMs: number) => Promise<boolean>;
		check: (jobId: string, k: number) => Promise<JobAlive>;
		/** Claim the right to hand the recorded result to the model. True for exactly one caller. */
		deliver: (jobId: string, k: number) => Promise<boolean>;
		end: (k: number) => Promise<void>;
	};
}

/** What one wake of the park concluded. */
export type JobWake = { done: false; unknownInARow: number } | { done: true; resumeNote: string; finished: boolean; unknownInARow: number; terminal?: JobTerminalResult };

/**
 * Decide what a wake means. The event is only a hint: `arrived` says one came, `check` is what the run read for itself.
 *
 *   recorded result   → resume with it: it is the truth, whether the event came or was lost
 *   alive             → keep waiting (an early or stale event, or the check-in finding the job still there), until the bound
 *   gone              → resume: the job ended, its result was not recorded
 *   unknown + event   → resume: the event comes from the platform's own completion path and nothing contradicts it
 *   unknown + timeout → keep waiting, until {@link MAX_UNKNOWN_CHECKS} in a row
 */
export function judgeJobWake(input: { jobId: string; arrived: boolean; check: JobAlive; unknownInARow: number; elapsedMs: number }): JobWake {
	const { jobId, arrived, check, elapsedMs } = input;
	const mins = Math.round(elapsedMs / 60_000);
	if (check.terminal) {
		return { done: true, finished: true, unknownInARow: 0, terminal: check.terminal, resumeNote: describeJobResult(jobId, check.terminal, mins) };
	}
	if (check.alive === true) {
		if (elapsedMs >= JOB_PARK_MAX_MS) {
			return {
				done: true,
				finished: false,
				unknownInARow: 0,
				resumeNote: `The background job "${jobId}" was still running after ${mins} minutes of waiting, which is as long as the platform waits. Look at its output yourself and decide whether to wait again.`,
			};
		}
		return { done: false, unknownInARow: 0 };
	}
	if (check.alive === false) {
		return { done: true, finished: true, unknownInARow: 0, resumeNote: `The background job "${jobId}" has finished (after ${mins} minutes), but no result was recorded for it. Read its output before relying on it.` };
	}
	if (arrived) {
		return { done: true, finished: true, unknownInARow: 0, resumeNote: `The background job "${jobId}" reported completion (after ${mins} minutes). Read its result and continue.` };
	}
	const unknownInARow = input.unknownInARow + 1;
	if (unknownInARow >= MAX_UNKNOWN_CHECKS || elapsedMs >= JOB_PARK_MAX_MS) {
		return {
			done: true,
			finished: false,
			unknownInARow,
			resumeNote: `The platform waited ${mins} minutes for the background job "${jobId}" and could not verify whether it is still running. Look at the session yourself: if it is still going, wait for it with wait_for_job again; if it ended, read its result.`,
		};
	}
	return { done: false, unknownInARow };
}

/**
 * The sender: tell a run parked on `jobId` that the job is done. Never throws. Sent only while the run IS parked on a job
 * (`waiting_reason = 'background_job'`); a run that has not parked yet is told nothing, because it will read the recorded result when it
 * does. An event for a DIFFERENT job id is a different event type and cannot satisfy this run's wait at all. A successful send is not proof the
 * run resumed — the run's own resume is what delivers the result.
 */
export async function signalBackgroundJobDone(env: Pick<Env, "DB" | "CODING_SESSION">, runId: string, jobId: string): Promise<"woken" | "not_parked" | "gone" | "failed"> {
	let wf: string | null | undefined;
	try {
		wf = (await env.DB.prepare("SELECT workflow_instance_id AS wf FROM agent_loop_runs WHERE run_id = ?1 AND status = 'running' AND waiting_reason = 'background_job'").bind(runId).first<{ wf: string | null }>())?.wf;
	} catch {
		return "failed";
	}
	if (!wf) return "not_parked";
	try {
		const instance = await env.CODING_SESSION.get(wf);
		await instance.sendEvent({ type: backgroundJobEventType(jobId), payload: { jobId } });
		return "woken";
	} catch (e) {
		return /not[ _.-]?found/i.test(e instanceof Error ? e.message : String(e)) ? "gone" : "failed";
	}
}

/**
 * A background job the run started (#1736): park at zero model cost until its event, check on the job at the bounded check-in
 * instead of prompting the brain, and resume the SAME run exactly once — with the job's recorded result.
 */
export async function waitForJob<R extends JobResult>(deps: JobPauseDeps, input: { round: number; result: R }): Promise<{ resume: true; resumeNote: string } | { resume: false; result: R }> {
	const { result, round } = input;
	const job = result.waitJob;
	if (!job || !deps.jobPark) {
		// Nothing can wake this run (no loop-run row), so parking would be a hang. Hand it back once, saying why.
		return { resume: true, resumeNote: `wait_for_job is not available for this run, so nothing was suspended. Check the job's output yourself${job ? ` ("${job.jobId}")` : ""}.` };
	}
	const park = deps.jobPark;
	const checkInMs = jobCheckIntervalMs(job.checkInSeconds);
	const started = deps.stamp ? await deps.stamp(`jwait-${round}-at`) : deps.now();
	const finishedBefore = await park.begin(job.jobId, started + JOB_PARK_MAX_MS);
	await deps.trace?.("job_park_entered", `Waiting on background job ${job.jobId}; check-in every ${Math.round(checkInMs / 1000)}s${typeof job.checkInSeconds === "number" ? " (the engine's reported interval, bounded)" : " (the default)"}${finishedBefore ? "; it had already finished" : ""}.`, {
		attempt: 0,
		jobId: job.jobId,
		checkInMs,
		hinted: typeof job.checkInSeconds === "number",
		alreadyFinished: finishedBefore !== null,
	});
	if (finishedBefore) {
		// It ended before the run parked: nothing to wait for, and nothing was lost.
		const delivered = await park.deliver(job.jobId, 0);
		await deps.trace?.("job_result_delivered", `Background job ${job.jobId} had finished before the park; its result was ${delivered ? "delivered to the run" : "already delivered earlier"}.`, { attempt: 0, jobId: job.jobId, outcome: finishedBefore.outcome, source: "before_park", delivered });
		await deps.announce(`▶ Background job \`${job.jobId}\` had already finished — resuming with its result.`);
		return { resume: true, resumeNote: delivered ? describeJobResult(job.jobId, finishedBefore, 0) : `The result of background job "${job.jobId}" was already delivered to this run earlier.` };
	}
	await deps.announce(
		`⏸ **Waiting for background job \`${job.jobId}\`** on ${deps.repo}: ${job.why}. No further turns are spent while it runs; the run resumes when it ends, or checks on it every ${Math.round(checkInMs / 1000)} seconds (up to ${Math.round(JOB_PARK_MAX_MS / 60_000)} minutes).`,
	);
	let unknownInARow = 0;
	const maxWakes = Math.ceil(JOB_PARK_MAX_MS / checkInMs) + 1;
	for (let k = 0; k < maxWakes; k++) {
		const arrived = await park.wait(job.jobId, k, checkInMs);
		const elapsed = (deps.stamp ? await deps.stamp(`jwait-${round}-${k}-now`) : deps.now()) - started;
		// The park's own tick: heartbeat, restate the deadline, and read the cancel flag (Stop reaches a park through this).
		if (!(await deps.tick({ until: started + JOB_PARK_MAX_MS }))) {
			await park.end(k);
			await deps.trace?.("job_park_woke", `Stopped by the owner while waiting on background job ${job.jobId}.`, { attempt: k + 1, jobId: job.jobId, source: "cancel" });
			return { resume: false, result: { ...result, outcome: "cancelled", detail: `Stopped by you while waiting for background job ${job.jobId}.` } as R };
		}
		const check = await park.check(job.jobId, k);
		const wake = judgeJobWake({ jobId: job.jobId, arrived, check, unknownInARow, elapsedMs: elapsed });
		unknownInARow = wake.unknownInARow;
		if (!wake.done) continue;
		// What woke the run, said as it was: the event, the check-in finding a recorded result the event never announced, or a bound.
		const source = wake.terminal ? (arrived ? "event" : "check_in") : arrived ? "event_unrecorded" : "timeout";
		await deps.trace?.("job_park_woke", `Woke from the park on background job ${job.jobId}: ${source}${wake.terminal ? ` (${wake.terminal.outcome})` : ""}.`, { attempt: k + 1, jobId: job.jobId, source, outcome: wake.terminal?.outcome ?? null, arrived });
		let note = wake.resumeNote;
		if (wake.terminal) {
			const delivered = await park.deliver(job.jobId, k);
			await deps.trace?.("job_result_delivered", `Background job ${job.jobId} result ${delivered ? "delivered to the run once" : "was already delivered earlier"}.`, { attempt: k + 1, jobId: job.jobId, outcome: wake.terminal.outcome, source, delivered });
			if (!delivered) note = `The result of background job "${job.jobId}" was already delivered to this run earlier.`;
		}
		await park.end(k);
		await deps.announce(wake.finished ? `▶ Background job \`${job.jobId}\` finished — resuming.` : `▶ Resuming after waiting for background job \`${job.jobId}\`: it could not be confirmed finished.`);
		return { resume: true, resumeNote: note };
	}
	await park.end(maxWakes);
	return { resume: true, resumeNote: `The platform stopped waiting for background job "${job.jobId}". Look at its output yourself.` };
}
