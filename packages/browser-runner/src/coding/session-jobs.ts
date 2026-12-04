/**
 * The background jobs a coding engine reports for one session (#1736), and the outbox that carries their ends to the platform.
 *
 * ── Why this and not a process or file watcher
 *
 * The runner's supported coding mode is the engine's own structured output (stream-json). In that mode Claude Code SAYS when a
 * background job starts (`task_started`) and when it ends (`task_notification`, with `status` and a one-line summary) — observed on Claude Code
 * 2.1.322, a job that exited 0 reported `completed` and one that exited 3 reported `failed`. That is a signal the engine emits for the purpose; nothing
 * here reads an engine's task files, compares terminal snapshots or walks the process table (which on Windows cannot see a job started through Git
 * Bash at all: its parent chain does not exist in the Windows process table).
 *
 * An engine that reports no such event (Codex runs one `exec` per turn and exits; Grok and raw modes report none) has NO job tracking: its jobs are not
 * listed and `supported` is false, so the platform keeps its bounded check-in for them. Nothing is inferred.
 *
 * ── Identity
 *
 * A job's id is its launch identity, `claude:<engine run id>:<task id>`. The engine's own run id is in it, so a notice from a PRIOR engine process
 * (before a restart) is a different job from any current one, however delayed it arrives. When the engine process ends or restarts, every job it was
 * still running is closed as `unknown` — its end can no longer be observed, and "unknown" is never "succeeded".
 *
 * ── The outbox
 *
 * Each end is queued once, with a monotonic cursor, for the CLI relay to forward. The queue is bounded; a reader that falls behind is told so (`oldest`)
 * and the platform's own check-in reads the same state, so a lost or repeated delivery changes nothing: the platform records the first result only.
 */
import type { JobOutcome } from "./engine-adapter.js";

export type { JobOutcome };

export interface TrackedJob {
	id: string;
	taskId: string;
	runId: string;
	description: string;
	startedAt: number;
	state: "running" | "ended";
	outcome: JobOutcome | null;
	/** The engine's own status word for how it ended (`completed`, `failed`, …), or why the runner closed it (`engine_gone`, `engine_set`). */
	status: string | null;
	summary: string | null;
	exitCode: number | null;
	endedAt: number | null;
}

/** One end, as the platform needs it. */
export interface JobEnd {
	cursor: number;
	sessionId: string;
	instanceId: string | null;
	jobId: string;
	outcome: JobOutcome;
	status: string;
	summary: string | null;
	exitCode: number | null;
	endedAt: number;
}

const MAX_JOBS = 50;
/** An ended job stays listable this long, so a run that parks on it a moment after it finished still finds it. */
export const ENDED_KEEP_MS = 60 * 60_000;
const DESCRIPTION_MAX = 200;

export class SessionJobTracker {
	private readonly jobs = new Map<string, TrackedJob>();

	constructor(
		private readonly onEnd: (end: Omit<JobEnd, "cursor" | "sessionId" | "instanceId">) => void = () => undefined,
		private readonly now: () => number = Date.now,
	) {}

	/** A job began. Idempotent: the engine repeating a start does not reset a job that is already known. */
	started(e: { jobId: string; taskId: string; runId: string; description: string }): void {
		if (this.jobs.has(e.jobId)) return;
		this.jobs.set(e.jobId, {
			id: e.jobId,
			taskId: e.taskId,
			runId: e.runId,
			description: e.description.length > DESCRIPTION_MAX ? `${e.description.slice(0, DESCRIPTION_MAX - 1)}…` : e.description,
			startedAt: this.now(),
			state: "running",
			outcome: null,
			status: null,
			summary: null,
			exitCode: null,
			endedAt: null,
		});
		this.prune();
	}

	/**
	 * A job ended. The FIRST end wins: a second notice for the same launch identity changes nothing and is not queued again. An end for a job this
	 * tracker never saw start (the runner restarted mid-job) is recorded as it came — its identity is still the engine's own.
	 */
	ended(e: { jobId: string; taskId: string; runId: string; status: string; outcome: JobOutcome; summary: string | null; exitCode: number | null }): void {
		let job = this.jobs.get(e.jobId);
		if (job?.state === "ended") return;
		if (!job) {
			this.started({ jobId: e.jobId, taskId: e.taskId, runId: e.runId, description: "" });
			job = this.jobs.get(e.jobId) as TrackedJob;
		}
		this.close(job, e.outcome, e.status, e.summary, e.exitCode);
	}

	/** The engine's complete list of what it still has running: a tracked job missing from it ended without a notice. */
	reconcile(running: ReadonlyArray<{ jobId: string }>): void {
		const live = new Set(running.map((r) => r.jobId));
		for (const job of this.jobs.values()) if (job.state === "running" && !live.has(job.id)) this.close(job, "unknown", "engine_set", null, null);
	}

	/** The engine process ended or restarted: nothing it was running can be observed again. */
	engineGone(): void {
		for (const job of this.jobs.values()) if (job.state === "running") this.close(job, "unknown", "engine_gone", null, null);
	}

	list(): TrackedJob[] {
		this.prune();
		return [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
	}

	private close(job: TrackedJob, outcome: JobOutcome, status: string, summary: string | null, exitCode: number | null): void {
		job.state = "ended";
		job.outcome = outcome;
		job.status = status;
		job.summary = summary;
		job.exitCode = exitCode;
		job.endedAt = this.now();
		this.onEnd({ jobId: job.id, outcome, status, summary, exitCode, endedAt: job.endedAt });
	}

	private prune(): void {
		const cutoff = this.now() - ENDED_KEEP_MS;
		for (const [id, j] of this.jobs) if (j.state === "ended" && (j.endedAt ?? 0) < cutoff) this.jobs.delete(id);
		while (this.jobs.size > MAX_JOBS) {
			const oldestEnded = [...this.jobs.values()].filter((j) => j.state === "ended").sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))[0];
			if (!oldestEnded) break;
			this.jobs.delete(oldestEnded.id);
		}
	}
}

/** A bounded queue of ends with a monotonic cursor, shared by every session of one runtime. */
export class JobOutbox {
	/** Changes when the runtime restarts, so a reader holding an old cursor knows to start over. */
	readonly epoch = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	private seq = 0;
	private ends: JobEnd[] = [];

	constructor(private readonly max = 500) {}

	push(end: Omit<JobEnd, "cursor">): JobEnd {
		const queued: JobEnd = { ...end, cursor: ++this.seq };
		this.ends.push(queued);
		if (this.ends.length > this.max) this.ends.splice(0, this.ends.length - this.max);
		return queued;
	}

	/** Every end after `since`, the cursor to read from next, and the oldest still held (a reader behind it has lost some). */
	read(since: number): { epoch: string; cursor: number; oldest: number; ends: JobEnd[] } {
		return { epoch: this.epoch, cursor: this.seq, oldest: this.ends[0]?.cursor ?? this.seq + 1, ends: this.ends.filter((e) => e.cursor > since) };
	}
}
