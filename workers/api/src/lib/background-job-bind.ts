/**
 * Which job a `wait_for_job` means (#1736).
 *
 * The brain names a job in its own words (usually the task id the engine printed when it started it); the runner reports the jobs the engine itself says
 * it has, each under an immutable LAUNCH IDENTITY (`claude:<engine run>:<task>`). The park binds to the launch identity, never to the brain's words, because
 * the identity is what a completion carries — so an event for another job, or one delayed from a prior engine run, can never wake this park.
 *
 * Rules, in order:
 *   * the runner cannot say (an engine that reports no jobs, an older runner, a runner that cannot be reached): the park is UNVERIFIED — it keeps the
 *     brain's name, no job event can match it, and it is woken by its bounded check-in alone;
 *   * the name is a job's launch identity or task id exactly → that job (running, or already ended: it finished before the run parked);
 *   * exactly one job is running → that job;
 *   * otherwise it is ambiguous, or there is no such job: refuse ONCE, listing what is tracked, so the brain names one — it is never bound to "any"
 *     job; a brain that repeats the same unmatched name is parked unverified, because refusing again would only spend another model turn.
 */
/** How a job ended, as far as the engine said so. `unknown` is never read as success. */
export type JobOutcome = "succeeded" | "failed" | "cancelled" | "unknown";

export interface RunnerJob {
	id: string;
	taskId: string;
	description: string;
	state: "running" | "ended";
	outcome: JobOutcome | null;
	status: string | null;
	summary: string | null;
	exitCode: number | null;
}

/** What the runner says about one session's jobs. */
export interface RunnerJobsView {
	supported: boolean;
	jobs: RunnerJob[];
}

export type JobBinding =
	| { kind: "bound"; jobId: string; job: RunnerJob }
	| { kind: "unverified"; jobId: string; why: string }
	| { kind: "refused"; note: string };

const MAX_LISTED = 6;

/** Is this a runner's answer worth believing? Anything else is treated as "the runner cannot say". */
export function readRunnerJobs(raw: unknown): RunnerJobsView | null {
	const r = raw as { supported?: unknown; jobs?: unknown } | null;
	if (!r || typeof r !== "object" || typeof r.supported !== "boolean" || !Array.isArray(r.jobs)) return null;
	const jobs: RunnerJob[] = [];
	for (const j of r.jobs as Array<Record<string, unknown>>) {
		if (!j || typeof j.id !== "string" || !j.id || typeof j.taskId !== "string" || (j.state !== "running" && j.state !== "ended")) continue;
		const outcome = j.outcome === "succeeded" || j.outcome === "failed" || j.outcome === "cancelled" || j.outcome === "unknown" ? j.outcome : null;
		jobs.push({
			id: j.id,
			taskId: j.taskId,
			description: typeof j.description === "string" ? j.description : "",
			state: j.state,
			outcome,
			status: typeof j.status === "string" ? j.status : null,
			summary: typeof j.summary === "string" ? j.summary : null,
			exitCode: typeof j.exitCode === "number" && Number.isSafeInteger(j.exitCode) ? j.exitCode : null,
		});
	}
	return { supported: r.supported, jobs };
}

const list = (jobs: RunnerJob[]): string => {
	const lines: string[] = [];
	for (const j of jobs) {
		if (lines.length >= MAX_LISTED) break;
		lines.push(`${j.taskId} (${j.description || "no description"}, ${j.state === "running" ? "running" : `ended ${j.outcome ?? "unknown"}`})`);
	}
	return lines.join("; ");
};

export function bindJob(name: string, view: RunnerJobsView | null, alreadyRefused: boolean): JobBinding {
	const wanted = name.trim();
	if (!view) return { kind: "unverified", jobId: wanted, why: "the runner could not be asked which jobs this session has" };
	if (!view.supported) return { kind: "unverified", jobId: wanted, why: "this engine does not report background jobs" };
	const exact = view.jobs.find((j) => j.id === wanted || j.taskId === wanted);
	if (exact) return { kind: "bound", jobId: exact.id, job: exact };
	const running = view.jobs.filter((j) => j.state === "running");
	if (running.length === 1) return { kind: "bound", jobId: running[0].id, job: running[0] };
	if (alreadyRefused) return { kind: "unverified", jobId: wanted, why: "no tracked job matches that name" };
	if (!view.jobs.length) {
		return { kind: "refused", note: `wait_for_job found no background job tracked in this session, so nothing was suspended. If you started one, name it by the task ID the CLI printed when it started; if not, carry on.` };
	}
	const why = running.length > 1 ? "more than one background job is running" : "that name matches no tracked job";
	return { kind: "refused", note: `wait_for_job did not suspend: ${why}. Tracked jobs: ${list(view.jobs)}. Call wait_for_job again with the task ID of the one you mean.` };
}
