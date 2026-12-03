/**
 * #1736 — the record of a background job and the report that fills it: recorded first, signalled second, first terminal write wins, scoped to the
 * run RUNNING on the reporting session. The route a runner reports through is held to the same rules. Synthetic fixtures only.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../lib/auth.js")>("../lib/auth.js");
	return { ...actual, requireUser: async () => ({ uid: "u1" }) };
});
vi.mock("../routes/instances-runtime.js", async () => {
	const actual = await vi.importActual<typeof import("../routes/instances-runtime.js")>("../routes/instances-runtime.js");
	return { ...actual, requireOwnedInstance: async () => undefined, requireRuntime: async () => undefined };
});

import { registerJobEventRoutes } from "../routes/instances-job-events.js";
import { backgroundJobEventType, signalBackgroundJobDone } from "./background-job-park.js";
import { JOB_SUMMARY_MAX, markJobDelivered, readJobTerminal, recordJobOutcome, registerJob } from "./background-job-store.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import type { Env } from "../types.js";

let d1: RealSchemaD1;
let env: Env;
const sent: string[] = [];
const signalOk = async (_e: unknown, runId: string, jobId: string) => {
	sent.push(`${runId}/${jobId}`);
	return "woken" as const;
};
const rep = (over: Record<string, unknown> = {}, signal: typeof signalBackgroundJobDone = signalOk as typeof signalBackgroundJobDone) =>
	recordJobOutcome(env, { userId: "u1", instanceId: "i1", sessionId: "s1", jobId: "job-1", outcome: "succeeded", exitCode: 0, summary: "ok", ...over } as Parameters<typeof recordJobOutcome>[1], 1_000, signal);

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at, session_id) VALUES ('run-1', 'u1', 'i1', 'x', 'running', 10, 1, 's1')`);
	env = { DB: d1.DB } as unknown as Env;
	sent.length = 0;
});
afterEach(() => d1.close());

describe("recording a job's result (#1736)", () => {
	it("records the terminal result, then signals the run once; the record carries the outcome, exit code and bounded summary", async () => {
		expect(await rep({ summary: "x".repeat(JOB_SUMMARY_MAX * 3), exitCode: 2, outcome: "failed" })).toEqual({ recorded: true, signal: "woken" });
		const t = await readJobTerminal(env, "run-1", "job-1");
		expect(t).toMatchObject({ outcome: "failed", exitCode: 2, source: "event", deliveredAt: null });
		expect((t?.summary ?? "").length).toBeLessThan(JOB_SUMMARY_MAX + 100); // cut, with the marker clipMarked adds, far below the 1,500 sent
		expect(sent).toEqual(["run-1/job-1"]);
	});

	it("the FIRST terminal write wins: a duplicate or a contradicting report records nothing and signals nobody", async () => {
		await rep();
		expect(await rep({ outcome: "failed", exitCode: 1 })).toEqual({ recorded: false, reason: "this job's result was already recorded" });
		expect(await rep()).toEqual({ recorded: false, reason: "this job's result was already recorded" });
		expect(await readJobTerminal(env, "run-1", "job-1")).toMatchObject({ outcome: "succeeded", exitCode: 0 });
		expect(sent).toHaveLength(1);
	});

	it("a result that arrives BEFORE the park is kept for it, and parking registers without overwriting it", async () => {
		await rep();
		await registerJob(env, { runId: "run-1", instanceId: "i1", userId: "u1", sessionId: "s1", jobId: "job-1", now: 2_000 });
		expect(await readJobTerminal(env, "run-1", "job-1")).toMatchObject({ outcome: "succeeded" });
	});

	it("a registered job is not a result until something is recorded; an unregistered one reads as nothing", async () => {
		expect(await readJobTerminal(env, "run-1", "job-1")).toBeNull();
		await registerJob(env, { runId: "run-1", instanceId: "i1", userId: "u1", sessionId: "s1", jobId: "job-1", now: 1 });
		expect(await readJobTerminal(env, "run-1", "job-1")).toBeNull();
		expect(await rep()).toMatchObject({ recorded: true });
		expect(await readJobTerminal(env, "run-1", "job-1")).toMatchObject({ outcome: "succeeded" });
	});

	it("the result is delivered once: exactly one claim succeeds, however many ask", async () => {
		await rep();
		const claims = await Promise.all([markJobDelivered(env, "run-1", "job-1", 5), markJobDelivered(env, "run-1", "job-1", 6), markJobDelivered(env, "run-1", "job-1", 7)]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(await markJobDelivered(env, "run-1", "job-1", 8)).toBe(false);
		expect(await markJobDelivered(env, "run-1", "never-recorded", 9)).toBe(false);
	});

	it("is scoped to the run RUNNING on that session, instance and user — anything else records nothing", async () => {
		expect(await rep({ sessionId: "other-session" })).toEqual({ recorded: false, reason: "no run is running on this session" });
		expect((await rep({ instanceId: "i2" })).recorded).toBe(false);
		expect((await rep({ userId: "u2" })).recorded).toBe(false);
		d1.exec("UPDATE agent_loop_runs SET status = 'completed'");
		expect((await rep()).recorded).toBe(false);
		expect(sent).toEqual([]);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM background_jobs").get()).toEqual({ n: 0 });
	});

	it("refuses a report it cannot read: no job id, a job id that is a payload, or an outcome that is not one of the four", async () => {
		expect((await rep({ jobId: "" })).recorded).toBe(false);
		expect((await rep({ jobId: "j".repeat(200) })).recorded).toBe(false);
		expect(await rep({ outcome: "done" })).toMatchObject({ recorded: false, reason: expect.stringMatching(/not one of/) });
		expect(sent).toEqual([]);
	});

	it("an exit code that is not an integer is dropped, never stored as a number it is not", async () => {
		await rep({ exitCode: "0" });
		expect(await readJobTerminal(env, "run-1", "job-1")).toMatchObject({ exitCode: null });
	});

	it("never throws: a signal that fails does not undo the record, which the run reads at its next check-in", async () => {
		const result = await rep({}, (async () => {
			throw new Error("boom");
		}) as unknown as typeof signalBackgroundJobDone);
		expect(result).toMatchObject({ recorded: false, reason: expect.stringMatching(/boom/) });
		expect(await readJobTerminal(env, "run-1", "job-1")).toMatchObject({ outcome: "succeeded" });
	});
});

describe("the sender signals only a run parked on that job (#1736)", () => {
	const events: Array<{ type: string }> = [];
	const senv = () => ({ DB: d1.DB, CODING_SESSION: { get: async () => ({ sendEvent: async (e: { type: string }) => void events.push(e) }) } }) as unknown as Parameters<typeof signalBackgroundJobDone>[0];
	beforeEach(() => {
		events.length = 0;
		d1.exec("UPDATE agent_loop_runs SET workflow_instance_id = 'wf-1' WHERE run_id = 'run-1'");
	});

	it("a run that has not parked yet is told nothing — it reads the record when it parks", async () => {
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("not_parked");
		expect(events).toEqual([]);
	});

	it("a parked run is sent the event for ITS job and no other; a run parked on something else is not", async () => {
		d1.exec("UPDATE agent_loop_runs SET waiting_reason = 'background_job' WHERE run_id = 'run-1'");
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("woken");
		expect(events.map((e) => e.type)).toEqual([backgroundJobEventType("job-1")]);
		d1.exec("UPDATE agent_loop_runs SET waiting_reason = 'decision' WHERE run_id = 'run-1'");
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("not_parked");
		expect(events).toHaveLength(1);
	});
});

describe("POST /runtime/job-event (#1736)", () => {
	const app = () => {
		const a = new Hono<{ Bindings: Env }>();
		registerJobEventRoutes(a);
		return a;
	};
	const post = (body: unknown) => app().request("/i1/runtime/job-event", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }, env);

	it("records a report for the run on that session; a duplicate is an answer, not an error", async () => {
		const res = await post({ sessionId: "s1", jobId: "job-1", outcome: "succeeded", exitCode: 0, summary: "ok" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ recorded: true });
		const again = await post({ sessionId: "s1", jobId: "job-1", outcome: "succeeded" });
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ recorded: false, reason: "this job's result was already recorded" });
	});

	it("a report for a session with no running run is a 200 that records nothing", async () => {
		const res = await post({ sessionId: "nope", jobId: "job-1", outcome: "succeeded" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ recorded: false, reason: "no run is running on this session" });
	});

	it("a body it cannot use is a 400 that says what is needed, and never reaches the record", async () => {
		for (const body of ["{not json", {}, { sessionId: "s1" }, { sessionId: "s1", jobId: "job-1" }, { sessionId: "s1", jobId: "job-1", outcome: "done" }, { sessionId: "s1", jobId: "j".repeat(200), outcome: "succeeded" }]) {
			expect((await post(body)).status, JSON.stringify(body)).toBe(400);
		}
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM background_jobs").get()).toEqual({ n: 0 });
	});
});
