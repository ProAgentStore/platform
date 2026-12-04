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
 * An `unknown` answer (a probe that is temporarily unavailable) is never read as "finished" nor as "still running": the park keeps checking, backing off, to the 2-hour
 * bound, and only then is the run handed back WITH THAT SENTENCE, to look at the session itself. Likewise a job that is
 * verifiably alive is never reported finished — the wait goes on to {@link JOB_PARK_MAX_MS} and then ends saying it was still running.
 * Nothing here compares terminal snapshots or reads a screen timer: a timer on the screen is not evidence a job ended.
 *
 * PURE except for {@link signalBackgroundJobDone}, the one effect here.
 */
import type { EvidenceRef } from "./coding-decision-types.js";
import type { Env } from "../types.js";
import type { JobBinding, JobOutcome } from "./background-job-bind.js";

export type { JobOutcome };

/** The first check-in when the engine reported no interval or next-check time. */
export const JOB_CHECK_BASE_MS = 60_000;
/** Later check-ins double, up to this (more with a longer reported hint). Check-ins are runner and database reads, never model turns. */
export const JOB_CHECK_CAP_MS = 10 * 60_000;
/** Bounds on a REPORTED check-in time: a hint is never trusted to be sooner or later than these. */
export const JOB_CHECK_MIN_MS = 30_000;
export const JOB_CHECK_HINT_MAX_MS = 15 * 60_000;

/**
 * How long to wait before check-in number `k` (0 is the first). `hintSeconds` is a monitor interval or next-check time the engine REPORTED; it is a
 * scheduling hint (its monitor may poll a file every 90 seconds while the job runs for an hour), so it is clamped and never taken as a completion time. It
 * sets the first interval; each check that finds no verified result doubles the next, up to the cap. Without a valid hint the first is 60 seconds.
 */
export function jobCheckDelayMs(k: number, hintSeconds?: unknown): number {
	const hint = typeof hintSeconds === "number" && Number.isFinite(hintSeconds) && hintSeconds > 0 ? Math.min(JOB_CHECK_HINT_MAX_MS, Math.max(JOB_CHECK_MIN_MS, Math.round(hintSeconds * 1000))) : null;
	const base = hint ?? JOB_CHECK_BASE_MS;
	return Math.min(Math.max(JOB_CHECK_CAP_MS, base), base * 2 ** Math.min(Math.max(0, k), 20));
}

/** The longest ONE park may last, whatever the job says. Past it the run resumes and is told the job had not finished. */
export const JOB_PARK_MAX_MS = 2 * 60 * 60_000;

/** The event a job's completion is sent as. Sanitised like every Workflow event type — a colon is not accepted there. */
export function backgroundJobEventType(jobId: string): string {
	return `background_job-${jobId}`.replace(/[^A-Za-z0-9_-]/g, "_");
}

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
		/** Which job the brain's name means, asked of the runner (see background-job-bind.ts). `refusedBefore`: the brain was already refused once this run. */
		bind: (name: string, refusedBefore: boolean) => Promise<JobBinding>;
		/** Register the bound job and say what is already known: a result recorded BEFORE the run parked comes back here and nothing is waited for. */
		begin: (jobId: string, until: number) => Promise<JobTerminalResult | null>;
		wait: (jobId: string, k: number, timeoutMs: number) => Promise<boolean>;
		check: (jobId: string, k: number) => Promise<JobAlive>;
		/** Claim the right to hand the recorded result to the model. True for exactly one caller. */
		deliver: (jobId: string, k: number) => Promise<boolean>;
		end: (k: number) => Promise<void>;
	};
}

/** What one wake of the park concluded. */
export type JobWake = { done: false } | { done: true; resumeNote: string; finished: boolean; terminal?: JobTerminalResult };

/**
 * Decide what a wake means. The event is only a hint: `arrived` says one came, `check` is what the run read for itself.
 *
 *   recorded result   → resume with it: it is the truth, whether the event came or was lost
 *   alive             → keep waiting (an early or stale event, or the check-in finding the job still there), until the bound
 *   gone              → resume: the job ended, its result was not recorded
 *   unknown + event   → resume: the event comes from the platform's own completion path and nothing contradicts it
 *   unknown + timeout → keep waiting, however often: an unavailable probe is not an outcome. At the bound the run is handed back saying it is unverified.
 */
export function judgeJobWake(input: { jobId: string; arrived: boolean; check: JobAlive; elapsedMs: number }): JobWake {
	const { jobId, arrived, check, elapsedMs } = input;
	const mins = Math.round(elapsedMs / 60_000);
	if (check.terminal) return { done: true, finished: true, terminal: check.terminal, resumeNote: describeJobResult(jobId, check.terminal, mins) };
	if (check.alive === true) {
		if (elapsedMs < JOB_PARK_MAX_MS) return { done: false };
		return {
			done: true,
			finished: false,
			resumeNote: `The background job "${jobId}" was still running after ${mins} minutes of waiting, which is as long as the platform waits. Look at its output yourself and decide whether to wait again.`,
		};
	}
	if (check.alive === false) {
		return { done: true, finished: true, resumeNote: `The background job "${jobId}" has finished (after ${mins} minutes), but no result was recorded for it. Read its output before relying on it.` };
	}
	if (arrived) return { done: true, finished: true, resumeNote: `The background job "${jobId}" reported completion (after ${mins} minutes). Read its result and continue.` };
	if (elapsedMs < JOB_PARK_MAX_MS) return { done: false };
	return {
		done: true,
		finished: false,
		resumeNote: `The platform waited ${mins} minutes for the background job "${jobId}" and could not verify whether it is still running. Look at the session yourself: if it is still going, wait for it with wait_for_job again; if it ended, read its result.`,
	};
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
 * A background job the run started (#1736): park at zero model cost until its event, check on the job at a backing-off interval instead of prompting
 * the brain, and resume the SAME run exactly once — with the job's recorded result.
 */
export async function waitForJob<R extends JobResult>(
	deps: JobPauseDeps,
	input: { round: number; result: R; state?: { jobRefused?: boolean } },
): Promise<{ resume: true; resumeNote: string; /** What this resume actually handed the run (#1743): ids and states, never the result text. */ evidence?: EvidenceRef[] } | { resume: false; result: R }> {
	const { result, round } = input;
	const job = result.waitJob;
	if (!job || !deps.jobPark) {
		// Nothing can wake this run (no loop-run row), so parking would be a hang. Hand it back once, saying why.
		return { resume: true, resumeNote: `wait_for_job is not available for this run, so nothing was suspended. Check the job's output yourself${job ? ` ("${job.jobId}")` : ""}.` };
	}
	const park = deps.jobPark;
	const binding = await park.bind(job.jobId, input.state?.jobRefused === true);
	if (binding.kind === "refused") {
		// Told once, with what IS tracked; the brain names one, or is parked unverified if it repeats itself. No wait message is sent either way.
		if (input.state) input.state.jobRefused = true;
		await deps.trace?.("job_park_entered", "wait_for_job refused: no tracked job matched the name; the brain was told which jobs there are.", { attempt: 0, jobId: job.jobId, refused: true });
		return { resume: true, resumeNote: binding.note };
	}
	if (input.state) input.state.jobRefused = false;
	const jobId = binding.jobId;
	const verified = binding.kind === "bound";
	const started = deps.stamp ? await deps.stamp(`jwait-${round}-at`) : deps.now();
	const finishedBefore = await park.begin(jobId, started + JOB_PARK_MAX_MS);
	const firstMs = jobCheckDelayMs(0, job.checkInSeconds);
	await deps.trace?.(
		"job_park_entered",
		`Waiting on background job ${jobId}${verified ? " (verified on the runner)" : " (unverified: the runner cannot report this job)"}; first check-in in ${Math.round(firstMs / 1000)}s, then backing off${typeof job.checkInSeconds === "number" ? " (the engine's reported interval, bounded)" : ""}${finishedBefore ? "; it had already finished" : ""}.`,
		{ attempt: 0, jobId, verified, firstCheckInMs: firstMs, hinted: typeof job.checkInSeconds === "number", alreadyFinished: finishedBefore !== null },
	);
	if (finishedBefore) {
		// It ended before the run parked: nothing to wait for, and nothing was lost.
		const delivered = await park.deliver(jobId, 0);
		await deps.trace?.("job_result_delivered", `Background job ${jobId} had finished before the park; its result was ${delivered ? "delivered to the run" : "already delivered earlier"}.`, { attempt: 0, jobId, outcome: finishedBefore.outcome, source: "before_park", delivered });
		await deps.announce(`▶ Background job \`${jobId}\` had already finished — resuming with its result.`);
		return { resume: true, resumeNote: delivered ? describeJobResult(jobId, finishedBefore, 0) : `The result of background job "${jobId}" was already delivered to this run earlier.`, evidence: [jobEvidence(jobId, finishedBefore.outcome, delivered)] };
	}
	await deps.announce(
		`⏸ **Waiting for background job \`${jobId}\`** on ${deps.repo}: ${job.why}. No further turns are spent while it runs; the run resumes when it ends, or checks on it (first in ${Math.round(firstMs / 1000)} seconds, then less often, for up to ${Math.round(JOB_PARK_MAX_MS / 60_000)} minutes).`,
	);
	for (let k = 0; k < MAX_CHECKS; k++) {
		const arrived = await park.wait(jobId, k, jobCheckDelayMs(k, job.checkInSeconds));
		const elapsed = (deps.stamp ? await deps.stamp(`jwait-${round}-${k}-now`) : deps.now()) - started;
		// The park's own tick: heartbeat, restate the deadline, and read the cancel flag (Stop reaches a park through this).
		if (!(await deps.tick({ until: started + JOB_PARK_MAX_MS }))) {
			await park.end(k);
			await deps.trace?.("job_park_woke", `Stopped by the owner while waiting on background job ${jobId}.`, { attempt: k + 1, jobId, source: "cancel" });
			return { resume: false, result: { ...result, outcome: "cancelled", detail: `Stopped by you while waiting for background job ${jobId}.` } as R };
		}
		const check = await park.check(jobId, k);
		const wake = judgeJobWake({ jobId, arrived, check, elapsedMs: elapsed });
		if (!wake.done) continue;
		// What woke the run, said as it was: the event, the check-in finding a recorded result the event never announced, or a bound.
		const source = wake.terminal ? (arrived ? "event" : "check_in") : arrived ? "event_unrecorded" : "timeout";
		await deps.trace?.("job_park_woke", `Woke from the park on background job ${jobId}: ${source}${wake.terminal ? ` (${wake.terminal.outcome})` : ""}.`, { attempt: k + 1, jobId, source, outcome: wake.terminal?.outcome ?? null, arrived, elapsedMs: elapsed });
		let note = wake.resumeNote;
		let evidence: EvidenceRef[] = [{ kind: "job_result", state: "unknown", id: jobId, detail: "no recorded result: the park ended on a bound or an unconfirmed finish" }];
		if (wake.terminal) {
			const delivered = await park.deliver(jobId, k);
			await deps.trace?.("job_result_delivered", `Background job ${jobId} result ${delivered ? "delivered to the run once" : "was already delivered earlier"}.`, { attempt: k + 1, jobId, outcome: wake.terminal.outcome, source, delivered });
			if (!delivered) note = `The result of background job "${jobId}" was already delivered to this run earlier.`;
			evidence = [jobEvidence(jobId, wake.terminal.outcome, delivered)];
		}
		await park.end(k);
		await deps.announce(wake.finished ? `▶ Background job \`${jobId}\` finished — resuming.` : `▶ Resuming after waiting for background job \`${jobId}\`: it could not be confirmed finished.`);
		return { resume: true, resumeNote: note, evidence };
	}
	await park.end(MAX_CHECKS);
	return { resume: true, resumeNote: `The platform stopped waiting for background job "${jobId}". Look at its output yourself.` };
}

/** The evidence a job's wake handed the run: its result when this resume carried it, else said to be elsewhere. */
function jobEvidence(jobId: string, outcome: string, delivered: boolean): EvidenceRef {
	return delivered ? { kind: "job_result", state: "included", id: jobId, outcome, delivery: "resume_note" } : { kind: "job_result", state: "not_in_prompt", id: jobId, outcome, detail: "already delivered to this run earlier" };
}

/** A guard on the loop, far past what the 2-hour bound allows at the shortest intervals (about 25 check-ins at the default schedule). */
const MAX_CHECKS = 200;
