/**
 * The shape of the evidence a coordinator decision had (#1743). A leaf, so the goal (coding-loop-types.ts) and the record writer
 * (coding-decision-record.ts) can both name it without importing each other.
 */
export type EvidenceKind = "objective" | "standing_rules" | "owner_answer" | "owner_directives" | "job_result" | "resume_note" | "scope_constraints";
/** `included`: in this decision's prompt. `not_in_prompt`: it exists on the run but this prompt does not carry it. `absent`: there is none. `unknown`: it could not be read. */
export type EvidenceState = "included" | "not_in_prompt" | "absent" | "unknown";

export interface EvidenceRef {
	kind: EvidenceKind;
	state: EvidenceState;
	/** A question id or a job's launch identity — an identifier, never text. */
	id?: string;
	count?: number;
	bytes?: number;
	/** First 12 hex of a SHA-256: which version of a text, without the text. */
	digest?: string;
	at?: number;
	/** How an answer reached the platform (`console`, `mcp`, …) and how it reached the prompt (`one_round_hint`). */
	via?: string;
	delivery?: string;
	/** The request id of the call that delivered an owner's answer — the key into `mcp_audit_log`. */
	requestId?: string;
	outcome?: string;
	detail?: string;
}
