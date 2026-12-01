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
 *   * the job's completion event ({@link signalBackgroundJobDone}), a HINT: the run re-reads the job before believing it;
 *   * the fallback, {@link BACKGROUND_JOB_PARK_FALLBACK_MS} later, when no event came: a status check, not a model prompt;
 *   * a cancel, which the park's ticks read exactly as every other park's do.
 *
 * ── What it deliberately does not claim
 *
 * The runner has no registry of jobs. So {@link checkJobAliveWithRunner} answers `unknown` unless it is handed a probe, and `unknown`
 * is never read as "finished" nor as "still running": an unverifiable job is waited on for {@link MAX_UNKNOWN_CHECKS} fallback
 * intervals and then the run is handed back to the brain WITH THAT SENTENCE, to look at the pane itself. Likewise a job that is
 * verifiably alive is never reported finished — the wait goes on to {@link JOB_PARK_MAX_MS} and then ends saying it was still running.
 *
 * PURE except for {@link signalBackgroundJobDone}, the one effect here.
 */
import type { Env } from "../types.js";

/** A bounded fallback status check: how long the run waits for an event before asking whether the job is still there. */
export const BACKGROUND_JOB_PARK_FALLBACK_MS = 5 * 60_000;

/** The longest ONE park may last, whatever the job says. Past it the run resumes and is told the job had not finished. */
export const JOB_PARK_MAX_MS = 2 * 60 * 60_000;

/** Consecutive fallback checks that could not tell (no probe, or the runner unreachable) before the brain is handed the run back. */
export const MAX_UNKNOWN_CHECKS = 3;

/** The event a job's completion is sent as. Sanitised like every Workflow event type — a colon is not accepted there. */
export function backgroundJobEventType(jobId: string): string {
	return `background_job-${jobId}`.replace(/[^A-Za-z0-9_-]/g, "_");
}

export type JobAlive = { alive: boolean | "unknown" };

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

/**
 * The part of the pause machine's deps and result this loop uses, restated here so this file imports nothing from `coding-pause.ts`
 * (which imports it): the import-graph test counts type imports too. `PauseDeps` satisfies it structurally.
 */
export interface JobResult {
	outcome: string;
	detail?: string;
	waitJob?: { jobId: string; why: string };
}
export interface JobPauseDeps {
	repo: string;
	now: () => number;
	stamp?: (label: string) => Promise<number>;
	announce: (message: string) => Promise<void>;
	tick: (park?: { until?: number | null }) => Promise<boolean>;
	jobPark?: {
		begin: (jobId: string, until: number) => Promise<void>;
		wait: (jobId: string, k: number, timeoutMs: number) => Promise<boolean>;
		check: (jobId: string, k: number) => Promise<JobAlive>;
		end: (k: number) => Promise<void>;
	};
}

/** What one wake of the park concluded. */
export type JobWake = { done: false; unknownInARow: number } | { done: true; resumeNote: string; finished: boolean; unknownInARow: number };

/**
 * Decide what a wake means. The event is only a hint: `arrived` says one came, `check` is what the run read for itself.
 *
 *   alive             → keep waiting (an early or stale event, or the fallback finding the job still there), until the bound
 *   gone              → resume: the job ended
 *   unknown + event   → resume: the event comes from the platform's own completion path and nothing contradicts it
 *   unknown + timeout → keep waiting, until {@link MAX_UNKNOWN_CHECKS} in a row
 */
export function judgeJobWake(input: { jobId: string; arrived: boolean; check: JobAlive; unknownInARow: number; elapsedMs: number }): JobWake {
	const { jobId, arrived, check, elapsedMs } = input;
	const mins = Math.round(elapsedMs / 60_000);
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
		return { done: true, finished: true, unknownInARow: 0, resumeNote: `The background job "${jobId}" has finished (after ${mins} minutes). Read its result and continue.` };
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
 * The producer: tell a run parked on `jobId` that the job is done. Never throws. Sent only while the run IS parked on a job
 * (`waiting_reason = 'background_job'`), so a duplicate after the wake, or one for a run that moved on, starts nothing. An event for a
 * DIFFERENT job id is a different event type and cannot satisfy this run's wait at all.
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
 * A background job the run started (#1736): park at zero model cost until its event, check on the job at the bounded fallback
 * instead of prompting the brain, and resume the SAME run exactly once — with a note saying what became of the job.
 * `lib/background-job-park.ts` has the rules; this is the loop that applies them.
 */
export async function waitForJob<R extends JobResult>(deps: JobPauseDeps, input: { round: number; result: R }): Promise<{ resume: true; resumeNote: string } | { resume: false; result: R }> {
	const { result, round } = input;
	const job = result.waitJob;
	if (!job || !deps.jobPark) {
		// Nothing can wake this run (no loop-run row), so parking would be a hang. Hand it back once, saying why.
		return { resume: true, resumeNote: `wait_for_job is not available for this run, so nothing was suspended. Check the job's output yourself${job ? ` ("${job.jobId}")` : ""}.` };
	}
	const park = deps.jobPark;
	const started = deps.stamp ? await deps.stamp(`jwait-${round}-at`) : deps.now();
	await park.begin(job.jobId, started + JOB_PARK_MAX_MS);
	await deps.announce(
		`⏸ **Waiting for background job \`${job.jobId}\`** on ${deps.repo}: ${job.why}. No further turns are spent while it runs; the run resumes when it ends, or checks on it every ${Math.round(BACKGROUND_JOB_PARK_FALLBACK_MS / 60_000)} minutes (up to ${Math.round(JOB_PARK_MAX_MS / 60_000)}).`,
	);
	let unknownInARow = 0;
	const maxWakes = Math.ceil(JOB_PARK_MAX_MS / BACKGROUND_JOB_PARK_FALLBACK_MS) + 1;
	for (let k = 0; k < maxWakes; k++) {
		const arrived = await park.wait(job.jobId, k, BACKGROUND_JOB_PARK_FALLBACK_MS);
		const elapsed = (deps.stamp ? await deps.stamp(`jwait-${round}-${k}-now`) : deps.now()) - started;
		// The park's own tick: heartbeat, restate the deadline, and read the cancel flag (Stop reaches a park through this).
		if (!(await deps.tick({ until: started + JOB_PARK_MAX_MS }))) {
			await park.end(k);
			return { resume: false, result: { ...result, outcome: "cancelled", detail: `Stopped by you while waiting for background job ${job.jobId}.` } as R };
		}
		const check = await park.check(job.jobId, k);
		const wake = judgeJobWake({ jobId: job.jobId, arrived, check, unknownInARow, elapsedMs: elapsed });
		unknownInARow = wake.unknownInARow;
		if (!wake.done) continue;
		await park.end(k);
		await deps.announce(wake.finished ? `▶ Background job \`${job.jobId}\` finished — resuming.` : `▶ Resuming after waiting for background job \`${job.jobId}\`: it could not be confirmed finished.`);
		return { resume: true, resumeNote: wake.resumeNote };
	}
	await park.end(maxWakes);
	return { resume: true, resumeNote: `The platform stopped waiting for background job "${job.jobId}". Look at its output yourself.` };
}
