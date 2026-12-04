import { describe, expect, it } from "vitest";
import { type JobEndsRead, type JobEndWire, JobForwarder, MAX_ATTEMPTS, MAX_PER_TICK } from "./job-forwarder.js";

const end = (cursor: number, over: Partial<JobEndWire> = {}): JobEndWire => ({ cursor, sessionId: "s1", instanceId: "i1", jobId: `claude:RUN:t${cursor}`, outcome: "succeeded", status: "completed", summary: "ok", exitCode: 0, endedAt: 1, ...over });

/** A runtime queue and a platform, both fake: what is posted, what a post does, and what the queue holds. */
function rig(initial: JobEndWire[] = [], over: { attached?: string[]; epoch?: string } = {}) {
	const queue = { epoch: over.epoch ?? "e1", ends: [...initial] };
	const posts: Array<{ instanceId: string; jobId: string; outcome: string }> = [];
	const reads: number[] = [];
	let failNext = 0;
	let unsupported = false;
	const f = new JobForwarder({
		read: async (since): Promise<JobEndsRead | null> => {
			reads.push(since);
			if (unsupported) return null;
			const cursor = queue.ends.at(-1)?.cursor ?? 0;
			return { epoch: queue.epoch, cursor, oldest: queue.ends[0]?.cursor ?? cursor + 1, ends: queue.ends.filter((e) => e.cursor > since) };
		},
		post: async (instanceId, body) => {
			if (failNext > 0) {
				failNext--;
				throw new Error("platform unreachable");
			}
			posts.push({ instanceId, jobId: body.jobId, outcome: body.outcome });
			return { recorded: true };
		},
		attached: () => new Set(over.attached ?? ["i1"]),
	});
	return { f, queue, posts, reads, failNext: (n: number) => (failNext = n), unsupported: () => (unsupported = true) };
}

describe("forwarding job ends to the platform (#1736)", () => {
	it("posts each end once, in order, with the identity and outcome the runtime reported; a second pass posts nothing", async () => {
		const r = rig([end(1), end(2, { outcome: "failed", exitCode: 3 })]);
		expect(await r.f.tick()).toMatchObject({ read: 2, posted: 2, stalled: false });
		expect(r.posts.map((p) => `${p.instanceId}|${p.jobId}|${p.outcome}`)).toEqual(["i1|claude:RUN:t1|succeeded", "i1|claude:RUN:t2|failed"]);
		expect(await r.f.tick()).toMatchObject({ read: 0, posted: 0 });
		expect(r.reads).toEqual([0, 2]);
	});

	it("a failed post stops the pass, keeps the cursor, and the SAME end is retried next tick before anything behind it", async () => {
		const r = rig([end(1), end(2)]);
		r.failNext(1);
		expect(await r.f.tick()).toMatchObject({ posted: 0, stalled: true });
		expect(r.posts).toEqual([]);
		expect(await r.f.tick()).toMatchObject({ posted: 2, stalled: false });
		expect(r.posts.map((p) => p.jobId)).toEqual(["claude:RUN:t1", "claude:RUN:t2"]);
	});

	it("an end that never gets through is given up on after MAX_ATTEMPTS, so it cannot hold up the ends behind it forever", async () => {
		const r = rig([end(1), end(2)]);
		r.failNext(MAX_ATTEMPTS);
		for (let i = 0; i < MAX_ATTEMPTS - 1; i++) expect(await r.f.tick()).toMatchObject({ stalled: true });
		const last = await r.f.tick();
		expect(last).toMatchObject({ skipped: 1, posted: 1, stalled: false });
		expect(r.posts.map((p) => p.jobId)).toEqual(["claude:RUN:t2"]);
	});

	it("a runtime that restarted (new epoch) is read again from the start — its queue and cursors are new", async () => {
		const r = rig([end(1), end(2)]);
		await r.f.tick();
		r.queue.epoch = "e2";
		r.queue.ends = [end(1, { jobId: "claude:RUN2:t1" })];
		const pass = await r.f.tick();
		expect(pass).toMatchObject({ posted: 1 });
		expect(r.posts.at(-1)?.jobId).toBe("claude:RUN2:t1");
	});

	it("an end it cannot route — no instance, an instance this process does not serve, or an unusable id — is skipped, never posted, and never blocks the rest", async () => {
		const r = rig([end(1, { instanceId: null }), end(2, { instanceId: "someone-elses" }), end(3, { jobId: "j".repeat(200) }), end(4)]);
		expect(await r.f.tick()).toMatchObject({ read: 4, skipped: 3, posted: 1 });
		expect(r.posts.map((p) => p.jobId)).toEqual(["claude:RUN:t4"]);
	});

	it("a runtime with no job queue (an older runner) is reported as unsupported, posts nothing, and is not an error", async () => {
		const r = rig([end(1)]);
		r.unsupported();
		expect(await r.f.tick()).toMatchObject({ unsupported: true, posted: 0 });
		expect(r.posts).toEqual([]);
	});

	it("a backlog is drained over several ticks, MAX_PER_TICK at a time, in order", async () => {
		const r = rig(Array.from({ length: MAX_PER_TICK + 5 }, (_, i) => end(i + 1)));
		expect(await r.f.tick()).toMatchObject({ posted: MAX_PER_TICK });
		expect(await r.f.tick()).toMatchObject({ posted: 5 });
		expect(r.posts).toHaveLength(MAX_PER_TICK + 5);
		expect(r.posts.at(-1)?.jobId).toBe(`claude:RUN:t${MAX_PER_TICK + 5}`);
	});
});
