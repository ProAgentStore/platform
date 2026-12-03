import type { Hono } from "hono";
import { requireUser } from "../lib/auth.js";
import { JOB_ID_MAX, recordJobOutcome } from "../lib/background-job-store.js";
import { requireOwnedInstance, requireRuntime } from "./instances-runtime.js";
import type { Env } from "../types.js";

/**
 * A runner reports that a background job in one of its coding sessions has ended (#1736). The same authentication as the runtime heartbeat — the
 * owner's session or device credential, on an instance they own with a runtime — and nothing else: no run id is accepted, because the run is the
 * one RUNNING on the named session (`recordJobOutcome`). The result is recorded first and the parked run signalled second; a duplicate, a stale
 * report or one for an unrelated job records nothing and wakes nothing. The answer says what was done, never anything about other runs.
 */
export function registerJobEventRoutes(router: Hono<{ Bindings: Env }>): void {
	router.post("/:instanceId/runtime/job-event", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		await requireRuntime(c.env, instanceId, session.uid);
		const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown; jobId?: unknown; outcome?: unknown; exitCode?: unknown; summary?: unknown } | null;
		if (!body || typeof body.sessionId !== "string" || !body.sessionId || typeof body.jobId !== "string" || typeof body.outcome !== "string") {
			return c.json({ error: `sessionId, jobId (at most ${JOB_ID_MAX} characters) and outcome (succeeded, failed, cancelled or unknown) are required` }, 400);
		}
		const result = await recordJobOutcome(c.env, { userId: session.uid, instanceId, sessionId: body.sessionId, jobId: body.jobId, outcome: body.outcome, exitCode: body.exitCode, summary: body.summary });
		// An unrecordable report is the sender's to fix; a duplicate or stale one is an answer, not an error.
		return c.json(result, !result.recorded && /missing|not one of/.test(result.reason) ? 400 : 200);
	});
}
