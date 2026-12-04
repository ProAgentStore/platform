/**
 * Evidence-linked decision records for the coding orchestrator (#1743).
 *
 * ── The gap
 *
 * On #1736 an owner's answer was recorded and the run resumed, and the orchestrator then reran a finished baseline and asked the same questions.
 * The trace showed the short `learned` note and the instruction it sent; the prompt telemetry showed section NAMES and sizes. Nothing said whether the
 * answer was in front of the coordinator when it chose, so "the answer was left out of the prompt" and "the answer was there and disregarded" read the same.
 *
 * ── What one record is
 *
 * One `decision` row per significant coordinator decision, written by the SAME journalled step that made it (no second model call, and a replay does
 * not run the body again), and one `decision_outcome` row for what the platform then did. Joined by `decisionId`, both append-only so a live poller never
 * misses an update:
 *
 *   decision  — the selected action and a reason CODE (derived from platform facts, never from the model), an operator-facing reason SUMMARY the
 *               brain gave with its tool call (bounded, redacted; absent is recorded as absent, never reconstructed), and the EVIDENCE the coordinator
 *               actually received: each item is `included`, `not_in_prompt` (it exists but this prompt does not carry it), `absent` or `unknown` —
 *               with ids, sizes and a short digest, never the text.
 *   outcome   — what the platform did (the delivery receipt, the loop's result) and whether it worked; a failure carries a classified, redacted error.
 *
 * Evidence is read from what the prompt is BUILT from (the goal's own fields, the question store), so it is structural, not a text search of the prompt.
 *
 * Never stored: private reasoning, the prompt, instruction or terminal text, or a secret. The MCP call that delivered an owner's answer is LINKED by its
 * request id (#1089's audit holds its tool, duration and outcome: read `mcp_audit_log` with that `request_id`), not copied.
 */
import type { Env } from "../types.js";
import type { EvidenceRef } from "./coding-decision-types.js";
export type { EvidenceKind, EvidenceRef, EvidenceState } from "./coding-decision-types.js";
import { type CodingTraceCtx, traceCodingRun } from "./coding-run-trace.js";
import { clipMarked } from "./clip-marked.js";
import { maskPaneText } from "./pane-mask.js";
import { redactSecrets, redactText } from "./redact.js";
import { appendTimeline } from "./coding-timeline.js";

export const DECISION_RECORD_VERSION = 1;
/** A record is bounded: past this it drops detail, then evidence, and says so (`truncated`). */
export const DECISION_MAX_CHARS = 3_000;
export const REASON_MAX_CHARS = 280;
/** How many answered questions one record lists. */
export const MAX_ANSWERS = 8;

export type DecisionActionKind =
	| "send_instruction"
	| "wait_job"
	| "wait_reset"
	| "ask_owner"
	| "request_human"
	| "finish_done"
	| "finish_failed"
	| "report_cap"
	| "cancelled"
	| "no_action";

export interface DecisionRecord {
	v: typeof DECISION_RECORD_VERSION;
	decisionId: string;
	runId: string | null;
	round: number;
	at: number;
	action: DecisionActionKind;
	/** Why, as a platform-derived CODE (resumed_with_owner_answer, continue_work, …). Never the model's words. */
	reasonCode: string;
	/** Why, as the brain summarised it for an operator with its tool call. Null when it gave none — recorded as absent, not made up. */
	reason: string | null;
	reasonSource: "tool_reason" | "tool_why" | "absent";
	evidence: EvidenceRef[];
	/** The instruction sent, as a size and digest only. */
	instruction?: { bytes: number; digest: string };
	truncated?: true;
}

export type OutcomeState = "ok" | "unconfirmed" | "failed" | "handed_off";

export interface DecisionOutcome {
	v: typeof DECISION_RECORD_VERSION;
	decisionId: string;
	at: number;
	state: OutcomeState;
	/** The delivery receipt for an instruction: accepted, predecessor, unknown (the reply was lost) or conflict. */
	receipt?: string;
	/** What the loop's round ended on when the decision was not an instruction (done, needs_input, waiting_job, …). */
	result?: string;
	durationMs?: number;
	error?: { class: string; message: string };
}

const enc = new TextEncoder();

/** First 12 hex of a SHA-256: a version, not content. */
export async function digest12(text: string): Promise<string> {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
	return Array.from(h.subarray(0, 6), (b) => b.toString(16).padStart(2, "0")).join(""); // 6 bytes = 12 hex
}

/** Control characters out (a char-code filter: Biome forbids them in a regex), whitespace collapsed to single spaces. */
const flat = (t: string): string => Array.from(t, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("").replace(/\s+/g, " ").trim();

/** One bounded, redacted line: secret shapes masked, a pane's own secret forms masked, control characters out, cut with a marker. */
export function safeLine(value: unknown, max = REASON_MAX_CHARS): string {
	const s = typeof value === "string" ? value : "";
	// The cut marker is itself multi-line, so the clip comes first and the flattening after: a stored reason is always one line.
	return flat(clipMarked(flat(redactText(maskPaneText(s))), max));
}

/** What a decision was, from the decision itself. */
export function actionOf(d: {
	action?: { kind?: string };
	finish?: { status: "done" | "failed" };
	stuck?: unknown;
	needsInput?: unknown;
	waitUntil?: unknown;
	waitJob?: unknown;
	cancelled?: unknown;
	capSummary?: unknown;
}): DecisionActionKind {
	if (d.cancelled) return "cancelled";
	if (d.finish) return d.finish.status === "done" ? "finish_done" : "finish_failed";
	if (d.waitJob) return "wait_job";
	if (d.waitUntil) return "wait_reset";
	if (d.stuck) return "request_human";
	if (d.needsInput) return "ask_owner";
	if (d.capSummary) return "report_cap";
	if (d.action) return "send_instruction";
	return "no_action";
}

/** The operator-facing reason the brain gave WITH its tool call: its own `reason`, else the tool's `why`. Null when it gave neither. */
export function reasonOf(d: {
	reason?: string;
	waitJob?: { why?: string };
	waitUntil?: { why?: string };
	stuck?: { why?: string };
	needsInput?: { why?: string };
	finish?: { detail?: string };
}): { reason: string | null; source: DecisionRecord["reasonSource"] } {
	const explicit = typeof d.reason === "string" ? safeLine(d.reason) : "";
	if (explicit) return { reason: explicit, source: "tool_reason" };
	const why = d.waitJob?.why ?? d.waitUntil?.why ?? d.stuck?.why ?? d.needsInput?.why ?? d.finish?.detail;
	const line = typeof why === "string" ? safeLine(why) : "";
	return line ? { reason: line, source: "tool_why" } : { reason: null, source: "absent" };
}

/** What started this round, from platform facts: what the run was handed on resuming. */
export type RoundTrigger = "owner_answer" | "job_result" | "engine_wait_over" | "first_step" | "continued";

export function triggerOf(goal: { evidence?: EvidenceRef[]; resumeNote?: string; userHint?: string }, stepsSoFar: number): RoundTrigger {
	if (goal.evidence?.some((e) => e.kind === "owner_answer" && e.state === "included")) return "owner_answer";
	if (goal.evidence?.some((e) => e.kind === "job_result")) return "job_result";
	if (goal.resumeNote) return "engine_wait_over";
	return stepsSoFar === 0 ? "first_step" : "continued";
}

/** The reason CODE: the action and what the round began with. A closed vocabulary; the model never writes it. */
export function reasonCodeFor(action: DecisionActionKind, trigger: RoundTrigger): string {
	if (action === "send_instruction") {
		return trigger === "owner_answer" ? "resumed_with_owner_answer" : trigger === "job_result" ? "resumed_with_job_result" : trigger === "engine_wait_over" ? "resumed_after_wait" : trigger === "first_step" ? "first_instruction" : "continue_work";
	}
	return action;
}

/** An answered question on the run, as the question store holds it. */
export interface AnswerFact {
	id: string;
	answeredAt: number;
	appliedAt: number | null;
	via: string | null;
	requestId: string | null;
}

/**
 * The questions this run was answered, from the question store. Null when it cannot be read (`unknown`, not `absent`).
 * The request id is the one the answer's own HTTP call ran under — the key into the owner's MCP audit (`GET /v1/mcp-audit?request_id=`), not a copy of it.
 */
export async function loadAnswerFacts(env: Env, runId: string | null, sessionId: string): Promise<AnswerFact[] | null> {
	try {
		const { results } = await env.DB.prepare(
			"SELECT id, answered_at, applied_at, answered_via, history FROM coder_questions WHERE (run_id = ?1 OR (run_id IS NULL AND session_id = ?2)) AND answered_at IS NOT NULL ORDER BY answered_at DESC LIMIT ?3",
		)
			.bind(runId, sessionId, MAX_ANSWERS)
			.all<{ id: string; answered_at: number; applied_at: number | null; answered_via: string | null; history: string | null }>();
		return (results ?? []).map((r) => {
			let rid: string | null = null;
			try {
				const h = JSON.parse(r.history ?? "[]") as Array<{ note?: string; rid?: string }>;
				for (const line of h) if (typeof line.rid === "string" && /^answered|^answer revised/.test(line.note ?? "")) rid = line.rid;
			} catch {
				rid = null;
			}
			return { id: r.id, answeredAt: Number(r.answered_at), appliedAt: r.applied_at === null ? null : Number(r.applied_at), via: r.answered_via, requestId: rid };
		});
	} catch {
		return null;
	}
}

/** What was decided, as a record: platform facts, a bounded redacted reason, the evidence manifest. No instruction text — a size and digest. */
export async function buildDecisionRecord(
	env: Env,
	args: { decisionId: string; runId: string | null; sessionId: string; round: number; stepsSoFar: number; goal: Parameters<typeof buildEvidence>[0] & { userHint?: string }; decision: Parameters<typeof actionOf>[0] & Parameters<typeof reasonOf>[0] & { action?: { kind?: string; text?: string } }; now?: number },
): Promise<DecisionRecord> {
	const action = actionOf(args.decision);
	const { reason, source } = reasonOf(args.decision);
	const answers = await loadAnswerFacts(env, args.runId, args.sessionId);
	const evidence = await buildEvidence(args.goal, answers);
	const text = args.decision.action?.kind === "message" ? (args.decision.action.text ?? "") : "";
	return {
		v: DECISION_RECORD_VERSION,
		decisionId: args.decisionId,
		runId: args.runId,
		round: args.round,
		at: args.now ?? Date.now(),
		action,
		reasonCode: reasonCodeFor(action, triggerOf(args.goal, args.stepsSoFar)),
		reason,
		reasonSource: source,
		evidence,
		...(text ? { instruction: { bytes: text.length, digest: await digest12(text) } } : {}),
	};
}

/**
 * The evidence a decision actually had, built from the goal's own fields and the questions the run was answered. `answers` is null when the question
 * store could not be read: the answers are then `unknown`, not `absent` — an unread record is not an empty one.
 */
export async function buildEvidence(goal: {
	objective: string;
	standingInstructions?: string;
	ownerDirectives?: Array<{ at: number; text?: string; questionId?: string }>;
	scopeConstraints?: unknown[];
	resumeNote?: string;
	evidence?: EvidenceRef[];
}, answers: AnswerFact[] | null): Promise<EvidenceRef[]> {
	const out: EvidenceRef[] = [];
	out.push({ kind: "objective", state: goal.objective ? "included" : "absent", bytes: goal.objective.length, ...(goal.objective ? { digest: await digest12(goal.objective) } : {}) });
	const rules = goal.standingInstructions ?? "";
	out.push({ kind: "standing_rules", state: rules ? "included" : "absent", ...(rules ? { bytes: rules.length, digest: await digest12(rules) } : {}) });
	const directives = goal.ownerDirectives ?? [];
	out.push({ kind: "owner_directives", state: directives.length ? "included" : "absent", count: directives.length, ...(directives.length ? { at: directives[directives.length - 1].at } : {}) });
	out.push({ kind: "scope_constraints", state: goal.scopeConstraints?.length ? "included" : "absent", count: goal.scopeConstraints?.length ?? 0 });
	// What the platform put in front of THIS round: an answer as the one-round hint, a finished job's result, a platform note.
	const handed = goal.evidence ?? [];
	for (const e of handed) if (e.kind !== "owner_answer") out.push(e);
	if (goal.resumeNote && !handed.some((e) => e.kind === "job_result")) out.push({ kind: "resume_note", state: "included", bytes: goal.resumeNote.length, digest: await digest12(goal.resumeNote) });
	if (answers === null) {
		out.push({ kind: "owner_answer", state: "unknown", detail: "the run's answered questions could not be read" });
		// What the platform itself handed this round is known whether or not the question store could be read.
		for (const e of handed) if (e.kind === "owner_answer") out.push(e);
	} else if (!answers.length && !handed.some((e) => e.kind === "owner_answer")) {
		out.push({ kind: "owner_answer", state: "absent" });
	} else {
		// An applied answer rides every decision as a directive (#1389): in the prompt, by that door.
		const viaDirective = new Set(directives.flatMap((d) => (d.questionId ? [d.questionId] : [])));
		const given = new Map(handed.filter((e) => e.kind === "owner_answer" && e.id).map((e) => [e.id as string, e]));
		const seen = new Set<string>();
		for (const a of answers.filter((_, i) => i < MAX_ANSWERS)) {
			seen.add(a.id);
			const h = given.get(a.id);
			out.push({
				kind: "owner_answer",
				// `included` only when this round's prompt really carries it; an answer that exists but is not in this prompt says so.
				state: h || viaDirective.has(a.id) ? "included" : "not_in_prompt",
				id: a.id,
				at: a.answeredAt,
				...(a.via ? { via: a.via } : {}),
				...(h?.delivery ? { delivery: h.delivery } : viaDirective.has(a.id) ? { delivery: "directive" } : {}),
				...(a.requestId ? { requestId: a.requestId } : {}),
				...(a.appliedAt === null ? { detail: "recorded, not yet applied by a run" } : {}),
			});
		}
		// Handed to the prompt but not found on the run's own questions (another run's answer, or the read raced): still said, not dropped.
		for (const [id, e] of given) if (!seen.has(id)) out.push(e);
		for (const e of handed) if (e.kind === "owner_answer" && !e.id) out.push(e);
	}
	return out;
}

/** A record's compact JSON, bounded: detail goes first, then evidence beyond the essentials, and `truncated` says so. Redacted before it is bounded. */
export function recordJson(rec: DecisionRecord | DecisionOutcome): string {
	const safe = redactSecrets(rec) as DecisionRecord | DecisionOutcome;
	let json = JSON.stringify(safe);
	if (json.length <= DECISION_MAX_CHARS || !("evidence" in safe)) return clipMarked(json, DECISION_MAX_CHARS);
	const slim: DecisionRecord = { ...safe, evidence: safe.evidence.map(({ detail: _detail, ...rest }) => rest), truncated: true };
	json = JSON.stringify(slim);
	while (json.length > DECISION_MAX_CHARS && slim.evidence.length > 3) {
		slim.evidence = slim.evidence.filter((_, i) => i < slim.evidence.length - 1);
		json = JSON.stringify(slim);
	}
	return clipMarked(json, DECISION_MAX_CHARS);
}

export interface DecisionCtx extends CodingTraceCtx {
	/** The coding session's timeline owner — same ids as the trace context. */
}

/** Is a record with this id already on the session's timeline? A replay or a retried step must not write it twice. */
async function exists(env: Env, sessionId: string, type: "decision" | "decision_outcome", decisionId: string): Promise<boolean> {
	const row = await env.DB.prepare("SELECT 1 AS x FROM coding_timeline WHERE session_id = ?1 AND type = ?2 AND json_extract(content, '$.decisionId') = ?3 LIMIT 1")
		.bind(sessionId, type, decisionId)
		.first<{ x: number }>()
		.catch(() => null);
	return Boolean(row);
}

/** One line a person reads in the trace. */
export function describeDecision(r: DecisionRecord): string {
	const states = new Map<string, number>();
	for (const e of r.evidence) states.set(e.state, (states.get(e.state) ?? 0) + 1);
	const answer = r.evidence.filter((e) => e.kind === "owner_answer");
	const answers = answer.length ? ` owner answers: ${answer.map((e) => `${e.id ?? "none"}=${e.state}`).join(", ")};` : "";
	return `Decision ${r.action} (${r.reasonCode}):${r.reason ? ` ${r.reason}` : " no reason was given;"}${answers} evidence ${[...states].map(([k, v]) => `${v} ${k}`).join(", ")}.`;
}

/** Record a decision. Best-effort and idempotent per `decisionId`: instrumentation never costs the run, and a replay writes nothing twice. */
export async function recordDecision(env: Env, ctx: DecisionCtx, rec: DecisionRecord): Promise<void> {
	try {
		if (await exists(env, ctx.sessionId, "decision", rec.decisionId)) return;
		await appendTimeline(env, { sessionId: ctx.sessionId, instanceId: ctx.instanceId, userId: ctx.userId, type: "decision", content: recordJson(rec) });
		await traceCodingRun(env, ctx, "coding.run.decision", describeDecision(rec), { decisionId: rec.decisionId, round: rec.round, action: rec.action, reasonCode: rec.reasonCode, reasonSource: rec.reasonSource });
	} catch {
		// The record is evidence of the decision, never the decision.
	}
}

/** Record what the platform did about a decision. Same rules: best-effort, one per `decisionId`. */
export async function recordDecisionOutcome(env: Env, ctx: DecisionCtx, out: DecisionOutcome): Promise<void> {
	try {
		if (await exists(env, ctx.sessionId, "decision_outcome", out.decisionId)) return;
		const safe: DecisionOutcome = { ...out, ...(out.error ? { error: { class: safeLine(out.error.class, 60), message: safeLine(out.error.message, 200) } } : {}) };
		await appendTimeline(env, { sessionId: ctx.sessionId, instanceId: ctx.instanceId, userId: ctx.userId, type: "decision_outcome", content: recordJson(safe) });
		await traceCodingRun(env, ctx, "coding.run.decision_outcome", `Decision ${out.decisionId} outcome: ${out.state}${out.receipt ? ` (receipt ${out.receipt})` : ""}${out.result ? ` (${out.result})` : ""}${safe.error ? ` — ${safe.error.class}` : ""}.`, { decisionId: out.decisionId, state: out.state });
	} catch {
		// As above.
	}
}
