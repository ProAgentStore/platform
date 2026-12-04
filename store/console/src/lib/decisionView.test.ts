/**
 * #1743 — how the Console words a coordinator decision. Pure: the same joined object MCP returns, turned into text. Synthetic fixtures only.
 */
import { describe, expect, it } from "vitest";
import { type DecisionView, GAP_LABEL, STATE_LABEL, decisionPath, evidenceLine, gapText, linkedCallLine, linkedCallTone, outcomeLine, parseDecisionRef } from "./decisionView";

const view = (over: Partial<DecisionView> = {}): DecisionView => ({
	decisionId: "d:run-1:s3-decide",
	seq: 10,
	runId: "run-1",
	round: 1,
	at: 1,
	action: "send_instruction",
	reasonCode: "resumed_with_owner_answer",
	reason: "the owner chose B",
	reasonSource: "tool_reason",
	evidence: [],
	state: "ok",
	outcome: { state: "ok", at: 2, receipt: "accepted", durationMs: 40 },
	linkedCalls: [],
	gaps: [],
	...over,
});

describe("a decision's state is never worded as success unless it was", () => {
	it("unconfirmed and outcome_missing say so, and neither reads as done", () => {
		expect(STATE_LABEL.unconfirmed.tone).toBe("warn");
		expect(STATE_LABEL.unconfirmed.label).toMatch(/could not confirm/);
		expect(STATE_LABEL.outcome_missing.tone).toBe("warn");
		expect(STATE_LABEL.outcome_missing.label).toMatch(/without recording/);
		expect(STATE_LABEL.running.tone).toBe("running");
		expect(STATE_LABEL.failed.tone).toBe("error");
		expect(STATE_LABEL.ok.tone).toBe("ok");
	});
	it("the outcome line carries the receipt and the classified error", () => {
		expect(outcomeLine(view())).toBe("Done · delivery receipt: accepted · 40 ms");
		const failed = view({ state: "failed", outcome: { state: "failed", at: 2, error: { class: "RunnerError", message: "refused" } } });
		expect(outcomeLine(failed)).toBe("Failed · RunnerError — refused");
		expect(outcomeLine(view({ state: "running", outcome: null }))).toBe(STATE_LABEL.running.label);
	});
});

describe("evidence and links are described by id, never by text", () => {
	it("one line per evidence row: ids, sizes, how it arrived — and nothing else", () => {
		expect(evidenceLine({ kind: "owner_answer", state: "included", id: "q1", via: "mcp", delivery: "one_round_hint", requestId: "req-1" })).toBe("id q1 · via mcp · delivered as one round hint");
		expect(evidenceLine({ kind: "objective", state: "included", bytes: 20, digest: "abcdefabcdef" })).toBe("20 bytes · digest abcdefabcdef");
		expect(evidenceLine({ kind: "owner_answer", state: "unknown", detail: "could not be read" })).toBe("could not be read");
	});
	it("a found linked call names the tool, outcome, failure class and duration; a missing one says why", () => {
		const ok = { requestId: "req-1", found: true, tool: "answer_instance_input", outcome: "completed", durationMs: 123 };
		expect(linkedCallLine(ok)).toBe("API request req-1: answer_instance_input · outcome completed · 123 ms");
		expect(linkedCallTone(ok)).toBe("ok");
		const bad = { requestId: "req-1", found: true, tool: "answer_instance_input", outcome: "failed", failureClass: "upstream_error" };
		expect(linkedCallLine(bad)).toContain("failure class upstream_error");
		expect(linkedCallTone(bad)).toBe("error");
		const gone = { requestId: "req-2", found: false, gap: "answered_outside_mcp" };
		expect(linkedCallLine(gone)).toBe(`API request req-2: no MCP call linked — ${GAP_LABEL.answered_outside_mcp}`);
		expect(linkedCallTone(gone)).toBe("warn");
	});
	it("every gap the API names has words, and an unknown one is shown as written", () => {
		for (const g of ["no_outcome_yet", "outcome_missing", "no_reason_given", "evidence_unknown", "mcp_call_not_in_audit", "mcp_audit_window_not_reached", "mcp_audit_unavailable", "coordinator_tool_calls_not_in_mcp_audit", "answered_outside_mcp", "answer_not_in_prompt"]) {
			expect(gapText(g)).not.toBe(g);
		}
		expect(gapText("some_future_gap")).toBe("some_future_gap");
	});
});

describe("a decision ref opens the same decision the API returns", () => {
	it("splits `<sessionId>~<decisionId>` on the FIRST tilde; anything else is not openable", () => {
		expect(parseDecisionRef("csess_1~d:run-1:s3-decide")).toEqual({ sessionId: "csess_1", decisionId: "d:run-1:s3-decide" });
		expect(parseDecisionRef("csess_1~d:a~b")).toEqual({ sessionId: "csess_1", decisionId: "d:a~b" });
		for (const bad of [undefined, "", "no-separator", "~d1", "csess_1~"]) expect(parseDecisionRef(bad)).toBeNull();
	});
	it("builds the one-decision read path, encoded", () => {
		expect(decisionPath("inst-1", { sessionId: "csess_1", decisionId: "d:run-1:s3-decide" })).toBe("/v1/instances/inst-1/coding/timeline?session_id=csess_1&decision_id=d%3Arun-1%3As3-decide");
	});
});
