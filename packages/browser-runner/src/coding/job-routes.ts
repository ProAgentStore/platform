/**
 * The runner's background-job endpoints (#1736), token-gated like the rest of `server.ts`.
 *
 *   POST /coding/jobs        one session's jobs, as the platform's relay asks for them at a check-in ({ sessionId })
 *   GET  /coding/jobs        the same, for the local CLI (?sessionId=)
 *   GET  /coding/jobs/ends   the queue of ends the CLI carries to the platform (?since=<cursor>)
 *
 * `supported: false` in a session's answer means the engine in the mode the runner drives it reports no jobs, so the platform keeps its bounded
 * check-in for it; it is never an empty list standing in for "none". An older runner has neither route: a 404, which the platform reads the same way.
 * A function of (method, path, runtime), so it is testable without a socket; null for any other path.
 */
import type { CodingRuntime } from "./runtime.js";

export async function handleJobRoute(
	method: string,
	path: string,
	query: URLSearchParams,
	coding: Pick<CodingRuntime, "jobs" | "jobEnds">,
	caller: string | undefined,
	readBody: () => Promise<Record<string, unknown>>,
): Promise<{ status: number; body: unknown } | null> {
	if (path === "/coding/jobs" && (method === "POST" || method === "GET")) {
		const sessionId = method === "POST" ? String((await readBody()).sessionId ?? "") : (query.get("sessionId") ?? "");
		const view = sessionId ? coding.jobs(sessionId, caller) : null;
		return view ? { status: 200, body: view } : { status: 404, body: { error: "no such session on this machine" } };
	}
	if (path === "/coding/jobs/ends" && method === "GET") {
		const since = Number.parseInt(query.get("since") ?? "0", 10);
		return { status: 200, body: coding.jobEnds(Number.isFinite(since) && since > 0 ? since : 0, caller) };
	}
	return null;
}
