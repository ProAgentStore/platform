// Run records for the durable agent loop (#158, migration 0062).
//
// Shape and vocabulary mirror `pipeline-runs.ts` on purpose: a user should not have to learn two
// mental models for "what did my agent do", and #19/#182 want both histories rendered from one.

import { type ParkedWork, parkedWork } from "./parked-work.js";
import { type Keyset, keysetCursor, olderThan } from "./keyset-cursor.js";
import { clipMarked } from "./clip-marked.js";
import type { AskPart } from "./coding-ask.js";
import { codingQuestionSource, isQuestionSourceStatus, type CodingQuestionIssue, type QuestionSourceStatus, sanitizeQuestionIssue } from "./coding-question-source.js";
import { statusFor, type LoopStopReason } from "./agent-loop.js";
import { RESUMABLE_STOP_REASONS, type ResumableStopReason } from "./stop-reasons.js";
import type { Env } from "../types.js";
import { recordLifecycle } from "./objective-lifecycle.js";
import { recordRunEvent } from "./run-events.js";
import { wakeParkedRun } from "./coding-park.js";
import { MAX_CONFIGURABLE_OBJECTIVE_CHARS } from "./loop-limits.js";
import { referencedIssue } from "./objective-issue.js";
import { awayCutoffSeconds, ownsCheckoutSql } from "./checkout-hold.js";
import { ANSWER_PENDING_SQL } from "./coder-question-store.js";

export interface LoopRunRow {
	run_id: string;
	user_id: string;
	instance_id: string;
	objective: string;
	status: string;
	stop_reason: string | null;
	detail: string | null;
	iteration: number;
	max_iterations: number;
	cancel_requested: number;
	budget_id: string | null;
	started_at: number;
	finished_at: number | null;
	/** ms epoch of the last recorded iteration (0067). Null for a run that never reported. */
	last_progress_at: number | null;
	/** ms epoch of the orchestrator's last heartbeat (0127). Null before its first tick. */
	last_alive_at: number | null;
	/**
	 * ms epoch this park's clock RUNS OUT (0127). Null when the run is not parked, or when the park
	 * has no knowable end. Whether running out means "resumes" or "gives up" is entailed by
	 * `waiting_reason` and is never stored twice — see `work-report.ts`'s `PARKS` (#596).
	 */
	waiting_until: number | null;
	/** Why it is parked (0127) — a short platform enum, never free text. */
	waiting_reason: string | null;
	/**
	 * ms epoch this park BEGAN (0150, #790). Non-null exactly when `waiting_reason` is, and — the
	 * property the bound depends on — NOT pushed forward by the ticks a park generates. See the
	 * migration for why none of the existing timestamps can answer "how long has it been parked".
	 */
	parked_since: number | null;
	/** What a `decision` park is asking (0182, #960) — JSON {@link WaitingAsk}; null otherwise. */
	waiting_ask?: string | null;
	/** Platform interruptions this run was resumed through (0127, #583). */
	interruptions: number | null;
	/** Supervisor instance that delegated this run (0090). Null when the owner started it. */
	delegated_by: string | null;
	/** Coding session this run drives (0116). Null for chat/pipeline runs. */
	session_id: string | null;
	queue_entry_id?: string | null;
	request_id?: string | null;
	/** `ask` | `decide` (0307, #1385); null on a run that predates it, which reads as `ask`. */
	questions_policy?: string | null;
	/** When a run parked on a question let go of its checkout (0246, #1077); null while it holds it. */
	checkout_released_at?: number | null;
	/** Automatic continue after a credit stop (0283, #1318): claim time, state, successor, tries, next try, last reason. */
	auto_resume_at?: number | null;
	auto_resume_state?: string | null;
	auto_resume_successor?: string | null;
	auto_resume_attempts?: number | null;
	auto_resume_next_at?: number | null;
	auto_resume_note?: string | null;
	/** On the successor: the stopped run the platform continued it from. */
	auto_resumed_from?: string | null;
	/** The commit its set-aside work was saved as (0246); cleared once put back. */
	checkout_snapshot?: string | null;
	/** Where it parked (0263, #1242): the machine's id and hostname, the checkout, and whether the ref reached origin. */
	parked_machine_id?: string | null;
	parked_node?: string | null;
	parked_workdir?: string | null;
	parked_pushed?: number | null;
}


/**
 * Why a run is deliberately not advancing (#580) — as a VALUE, so a guard can count it (#596).
 *
 * A closed enum rather than a sentence: the whole defect this replaces is that "running" was the
 * only word the record had for three different situations, and a free-text field would let the next
 * one be added without a reader ever learning to distinguish it.
 *
 *   engine_limit       — the engine's own subscription window is spent and reopens at a stated
 *                        time (#541). Its deadline is a RESUME.
 *   human              — a takeover or a needs-input handoff. Somebody has to answer before the run
 *                        moves. Its deadline is a GIVE-UP (`coding-pause.ts`'s 15 minutes).
 *   platform_interrupt — the run was cut off by something that was not the objective and Cloudflare
 *                        is replaying the journal (#583). Our own deploy evicting the isolate, or —
 *                        since #758 — the model provider's transport dropping mid-reply. The NAME is
 *                        kept rather than split per cause: what a reader of this column needs is the
 *                        park's shape (nothing is ticking, a replay is in flight, no instant to
 *                        state), which is identical for both, and rows already carry the string.
 *                        Which of the two it was lives where causes live — the `error_log` row's
 *                        `failureClass` and the sentence `coding-run-report.ts` composes from it.
 *                        No knowable instant; when one exists it is a RESUME.
 *   engine_auth        — the coding CLI is not signed in (#881). Resolved by the owner signing it in
 *                        through the re-auth relay, from any device — not by a takeover, which is why
 *                        it is not `human`. Its deadline is a GIVE-UP, like `human`'s.
 *   runner_away        — the machine running the engine went away for longer than the guard's poll
 *                        (#1160): a closed lid, a night, an update. The run waits at zero compute and
 *                        is woken when the machine re-registers. Its deadline is a GIVE-UP
 *                        (`RUNNER_PARK_MS`): past it the run stops as `runner_gone`. Set from the
 *                        start of the disconnect (#1177), while the guard still polls.
 *   background_job     — the run parked itself on a job it started in this session (#1736): no model turns and no
 *                        step use until the job ends, session and checkout untouched. Its `waitingUntil` is a
 *                        GIVE-UP (`JOB_PARK_MAX_MS`): past it the run resumes and is told the job did not finish.
 *
 * ── Why this is an array and not only a union (#596)
 *
 * The same reason `RUN_HEALTH_STATES` is (#588), measured on this file's own denominator: a `type`
 * union is erased, `workers/api/tsconfig.json` excludes `src/**\/*.test.ts`, and vitest transpiles
 * without checking — so `run-health-readers.test.ts`'s `const REASONS: Record<RunWaitReason, true>`
 * was an exhaustiveness check that COMPILES NOWHERE and could never have gone red. A fourth reason
 * added tomorrow would have slipped past the one guard whose stated job is to count them.
 *
 * Every table keyed by a park reason — `work-report.ts`'s `PARKS`, `coding-run-state.ts`'s
 * `PARK_GLOSS` — is a place a new member can go unhandled. This array is what lets a test walk them.
 */
export const RUN_WAIT_REASONS = ["engine_limit", "human", "platform_interrupt", "engine_auth", "decision", "runner_away", "background_job"] as const;

export type RunWaitReason = (typeof RUN_WAIT_REASONS)[number];

/**
 * What a run parked on `decision` (#960) is asking the owner — answerable in a conversation, from a
 * phone, with no hands on the session. `human` stays the park for a takeover.
 *
 * `field` is the Pilot's name for the value (a `request_user_info`) or the question itself (an
 * `ask_owner`); the owner's answer comes back to the Pilot as `<field>: <answer>`. `options` is
 * empty for a free-form value. `taskId` is the board card the console's answer box is on, and what
 * `POST /v1/instances/:id/input` matches an answer against.
 */
export interface WaitingAsk {
	question: string;
	options: string[];
	why: string;
	field: string;
	taskId: string;
	/** The ask as the Pilot wrote it, when cleaning took anything from it (#1129, #1224) — what an MCP reader can answer from. */
	fullQuestion?: string;
	/** A multi-part ask's decisions, each with its own options (#1129). */
	parts?: AskPart[];
	/** Trusted source issue, when this run is linked to one. */
	issue?: CodingQuestionIssue;
	/** Whether a source issue is linked, none is, or looking it up failed; "none" and "unavailable" are different answers (#1363). */
	issueStatus?: QuestionSourceStatus;
}

export function parseWaitingAsk(raw: string | null | undefined): WaitingAsk | null {
	if (!raw) return null;
	try {
		const o = JSON.parse(raw) as Partial<WaitingAsk>;
		if (typeof o.question !== "string" || typeof o.taskId !== "string") return null;
		return {
			question: o.question,
			options: Array.isArray(o.options) ? o.options.filter((x): x is string => typeof x === "string") : [],
			why: typeof o.why === "string" ? o.why : "",
			field: typeof o.field === "string" ? o.field : o.question,
			taskId: o.taskId,
			// Stored with the park all along, and dropped HERE on read (#1224) — so coding_loop_status showed a headline.
			...(typeof o.fullQuestion === "string" && o.fullQuestion ? { fullQuestion: o.fullQuestion } : {}),
			...(Array.isArray(o.parts) && o.parts.length ? { parts: o.parts } : {}),
			...(sanitizeQuestionIssue(o.issue) ? { issue: sanitizeQuestionIssue(o.issue) as CodingQuestionIssue } : {}),
			...(isQuestionSourceStatus(o.issueStatus) ? { issueStatus: o.issueStatus } : {}),
		};
	} catch {
		return null;
	}
}

export interface LoopRunView {
	runId: string;
	instanceId: string;
	objective: string;
	status: string;
	stopReason: LoopStopReason | null;
	detail: string | null;
	iteration: number;
	maxIterations: number;
	cancelRequested: boolean;
	budgetId: string | null;
	startedAt: number;
	finishedAt: number | null;
	/**
	 * ms epoch of the last recorded ADVANCE — the run moved to a new instruction (#580).
	 *
	 * NOT a liveness signal, and it was read as one for two releases. `recordIteration` used to
	 * write it unconditionally, and `coding-session.ts`'s pause tick called that on a timer with an
	 * unchanged iteration, so a run parked for 4.35 hours carried a timestamp 3.5 minutes old.
	 * Since 0127 the write is conditional on the iteration actually advancing (see
	 * {@link recordIteration}), so a stale value now means what a reader always assumed it meant.
	 */
	lastProgressAt: number | null;
	/**
	 * ms epoch of the orchestrator's last heartbeat (0127).
	 *
	 * The signal the SWEEPER reads, and the one `isStalled` reads: a Workflow that died mid-step
	 * stops ticking, whereas one parked on a usage limit keeps ticking on purpose. Null on rows
	 * written before 0127 and on a run that died before its first tick — every reader falls back
	 * through `lastProgressAt` to `startedAt`, so absence never reads as death.
	 */
	lastAliveAt: number | null;
	/**
	 * ms epoch this park's clock RUNS OUT, or null when the run is not parked (#580).
	 *
	 * NOT "when it resumes". Two parks can state an instant and they mean opposite things: an
	 * `engine_limit` park resumes at it, a `human` handoff GIVES UP at it. The kind is entailed by
	 * {@link waitingReason} — one fact, one column — and `work-report.ts`'s `waitClause` is the only
	 * thing that renders it, so the verb can never be chosen by a reader that guessed (#596).
	 */
	waitingUntil: number | null;
	/** Why the run is parked, or null when it is not (#580). */
	waitingReason: RunWaitReason | null;
	/** What a `decision` park is asking — the question, its options, and the card to answer on (#960). */
	waitingAsk: WaitingAsk | null;
	/**
	 * ms epoch this park BEGAN, or null when the run is not parked (0150, #790).
	 *
	 * The signal `runHealth` needs to bound a park, and the one no existing column could carry: the
	 * heartbeat is rewritten by every tick, progress dates the last ADVANCE, and `waitingUntil` is
	 * null for the one park that has no knowable end — which is precisely the park that can hide
	 * forever. Written once when the park starts and deliberately NOT refreshed while it lasts.
	 */
	parkedSince: number | null;
	/** Platform interruptions this run has been resumed through (#583). */
	interruptions: number;
	/**
	 * The supervisor instance that delegated this run, or null when its owner started it (#318).
	 *
	 * AUDIT ONLY — never an authority (`lib/execution-authority.ts`). It exists so a supervisor can
	 * READ BACK work it started somewhere else: its runs live on its subordinates, so an
	 * instance-scoped `check_work` truthfully found nothing and then told a truthful agent it had
	 * misled the user.
	 */
	delegatedBy: string | null;
	/**
	 * The coding session this run drives (#465). Null for chat and pipeline drivers.
	 *
	 * Written once by `codingDriver` at run-create time, never updated. The `check_work` handler
	 * reads it to reach the live `runState` via `/coding/capture`, so the run report can say
	 * "the engine is working" instead of only "NOT stalled".
	 */
	sessionId: string | null;
	/** The queue entry a drain started this run from, and the start request behind it (#1017). */
	queueEntryId: string | null;
	requestId: string | null;
	/**
	 * Parked on a question with its checkout released (#1228): it holds no repo slot and is not
	 * working, so the queue runs past it. It resumes once answered, on the next free cycle. Status views
	 * list it apart from working runs, so an instance with a question pending is never just "waiting".
	 */
	/** What this run does with a question it would park on (#1385). `ask` unless it was started with, or inherited, `decide`. */
	questions: "ask" | "decide";
	blockedOnAnswer: boolean;
	/**
	 * Where its parked work is (#1242), while it has any: on a run still parked, or one that stopped with
	 * its work not put back. Null when there is none to account for.
	 */
	parked: ParkedWork | null;
	/**
	 * What the platform did about a `provider_credit` stop (#1318), or null when it did nothing (any other stop, or a run
	 * the key recovery has not reached). `resumed` carries the successor run; `deferred` and `gave_up` say why.
	 */
	autoResume?: { state: "claimed" | "resumed" | "deferred" | "gave_up"; at: number | null; successorRunId: string | null; attempts: number; nextAttemptAt: number | null; note: string | null } | null;
	/** On a run the platform started by itself after a credit stop: the stopped run it continued. */
	autoResumedFrom?: string | null;
}


export function toLoopRunView(row: LoopRunRow): LoopRunView {
	return {
		runId: row.run_id,
		instanceId: row.instance_id,
		objective: row.objective,
		status: row.status,
		stopReason: (row.stop_reason as LoopStopReason | null) ?? null,
		detail: row.detail,
		iteration: row.iteration,
		maxIterations: row.max_iterations,
		cancelRequested: row.cancel_requested !== 0,
		budgetId: row.budget_id,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		lastProgressAt: row.last_progress_at ?? null,
		lastAliveAt: row.last_alive_at ?? null,
		waitingUntil: row.waiting_until ?? null,
		waitingReason: (row.waiting_reason as RunWaitReason | null) ?? null,
		waitingAsk: row.waiting_reason === "decision" ? parseWaitingAsk(row.waiting_ask) : null,
		parkedSince: row.parked_since ?? null,
		interruptions: row.interruptions ?? 0,
		delegatedBy: row.delegated_by ?? null,
		sessionId: row.session_id ?? null,
		// Where it came from (#1017): the queue entry a drain started it from, and the start request.
		queueEntryId: row.queue_entry_id ?? null,
		requestId: row.request_id ?? null,
		questions: row.questions_policy === "decide" ? "decide" : "ask",
		blockedOnAnswer: row.status === "running" && row.waiting_reason === "decision" && row.checkout_released_at != null,
		parked: parkedWork(row),
		autoResume: row.auto_resume_state
			? { state: row.auto_resume_state as "claimed" | "resumed" | "deferred" | "gave_up", at: row.auto_resume_at ?? null, successorRunId: row.auto_resume_successor ?? null, attempts: row.auto_resume_attempts ?? 0, nextAttemptAt: row.auto_resume_next_at ?? null, note: row.auto_resume_note ?? null }
			: null,
		autoResumedFrom: row.auto_resumed_from ?? null,
	};
}

export async function createLoopRun(
	env: Env,
	input: {
		runId: string;
		userId: string;
		instanceId: string;
		objective: string;
		maxIterations: number;
		budgetId?: string | null;
		startedAt: number;
		/** The supervisor that asked for this (`onBehalfOf`). Omit for a run its owner started. */
		delegatedBy?: string | null;
		/**
		 * The coding session this run drives (#465). Omit for chat and pipeline drivers.
		 * Written once; read by `check_work` to reach the live `runState` via `/coding/capture`.
		 */
		sessionId?: string | null;
		/** #1253: insert only if no other run holds this repo's checkout — one statement, so racing starts cannot both win. */
		exclusiveRepoId?: string | null;
		/** What this run does with a question it would park on (#1385): `ask` (default) or `decide`. Null/absent is `ask`. */
		questionsPolicy?: "ask" | "decide" | null;
		/** Checkout maintenance (#1728): a repair run, kept out of "this issue was worked" (migration 0351). */
		maintenance?: boolean;
	},
): Promise<boolean> {
	const exclusive = input.exclusiveRepoId
		? `WHERE NOT EXISTS (SELECT 1 FROM agent_loop_runs o JOIN coding_sessions os ON os.id = o.session_id
		     WHERE o.instance_id = ?3 AND os.repo_id = ?12 AND ${ownsCheckoutSql("o", "?13")})`
		: "";
	const res = await env.DB.prepare(
		`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, max_iterations, budget_id, started_at, status, delegated_by, session_id, issue_number, questions_policy, maintenance)
		 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'running', ?8, ?9, ?10, ?11, ${input.maintenance === true ? 1 : "NULL"} ${exclusive}`,
	)
		.bind(
			input.runId,
			input.userId,
			input.instanceId,
			input.objective.slice(0, MAX_CONFIGURABLE_OBJECTIVE_CHARS),
			input.maxIterations,
			input.budgetId ?? null,
			input.startedAt,
			input.delegatedBy ?? null,
			input.sessionId ?? null,
			referencedIssue(input.objective),
			input.questionsPolicy ?? null,
			...(input.exclusiveRepoId ? [input.exclusiveRepoId, awayCutoffSeconds(Date.now())] : []),
		)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

export async function getLoopRun(env: Env, userId: string, runId: string): Promise<LoopRunView | null> {
	const row = await env.DB.prepare("SELECT * FROM agent_loop_runs WHERE run_id = ?1 AND user_id = ?2")
		.bind(runId, userId)
		.first<LoopRunRow>();
	return row ? withQuestionSource(env, row) : null;
}

/**
 * A waiting question's source issue is re-read from the bound session/ticket cache on every read (#1363): an older park
 * predates stored metadata, and a stored one was judged when it was asked, so its freshness is judged again now. Only the
 * database is read (never GitHub). When the lookup finds nothing new, the stored issue is kept rather than dropped.
 */
async function withQuestionSource(env: Env, row: LoopRunRow): Promise<LoopRunView> {
	const view = toLoopRunView(row);
	if (!view.waitingAsk || !row.session_id) return view;
	const source = await codingQuestionSource(env, { instanceId: row.instance_id, userId: row.user_id, sessionId: row.session_id, runId: row.run_id }, { askedAt: row.parked_since ?? null });
	const stored = view.waitingAsk.issue;
	if (source.issue) return { ...view, waitingAsk: { ...view.waitingAsk, issue: source.issue, issueStatus: "linked" } };
	if (stored) return view;
	return { ...view, waitingAsk: { ...view.waitingAsk, issueStatus: source.status } };
}

export async function listLoopRuns(env: Env, userId: string, instanceId: string, limit = 50, offset = 0): Promise<LoopRunView[]> {
	const res = await env.DB.prepare(
		"SELECT * FROM agent_loop_runs WHERE user_id = ?1 AND instance_id = ?2 ORDER BY started_at DESC, run_id DESC LIMIT ?3 OFFSET ?4",
	)
		.bind(userId, instanceId, Math.max(1, Math.min(200, limit)), Math.max(0, Math.trunc(offset) || 0))
		.all<LoopRunRow>();
	return Promise.all((res.results ?? []).map((row) => withQuestionSource(env, row)));
}

/**
 * A page of runs, newest first (#1017). With `after` (a previous page's `nextCursor`) it is a KEYSET
 * page — strictly older than the last run the reader saw, so runs started or deleted between page reads
 * neither repeat nor skip one. Without it, the legacy OFFSET page, which a concurrent insert shifts.
 * Either way `nextCursor` names the last run returned, so an offset reader can switch to the cursor.
 */
export async function pageLoopRuns(env: Env, userId: string, instanceId: string, page: { limit: number; offset: number; after: Keyset | null }): Promise<{ runs: LoopRunView[]; more: boolean; nextCursor: string | null }> {
	const limit = Math.max(1, Math.min(200, page.limit));
	const where = page.after ? ` AND ${olderThan("started_at", "run_id", 3)}` : "";
	const res = await env.DB.prepare(
		`SELECT * FROM agent_loop_runs WHERE user_id = ?1 AND instance_id = ?2${where} ORDER BY started_at DESC, run_id DESC LIMIT ?${page.after ? 5 : 3} OFFSET ?${page.after ? 6 : 4}`,
	)
		.bind(...(page.after ? [userId, instanceId, page.after.at, page.after.id, limit + 1, 0] : [userId, instanceId, limit + 1, Math.max(0, Math.trunc(page.offset) || 0)]))
		.all<LoopRunRow>();
	const rows = await Promise.all((res.results ?? []).map((row) => withQuestionSource(env, row)));
	const runs = rows.slice(0, limit);
	const more = rows.length > limit;
	const last = runs[runs.length - 1];
	return { runs, more, nextCursor: more && last ? keysetCursor(last.startedAt, last.runId) : null };
}

/** The most runs {@link countLoopRuns} reads for its total before it reports a lower bound (#1681). */
export const LOOP_RUNS_COUNT_CAP = 1000;

/**
 * How many runs an instance has, so a page of {@link listLoopRuns} can say it is one (#898). Bounded (#1681): a bare
 * `COUNT(*)` reads one index entry per run (~6k and growing) on every listing request. This counts over a LIMITed
 * subquery, so rows read per call stop growing with the run history. `lowerBound` means "at least `total`". The
 * limit is never below `reach + 1` (the last row the page can show, plus one), so offset paging still sees "more".
 */
export async function countLoopRuns(env: Env, userId: string, instanceId: string, reach = 0): Promise<{ total: number; lowerBound: boolean }> {
	const cap = Math.max(LOOP_RUNS_COUNT_CAP, reach) + 1;
	const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM agent_loop_runs WHERE user_id = ?1 AND instance_id = ?2 LIMIT ?3)").bind(userId, instanceId, cap).first<{ n: number }>();
	const total = Number(row?.n ?? 0);
	return { total, lowerBound: total >= cap };
}

/**
 * The runs still OPEN on one instance (#791).
 *
 * Its own query rather than a filter over {@link listLoopRuns}: that one reads 50 rows ordered by
 * `started_at DESC` and would pull a year of finished runs to find the handful that matter. This
 * predicate matches `idx_agent_loop_runs_open` (migration 0068), a PARTIAL index on
 * `status = 'running'` — a row leaves it the moment it closes, so the index stays the size of the
 * open set however much history accumulates behind it. That is what makes this cheap enough to sit
 * on a state read.
 *
 * Owner-scoped like every other reader here: a run belongs to the user who started it, and the
 * route that calls this has already proven the instance is theirs.
 */
/**
 * How far back a resume note will look for the run it is about (#523).
 *
 * A bound, not a policy: without one this query walks `idx_agent_loop_runs_instance` to the
 * beginning of the instance's history every time there is NO resumable run, which is the normal
 * case on every ordinary start. Six hours is also the semantic answer — a note about work a run did
 * last week is not a checkpoint, it is archaeology, and the repository has moved since.
 */
export const RESUME_NOTE_LOOKBACK_MS = 6 * 60 * 60 * 1000;

/**
 * The same bound, widened, for a run the owner asked to CONTINUE (#806 item 4).
 *
 * Six hours is the right default because an ordinary start has no reason to think the last run is
 * related to it, and archaeology is the likelier read. A continue is the opposite case: a human
 * looked at one specific stopped run and said "carry on with that one", which is exactly the
 * evidence the default has to do without. #806's fourth requirement is that this works "even hours
 * later — the point is a human can check back on a stalled run on their own schedule", and under
 * the default a Continue pressed the next morning starts a run briefed on nothing at all, which is
 * the whole thing the button was for.
 *
 * Widening is safe because it does NOT widen what may be said. The predecessor is still the single
 * most recent FINISHED run on the repo and is still judged afterwards, so a run that reached a
 * verdict in between still ends the note's job ({@link lastUnfinishedRunForRepo}) — thirty days
 * buys reach back to the run the owner is pointing at, and no additional claim.
 */
export const CONTINUE_RESUME_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The stop reasons after which a successor is told what already landed (#523 item 4, #806): the runs that ended
 * WITHOUT a verdict on their objective — something else ended the run while the work was still going, and a new run
 * started from the bare objective would re-do what is already pushed. Derived from the `resumable` column of
 * `stop-reasons.ts` (#1354), where each reason's row says why it is in or out.
 */
export { RESUMABLE_STOP_REASONS, type ResumableStopReason } from "./stop-reasons.js";

export function isResumableStopReason(reason: string | null | undefined): reason is ResumableStopReason {
	return (RESUMABLE_STOP_REASONS as readonly string[]).includes(reason ?? "");
}

/**
 * The last run on the same REPO as this session that ended without a verdict on its objective
 * (#523, item 4; #806).
 *
 * Which endings qualify, and why the others do not, is {@link RESUMABLE_STOP_REASONS}.
 *
 * ── Why the repo and not the session (#806)
 *
 * This asked `session_id = ?` until #806 traced the path a successor actually takes, and the answer
 * was that for most runs it never matched. A run started by an agent — `delegate_goal`, `start_work`,
 * the Loop button, `coding_loop_start` — opens its own session when none is active
 * (`ensureSession` → `opened: true`, `coding-session-open.ts`), and a session a run opened is CLOSED
 * when that run ends (`shouldEndSessionAfterRun` → `endSession`, `workflows/coding-session.ts`), as
 * `error` for exactly the `failed`/`max_steps` endings this note exists for. The next run then finds
 * no `active` session (`getActiveSessionForRepo`), opens a NEW one, and asked this query about a
 * session with no history — so #523's own incident, a delegated run cut off after fifteen pushes,
 * was the case the note could not reach. Only a session a human opened, which outlives its runs,
 * ever produced one. The work a successor must not redo lives in the repository, not in a session
 * row, so the repository is the key: the caller's session is used only to find which repo it is on.
 *
 * IMMEDIATE predecessor only, which is why the query takes the most recent finished run and THEN
 * asks what ended it, rather than asking SQL for the most recent interrupted one. Those differ, and
 * the difference is a bug: after run A is cut off and run B picks the note up and finishes the work,
 * a later run C would find A again and be briefed on a checkpoint that has already been consumed. A
 * normal ending in between — on any session of that repo — means the note's job is done.
 *
 * `finished_at IS NOT NULL` because an unfinished row is a run still going: its acts are not a
 * record of something to skip, they are a live session's, and #790 is what makes "reached a
 * terminal state" a reliable trigger point at all. It also excludes the CALLER — a run asking this
 * question has not finished, so it can never be briefed on itself. A run with no session (a chat
 * loop) has no repo and is never matched.
 *
 * Ordered and bounded on `started_at` so it rides `idx_agent_loop_runs_instance` directly; see
 * {@link RESUME_NOTE_LOOKBACK_MS} for why the floor is not optional. `r.*`, not `*`: the join
 * brings `coding_sessions`' own `status` and `started_at`, which would overwrite the run's.
 *
 * `lookbackMs` overrides that floor for the one caller who has evidence the default cannot have —
 * a human pointing at a specific stopped run and pressing Continue ({@link
 * CONTINUE_RESUME_LOOKBACK_MS}). It moves the FLOOR only. Which run is chosen, and whether it may
 * be spoken about at all, are decided below and are unaffected by how far back we were willing to
 * look for it.
 */
export async function lastUnfinishedRunForRepo(
	env: Env,
	userId: string,
	instanceId: string,
	sessionId: string,
	now: number = Date.now(),
	lookbackMs: number = RESUME_NOTE_LOOKBACK_MS,
): Promise<(LoopRunView & { stopReason: ResumableStopReason }) | null> {
	const row = await env.DB.prepare(
		`SELECT r.* FROM agent_loop_runs r
		   JOIN coding_sessions s ON s.id = r.session_id
		  WHERE r.instance_id = ?2 AND r.user_id = ?1
		    AND s.repo_id = (SELECT repo_id FROM coding_sessions WHERE id = ?3 AND instance_id = ?2 AND user_id = ?1)
		    AND r.finished_at IS NOT NULL
		    AND r.started_at >= ?4
		  ORDER BY r.started_at DESC LIMIT 1`,
	)
		.bind(userId, instanceId, sessionId, now - lookbackMs)
		.first<LoopRunRow>();
	// The predecessor exists but reached a verdict — nothing to hand forward. See the header.
	if (!row || !isResumableStopReason(row.stop_reason)) return null;
	return { ...toLoopRunView(row), stopReason: row.stop_reason };
}

export async function listActiveRuns(env: Env, userId: string, instanceId: string): Promise<LoopRunView[]> {
	const res = await env.DB.prepare(
		"SELECT * FROM agent_loop_runs WHERE user_id = ?1 AND instance_id = ?2 AND status = 'running' ORDER BY started_at DESC",
	)
		.bind(userId, instanceId)
		.all<LoopRunRow>();
	return (res.results ?? []).map(toLoopRunView);
}

/**
 * The runs one SUPERVISOR started on other agents (#318).
 *
 * The counterpart to `listLoopRuns`, which answers "what did this instance run itself". A
 * supervisor delegates, so its own instance has no runs at all and the two lists together are what
 * "your work" actually means for it.
 *
 * Keyed on `delegated_by` rather than on the supervision graph on purpose: "runs on an agent I
 * supervise" also contains runs the OWNER started there, and claiming those would be the
 * over-claim the instance scoping exists to prevent.
 */
export async function listDelegatedRuns(
	env: Env,
	userId: string,
	supervisorInstanceId: string,
	limit = 50,
): Promise<LoopRunView[]> {
	if (!supervisorInstanceId) return [];
	const res = await env.DB.prepare(
		"SELECT * FROM agent_loop_runs WHERE user_id = ?1 AND delegated_by = ?2 ORDER BY started_at DESC LIMIT ?3",
	)
		.bind(userId, supervisorInstanceId, Math.max(1, Math.min(200, limit)))
		.all<LoopRunRow>();
	return (res.results ?? []).map(toLoopRunView);
}

/**
 * Record an ADVANCE — the run reached a new instruction.
 *
 * ── Why `last_progress_at` moves in a CASE and not unconditionally (#580)
 *
 * This one statement used to write `iteration` and `last_progress_at` together, and the conflation
 * was invisible for as long as every caller passed a number that had just gone up. Then
 * `coding-session.ts`'s pause tick started calling it on a five-minute timer with `pilotSteps`
 * unchanged — deliberately, because `sweepStaleRuns` reads that column and would otherwise close a
 * parked run as dead at 3h. Both callers were locally correct and together they made the platform's
 * only stall signal advance on a run that had not moved since iteration 1 four hours earlier.
 *
 * Splitting the CALLERS would have been enough for today and worth nothing tomorrow: the next
 * heartbeat added by someone who has not read this docblock would re-break it in one line. So the
 * rule lives in the STATEMENT — progress cannot move unless the counter moves — and
 * `agent-loop-store.test.ts` asserts it by calling this with an unchanged iteration.
 *
 * Liveness always moves, because an advance is also a heartbeat, and a park is CLEARED on the same
 * condition: a run that advanced is by definition no longer waiting for anything.
 *
 * `parked_since` is cleared on that same condition and in that same statement (0150, #790) — the
 * invariant it has to keep is that it is non-null exactly when `waiting_reason` is, and the only way
 * to guarantee that is for one statement to write both.
 */
export async function recordIteration(env: Env, runId: string, iteration: number, at: number = Date.now()): Promise<void> {
	await env.DB.prepare(
		`UPDATE agent_loop_runs
		    SET iteration = ?2,
		        last_progress_at = CASE WHEN ?2 > iteration THEN ?3 ELSE last_progress_at END,
		        waiting_until = CASE WHEN ?2 > iteration THEN NULL ELSE waiting_until END,
		        waiting_reason = CASE WHEN ?2 > iteration THEN NULL ELSE waiting_reason END,
		        waiting_ask = CASE WHEN ?2 > iteration THEN NULL ELSE waiting_ask END,
		        parked_since = CASE WHEN ?2 > iteration THEN NULL ELSE parked_since END,
		        last_alive_at = ?3
		  WHERE run_id = ?1`,
	)
		.bind(runId, iteration, at)
		.run();
}

/**
 * How old `last_alive_at` must be before an UNCHANGED heartbeat rewrites it (#1679). The parked-run tick fires
 * every minute and was the largest D1 writer on the account (1.5M rows/day, 20-21 Nov). Every reader treats a
 * run as dead only after 15 minutes (`STALLED_AFTER_MS`, `STALE_DRIVER_MS`; the sweeper's 3h is longer still), so
 * a value up to 3 minutes + one tick old cannot read a live run as stalled. A change of park (reason, ask, a
 * moved deadline) always writes at once.
 */
export const LIVENESS_WRITE_MIN_MS = 3 * 60_000;
/** `waiting_until` is recomputed from the clock on each tick, so it drifts by the sleep jitter; that is not a new park. */
const PARK_UNTIL_JITTER_MS = 60_000;

/**
 * Record that the ORCHESTRATOR is still alive, and — when it is parked — what it is waiting for.
 *
 * The half of {@link recordIteration} that a heartbeat actually wanted. A tick is a statement about
 * the workflow, never about the objective, so this touches no counter and no progress timestamp.
 *
 * `wait` is the difference between the two truthful reports a non-advancing run can attract. Absent,
 * the run is working and simply has not finished its instruction — a large refactor legitimately
 * spends ten minutes in one step. Present, the run is deliberately stopped until a stated instant or
 * a stated event, which is the sentence run 70ea298e needed and no column could produce.
 *
 * Passing `wait: null` explicitly CLEARS a park; omitting `wait` leaves whatever is stored alone, so
 * a heartbeat that knows nothing about parks cannot erase one.
 *
 * ── `until` had no production writer for two releases (#591)
 *
 * The parameter below was implemented, bound into the UPDATE, and exercised only by
 * `run-liveness.test.ts:166`. All three production call sites passed a `reason` and no `until`, so
 * the column read null on **89 of 89 runs** — including one parked 6h51m by its own wall clock —
 * while `planEngineWait` had computed the exact instant and `coding-wait.ts` was already printing it
 * into the owner's chat. #570's pattern precisely: the helper is tested, the call sites are not, so
 * the column reads as implemented and nothing populates it. `run-park-writers.test.ts` now drives
 * the production path instead of this function, which is the only way that class of defect is
 * visible.
 */
export async function recordLiveness(
	env: Env,
	runId: string,
	at: number = Date.now(),
	wait?: { reason: RunWaitReason; until?: number | null; ask?: WaitingAsk | null } | null,
): Promise<void> {
	if (wait === undefined) {
		await env.DB.prepare("UPDATE agent_loop_runs SET last_alive_at = ?2 WHERE run_id = ?1 AND (last_alive_at IS NULL OR last_alive_at < ?2 - ?3)")
			.bind(runId, at, LIVENESS_WRITE_MIN_MS)
			.run();
		return;
	}
	// `parked_since` is set only when the row is NOT ALREADY PARKED, and that CASE is the whole
	// mechanism (#790). A park generates a tick every few minutes and every one of them calls this
	// function with the same reason; writing `at` unconditionally would push the park's start date
	// forward on every tick, and the bound built on it would measure "time since the last tick" —
	// which is the exact defect this closes, reintroduced one column over. Cleared in the same
	// statement when the park is (`wait: null`), so the two columns cannot disagree.
	await env.DB.prepare(
		`UPDATE agent_loop_runs
		    SET last_alive_at = ?2,
		        waiting_reason = ?3,
		        waiting_until = ?4,
		        waiting_ask = ?5,
		        parked_since = CASE
		          WHEN ?3 IS NULL THEN NULL
		          WHEN waiting_reason IS NULL OR parked_since IS NULL THEN ?2
		          ELSE parked_since
		        END
		  WHERE run_id = ?1
		    AND (last_alive_at IS NULL OR last_alive_at < ?2 - ?6
		         OR waiting_reason IS NOT ?3
		         OR waiting_ask IS NOT ?5
		         OR (waiting_until IS NULL) <> (?4 IS NULL)
		         OR ABS(waiting_until - ?4) > ?7)`,
	)
		.bind(runId, at, wait?.reason ?? null, wait?.until ?? null, wait?.reason === "decision" && wait.ask ? JSON.stringify(wait.ask) : null, LIVENESS_WRITE_MIN_MS, PARK_UNTIL_JITTER_MS)
		.run();
}

/**
 * Count one platform interruption this run was RESUMED through (#583), and return the new total.
 *
 * Durable rather than in-memory because of how the resume works: the error is allowed to escape
 * `run()` so Cloudflare Workflows replays the journal, and everything outside `step.do` re-executes
 * on the replay — which is precisely where a counter bounding that replay would have to live. An
 * in-memory one would reset on the event it exists to bound.
 *
 * Returns 0 when the row is missing rather than throwing: a run with no loop-run row (a chat-side
 * `start_work` that never created one) simply cannot be bounded, and `driverResumePlan` refuses to
 * resume in that case rather than resuming without a bound.
 */
export async function countInterruption(env: Env, runId: string): Promise<number> {
	await env.DB.prepare("UPDATE agent_loop_runs SET interruptions = COALESCE(interruptions, 0) + 1 WHERE run_id = ?1").bind(runId).run();
	const row = await env.DB.prepare("SELECT interruptions FROM agent_loop_runs WHERE run_id = ?1")
		.bind(runId)
		.first<{ interruptions: number | null }>();
	return row?.interruptions ?? 0;
}

/**
 * Ask a run to stop.
 *
 * Cooperative rather than a kill: the flag is read at the top of each iteration, so the in-flight
 * step completes and its spend settles. Killing mid-step would strand a reservation against the
 * budget pool and leak headroom the tree never gets back.
 */
export async function requestCancel(env: Env, userId: string, runId: string): Promise<boolean> {
	// `cancel_requested_at` is what lets the sweeper enforce a stop the workflow never read (0150,
	// #790). COALESCE so a second `stop_work` on the same run does not reset the clock — the run has
	// been ignoring the request since the FIRST one, and re-asking must not buy it another grace
	// period.
	const res = await env.DB.prepare(
		`UPDATE agent_loop_runs
		    SET cancel_requested = 1, cancel_requested_at = COALESCE(cancel_requested_at, ?3)
		  WHERE run_id = ?1 AND user_id = ?2 AND status = 'running'`,
	)
		.bind(runId, userId, Date.now())
		.run();
	const requested = (res.meta?.changes ?? 0) > 0;
	// A run parked on a question is waiting on an event, not ticking, so nothing would read the flag
	// until the sweeper's enforcer: wake it, and it leaves through its own terminal path (#1076).
	if (requested) await wakeParkedRun(env, runId, "cancel");
	return requested;
}

export async function isCancelRequested(env: Env, runId: string): Promise<boolean> {
	const row = await env.DB.prepare("SELECT cancel_requested FROM agent_loop_runs WHERE run_id = ?1")
		.bind(runId)
		.first<{ cancel_requested: number }>();
	return !!row && row.cancel_requested !== 0;
}

/** The run row's status once it is no longer `running`, else null (#1015). */
export async function settledRunStatus(env: Env, runId: string): Promise<string | null> {
	const row = await env.DB.prepare("SELECT status FROM agent_loop_runs WHERE run_id = ?1").bind(runId).first<{ status: string }>();
	return row && row.status !== "running" ? row.status : null;
}

/**
 * What a terminal write did (#1015). `applied` — this write settled the run. `already` — the run was
 * settled with this same reason before (a retried step), so the caller's side effects are still its
 * own. `superseded` — something else settled it first (a cancellation), and the caller must not post,
 * card or announce its own verdict. `missing` — no row.
 */
export type FinishOutcome = "applied" | "already" | "superseded" | "missing";

/**
 * Close a run out. `stopReason` carries WHY; `status` is derived so the two cannot disagree.
 *
 * MONOTONIC (#1015). A late write replaces only a `running` row, or a close the PLATFORM inferred —
 * `interrupted` (the park sweep's or `retireDisplacedRuns`' guess that the run had died) or the stale sweep's
 * `failed` (#1362: identified by its `run.stalled` event, which only a platform close of a RUNNING row writes).
 * The run's own outcome is allowed to correct either; `run-sweeper.ts` states that rule, and before #1362 a run
 * the 3h sweep had closed could never record what it actually did — a credit stop never reached auto-resume. A settled
 * cancellation is never overwritten: a workflow that finished after the owner's stop had already
 * been recorded used to rewrite `cancelled` to `completed` and re-announce the end.
 */
export async function finishLoopRun(
	env: Env,
	runId: string,
	stopReason: LoopStopReason,
	detail: string,
	finishedAt: number,
): Promise<FinishOutcome> {
	const res = await env.DB.prepare(
		`UPDATE agent_loop_runs
		    SET status = ?2, stop_reason = ?3, detail = ?4, finished_at = ?5
		  WHERE run_id = ?1 AND (
		    status = 'running'
		    OR (status <> 'cancelled' AND stop_reason = 'interrupted' AND ?3 <> 'interrupted')
		    OR (status = 'failed' AND stop_reason = 'failed' AND ?3 <> 'failed'
		        AND EXISTS (SELECT 1 FROM run_events WHERE run_id = ?1 AND event_type = 'run.stalled'))
		  )`,
	)
		.bind(runId, statusFor(stopReason), stopReason, clipMarked(detail, 2000), finishedAt) // marked, never silent (#898)
		.run();
	if ((res.meta?.changes ?? 0) === 0) {
		const row = await env.DB.prepare("SELECT stop_reason FROM agent_loop_runs WHERE run_id = ?1").bind(runId).first<{ stop_reason: string | null }>();
		return !row ? "missing" : row.stop_reason === stopReason ? "already" : "superseded";
	}
	// Announce it (#579): every driver closes through here, so this is the one `run.finished` producer.
	await recordRunEvent(env, runId, "run.finished", finishedAt);
	// …and close the objective's lifecycle (#1017) — only the write that settled it records the ending.
	let run: { user_id: string; instance_id: string; session_id: string | null; queue_entry_id: string | null; request_id: string | null } | null = null;
	try {
		run = await env.DB.prepare("SELECT user_id, instance_id, session_id, queue_entry_id, request_id FROM agent_loop_runs WHERE run_id = ?1").bind(runId).first();
	} catch {
		// Best-effort, like the rest of the lifecycle: the run is settled whether or not its history row lands.
	}
	if (run) {
		await recordLifecycle(env, { userId: run.user_id, instanceId: run.instance_id, runId, sessionId: run.session_id, queueEntryId: run.queue_entry_id, requestId: run.request_id, event: "run_finished", reason: stopReason, actor: { kind: "platform" }, now: finishedAt });
	}
	await (await import("./issue-attempt-hooks.js")).recordRunForIssue(env, runId, stopReason, finishedAt); // #1336: one more attempt, or a verified success
	return "applied";
}

/**
 * The runs on this instance parked on a question with their checkout released (#1228): not working, not
 * holding the queue. `answered` says whether the owner has replied and the run is due to resume on the
 * next free cycle; otherwise it waits on an answer. Status views list these apart from the working run.
 */
export async function listBlockedOnAnswer(
	env: Pick<Env, "DB">,
	instanceId: string,
	userId: string,
	repoId?: string,
): Promise<Array<{ runId: string; objective: string; question: string | null; taskId: string | null; answered: boolean; parkedSince: number | null }>> {
	const { results } = await env.DB.prepare(
		`SELECT r.run_id, r.objective, r.waiting_ask, r.parked_since,
		        EXISTS (SELECT 1 FROM coder_questions q WHERE q.run_id = r.run_id AND ${ANSWER_PENDING_SQL}) AS answered
		   FROM agent_loop_runs r LEFT JOIN coding_sessions s ON s.id = r.session_id
		  WHERE r.instance_id = ?1 AND r.user_id = ?2 AND r.status = 'running' AND r.waiting_reason = 'decision' AND r.checkout_released_at IS NOT NULL
		    AND (?3 IS NULL OR s.repo_id = ?3)
		  ORDER BY r.parked_since ASC`,
	)
		.bind(instanceId, userId, repoId ?? null)
		.all<{ run_id: string; objective: string; waiting_ask: string | null; parked_since: number | null; answered: number }>();
	return (results ?? []).map((r) => {
		const ask = parseWaitingAsk(r.waiting_ask);
		return { runId: r.run_id, objective: r.objective, question: ask?.question ?? null, taskId: ask?.taskId ?? null, answered: r.answered === 1, parkedSince: r.parked_since };
	});
}

/**
 * For each of these runs that has an answer recorded on its question and not yet applied — a person's,
 * the brain's, or its unresolved instruction — when that answer arrived (#1231). Status views say so: "waiting for your answer" is false once given.
 */
export async function answersPendingFor(env: Pick<Env, "DB">, runIds: string[]): Promise<Map<string, number>> {
	const ids = [...new Set(runIds)];
	const out = new Map<string, number>();
	// In chunks of 100 bound ids (D1's limit), never cut: a page can carry 200 runs.
	for (let i = 0; i < ids.length; i += 100) {
		const chunk = ids.slice(i, i + 100);
		const { results } = await env.DB.prepare(
			`SELECT q.run_id, MIN(COALESCE(q.answered_at, q.resolved_at)) AS at FROM coder_questions q
			  WHERE q.run_id IN (${chunk.map((_, j) => `?${j + 1}`).join(",")}) AND ${ANSWER_PENDING_SQL}
			  GROUP BY q.run_id`,
		)
			.bind(...chunk)
			.all<{ run_id: string; at: number | null }>();
		for (const r of results ?? []) out.set(r.run_id, r.at ?? 0);
	}
	return out;
}

/** #1236: the owner approved `steps` more iterations at the run's cap, so its ceiling grows by that much. */
export async function grantRunIterations(env: Pick<Env, "DB">, runId: string, steps: number): Promise<null> {
	await env.DB.prepare("UPDATE agent_loop_runs SET max_iterations = max_iterations + ?2 WHERE run_id = ?1 AND status = 'running'").bind(runId, steps).run();
	return null;
}
