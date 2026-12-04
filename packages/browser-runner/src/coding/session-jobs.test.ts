/**
 * #1736 — the background jobs a coding engine reports, as the runner sees them. The event shapes below are the ones Claude Code 2.1.322 really emitted
 * in the runner's own mode (persistent stream-json), captured from a job that exited 3 and one that exited 0; nothing here reads a task file, compares
 * terminal snapshots or walks the process table.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeEngineAdapter, claudeJobId, codexEngineAdapter, jobOutcomeFromStatus, genericRawEngineAdapter } from "./engine-adapter.js";
import { fakeEngine } from "./fake-engine.fixture.js";
import { HeadlessSession } from "./headless.js";
import { JobOutbox, SessionJobTracker, type JobEnd } from "./session-jobs.js";

const RUN = "0mx8cswo7-dd4b96f2";
const line = (o: Record<string, unknown>) => JSON.stringify(o);
const STARTED = { type: "system", subtype: "task_started", task_id: "bw2m54zkn", run_id: RUN, tool_use_id: "toolu_01", description: "Start job script in background", is_backgrounded: true, task_type: "local_bash", uuid: "u", session_id: "s" };
const FAILED = { type: "system", subtype: "task_notification", task_id: "bw2m54zkn", run_id: RUN, tool_use_id: "toolu_01", status: "failed", output_file: "x.output", summary: 'Background command "Start job script in background" failed with exit code 3', uuid: "u", session_id: "s" };
const COMPLETED = { ...FAILED, task_id: "b68ininbt", status: "completed", summary: 'Background command "Start job script in background" completed (exit code 0)' };

describe("what Claude Code's stream-json says about a background job (#1736)", () => {
	const parse = (o: Record<string, unknown>) => claudeEngineAdapter.parseLine(line(o));

	it("a started background task is a job with its launch identity, engine run id included", () => {
		expect(parse(STARTED)).toEqual([{ kind: "job_started", jobId: `claude:${RUN}:bw2m54zkn`, taskId: "bw2m54zkn", runId: RUN, description: "Start job script in background" }]);
		expect(claudeJobId(RUN, "bw2m54zkn")).toBe(`claude:${RUN}:bw2m54zkn`);
	});

	it("a nonzero exit is `failed` and a clean one `completed`: success, failure and the exit code come from the engine's own words", () => {
		expect(parse(FAILED)).toEqual([expect.objectContaining({ kind: "job_ended", status: "failed", outcome: "failed", exitCode: 3 })]);
		expect(parse(COMPLETED)).toEqual([expect.objectContaining({ kind: "job_ended", status: "completed", outcome: "succeeded", exitCode: 0, jobId: `claude:${RUN}:b68ininbt` })]);
	});

	it("a status this runner has not seen the engine use is `unknown` — never success, never failure", () => {
		for (const status of ["killed", "stopped", "cancelled", "timed_out", "weird"]) expect(jobOutcomeFromStatus(status)).toBe("unknown");
		expect(parse({ ...FAILED, status: "killed" })).toEqual([expect.objectContaining({ outcome: "unknown", status: "killed" })]);
	});

	it("the engine's list of running tasks is carried, and an event with no engine run id or task id is not a job at all", () => {
		expect(parse({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bw2m54zkn", run_id: RUN }, { task_id: "no-run" }], uuid: "u", session_id: "s" })).toEqual([
			{ kind: "job_set", running: [{ jobId: `claude:${RUN}:bw2m54zkn` }] },
		]);
		expect(parse({ ...STARTED, run_id: undefined })).toEqual([]);
		expect(parse({ ...FAILED, task_id: undefined })).toEqual([]);
		expect(parse({ ...STARTED, is_backgrounded: false })).toEqual([]);
	});

	it("`task_updated` is not an end by itself (the notification is), and the init line still names the session", () => {
		expect(parse({ type: "system", subtype: "task_updated", task_id: "bw2m54zkn", run_id: RUN, patch: { status: "failed" } })).toEqual([]);
		expect(parse({ type: "system", subtype: "init", session_id: "abc" })).toEqual([{ kind: "session", sessionId: "abc" }]);
	});

	it("Codex and the raw engines emit no job events: their jobs are not tracked, and nothing is inferred", () => {
		expect(codexEngineAdapter.parseLine(line({ type: "item.completed", item: { id: "i", type: "command_execution", command: "nohup bash job.sh &", status: "completed", exit_code: 0, aggregated_output: "" } }))).toEqual([
			expect.objectContaining({ kind: "tool_result" }),
		]);
		expect(genericRawEngineAdapter.parseLine(line(STARTED))).toEqual([]);
	});
});

describe("the tracker (#1736)", () => {
	const ended = (jobId: string, over: Partial<Parameters<SessionJobTracker["ended"]>[0]> = {}) => ({ jobId, taskId: jobId.split(":")[2], runId: jobId.split(":")[1], status: "completed", outcome: "succeeded" as const, summary: "ok (exit code 0)", exitCode: 0, ...over });
	const start = (t: SessionJobTracker, jobId: string) => t.started({ jobId, taskId: jobId.split(":")[2], runId: jobId.split(":")[1], description: "d" });
	const A = "claude:RUN1:taskA";
	const B = "claude:RUN1:taskB";

	it("lists a running job, then its end — and queues the end exactly once", () => {
		const queued: string[] = [];
		const t = new SessionJobTracker((e) => void queued.push(`${e.jobId}:${e.outcome}`));
		start(t, A);
		expect(t.list()).toEqual([expect.objectContaining({ id: A, state: "running", outcome: null })]);
		t.ended(ended(A));
		expect(t.list()[0]).toMatchObject({ state: "ended", outcome: "succeeded", status: "completed", exitCode: 0 });
		expect(queued).toEqual([`${A}:succeeded`]);
	});

	it("the FIRST end wins: a duplicate or a contradicting later notice changes nothing and is not queued again", () => {
		const queued: string[] = [];
		const t = new SessionJobTracker((e) => void queued.push(e.outcome));
		start(t, A);
		t.ended(ended(A));
		t.ended(ended(A));
		t.ended(ended(A, { status: "failed", outcome: "failed", exitCode: 1 }));
		expect(queued).toEqual(["succeeded"]);
		expect(t.list()[0]).toMatchObject({ outcome: "succeeded", exitCode: 0 });
	});

	it("a delayed notice from a PRIOR engine run is a different job: it never closes the current one that shares a task id", () => {
		const queued: string[] = [];
		const t = new SessionJobTracker((e) => void queued.push(e.jobId));
		start(t, "claude:RUN2:taskA");
		t.ended(ended("claude:RUN1:taskA", { status: "failed", outcome: "failed" }));
		expect(t.list().find((j) => j.id === "claude:RUN2:taskA")).toMatchObject({ state: "running", outcome: null });
		expect(queued).toEqual(["claude:RUN1:taskA"]);
	});

	it("a job that ended without a notice (the engine's own running list no longer has it) is closed as UNKNOWN, not done", () => {
		const t = new SessionJobTracker();
		start(t, A);
		start(t, B);
		t.reconcile([{ jobId: B }]);
		expect(t.list().find((j) => j.id === A)).toMatchObject({ state: "ended", outcome: "unknown", status: "engine_set" });
		expect(t.list().find((j) => j.id === B)).toMatchObject({ state: "running" });
	});

	it("an engine that ended or restarted closes everything it was running as UNKNOWN; jobs already ended keep their result", () => {
		const queued: string[] = [];
		const t = new SessionJobTracker((e) => void queued.push(`${e.jobId}:${e.outcome}:${e.status}`));
		start(t, A);
		start(t, B);
		t.ended(ended(A));
		t.engineGone();
		expect(queued).toEqual([`${A}:succeeded:completed`, `${B}:unknown:engine_gone`]);
		expect(t.list().find((j) => j.id === A)).toMatchObject({ outcome: "succeeded" });
	});

	it("an end for a job whose start was never seen (the runner restarted mid-job) is still recorded, under the engine's own identity", () => {
		const queued: string[] = [];
		const t = new SessionJobTracker((e) => void queued.push(e.jobId));
		t.ended(ended(A, { status: "failed", outcome: "failed", exitCode: 3 }));
		expect(queued).toEqual([A]);
		expect(t.list()[0]).toMatchObject({ id: A, outcome: "failed", exitCode: 3 });
	});

	it("ended jobs age out, so a reader holds a bounded list", () => {
		let now = 1_000_000;
		const t = new SessionJobTracker(() => undefined, () => now);
		start(t, A);
		t.ended(ended(A));
		now += 61 * 60_000;
		expect(t.list()).toEqual([]);
	});
});

describe("the outbox (#1736)", () => {
	const end = (jobId: string, sessionId = "s1"): Omit<JobEnd, "cursor"> => ({ sessionId, instanceId: "i1", jobId, outcome: "succeeded", status: "completed", summary: null, exitCode: 0, endedAt: 1 });

	it("hands out each end once per cursor, in order, with the cursor to read from next", () => {
		const o = new JobOutbox();
		o.push(end("a"));
		o.push(end("b"));
		const first = o.read(0);
		expect(first.ends.map((e) => e.jobId)).toEqual(["a", "b"]);
		expect(first.cursor).toBe(2);
		o.push(end("c"));
		expect(o.read(first.cursor).ends.map((e) => e.jobId)).toEqual(["c"]);
		expect(o.read(3).ends).toEqual([]);
	});

	it("is bounded, and tells a reader that fell behind (`oldest` is past what it last read)", () => {
		const o = new JobOutbox(3);
		for (const id of ["a", "b", "c", "d", "e"]) o.push(end(id));
		const r = o.read(0);
		expect(r.ends.map((e) => e.jobId)).toEqual(["c", "d", "e"]);
		expect(r.oldest).toBe(3);
	});

	it("names its epoch, which differs per runtime, so a reader holding an old cursor knows to start over", () => {
		expect(new JobOutbox().epoch).not.toBe(new JobOutbox().epoch);
	});
});

/** A stand-in for `claude -p --input-format stream-json`: each user turn is one instruction about background tasks. */
const FAKE_CLAUDE_JOBS = `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const RUN = "RUN-LIVE";
const started = (id) => out({ type: "system", subtype: "task_started", task_id: id, run_id: RUN, tool_use_id: "t-" + id, description: "job " + id, is_backgrounded: true, task_type: "local_bash" });
const ended = (id, status, code, run) => out({ type: "system", subtype: "task_notification", task_id: id, run_id: run || RUN, tool_use_id: "t-" + id, status, output_file: "x", summary: "Background command failed with exit code " + code });
out({ type: "system", subtype: "init", session_id: "sess-jobs" });
rl.on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type !== "user") return;
  const text = (m.message?.content || []).map((b) => b.text).join(" ");
  if (text.includes("start-two")) { started("A"); started("B"); }
  if (text.includes("end-a-failed")) ended("A", "failed", 3);
  if (text.includes("end-a-again-ok")) ended("A", "completed", 0);
  if (text.includes("end-prior-run")) ended("B", "completed", 0, "RUN-OLD");
  out({ type: "result", subtype: "success", is_error: false, result: "ok", uuid: "turn-" + text.replace(/\\W/g, "") });
});
`;

describe("a real session, driven by an engine that reports jobs (#1736)", () => {
	let dir: string;
	let bin: string;
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const until = async (cond: () => boolean, ms = 15_000, what = "") => {
		const t0 = Date.now();
		while (!cond() && Date.now() - t0 < ms) await wait(25);
		if (!cond()) throw new Error("timed out " + what);
	};
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "pags-jobs-"));
		mkdirSync(join(dir, "w"), { recursive: true });
		bin = fakeEngine(join(dir, "fake-claude.js"), FAKE_CLAUDE_JOBS);
	});
	afterAll(async () => {
		await wait(300);
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("tracks what the engine reports, queues each end once, keeps a prior run's notice apart, and closes what an ended engine left running as unknown", async () => {
		const ends: string[] = [];
		const s = new HeadlessSession({ id: "jobs1", workDir: join(dir, "w"), clientType: "claude", bin, onJobEnd: (e) => void ends.push(`${e.jobId}:${e.outcome}:${e.exitCode}`) });
		s.start();
		expect(s.jobsSupported).toBe(true);
		await until(() => s.runState() === "idle", 15_000, "initial idle");
		s.input("start-two");
		await until(() => s.jobs.list().length === 2 && s.runState() === "idle", 15_000, "two jobs, idle");
		expect(s.jobs.list().map((j) => `${j.id}:${j.state}`)).toEqual(["claude:RUN-LIVE:A:running", "claude:RUN-LIVE:B:running"]);
		s.input("end-a-failed");
		await until(() => ends.length === 1 && s.runState() === "idle", 15_000, "A ended, idle");
		// The same job reported again, contradicting: nothing changes, nothing is queued again.
		s.input("end-a-again-ok");
		await until(() => s.runState() === "idle", 15_000, "idle after duplicate");
		await wait(150);
		expect(ends).toEqual(["claude:RUN-LIVE:A:failed:3"]);
		// A notice for task B from a PRIOR engine run is another job; the current B is untouched.
		s.input("end-prior-run");
		await until(() => ends.length === 2 && s.runState() === "idle", 15_000, "prior-run notice, idle");
		expect(ends[1]).toBe("claude:RUN-OLD:B:succeeded:0");
		expect(s.jobs.list().find((j) => j.id === "claude:RUN-LIVE:B")).toMatchObject({ state: "running" });
		// The engine goes away with B still running: B is closed as unknown, never as done.
		s.stop();
		await until(() => ends.length === 3, 15_000, "engine gone closes B");
		expect(ends[2]).toBe("claude:RUN-LIVE:B:unknown:null");
	});

	it("an engine that does not report jobs says so: not supported, and an empty list is not offered as 'no jobs'", () => {
		const codex = new HeadlessSession({ id: "cx", workDir: join(dir, "w"), clientType: "codex", command: "codex exec", bin });
		const grok = new HeadlessSession({ id: "gk", workDir: join(dir, "w"), clientType: "grok", command: "grok", bin });
		expect(codex.jobsSupported).toBe(false);
		expect(grok.jobsSupported).toBe(false);
	});
});
