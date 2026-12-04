/**
 * #1743 — the expanded decision as the Console renders it: action, reason, evidence in/out of the prompt, the linked tool call and the actual outcome.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DecisionView } from "../lib/decisionView";
import DecisionDetail from "./DecisionDetail";

const base: DecisionView = {
	decisionId: "d:run-1:s110-decide",
	seq: 79311,
	runId: "run-1",
	round: 2,
	at: 1,
	action: "send_instruction",
	reasonCode: "resumed_with_owner_answer",
	reason: "the owner chose to drop the old API",
	reasonSource: "tool_reason",
	evidence: [
		{ kind: "objective", state: "included", bytes: 120, digest: "abcdefabcdef" },
		{ kind: "owner_answer", state: "included", id: "q1", via: "mcp", delivery: "directive", requestId: "req-7f3a" },
		{ kind: "job_result", state: "not_in_prompt", id: "claude:r:t1", detail: "already delivered to this run earlier" },
		{ kind: "owner_directives", state: "absent", count: 0 },
	],
	state: "ok",
	outcome: { state: "ok", at: 2, receipt: "accepted", durationMs: 40 },
	linkedCalls: [{ requestId: "req-7f3a", evidenceId: "q1", found: true, tool: "answer_instance_input", outcome: "completed", durationMs: 123, mcpRequestId: "7" }],
	gaps: ["coordinator_tool_calls_not_in_mcp_audit"],
};
const html = (d: DecisionView) => renderToStaticMarkup(createElement(DecisionDetail, { d }));

describe("the expanded decision", () => {
	it("shows the action, the reason, the evidence (in / not in the prompt / none), the linked call and the outcome", () => {
		const out = html(base);
		expect(out).toContain("Sent an instruction to the coding engine");
		expect(out).toContain("the owner chose to drop the old API");
		expect(out).toContain('data-decision-id="d:run-1:s110-decide"');
		expect(out).toContain('data-evidence-state="included"');
		expect(out).toContain('data-evidence-state="not_in_prompt"');
		expect(out).toContain("Exists, but NOT in this prompt");
		expect(out).toContain('data-evidence-state="absent"');
		expect(out).toContain("API request req-7f3a: answer_instance_input · outcome completed · 123 ms");
		expect(out).toContain("delivery receipt: accepted");
		expect(out).toContain("What this record cannot say (1)");
	});

	it("a failed outcome and a failed linked call are visible, in the error tone", () => {
		const out = html({
			...base,
			state: "failed",
			outcome: { state: "failed", at: 2, error: { class: "RunnerError", message: "runner refused the input" } },
			linkedCalls: [{ requestId: "req-7f3a", found: true, tool: "answer_instance_input", outcome: "failed", failureClass: "upstream_error" }],
		});
		expect(out).toContain('data-state="failed"');
		expect(out).toContain("RunnerError — runner refused the input");
		expect(out).toContain("failure class upstream_error");
		expect(out).toContain("text-danger");
	});

	it("running and unconfirmed are not styled or worded as success", () => {
		const running = html({ ...base, state: "running", outcome: null });
		expect(running).toContain('data-state="running"');
		expect(running).toContain("In progress — no outcome yet");
		const unconfirmed = html({ ...base, state: "unconfirmed", outcome: { state: "unconfirmed", at: 2, receipt: "unknown" } });
		expect(unconfirmed).toContain("could not confirm it was delivered");
		expect(unconfirmed).not.toContain("text-success\" data-state");
		const missing = html({ ...base, state: "outcome_missing", outcome: null });
		expect(missing).toContain("Outcome missing");
	});

	it("says when no reason was given and when no MCP call could be linked, without inventing either", () => {
		const out = html({ ...base, reason: null, reasonSource: "absent", linkedCalls: [{ requestId: "req-9", found: false, gap: "answered_outside_mcp" }], gaps: ["no_reason_given", "answered_outside_mcp"] });
		expect(out).toContain("none was given — nothing has been reconstructed");
		expect(out).toContain('data-linked-found="no"');
		expect(out).toContain("answered outside MCP");
	});

	it("renders only the fields it knows: text a record should never carry is not shown even if one arrives", () => {
		const poisoned = { ...base, thought: "PRIVATE-REASONING", prompt: "RAW-PROMPT", evidence: [{ kind: "objective", state: "included", bytes: 5, text: "RAW-OBJECTIVE" }] } as unknown as DecisionView;
		const out = html(poisoned);
		for (const banned of ["PRIVATE-REASONING", "RAW-PROMPT", "RAW-OBJECTIVE"]) expect(out).not.toContain(banned);
		expect(out).toContain("5 bytes");
	});
});
