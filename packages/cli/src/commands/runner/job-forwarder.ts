/**
 * Carries the ends of background jobs from the local runtime to the platform (#1736).
 *
 * The runtime queues each end its coding engine reports (see `packages/browser-runner/src/coding/session-jobs.ts`). This process holds the platform
 * credentials the runtime does not, so it reads that queue and posts each end to `POST /v1/instances/:id/runtime/job-event`, the same authenticated
 * path the heartbeat uses. The platform records the result first and wakes the parked run second, and records only the FIRST result for a job, so
 * delivering an end twice, late, or after the run's own check-in already found it is harmless — which is what lets this be plain at-least-once:
 *
 *   * the cursor moves only past an end the platform ANSWERED (a duplicate or stale answer counts: it is an answer);
 *   * a post that fails stops the pass and is retried at the next tick, up to {@link MAX_ATTEMPTS} times, and then given up on — the run's check-in
 *     reads the same job from the runtime itself, so a stuck end can never hold up the ones behind it forever;
 *   * a runtime that restarted (its `epoch` changed) is read again from the start;
 *   * a runtime with no such route (an older runner) is left alone, with a long pause, and never an error.
 */

export interface JobEndWire {
	cursor: number;
	sessionId: string;
	instanceId: string | null;
	jobId: string;
	outcome: string;
	status: string;
	summary: string | null;
	exitCode: number | null;
	endedAt: number;
}

export interface JobEndsRead {
	epoch: string;
	cursor: number;
	oldest: number;
	ends: JobEndWire[];
}

export interface JobForwarderDeps {
	/** The runtime's queue after `since`; null when the runtime has no such route or cannot be read. */
	read: (since: number) => Promise<JobEndsRead | null>;
	/** Post one end for `instanceId`. Resolves when the platform answered (whatever it said); rejects when it could not be reached or refused. */
	post: (instanceId: string, body: { sessionId: string; jobId: string; outcome: string; exitCode: number | null; summary: string | null }) => Promise<unknown>;
	/** The instances this process serves. An end for any other is not ours to post. */
	attached: () => ReadonlySet<string>;
}

/** How many ticks one end may fail before it is given up on. */
export const MAX_ATTEMPTS = 12;
/** The most ends posted in one pass: a backlog drains over a few ticks and never monopolises one. */
export const MAX_PER_TICK = 50;
const JOB_ID_MAX = 80;

export interface ForwardPass {
	read: number;
	posted: number;
	skipped: number;
	/** The runtime has no job queue (an older runner): the caller should look far less often. */
	unsupported: boolean;
	/** A post failed and the rest of the pass was left for the next tick. */
	stalled: boolean;
}

export class JobForwarder {
	private cursor = 0;
	private epoch: string | null = null;
	private attempts = new Map<number, number>();

	constructor(private readonly deps: JobForwarderDeps) {}

	async tick(): Promise<ForwardPass> {
		const pass: ForwardPass = { read: 0, posted: 0, skipped: 0, unsupported: false, stalled: false };
		let r = await this.deps.read(this.cursor).catch(() => null);
		if (!r) return { ...pass, unsupported: true };
		if (this.epoch !== null && r.epoch !== this.epoch) {
			// The runtime restarted: its queue is new, and so are its cursors.
			this.cursor = 0;
			this.attempts.clear();
			r = await this.deps.read(0).catch(() => null);
			if (!r) return { ...pass, unsupported: true };
		}
		this.epoch = r.epoch;
		const mine = this.deps.attached();
		for (const end of r.ends) {
			if (pass.read >= MAX_PER_TICK) break; // the rest is read next tick, from the cursor
			pass.read++;
			const routable = end.instanceId !== null && mine.has(end.instanceId) && end.jobId.length > 0 && end.jobId.length <= JOB_ID_MAX && end.sessionId.length > 0;
			if (routable) {
				try {
					await this.deps.post(end.instanceId as string, { sessionId: end.sessionId, jobId: end.jobId, outcome: end.outcome, exitCode: end.exitCode, summary: end.summary });
					pass.posted++;
				} catch {
					const n = (this.attempts.get(end.cursor) ?? 0) + 1;
					this.attempts.set(end.cursor, n);
					if (n < MAX_ATTEMPTS) return { ...pass, stalled: true };
					// Given up on: the run's own check-in reads this job from the runtime, so nothing is lost by moving on.
					pass.skipped++;
				}
			} else {
				pass.skipped++;
			}
			this.attempts.delete(end.cursor);
			this.cursor = end.cursor;
		}
		return pass;
	}
}
