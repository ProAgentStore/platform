/**
 * #1743 — the operator's joined view of a coordinator decision: its outcome, the evidence it had, the MCP call that carried an owner's answer, and every gap
 * said out loud. Real schema, a modelled KV ledger, synthetic fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DecisionRecord, recordDecision, recordDecisionOutcome } from "./coding-decision-record.js";
import { decisionViews, findAuditedCall } from "./coding-decision-view.js";
import { loadTimelineFeed } from "./coding-timeline.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import { fakeKv } from "./kv-fake.js";
import { auditIndexKey, auditKeyMetadata } from "./mcp-audit-ledger.js";
import type { Env } from "../types.js";

const SESSION = "csess_view";
const ctx = { userId: "u1", instanceId: "i1", sessionId: SESSION, runId: "run-1" };
const NOW = Date.UTC(2026, 11, 4, 3, 0, 0);
const SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";
const ANSWER_TEXT = "ANSWER-TEXT-THAT-MUST-NOT-APPEAR";

let d1: RealSchemaD1;
let kv: ReturnType<typeof fakeKv>;
let env: Env;

const record = (id: string, over: Partial<DecisionRecord> = {}): DecisionRecord => ({
	v: 1,
	decisionId: id,
	runId: "run-1",
	round: 1,
	at: NOW,
	action: "send_instruction",
	reasonCode: "resumed_with_owner_answer",
	reason: "the owner chose B",
	reasonSource: "tool_reason",
	evidence: [{ kind: "objective", state: "included", bytes: 20, digest: "abc123abc123" }],
	instruction: { bytes: 42, digest: "def456def456" },
	...over,
});
const ledger = (user: string, ms: number, id: string, event: Record<string, unknown>) => {
	const e = { id, time: new Date(ms).toISOString(), subject: user, ...event };
	kv.data.set(auditIndexKey(user, ms, id), { value: JSON.stringify(e), expiration: Math.floor(ms / 1000) + 90 * 86_400, metadata: auditKeyMetadata(e) });
};
const feedEvents = async () => (await loadTimelineFeed(env, { sessionId: SESSION, sinceSeq: 0 })).events;
const views = async (over: Partial<Parameters<typeof decisionViews>[1]> = {}) => decisionViews(env, { sessionId: SESSION, userId: "u1", events: await feedEvents(), runActive: true, ...over });

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec("INSERT OR IGNORE INTO coding_repos (id, instance_id, user_id, name) VALUES ('repo-1', 'i1', 'u1', 'demo')");
	d1.exec(`INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, tmux_session) VALUES ('${SESSION}', 'i1', 'repo-1', 'u1', 'active', 'claude:${SESSION}')`);
	kv = fakeKv(NOW);
	env = { DB: d1.DB, OAUTH_KV: kv.kv } as unknown as Env;
});
afterEach(() => d1.close());

describe("one decision, joined with what became of it", () => {
	it("joins a decision and its outcome by id and reports the state", async () => {
		await recordDecision(env, ctx, record("d1"));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d1", at: NOW + 40, state: "ok", receipt: "accepted", durationMs: 40 });
		const [v] = await views();
		expect(v).toMatchObject({ decisionId: "d1", action: "send_instruction", reasonCode: "resumed_with_owner_answer", reason: "the owner chose B", state: "ok" });
		expect(v.outcome).toMatchObject({ state: "ok", receipt: "accepted", durationMs: 40 });
		expect(v.seq).toBeLessThan(v.outcomeSeq as number);
	});

	it("a decision with no outcome is RUNNING while the run is going, and OUTCOME_MISSING — never success — once it has ended", async () => {
		await recordDecision(env, ctx, record("d1"));
		const live = (await views({ runActive: true }))[0];
		expect(live.state).toBe("running");
		expect(live.gaps).toContain("no_outcome_yet");
		const ended = (await views({ runActive: false }))[0];
		expect(ended.state).toBe("outcome_missing");
		expect(ended.gaps).toContain("outcome_missing");
		expect(ended.outcome).toBeNull();
	});

	it("an unconfirmed delivery is not success, and a failed act carries its classified, redacted error", async () => {
		await recordDecision(env, ctx, record("d-unc"));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d-unc", at: NOW + 1, state: "unconfirmed", receipt: "unknown" });
		await recordDecision(env, ctx, record("d-fail", { round: 2 }));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d-fail", at: NOW + 2, state: "failed", error: { class: "RunnerError", message: `refused: Authorization: Bearer ${SECRET}` } });
		const all = await views();
		expect(all.find((v) => v.decisionId === "d-unc")?.state).toBe("unconfirmed");
		const failed = all.find((v) => v.decisionId === "d-fail");
		expect(failed?.state).toBe("failed");
		expect(failed?.outcome?.error?.class).toBe("RunnerError");
		expect(JSON.stringify(all)).not.toContain(SECRET);
	});

	it("joins across pages: a decision on one page finds its outcome that is on another", async () => {
		await recordDecision(env, ctx, record("d1"));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d1", at: NOW + 1, state: "ok", receipt: "accepted" });
		const page = (await feedEvents()).filter((e) => e.type === "decision"); // the outcome row is NOT on this page
		const [v] = await decisionViews(env, { sessionId: SESSION, userId: "u1", events: page, runActive: true });
		expect(v.state).toBe("ok");
		expect(v.outcome?.receipt).toBe("accepted");
	});

	it("an outcome whose decision record cannot be found says so", async () => {
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d-orphan", at: NOW, state: "ok" });
		const [v] = await views();
		expect(v.decisionId).toBe("d-orphan");
		expect(v.gaps).toContain("decision_record_not_found");
	});

	it("a damaged row is flagged on the feed and is not joined as an empty decision", async () => {
		d1.exec(`INSERT INTO coding_timeline (session_id, instance_id, user_id, type, content) VALUES ('${SESSION}', 'i1', 'u1', 'decision', '{not json')`);
		expect((await feedEvents())[0].decisionMalformed).toBe(true);
		expect(await views()).toEqual([]);
	});

	it("`only` returns just the decision asked for", async () => {
		await recordDecision(env, ctx, record("d1"));
		await recordDecision(env, ctx, record("d2", { round: 2 }));
		const out = await decisionViews(env, { sessionId: SESSION, userId: "u1", events: [], runActive: true, only: "d2" });
		expect(out.map((v) => v.decisionId)).toEqual(["d2"]);
	});
});

describe("missing evidence and missing reasons are said, not filled in", () => {
	it("marks unknown evidence, an absent reason and the coordinator-calls coverage gap", async () => {
		await recordDecision(env, ctx, record("d1", { reason: null, reasonSource: "absent", evidence: [{ kind: "owner_answer", state: "unknown", detail: "the run's answered questions could not be read" }] }));
		const [v] = await views();
		expect(v.reason).toBeNull();
		expect(v.gaps).toEqual(expect.arrayContaining(["no_reason_given", "evidence_unknown", "coordinator_tool_calls_not_in_mcp_audit"]));
		expect(v.evidence[0].state).toBe("unknown");
	});

	it("an owner's answer that exists but was not in the prompt is flagged", async () => {
		await recordDecision(env, ctx, record("d1", { evidence: [{ kind: "owner_answer", state: "not_in_prompt", id: "q1", via: "console" }] }));
		expect((await views())[0].gaps).toContain("answer_not_in_prompt");
	});
});

describe("the owner-answer call is linked from the MCP audit, by request id, as a safe summary", () => {
	const answered = (over: Record<string, unknown> = {}) =>
		record("d-ans", { evidence: [{ kind: "owner_answer", state: "included", id: "q1", via: "mcp", delivery: "one_round_hint", requestId: "req-7f3a", at: NOW, ...over }] });

	it("finds the call: tool, outcome, duration — and nothing of its arguments or result", async () => {
		ledger("u1", NOW + 500, "ev1", { tool: "answer_instance_input", action: "completed", requestId: 7, apiRequestId: "req-7f3a", durationMs: 123, input: { value: ANSWER_TEXT, token: SECRET }, result: { answer: ANSWER_TEXT } });
		await recordDecision(env, ctx, answered());
		const [v] = await views();
		expect(v.linkedCalls).toEqual([{ requestId: "req-7f3a", evidenceId: "q1", found: true, tool: "answer_instance_input", outcome: "completed", at: new Date(NOW + 500).toISOString(), durationMs: 123, mcpRequestId: "7" }]);
		const wire = JSON.stringify(v);
		expect(wire).not.toContain(ANSWER_TEXT);
		expect(wire).not.toContain(SECRET);
	});

	it("a FAILED linked call is visible with its classified failure", async () => {
		ledger("u1", NOW + 500, "ev1", { tool: "answer_instance_input", action: "failed", failureClass: "upstream_error", requestId: 8, apiRequestId: "req-7f3a", durationMs: 9 });
		await recordDecision(env, ctx, answered());
		const call = (await views())[0].linkedCalls[0];
		expect(call).toMatchObject({ found: true, outcome: "failed", failureClass: "upstream_error", mcpRequestId: "8" });
	});

	it("is scoped to the OWNER's ledger: another account's call with the same request id is never linked", async () => {
		ledger("someone-else", NOW + 500, "ev1", { tool: "answer_instance_input", action: "completed", requestId: 7, apiRequestId: "req-7f3a" });
		await recordDecision(env, ctx, answered());
		const [v] = await views();
		expect(v.linkedCalls[0]).toMatchObject({ found: false, gap: "mcp_call_not_in_audit" });
		expect(v.gaps).toContain("mcp_call_not_in_audit");
	});

	it("a call outside the time window is not mistaken for this answer's", async () => {
		ledger("u1", NOW + 3 * 3_600_000, "ev1", { tool: "answer_instance_input", action: "completed", requestId: 7, apiRequestId: "req-7f3a" });
		await recordDecision(env, ctx, answered());
		expect((await views())[0].linkedCalls[0].found).toBe(false);
	});

	it("an answer given outside MCP has no MCP call to link, and says so", async () => {
		await recordDecision(env, ctx, answered({ via: "console" }));
		const [v] = await views();
		expect(v.linkedCalls[0]).toMatchObject({ found: false, gap: "answered_outside_mcp" });
		expect(v.gaps).toContain("answered_outside_mcp");
	});

	it("matches on the API correlation id ONLY: an event whose JSON-RPC id merely equals it is not the call", async () => {
		ledger("u1", NOW + 500, "ev1", { tool: "answer_instance_input", action: "completed", requestId: "req-7f3a", apiRequestId: "some-other-api-id" });
		await recordDecision(env, ctx, answered());
		expect((await views())[0].linkedCalls[0]).toMatchObject({ found: false, gap: "mcp_call_not_in_audit" });
	});

	it("finds the call past a page of newer audit events, and says the window was not reached when it is too far back", async () => {
		ledger("u1", NOW + 500, "ev-target", { tool: "answer_instance_input", action: "completed", requestId: 1, apiRequestId: "req-7f3a" });
		// 120 newer unrelated events push the target onto the ledger's second page of 100.
		for (let i = 0; i < 120; i++) ledger("u1", NOW + 1_000 + i, `newer-${i}`, { tool: "coding_session_message", action: "completed", requestId: 100 + i, apiRequestId: `other-${i}` });
		await recordDecision(env, ctx, answered());
		expect((await views())[0].linkedCalls[0]).toMatchObject({ found: true, tool: "answer_instance_input" });
		// Six hundred newer events: the three-page bound is spent before the target, and that is a named gap, not "not found".
		for (let i = 0; i < 400; i++) ledger("u1", NOW + 2_000 + i, `newest-${i}`, { tool: "coding_session_message", action: "completed", requestId: 500 + i, apiRequestId: `again-${i}` });
		expect((await views())[0].linkedCalls[0]).toMatchObject({ found: false, gap: "mcp_audit_window_not_reached" });
	});

	it("an unreadable audit ledger is a gap, not a missing call", async () => {
		const noKv = { DB: d1.DB } as unknown as Env;
		expect(await findAuditedCall(noKv, "u1", "req-7f3a", NOW)).toEqual({ found: false, gap: "mcp_audit_unavailable" });
		kv.failGets(() => true);
		await recordDecision(env, ctx, answered());
		expect((await views())[0].linkedCalls[0].gap).toBe("mcp_audit_unavailable");
	});

	it("an answer with no request id (recorded before ids were kept) has no link and does not invent one", async () => {
		await recordDecision(env, ctx, record("d1", { evidence: [{ kind: "owner_answer", state: "included", id: "q1", via: "mcp" }] }));
		expect((await views())[0].linkedCalls).toEqual([]);
	});
});

describe("the Console's action log points at the SAME decision id the feed returns", () => {
	const actions = () =>
		d1.sqlite
			.prepare("SELECT payload FROM instance_runtime_task_events WHERE type = 'action' ORDER BY created_at, rowid")
			.all()
			.map((r) => JSON.parse((r as { payload: string }).payload) as { actionType: string; status: string; ref?: string; summary: string; taskId: string });

	it("a decision and its outcome each leave one card line, joined by `<session>~<decisionId>`, with unconfirmed shown as skipped and failed as error", async () => {
		await recordDecision(env, ctx, record("d:run-1:s2-decide"));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d:run-1:s2-decide", at: NOW + 1, state: "unconfirmed", receipt: "unknown" });
		await recordDecision(env, ctx, record("d:run-1:s5-decide", { round: 2 }));
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d:run-1:s5-decide", at: NOW + 2, state: "failed", error: { class: "RunnerError", message: `refused ${SECRET}` } });
		await recordDecision(env, ctx, record("d:run-1:s2-decide")); // a replay writes nothing twice
		const lines = actions().filter((a) => a.actionType === "decision");
		expect(lines.map((l) => [l.ref, l.status])).toEqual([
			[`${SESSION}~d:run-1:s2-decide`, "running"],
			[`${SESSION}~d:run-1:s2-decide`, "skipped"],
			[`${SESSION}~d:run-1:s5-decide`, "running"],
			[`${SESSION}~d:run-1:s5-decide`, "error"],
		]);
		expect(JSON.stringify(lines)).not.toContain(SECRET);
		// The id after the `~` is the id the joined read returns.
		const ids = (await views()).map((v) => v.decisionId);
		expect(lines.map((l) => (l.ref as string).split("~").slice(1).join("~"))).toEqual(expect.arrayContaining(ids));
	});

	it("a ref is an id and never prose", async () => {
		await recordDecision(env, ctx, record("a decision id with spaces and \"quotes\""));
		expect(actions().filter((a) => a.actionType === "decision").every((a) => a.ref === undefined)).toBe(true);
	});
});

describe("nothing private reaches the view", () => {
	it("fields that are not on the whitelist are dropped, even if a stored row carries them", async () => {
		const poisoned = { ...record("d1"), thought: "PRIVATE-REASONING", prompt: "RAW-PROMPT", instructionText: "RAW-INSTRUCTION", evidence: [{ kind: "objective", state: "included", text: "RAW-OBJECTIVE" }] };
		d1.exec(`INSERT INTO coding_timeline (session_id, instance_id, user_id, type, content) VALUES ('${SESSION}', 'i1', 'u1', 'decision', '${JSON.stringify(poisoned).replace(/'/g, "''")}')`);
		const out = JSON.stringify(await views());
		for (const banned of ["PRIVATE-REASONING", "RAW-PROMPT", "RAW-INSTRUCTION", "RAW-OBJECTIVE"]) expect(out).not.toContain(banned);
		expect(out).toContain("d1");
	});

	it("a secret that reached a stored reason is masked again on the way out", async () => {
		d1.exec(`INSERT INTO coding_timeline (session_id, instance_id, user_id, type, content) VALUES ('${SESSION}', 'i1', 'u1', 'decision', '${JSON.stringify(record("d1", { reason: `used key ${SECRET}` })).replace(/'/g, "''")}')`);
		expect(JSON.stringify(await views())).not.toContain(SECRET);
	});
});
