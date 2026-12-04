import { describe, expect, it } from "vitest";
import { handleJobRoute } from "./job-routes.js";
import type { CodingRuntime } from "./runtime.js";

/** A runtime with two sessions: one whose engine reports jobs, one (Codex) that does not. Each belongs to an instance. */
const owners: Record<string, string> = { claude1: "i1", codex1: "i2" };
const fake: Pick<CodingRuntime, "jobs" | "jobEnds"> = {
	jobs: (sessionId, instanceId) => {
		if (!(sessionId in owners) || (instanceId && owners[sessionId] !== instanceId)) return null;
		return sessionId === "claude1"
			? { supported: true, engine: "claude:claude1", alive: true, jobs: [{ id: "claude:R:t1", taskId: "t1", runId: "R", description: "d", startedAt: 1, state: "running", outcome: null, status: null, summary: null, exitCode: null, endedAt: null }] }
			: { supported: false, engine: "codex:codex1", alive: true, jobs: [] };
	},
	jobEnds: (since, instanceId) => ({
		epoch: "e1",
		cursor: 2,
		oldest: 1,
		ends: [
			{ cursor: 1, sessionId: "claude1", instanceId: "i1", jobId: "claude:R:t1", outcome: "succeeded" as const, status: "completed", summary: null, exitCode: 0, endedAt: 1 },
			{ cursor: 2, sessionId: "codex1", instanceId: "i2", jobId: "claude:R:t2", outcome: "failed" as const, status: "failed", summary: null, exitCode: 3, endedAt: 2 },
		].filter((e) => e.cursor > since && (!instanceId || e.instanceId === instanceId)),
	}),
};
const route = (method: string, path: string, query = "", body: Record<string, unknown> = {}, caller?: string) => handleJobRoute(method, path, new URLSearchParams(query), fake, caller, async () => body);

describe("the runner's background-job routes (#1736)", () => {
	it("a session's jobs, asked by POST (the platform's relay) or GET (the local CLI)", async () => {
		const post = await route("POST", "/coding/jobs", "", { sessionId: "claude1" });
		expect(post).toMatchObject({ status: 200, body: { supported: true, jobs: [expect.objectContaining({ id: "claude:R:t1", state: "running" })] } });
		expect(await route("GET", "/coding/jobs", "sessionId=claude1")).toMatchObject({ status: 200, body: { supported: true } });
	});

	it("an engine that reports no jobs says `supported: false` — never an empty list standing in for 'no jobs'", async () => {
		expect(await route("POST", "/coding/jobs", "", { sessionId: "codex1" })).toEqual({ status: 200, body: { supported: false, engine: "codex:codex1", alive: true, jobs: [] } });
	});

	it("an unknown session, another agent's session, or no session id is a 404 — nothing about other agents' sessions is revealed", async () => {
		expect((await route("POST", "/coding/jobs", "", { sessionId: "nope" }))?.status).toBe(404);
		expect((await route("POST", "/coding/jobs", "", { sessionId: "codex1" }, "i1"))?.status).toBe(404);
		expect((await route("POST", "/coding/jobs", "", {}))?.status).toBe(404);
	});

	it("the ends queue is read from a cursor, and a caller sees only its own agent's ends", async () => {
		expect(await route("GET", "/coding/jobs/ends", "since=0")).toMatchObject({ status: 200, body: { epoch: "e1", cursor: 2, ends: [expect.objectContaining({ cursor: 1 }), expect.objectContaining({ cursor: 2 })] } });
		expect(((await route("GET", "/coding/jobs/ends", "since=1"))?.body as { ends: unknown[] }).ends).toHaveLength(1);
		expect(((await route("GET", "/coding/jobs/ends", "since=0", {}, "i1"))?.body as { ends: Array<{ instanceId: string }> }).ends.map((e) => e.instanceId)).toEqual(["i1"]);
		// A cursor that is not a positive number reads from the start.
		expect(((await route("GET", "/coding/jobs/ends", "since=abc"))?.body as { ends: unknown[] }).ends).toHaveLength(2);
	});

	it("any other path or method is not this module's", async () => {
		expect(await route("GET", "/coding/sessions")).toBeNull();
		expect(await route("DELETE", "/coding/jobs")).toBeNull();
		expect(await route("POST", "/coding/jobs/ends")).toBeNull();
	});
});
