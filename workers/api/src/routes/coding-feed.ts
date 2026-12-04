import type { Hono } from "hono";
import { getLoopRun, type LoopRunView } from "../lib/agent-loop-store.js";
import { HttpError } from "../lib/auth.js";
import { resolveRunState } from "../lib/coding-run-state.js";
import { listSessions } from "../lib/coding-store.js";
import type { CodingSessionRecord } from "../lib/coding-types.js";
import { decisionViews } from "../lib/coding-decision-view.js";
import { budgetFeedEvent, loadTerminalSnapshots, loadTimelineEntry, loadTimelineFeed } from "../lib/coding-timeline.js";
import { lastTerminalTargetOf, loadTerminalHistory } from "../lib/terminal-record.js";
import { readInstanceConfig } from "./instances-apply.js";
import { callRunner, READ_TIMEOUT_MS } from "../lib/runner-client.js";
import type { Env } from "../types.js";
import { getSessionRunnerConn, requireOwned } from "./coding-shared.js";

/**
 * `GET /v1/instances/:instanceId/coding/timeline` — the cursored read of what a coding run is
 * doing, answerable WHILE the run is in flight (#581) and after it has ended (#527).
 *
 * ── Why this is an instance-level route and not a query on the session one
 *
 * The session-scoped `…/coding/sessions/:sessionId/timeline` next door needs a session id, and
 * the caller who most needs this does not have one: #581's measured case is an MCP client
 * watching a run it started with `coding_loop_start`, which returns a RUN id. Making the caller
 * fetch the session list first is a round trip whose answer this route can compute, and it is
 * one more place for the "first active session" rule to be written down differently.
 *
 * Resolution, in order: the loop `run_id`'s recorded coding session, else the `session_id` asked
 * for, else the newest ACTIVE session, else the most recently updated one. `run_id` and
 * `session_id` are mutually exclusive so a caller cannot ask for one run while reading another
 * session. The last fallback is deliberate and is what makes one tool answer both issues — the
 * platform ends sessions by itself constantly (the Pilot closes one on every finished run), so a
 * run that finished a minute ago has no active session and is exactly what #527's audit case wants
 * to read.
 *
 * ── `runState`, and the distinction it exists to draw
 *
 * #581 AC3: an empty page means two opposite things, and an event list alone cannot tell them
 * apart. Empty + `thinking`/`responding` is a long step. Empty + `idle`/`offline` is #580's case —
 * a run whose engine died at step 1 while the run record read `running` for 4.35 hours.
 *
 * An ENDED session reports `ended` rather than the runner's `idle`. #527 measured
 * `coding_session_capture` answering a real, finished, 6-minute run with `runState:"idle"` and an
 * empty pane, which is indistinguishable from a session that never did anything — and no runner
 * is asked about a session it no longer holds, so `idle` there is not even a reading.
 *
 * ── Which end of the log a caller gets (#674)
 *
 * `since` polls forward, `before` walks back, and a caller who names NEITHER gets the newest page.
 * It used to get the oldest, which meant page 1 of a real run was `brain, brain, command` — every
 * instruction precedes every piece of output — and the owner watching a run over MCP concluded the
 * engine's output was never recorded. See `lib/coding-timeline.ts`'s header for the full reasoning
 * and for the two alternatives that were rejected.
 *
 * ── `?terminal=1`: the same session, its panes UNCUT (#699)
 *
 * The feed's per-row tail is right for a feed and is 5% of what is stored. The arm below answers
 * the other read — whole snapshots, one or a few at a time, `before` walking back — off the same
 * resolution, so a finished run's terminal text has a reader. The reasoning is at the call site.
 */
export function registerFeedRoutes(codingRoutes: Hono<{ Bindings: Env }>): void {
	codingRoutes.get("/:instanceId/coding/timeline", async (c) => {
		const { uid, instanceId } = await requireOwned(c);
		// `listSessions` orders by `updated_at DESC`, so the first match of either arm is newest.
		const sessions = await listSessions(c.env, instanceId, uid);
		const wanted = c.req.query("session_id");
		const runId = c.req.query("run_id");
		if (wanted && runId) throw new HttpError(400, "Pass `run_id` or `session_id`, not both.");
		const resolved = runId
			? await resolveRunSession(c.env, { uid, instanceId, runId, sessions })
			: {
					run: null,
					session: wanted
						? sessions.find((s) => s.id === wanted)
						: (sessions.find((s) => s.status === "active") ?? sessions[0]),
				};
		const { run, session } = resolved;
		const num = (q: string) => {
			const n = Number.parseInt(c.req.query(q) ?? "", 10);
			return Number.isFinite(n) ? n : undefined;
		};
		// ── No coding session at all: a repo-less terminal's own record (#878) ──
		//
		// A terminal-operator instance never has a session row — that row needs a repo — so this route
		// answered every such instance with a 404, and once its tmux session ended nothing anywhere
		// said what had run there. `terminal_history` is that record (`lib/terminal-record.ts`), and it
		// answers the SAME two reads with the same cursors, so `coding_timeline` and `coding_terminal`
		// need no second path. Only when nothing was asked for by id: a named session or run that does
		// not exist is still the caller's mistake, and answering it with other data would hide that.
		if (!session && !runId && !wanted) {
			const history = await terminalHistoryPage(c.env, instanceId, uid, {
				terminalOnly: c.req.query("terminal") === "1",
				since: num("since"),
				before: num("before"),
				limit: num("limit"),
			});
			if (history) return c.json(history);
		}
		if (!session) throw new HttpError(404, runId ? "Run session not found" : wanted ? "Session not found" : "No coding session on this instance, and no terminal history recorded for it");
		// ── `?terminal=1` — the SNAPSHOTS, whole, on the same session resolution (#699) ──
		//
		// The feed above cuts a `terminal` row to its 400-character tail, because a page of forty
		// events cannot carry forty 8,000-character panes under `FEED_BYTE_BUDGET`. Measured live on
		// 2026-08-18: an ended session with 8 stored snapshots holds 64,000 characters and the feed
		// reaches 3,200 of them, i.e. 5%. The whole text was never absent — `loadTerminalSnapshots`
		// has served it uncapped to the console's scrollback since #432 — but only from the
		// SESSION-scoped route next door, which needs a session id the caller of this one does not
		// have. So the pane of a finished run was reachable by no MCP tool at all: the feed returns a
		// tail, and `coding_session_capture` correctly answers a finished session with an empty pane
		// because the pane is a runner buffer that no longer exists.
		//
		// It is an ARM of this route rather than a route of its own precisely so the resolution rule
		// above — the session asked for, else the run's recorded session, else the newest active, else
		// the most recently updated — is the same code and not a second statement of it. That fallback
		// is what makes it answer for a run that has already ended, which is the case #527 established
		// and the only case this arm exists for.
		//
		// Bounded by ROW COUNT, not bytes. A snapshot is indivisible here: half a pane cut mid-line is
		// not a smaller answer, it is a different one, and the tail cut is exactly what this arm is
		// undoing. `loadTerminalSnapshots` clamps `limit` to 1..50 and `before` walks back, so the
		// caller pages by whole panes and `hasMore` says whether history remains. `after` is
		// deliberately NOT plumbed: its tail/gap semantics belong to the console's snapshot cache
		// (#550), and a reader walking backwards through history has no cache to extend.
		// `?seq=N` — ONE event whole (#898): the feed flags a cut row with `truncated` and its `seq`,
		// and this is where the rest of it is. An address, not a size flag (#578's rule stands).
		const seq = num("seq");
		if (seq !== undefined) {
			const entry = await loadTimelineEntry(c.env, session.id, seq);
			if (!entry) throw new HttpError(404, `No event with seq ${seq} in this session`);
			return c.json({ runId: run?.runId ?? null, sessionId: session.id, entry, chars: entry.content.length });
		}
		// `?decision_id=` — ONE coordinator decision, joined with its outcome, evidence and linked call (#1743): the Console's expanded detail and a
		// reader who has an id from a page ask here. Same resolution and owner check as every arm of this route; another owner's id is a 404 above.
		const decisionId = c.req.query("decision_id");
		if (decisionId) {
			if (decisionId.length > 200) throw new HttpError(400, "`decision_id` is not one this trace returned.");
			const views = await decisionViews(c.env, { sessionId: session.id, userId: uid, events: [], runActive: session.status === "active", only: decisionId });
			if (!views.length || (views[0].gaps.includes("decision_record_not_found") && !views[0].outcome)) throw new HttpError(404, "No decision with that id in this run");
			return c.json({ runId: run?.runId ?? null, sessionId: session.id, decisions: views });
		}
		if (c.req.query("terminal") === "1") {
			const page = await loadTerminalSnapshots(c.env, { sessionId: session.id, before: num("before"), limit: num("limit") });
			return c.json({
				runId: run?.runId ?? null,
				sessionId: session.id,
				sessionStatus: session.status,
				entries: page.entries,
				hasMore: page.hasMore,
				oldestSeq: page.oldestSeq,
				newestSeq: page.newestSeq,
				// How old the NEWEST stored snapshot is (#1018). Snapshots are taken by the capture poll, so the
				// newest one can trail a live pane by minutes; this is history, not current activity.
				freshness: snapshotFreshness(page.entries, Date.now()),
			});
		}
		// `?decisions_only=1` — just the coordinator decisions of this session, joined with their outcomes (#1743): what the Console's run page pages, so
		// it works on decisions made before their card lines existed. The same cursors, byte budget and owner check as the feed; no terminal or chat rows.
		if (c.req.query("decisions_only") === "1") {
			let only: Awaited<ReturnType<typeof loadTimelineFeed>>;
			try {
				only = await loadTimelineFeed(c.env, { sessionId: session.id, sinceSeq: num("since"), before: num("before"), limit: num("limit"), types: ["decision", "decision_outcome"] });
			} catch (err) {
				throw new HttpError(400, err instanceof Error ? err.message : "Bad cursor");
			}
			const joined = await decisionViews(c.env, { sessionId: session.id, userId: uid, events: only.events, runActive: session.status === "active" });
			return c.json({ runId: run?.runId ?? null, sessionId: session.id, sessionStatus: session.status, decisions: joined, nextSeq: only.nextSeq, hasMore: only.hasMore, ...(only.oldestSeq !== undefined ? { oldestSeq: only.oldestSeq } : {}) });
		}
		// `since` and `before` are opposite directions and `loadTimelineFeed` refuses both at once;
		// surfaced as a 400 rather than a 500 because it is the caller's mistake, not the server's.
		let feed: Awaited<ReturnType<typeof loadTimelineFeed>>;
		try {
			feed = await loadTimelineFeed(c.env, {
				sessionId: session.id,
				sinceSeq: num("since"),
				before: num("before"),
				limit: num("limit"),
			});
		} catch (err) {
			throw new HttpError(400, err instanceof Error ? err.message : "Bad cursor");
		}
		const { runState, runnerConnected } = await readRunState(c.env, instanceId, uid, session);
		// The decisions on THIS page, each joined with its outcome whichever page that is on (#1743). Absent when the page holds none.
		const pageDecisions = feed.events.some((e) => e.type === "decision" || e.type === "decision_outcome")
			? await decisionViews(c.env, { sessionId: session.id, userId: uid, events: feed.events, runActive: session.status === "active" })
			: [];
		return c.json({
			runId: run?.runId ?? null,
			sessionId: session.id,
			sessionStatus: session.status,
			repoId: session.repoId,
			engineLabel: session.tmuxSession ?? null,
			runState,
			runnerConnected,
			...feed,
			...(pageDecisions.length ? { decisions: pageDecisions } : {}),
		});
	});
}

async function resolveRunSession(
	env: Env,
	args: { uid: string; instanceId: string; runId: string; sessions: CodingSessionRecord[] },
): Promise<{ run: LoopRunView; session: CodingSessionRecord | undefined }> {
	const run = await getLoopRun(env, args.uid, args.runId);
	if (!run || run.instanceId !== args.instanceId) throw new HttpError(404, "Run not found on this instance");
	if (!run.sessionId) throw new HttpError(404, "Run has no coding session");
	return { run, session: args.sessions.find((s) => s.id === run.sessionId) };
}

/**
 * What the engine is doing, as far as anything can say.
 *
 * `unknown` is a real answer and is not collapsed into `idle`: the runner is connected but did not
 * answer the capture, so the honest report is that nobody knows. Collapsing it would be the same
 * defect #580 is about — a dead thing reported as a benign state.
 *
 * The mapping itself moved to `lib/coding-run-state.ts` (#593). It was stated here first and
 * correctly, while `/capture` — the same probe, the surface MCP publishes — answered `idle` on all
 * three of these paths. Two vocabularies over one probe is what let the older one keep shipping.
 */
async function readRunState(
	env: Env,
	instanceId: string,
	uid: string,
	session: CodingSessionRecord,
): Promise<{ runState: string; runnerConnected: boolean }> {
	// An ended session is still ASKED (#1015): its engine can outlive the row, and an ended row
	// over a working engine must read as working. With no machine it is `ended`, as before.
	const active = session.status === "active";
	const conn = await getSessionRunnerConn(env, instanceId, uid, session).catch(() => null);
	if (!conn) return { runState: resolveRunState({ sessionActive: active, runnerConnected: false }), runnerConnected: false };
	const snap = await callRunner<{ runState?: string; alive?: boolean }>(conn, "/coding/capture", { sessionId: session.id }, { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
	return { runState: resolveRunState({ sessionActive: active, runnerConnected: true, engineRunState: snap?.runState, engineAlive: snap?.alive === true }), runnerConnected: true };
}

/**
 * The page `GET …/coding/timeline` answers with for an instance that has no coding session but has
 * driven a terminal (#878) — null when it has done neither, so the 404 still says so.
 *
 * Shaped like the two session answers it stands in for, with `sessionId: null` and
 * `source: "terminal_history"` saying which record this is. No `runState`: there is no engine here to
 * have one, and the live pane is a `tmux_capture_pane` / `terminal_capture` away.
 */
async function terminalHistoryPage(
	env: Env,
	instanceId: string,
	uid: string,
	q: { terminalOnly: boolean; since?: number; before?: number; limit?: number },
): Promise<Record<string, unknown> | null> {
	if (q.since !== undefined && q.before !== undefined) throw new HttpError(400, "Pass `since` or `before`, not both.");
	const cfg = await readInstanceConfig(env, instanceId, uid);
	const terminalTarget = lastTerminalTargetOf(cfg);
	// `terminal=1` walks back only (see the arm above), and pages whole snapshots under its own cap.
	const page = await loadTerminalHistory(env, {
		instanceId,
		userId: uid,
		terminalOnly: q.terminalOnly,
		since: q.terminalOnly ? undefined : q.since,
		before: q.before,
		limit: q.terminalOnly ? (q.limit ?? 5) : q.limit,
		maxLimit: q.terminalOnly ? 50 : 200,
	});
	if (!page.entries.length && !terminalTarget && q.before === undefined && q.since === undefined) return null;
	const base = { runId: null, sessionId: null, sessionStatus: null, source: "terminal_history", terminalTarget };
	if (q.terminalOnly) return { ...base, entries: page.entries, hasMore: page.hasMore, oldestSeq: page.oldestSeq, newestSeq: page.newestSeq };
	return {
		...base,
		repoId: null,
		events: page.entries.map((e) => ({ ...budgetFeedEvent(e), target: e.target })),
		nextSeq: page.nextSeq,
		hasMore: page.hasMore,
		...(q.since === undefined ? { oldestSeq: page.oldestSeq ?? undefined } : {}),
	};
}

/** The newest stored snapshot's age, stated so a stale snapshot cannot pass for live activity (#1018). */
export function snapshotFreshness(entries: Array<{ createdAt?: string }>, now: number): { newestCapturedAt: string | null; ageMs: number | null; note: string } {
	const newest = entries.length ? entries[entries.length - 1].createdAt ?? null : null;
	const at = newest ? Date.parse(/Z|[+-]\d\d:?\d\d$/.test(newest) ? newest : `${newest.replace(" ", "T")}Z`) : Number.NaN;
	return {
		newestCapturedAt: newest,
		ageMs: Number.isNaN(at) ? null : Math.max(0, now - at),
		note: "Stored snapshots, taken while the capture poll runs — the newest can trail the live pane. For what the engine is showing NOW, read coding_session_capture (`source: \"live\"`).",
	};
}
