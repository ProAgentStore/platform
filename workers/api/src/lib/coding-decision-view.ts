/**
 * The operator's view of a coordinator decision (#1743): one decision and what the platform did about it, joined by its `decisionId`, with the
 * evidence it had, the MCP call that carried the owner's answer, and every gap said out loud.
 *
 * Both readers — the Console's run timeline and MCP's `coding_loop_trace` — get THIS object from the one timeline route, so a decision id means the same
 * thing in both. It is built only from the stored, already-redacted records (`coding-decision-record.ts`) and a whitelist of the MCP audit's own
 * metadata: never a prompt, an instruction, private reasoning, a raw argument or a raw result.
 *
 * ── What a linked call can and cannot be
 *
 * The MCP audit (#1089) holds one event per MCP CLIENT tool call: its tool, outcome, request id, duration and a failure class from a fixed vocabulary.
 * The coordinator's own tool calls (`send_message`, `ask_owner`, `wait_for_job`, …) and the engine's are not MCP calls and are not in it — a decision's
 * receipt for those is the outcome's delivery receipt. So the only audit link a decision can carry is the call that delivered an owner's answer, by the
 * request id the answer was stored under, and only when the owner answered through MCP. Every other case says why there is no link, as a gap.
 *
 * ── States
 *
 *   running          decided, nothing done yet, and the run is still going
 *   outcome_missing  decided, and the run has ended without an outcome being recorded — said, never assumed to have succeeded
 *   ok / failed / unconfirmed / handed_off   what the outcome recorded; `unconfirmed` is "the platform could not confirm the delivery", not success
 */
import type { Env } from "../types.js";
import type { DecisionOutcome, DecisionRecord } from "./coding-decision-record.js";
import type { EvidenceRef } from "./coding-decision-types.js";
import { AUDIT_INDEX_PREFIX, readAuditPage } from "./mcp-audit-ledger.js";
import { redactSecrets } from "./redact.js";

export type DecisionState = "running" | "outcome_missing" | "ok" | "failed" | "unconfirmed" | "handed_off";

/** Why a link is missing, or what the view cannot say. A closed vocabulary: a reader can act on it. */
export type DecisionGap =
	| "no_outcome_yet"
	| "outcome_missing"
	| "no_reason_given"
	| "decision_record_unreadable"
	| "outcome_record_unreadable"
	| "decision_record_not_found"
	| "evidence_unknown"
	| "answer_not_in_prompt"
	| "answered_outside_mcp"
	| "mcp_call_not_in_audit"
	| "mcp_audit_window_not_reached"
	| "mcp_audit_unavailable"
	| "coordinator_tool_calls_not_in_mcp_audit";

export interface LinkedCall {
	/** The API correlation id the evidence recorded (`X-Request-Id`): matched against the audit event's `apiRequestId`, which `mcp_audit_log api_request_id` filters on. */
	requestId: string;
	/** The evidence item this call carried (an owner answer's question id). */
	evidenceId?: string;
	found: boolean;
	tool?: string;
	/** The audit's own outcome: completed, failed, denied, error, … */
	outcome?: string;
	at?: string;
	durationMs?: number;
	failureClass?: string;
	/** The audit event's own JSON-RPC id — a different id from `requestId`; shown so the two are never confused. */
	mcpRequestId?: string;
	gap?: DecisionGap;
}

export interface DecisionView {
	decisionId: string;
	seq: number | null;
	outcomeSeq: number | null;
	runId: string | null;
	round: number;
	at: number;
	action: string;
	reasonCode: string;
	reason: string | null;
	reasonSource: string;
	evidence: EvidenceRef[];
	instruction?: { bytes: number; digest: string };
	state: DecisionState;
	outcome: { state: string; at: number; receipt?: string; result?: string; durationMs?: number; error?: { class: string; message: string } } | null;
	linkedCalls: LinkedCall[];
	gaps: DecisionGap[];
	truncated?: true;
}

/** A feed event carrying a record, as `loadTimelineFeed` projects it. */
export interface DecisionFeedEvent {
	seq: number;
	type: string;
	decision?: unknown;
	decisionOutcome?: unknown;
	decisionMalformed?: true;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const KINDS = new Set(["objective", "standing_rules", "owner_answer", "owner_directives", "job_result", "resume_note", "scope_constraints"]);
const STATES = new Set(["included", "not_in_prompt", "absent", "unknown"]);

/** One evidence item, rebuilt field by field: anything not on the list is dropped. */
function evidenceItem(raw: unknown): EvidenceRef | null {
	const r = obj(raw);
	if (!r || !KINDS.has(str(r.kind)) || !STATES.has(str(r.state))) return null;
	const s = (k: string) => (typeof r[k] === "string" && r[k] ? { [k]: r[k] as string } : {});
	const n = (k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? { [k]: r[k] as number } : {});
	return { kind: r.kind as EvidenceRef["kind"], state: r.state as EvidenceRef["state"], ...s("id"), ...n("count"), ...n("bytes"), ...s("digest"), ...n("at"), ...s("via"), ...s("delivery"), ...s("requestId"), ...s("outcome"), ...s("detail") };
}

function readDecision(raw: unknown): DecisionRecord | null {
	const r = obj(raw);
	if (!r || !str(r.decisionId)) return null;
	return {
		v: 1,
		decisionId: str(r.decisionId),
		runId: str(r.runId) || null,
		round: num(r.round),
		at: num(r.at),
		action: str(r.action) as DecisionRecord["action"],
		reasonCode: str(r.reasonCode),
		reason: typeof r.reason === "string" ? r.reason : null,
		reasonSource: str(r.reasonSource) as DecisionRecord["reasonSource"],
		evidence: (Array.isArray(r.evidence) ? r.evidence : []).flatMap((e) => {
			const i = evidenceItem(e);
			return i ? [i] : [];
		}),
		...(obj(r.instruction) && typeof (r.instruction as Record<string, unknown>).bytes === "number" ? { instruction: { bytes: num((r.instruction as Record<string, unknown>).bytes), digest: str((r.instruction as Record<string, unknown>).digest) } } : {}),
		...(r.truncated === true ? { truncated: true as const } : {}),
	};
}

function readOutcome(raw: unknown): DecisionOutcome | null {
	const r = obj(raw);
	if (!r || !str(r.decisionId) || !str(r.state)) return null;
	const e = obj(r.error);
	return {
		v: 1,
		decisionId: str(r.decisionId),
		at: num(r.at),
		state: str(r.state) as DecisionOutcome["state"],
		...(str(r.receipt) ? { receipt: str(r.receipt) } : {}),
		...(str(r.result) ? { result: str(r.result) } : {}),
		...(typeof r.durationMs === "number" ? { durationMs: num(r.durationMs) } : {}),
		...(e && str(e.class) ? { error: { class: str(e.class), message: str(e.message) } } : {}),
	};
}

/** Look one MCP call up in the OWNER's own audit ledger by the API correlation id its platform requests carried (its `apiRequestId`), inside a window around when the answer was given. Bounded; never raw. */
export async function findAuditedCall(
	env: Pick<Env, "OAUTH_KV">,
	userId: string,
	requestId: string,
	aroundMs: number | undefined,
): Promise<Omit<LinkedCall, "requestId" | "evidenceId">> {
	const kv = env.OAUTH_KV;
	if (!kv) return { found: false, gap: "mcp_audit_unavailable" };
	const WINDOW_BEFORE = 120_000;
	const WINDOW_AFTER = 600_000;
	const filter = aroundMs ? { since: aroundMs - WINDOW_BEFORE, until: aroundMs + WINDOW_AFTER } : {};
	try {
		let cursor: string | undefined;
		for (let page = 0; page < 3; page++) {
			const res = await readAuditPage(kv, { prefix: `${AUDIT_INDEX_PREFIX}${userId}:`, limit: 100, apiRequestId: requestId, ...filter, ...(cursor ? { cursor } : {}) });
			const hit = res.events[0] as Record<string, unknown> | undefined;
			if (hit) {
				const redacted = redactSecrets(hit) as Record<string, unknown>;
				return {
					found: true,
					tool: str(redacted.tool),
					outcome: str(redacted.action),
					...(str(redacted.time) ? { at: str(redacted.time) } : {}),
					...(typeof redacted.durationMs === "number" ? { durationMs: redacted.durationMs } : {}),
					...(str(redacted.failureClass) ? { failureClass: str(redacted.failureClass) } : {}),
					...(typeof redacted.requestId === "string" || typeof redacted.requestId === "number" ? { mcpRequestId: String(redacted.requestId) } : {}),
				};
			}
			if (!res.nextCursor) return { found: false, gap: "mcp_call_not_in_audit" };
			cursor = res.nextCursor;
		}
		return { found: false, gap: "mcp_audit_window_not_reached" };
	} catch {
		return { found: false, gap: "mcp_audit_unavailable" };
	}
}

/** Fetch the partner row (decision for an outcome, outcome for a decision) a page did not carry. Null when there is none. */
async function partnerRow(env: Pick<Env, "DB">, sessionId: string, type: "decision" | "decision_outcome", decisionId: string): Promise<{ seq: number; content: string } | null> {
	try {
		return await env.DB.prepare("SELECT seq, content FROM coding_timeline WHERE session_id = ?1 AND type = ?2 AND json_extract(content, '$.decisionId') = ?3 ORDER BY seq ASC LIMIT 1")
			.bind(sessionId, type, decisionId)
			.first<{ seq: number; content: string }>();
	} catch {
		return null;
	}
}

const MAX_PARTNER_LOOKUPS = 60;
const MAX_LINK_LOOKUPS = 6;

export interface DecisionViewArgs {
	sessionId: string;
	userId: string;
	/** The page's events (or the one decision asked for): the decision and outcome rows on it. */
	events: DecisionFeedEvent[];
	/** Is the run still going? A decision with no outcome is `running` while it is, `outcome_missing` once it is not. */
	runActive: boolean;
	/** Only the decisions asked for (by id), else every one on the page. */
	only?: string;
}

/** The joined views for the decisions on a page, oldest first. Each decision appears once, with its outcome and links, whichever page its parts are on. */
export async function decisionViews(env: Pick<Env, "DB" | "OAUTH_KV">, args: DecisionViewArgs): Promise<DecisionView[]> {
	const byId = new Map<string, { decision?: DecisionRecord; decisionSeq?: number; outcome?: DecisionOutcome; outcomeSeq?: number; badDecision?: boolean; badOutcome?: boolean }>();
	const slot = (id: string) => {
		const found = byId.get(id);
		if (found) return found;
		const fresh = {};
		byId.set(id, fresh);
		return fresh;
	};
	for (const ev of args.events) {
		if (ev.type === "decision") {
			const d = readDecision(ev.decision);
			if (!d) continue; // a damaged row has no id to join on; the feed itself flags it as `decisionMalformed`
			Object.assign(slot(d.decisionId), { decision: d, decisionSeq: ev.seq });
		} else if (ev.type === "decision_outcome") {
			const o = readOutcome(ev.decisionOutcome);
			if (!o) continue;
			Object.assign(slot(o.decisionId), { outcome: o, outcomeSeq: ev.seq });
		}
	}
	if (args.only) for (const id of [...byId.keys()]) if (id !== args.only) byId.delete(id);
	if (args.only && !byId.has(args.only)) slot(args.only);
	let lookups = 0;
	for (const [id, s] of byId) {
		if (!s.decision && lookups < MAX_PARTNER_LOOKUPS) {
			lookups++;
			const row = await partnerRow(env, args.sessionId, "decision", id);
			if (row) {
				try {
					const d = readDecision(JSON.parse(row.content));
					if (d) Object.assign(s, { decision: d, decisionSeq: row.seq });
					else s.badDecision = true;
				} catch {
					s.badDecision = true;
				}
			}
		}
		if (!s.outcome && lookups < MAX_PARTNER_LOOKUPS) {
			lookups++;
			const row = await partnerRow(env, args.sessionId, "decision_outcome", id);
			if (row) {
				try {
					const o = readOutcome(JSON.parse(row.content));
					if (o) Object.assign(s, { outcome: o, outcomeSeq: row.seq });
					else s.badOutcome = true;
				} catch {
					s.badOutcome = true;
				}
			}
		}
	}
	const views: DecisionView[] = [];
	let linkBudget = MAX_LINK_LOOKUPS;
	for (const [id, s] of byId) {
		const gaps: DecisionGap[] = [];
		const d = s.decision;
		if (!d) {
			// An outcome whose decision cannot be found or read: said, with the little that is known.
			gaps.push(s.badDecision ? "decision_record_unreadable" : "decision_record_not_found");
			views.push({
				decisionId: id,
				seq: null,
				outcomeSeq: s.outcomeSeq ?? null,
				runId: null,
				round: 0,
				at: s.outcome?.at ?? 0,
				action: "unknown",
				reasonCode: "unknown",
				reason: null,
				reasonSource: "absent",
				evidence: [],
				state: s.outcome ? (s.outcome.state as DecisionState) : args.runActive ? "running" : "outcome_missing",
				outcome: s.outcome ? outcomeView(s.outcome) : null,
				linkedCalls: [],
				gaps,
			});
			continue;
		}
		const state: DecisionState = s.outcome ? (s.outcome.state as DecisionState) : args.runActive ? "running" : "outcome_missing";
		if (!s.outcome) gaps.push(s.badOutcome ? "outcome_record_unreadable" : args.runActive ? "no_outcome_yet" : "outcome_missing");
		if (d.reasonSource === "absent") gaps.push("no_reason_given");
		if (d.evidence.some((e) => e.state === "unknown")) gaps.push("evidence_unknown");
		const linkedCalls: LinkedCall[] = [];
		for (const e of d.evidence) {
			if (e.kind !== "owner_answer") continue;
			if (e.state === "not_in_prompt" && !gaps.includes("answer_not_in_prompt")) gaps.push("answer_not_in_prompt");
			if (!e.requestId) {
				// The answer did not come through a call this store could name: a console answer, or one recorded before request ids were kept.
				if (e.id && e.via && e.via !== "mcp" && !gaps.includes("answered_outside_mcp")) gaps.push("answered_outside_mcp");
				continue;
			}
			if (e.via && e.via !== "mcp") {
				linkedCalls.push({ requestId: e.requestId, ...(e.id ? { evidenceId: e.id } : {}), found: false, gap: "answered_outside_mcp" });
				if (!gaps.includes("answered_outside_mcp")) gaps.push("answered_outside_mcp");
				continue;
			}
			if (linkBudget <= 0) {
				linkedCalls.push({ requestId: e.requestId, ...(e.id ? { evidenceId: e.id } : {}), found: false, gap: "mcp_audit_window_not_reached" });
				continue;
			}
			linkBudget--;
			const found = await findAuditedCall(env, args.userId, e.requestId, e.at);
			linkedCalls.push({ requestId: e.requestId, ...(e.id ? { evidenceId: e.id } : {}), ...found });
			if (found.gap && !gaps.includes(found.gap)) gaps.push(found.gap);
		}
		// What no decision can carry, stated once so a reader does not look for it: the coordinator's own tool calls are not MCP calls.
		gaps.push("coordinator_tool_calls_not_in_mcp_audit");
		views.push(
			redactSecrets({
				decisionId: d.decisionId,
				seq: s.decisionSeq ?? null,
				outcomeSeq: s.outcomeSeq ?? null,
				runId: d.runId,
				round: d.round,
				at: d.at,
				action: d.action,
				reasonCode: d.reasonCode,
				reason: d.reason,
				reasonSource: d.reasonSource,
				evidence: d.evidence,
				...(d.instruction ? { instruction: d.instruction } : {}),
				state,
				outcome: s.outcome ? outcomeView(s.outcome) : null,
				linkedCalls,
				gaps,
				...(d.truncated ? { truncated: true as const } : {}),
			}) as DecisionView,
		);
	}
	return views.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) || a.at - b.at);
}

function outcomeView(o: DecisionOutcome): NonNullable<DecisionView["outcome"]> {
	return { state: o.state, at: o.at, ...(o.receipt ? { receipt: o.receipt } : {}), ...(o.result ? { result: o.result } : {}), ...(o.durationMs !== undefined ? { durationMs: o.durationMs } : {}), ...(o.error ? { error: o.error } : {}) };
}
