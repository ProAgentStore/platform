/**
 * A coordinator decision as an operator reads it (#1743) — what the Console shows, kept pure.
 *
 * The shapes are the API's `DecisionView` (`workers/api/src/lib/coding-decision-view.ts`), the same object MCP's `coding_loop_trace` returns, so a decision
 * id means the same thing in both. Nothing here fetches or renders: it only turns that object into words, so what is said about a state, a gap or a
 * linked call is testable and cannot drift between places.
 */
export type DecisionState = "running" | "outcome_missing" | "ok" | "failed" | "unconfirmed" | "handed_off";
export type EvidenceState = "included" | "not_in_prompt" | "absent" | "unknown";

export interface DecisionEvidence {
	kind: string;
	state: EvidenceState;
	id?: string;
	count?: number;
	bytes?: number;
	digest?: string;
	at?: number;
	via?: string;
	delivery?: string;
	requestId?: string;
	outcome?: string;
	detail?: string;
}

export interface DecisionLinkedCall {
	requestId: string;
	evidenceId?: string;
	found: boolean;
	tool?: string;
	outcome?: string;
	at?: string;
	durationMs?: number;
	failureClass?: string;
	mcpRequestId?: string;
	gap?: string;
}

export interface DecisionView {
	decisionId: string;
	seq: number | null;
	runId: string | null;
	round: number;
	at: number;
	action: string;
	reasonCode: string;
	reason: string | null;
	reasonSource: string;
	evidence: DecisionEvidence[];
	instruction?: { bytes: number; digest: string };
	state: DecisionState;
	outcome: { state: string; at: number; receipt?: string; result?: string; durationMs?: number; error?: { class: string; message: string } } | null;
	linkedCalls: DecisionLinkedCall[];
	gaps: string[];
	truncated?: true;
}

/** `GET …/coding/timeline?decision_id=` — the one-decision read: the same joined object MCP returns. */
export interface DecisionsResponse {
	runId: string | null;
	sessionId: string;
	decisions: DecisionView[];
}

/** `GET …/coding/timeline?decisions_only=1` — a page of the session's decisions, each joined with its outcome. Pages by `since` (forward) with `nextSeq`. */
export interface DecisionsPage {
	sessionId: string;
	sessionStatus: string;
	decisions: DecisionView[];
	nextSeq: number;
	hasMore: boolean;
}

/** A coding run's card is `csess-<sessionId>`; any other card has no session this read can name. */
export function sessionIdOfCard(taskId: string | undefined): string | null {
	if (!taskId?.startsWith("csess-") || taskId.length <= "csess-".length) return null;
	return taskId.slice("csess-".length);
}

/** The decisions page for a session, from a cursor: what the run page reads, so decisions made before their card lines existed still show. */
export const decisionsPagePath = (instanceId: string, sessionId: string, since: number, limit = 50): string =>
	`/v1/instances/${instanceId}/coding/timeline?session_id=${encodeURIComponent(sessionId)}&decisions_only=1&since=${since}&limit=${limit}`;

/** The newest read of a decision replaces an older one: a decision first seen `running` is replaced when its outcome arrives. */
export function mergeDecisions(prev: ReadonlyMap<string, DecisionView>, next: readonly DecisionView[]): Map<string, DecisionView> {
	const out = new Map(prev);
	for (const d of next) out.set(d.decisionId, d);
	return out;
}

/** One log line for a joined decision, in the Action log's own shape (status, time, words). */
export function decisionLogLine(d: DecisionView): { id: string; ts: string; status: "running" | "ok" | "error" | "skipped"; summary: string } {
	const status = d.state === "failed" ? "error" : d.state === "running" ? "running" : d.state === "unconfirmed" || d.state === "outcome_missing" ? "skipped" : "ok";
	return { id: `decision:${d.decisionId}`, ts: new Date(d.at).toISOString(), status, summary: `${ACTION_LABEL[d.action] ?? d.action} (${d.reasonCode}) — ${STATE_LABEL[d.state].label}` };
}

export type Tone = "running" | "ok" | "error" | "warn" | "muted";

/** One word for the state, and how it should look. `unconfirmed` and `outcome_missing` are never styled as success. */
export const STATE_LABEL: Record<DecisionState, { label: string; tone: Tone; icon: string }> = {
	running: { label: "In progress — no outcome yet", tone: "running", icon: "⏳" },
	outcome_missing: { label: "Outcome missing — the run ended without recording one", tone: "warn", icon: "❓" },
	ok: { label: "Done", tone: "ok", icon: "✓" },
	failed: { label: "Failed", tone: "error", icon: "✕" },
	unconfirmed: { label: "Unconfirmed — the platform could not confirm it was delivered", tone: "warn", icon: "❓" },
	handed_off: { label: "Handed off — the run stopped or is waiting here", tone: "muted", icon: "⏸" },
};

export const ACTION_LABEL: Record<string, string> = {
	send_instruction: "Sent an instruction to the coding engine",
	wait_job: "Parked on a background job",
	wait_reset: "Waited for the engine's usage limit to reset",
	ask_owner: "Asked the owner",
	request_human: "Asked for a person to take over",
	finish_done: "Marked the run done",
	finish_failed: "Ended the run as failed",
	report_cap: "Reported the iteration cap",
	cancelled: "Stopped (cancelled)",
	no_action: "Chose no action",
};

export const EVIDENCE_KIND_LABEL: Record<string, string> = {
	objective: "Objective",
	standing_rules: "Standing rules",
	owner_answer: "Owner's answer",
	owner_directives: "Owner directives",
	job_result: "Background job result",
	resume_note: "Resume note",
	scope_constraints: "Scope constraints",
};

export const EVIDENCE_STATE_LABEL: Record<EvidenceState, { label: string; tone: Tone }> = {
	included: { label: "In the prompt", tone: "ok" },
	not_in_prompt: { label: "Exists, but NOT in this prompt", tone: "warn" },
	absent: { label: "None", tone: "muted" },
	unknown: { label: "Unknown — could not be read", tone: "warn" },
};

/** What each gap means, in words an operator can act on. Unknown codes are shown as written, never hidden. */
export const GAP_LABEL: Record<string, string> = {
	no_outcome_yet: "No outcome yet: the platform has not finished acting on this decision.",
	outcome_missing: "No outcome was recorded, and the run has ended. Do not read this as success.",
	no_reason_given: "The coordinator gave no reason with this decision. None has been reconstructed.",
	decision_record_unreadable: "The stored decision record could not be read.",
	outcome_record_unreadable: "The stored outcome record could not be read.",
	decision_record_not_found: "An outcome exists but its decision record was not found.",
	evidence_unknown: "Some evidence could not be read, so it is shown as unknown rather than guessed.",
	answer_not_in_prompt: "An owner's answer exists on this run but was not in this decision's prompt.",
	answered_outside_mcp: "The owner answered outside MCP, so there is no MCP call to link.",
	mcp_call_not_in_audit: "The linked MCP call was not found in the audit ledger.",
	mcp_audit_window_not_reached: "The audit ledger was not searched far enough to find the linked call.",
	mcp_audit_unavailable: "The MCP audit ledger could not be read.",
	coordinator_tool_calls_not_in_mcp_audit: "The coordinator's own tool calls are not MCP calls, so they are not in the MCP audit; the outcome's receipt is the record.",
};

export const gapText = (gap: string): string => GAP_LABEL[gap] ?? gap;

/** A one-line description of one evidence row. Ids and sizes only: no text exists to show. */
export function evidenceLine(e: DecisionEvidence): string {
	const bits: string[] = [];
	if (e.id) bits.push(`id ${e.id}`);
	if (typeof e.count === "number") bits.push(`${e.count} item${e.count === 1 ? "" : "s"}`);
	if (typeof e.bytes === "number") bits.push(`${e.bytes} bytes`);
	if (e.via) bits.push(`via ${e.via}`);
	if (e.delivery) bits.push(`delivered as ${e.delivery.replace(/_/g, " ")}`);
	if (e.outcome) bits.push(`outcome ${e.outcome}`);
	if (e.digest) bits.push(`digest ${e.digest}`);
	if (e.detail) bits.push(e.detail);
	return bits.join(" · ");
}

/** One line for a linked MCP call: what it was, how it ended — or exactly why there is none. */
export function linkedCallLine(c: DecisionLinkedCall): string {
	if (!c.found) return `API request ${c.requestId}: no MCP call linked — ${gapText(c.gap ?? "mcp_call_not_in_audit")}`;
	const bits = [c.tool ?? "an MCP tool", c.outcome ? `outcome ${c.outcome}` : "", c.failureClass ? `failure class ${c.failureClass}` : "", typeof c.durationMs === "number" ? `${c.durationMs} ms` : ""].filter(Boolean);
	return `API request ${c.requestId}: ${bits.join(" · ")}`;
}

export const linkedCallTone = (c: DecisionLinkedCall): Tone => (!c.found ? "warn" : c.outcome === "completed" || c.outcome === "dry_run" ? "ok" : "error");

/** The outcome as one line: the receipt or result, the time it took, and the classified error when it failed. */
export function outcomeLine(d: Pick<DecisionView, "outcome" | "state">): string {
	const o = d.outcome;
	if (!o) return STATE_LABEL[d.state].label;
	const bits = [o.receipt ? `delivery receipt: ${o.receipt}` : "", o.result ? `round ended: ${o.result}` : "", typeof o.durationMs === "number" ? `${o.durationMs} ms` : ""].filter(Boolean);
	const err = o.error ? `${o.error.class}${o.error.message ? ` — ${o.error.message}` : ""}` : "";
	return [STATE_LABEL[d.state].label, ...bits, err].filter(Boolean).join(" · ");
}

/** An action entry's `ref` is `<sessionId>~<decisionId>`; anything else is not a decision this viewer can open. */
export function parseDecisionRef(ref: string | undefined): { sessionId: string; decisionId: string } | null {
	if (!ref) return null;
	const at = ref.indexOf("~");
	if (at <= 0 || at === ref.length - 1) return null;
	return { sessionId: ref.slice(0, at), decisionId: ref.slice(at + 1) };
}

/** The API path that returns one joined decision. */
export const decisionPath = (instanceId: string, ref: { sessionId: string; decisionId: string }): string =>
	`/v1/instances/${instanceId}/coding/timeline?session_id=${encodeURIComponent(ref.sessionId)}&decision_id=${encodeURIComponent(ref.decisionId)}`;

export const TONE_CLASS: Record<Tone, string> = { running: "text-accent", ok: "text-success", error: "text-danger", warn: "text-warning", muted: "text-muted-soft" };
