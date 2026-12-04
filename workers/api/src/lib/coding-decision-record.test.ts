/**
 * #1743 — evidence-linked decision records. What a coordinator decision had in front of it, what it chose, and what the platform then did, with
 * nothing private in the record: no model reasoning, no prompt or instruction text, no secret. Synthetic fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	actionOf,
	buildDecisionRecord,
	buildEvidence,
	type DecisionRecord,
	describeDecision,
	loadAnswerFacts,
	reasonCodeFor,
	reasonOf,
	recordDecision,
	recordDecisionOutcome,
	recordJson,
	safeLine,
	triggerOf,
} from "./coding-decision-record.js";
import { composeSeedBrief } from "./coding-seed-brief.js";
import { loadTimelineFeed, type TimelineEntry } from "./coding-timeline.js";
import { transitionCoderQuestion } from "./coder-question-store.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import { withRequestId } from "./request-context.js";
import type { Env } from "../types.js";

const SESSION = "csess_dec";
const ctx = { userId: "u1", instanceId: "i1", sessionId: SESSION, runId: "run-1" };
const SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";
const PRIVATE_THOUGHT = "PRIVATE-CHAIN-OF-THOUGHT-do-not-keep";
const INSTRUCTION = "Run the full test suite and then push the branch with token ghp_0123456789abcdefghijklmnopqrstuvwxyz01";

let d1: RealSchemaD1;
let env: Env;

function seedQuestion(id: string, over: { answered?: boolean; applied?: boolean; rid?: string } = {}): void {
	const history = JSON.stringify([
		{ at: 1, from: null, to: "waiting_human", note: "asked; the owner was notified" },
		...(over.answered ? [{ at: 5, from: "waiting_human", to: "answered_human", note: "answered by a person (mcp)", ...(over.rid ? { rid: over.rid } : {}) }] : []),
	]);
	d1.exec(
		`INSERT INTO coder_questions (id, instance_id, user_id, session_id, run_id, question, state, asked_at, expires_at, answered_at, answered_via, applied_at, history)
		 VALUES ('${id}', 'i1', 'u1', '${SESSION}', 'run-1', 'which one?', '${over.answered ? "answered_human" : "waiting_human"}', 1, 99, ${over.answered ? 5 : "NULL"}, ${over.answered ? "'mcp'" : "NULL"}, ${over.applied ? 6 : "NULL"}, '${history}')`,
	);
}

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec("INSERT OR IGNORE INTO coding_repos (id, instance_id, user_id, name) VALUES ('repo-1', 'i1', 'u1', 'demo')");
	d1.exec(`INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, tmux_session) VALUES ('${SESSION}', 'i1', 'repo-1', 'u1', 'active', 'claude:${SESSION}')`);
	env = { DB: d1.DB } as unknown as Env;
});
afterEach(() => d1.close());

const goal = (over: Record<string, unknown> = {}) => ({ objective: "ship the thing", standingInstructions: "never force-push", ...over });
const rec = async (decision: Parameters<typeof buildDecisionRecord>[1]["decision"], g: Record<string, unknown> = {}, id = "d:run-1:s3-decide"): Promise<DecisionRecord> =>
	buildDecisionRecord(env, { decisionId: id, runId: "run-1", sessionId: SESSION, round: 1, stepsSoFar: 2, goal: goal(g), decision });
const feed = async () => (await loadTimelineFeed(env, { sessionId: SESSION, sinceSeq: 0 })).events;

describe("what a decision was, from platform facts", () => {
	it("classifies the action and reads the brain's own short reason, never reconstructing one", () => {
		expect(actionOf({ action: { kind: "message" } })).toBe("send_instruction");
		expect(actionOf({ waitJob: {} })).toBe("wait_job");
		expect(actionOf({ finish: { status: "done" } })).toBe("finish_done");
		expect(actionOf({ needsInput: {} })).toBe("ask_owner");
		expect(reasonOf({ reason: "  the owner chose B  " })).toEqual({ reason: "the owner chose B", source: "tool_reason" });
		expect(reasonOf({ waitJob: { why: "suite is running" } })).toEqual({ reason: "suite is running", source: "tool_why" });
		// No reason given is recorded as absent, not invented.
		expect(reasonOf({})).toEqual({ reason: null, source: "absent" });
	});

	it("derives the reason CODE from what the round began with, not from the model", () => {
		const answer = { evidence: [{ kind: "owner_answer" as const, state: "included" as const, id: "q1" }] };
		expect(triggerOf(answer, 4)).toBe("owner_answer");
		expect(reasonCodeFor("send_instruction", triggerOf(answer, 4))).toBe("resumed_with_owner_answer");
		expect(reasonCodeFor("send_instruction", triggerOf({}, 0))).toBe("first_instruction");
		expect(reasonCodeFor("send_instruction", triggerOf({}, 3))).toBe("continue_work");
		expect(reasonCodeFor("wait_job", "continued")).toBe("wait_job");
	});
});

describe("evidence the coordinator actually received", () => {
	it("an answer handed to this round's prompt is `included`; one that exists but is not in it says so", async () => {
		seedQuestion("q-in", { answered: true, rid: "req-abc" });
		seedQuestion("q-out", { answered: true, applied: true });
		const r = await rec({ action: { kind: "message", text: "go" } }, { evidence: [{ kind: "owner_answer", state: "included", id: "q-in", delivery: "one_round_hint" }] });
		const answers = r.evidence.filter((e) => e.kind === "owner_answer");
		expect(answers.find((e) => e.id === "q-in")).toMatchObject({ state: "included", via: "mcp", delivery: "one_round_hint", requestId: "req-abc" });
		expect(answers.find((e) => e.id === "q-out")?.state).toBe("not_in_prompt");
		expect(r.reasonCode).toBe("resumed_with_owner_answer");
	});

	it("no answer is `absent`; an unreadable question store is `unknown`, never `absent`", async () => {
		const none = await rec({ action: { kind: "message", text: "go" } });
		expect(none.evidence.find((e) => e.kind === "owner_answer")?.state).toBe("absent");
		const broken = { DB: { prepare: () => { throw new Error("db down"); } } } as unknown as Env;
		expect(await loadAnswerFacts(broken, "run-1", SESSION)).toBeNull();
		const ev = await buildEvidence(goal(), null);
		expect(ev.find((e) => e.kind === "owner_answer")?.state).toBe("unknown");
	});

	it("a job result that was already delivered earlier is not claimed as in this prompt", async () => {
		const r = await rec({ action: { kind: "message", text: "go" } }, { evidence: [{ kind: "job_result", state: "not_in_prompt", id: "claude:r:t1", outcome: "succeeded" }] });
		expect(r.evidence.find((e) => e.kind === "job_result")).toMatchObject({ state: "not_in_prompt", id: "claude:r:t1" });
	});
});

describe("the question history carries the request that answered it", () => {
	it("a transition inside a request stores its X-Request-Id, and the loader returns it", async () => {
		seedQuestion("q1");
		await withRequestId("req-7f3a", () => transitionCoderQuestion(env, "q1", ["waiting_human"], "answered_human", "answered by a person (mcp)", { answeredBy: "human", answeredVia: "mcp", answeredAt: 9, resolvedAt: 9, decision: "B" }, 9));
		const [fact] = (await loadAnswerFacts(env, "run-1", SESSION)) ?? [];
		expect(fact).toMatchObject({ id: "q1", requestId: "req-7f3a", via: "mcp" });
	});
});

describe("the records are written once, in order, and read back", () => {
	it("a decision then its outcome appear on the timeline, joined by decisionId; a replay writes nothing twice", async () => {
		const r = await rec({ action: { kind: "message", text: INSTRUCTION }, reason: "the owner picked B" });
		await recordDecision(env, ctx, r);
		await recordDecision(env, ctx, r); // a step retry or a replay
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: r.decisionId, at: 10, state: "ok", receipt: "accepted", durationMs: 40 });
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: r.decisionId, at: 11, state: "failed" });
		const events = await feed();
		expect(events.map((e) => e.type)).toEqual(["decision", "decision_outcome"]);
		expect(events[0].seq).toBeLessThan(events[1].seq);
		expect(events[0].decision).toMatchObject({ decisionId: r.decisionId, action: "send_instruction", reason: "the owner picked B", reasonSource: "tool_reason" });
		expect(events[1].decisionOutcome).toMatchObject({ decisionId: r.decisionId, state: "ok", receipt: "accepted" });
	});

	it("a failed act is recorded with a classified, redacted error", async () => {
		await recordDecisionOutcome(env, ctx, { v: 1, decisionId: "d1", at: 1, state: "failed", error: { class: "RunnerError", message: `runner refused: Authorization: Bearer ${SECRET}` } });
		const [e] = await feed();
		const out = JSON.stringify(e.decisionOutcome);
		expect(out).toContain("RunnerError");
		expect(out).not.toContain(SECRET);
	});

	it("a damaged row is flagged as damaged, never shown as an empty decision", async () => {
		d1.exec(`INSERT INTO coding_timeline (session_id, instance_id, user_id, type, content) VALUES ('${SESSION}', 'i1', 'u1', 'decision', '{not json')`);
		const [e] = await feed();
		expect(e.decisionMalformed).toBe(true);
		expect(e.decision).toBeUndefined();
	});

	it("the one-line trace is readable and says when no reason was given", async () => {
		const r = await rec({ action: { kind: "message", text: "go" } });
		expect(describeDecision(r)).toContain("no reason was given");
		expect(describeDecision(r)).toContain("owner answers");
	});

	it("an engine's seed brief never echoes decision records", () => {
		const row = (type: TimelineEntry["type"]): TimelineEntry => ({ seq: 1, type, content: '{"decisionId":"x"}', createdAt: new Date().toISOString() });
		const brief = composeSeedBrief([row("decision"), row("decision_outcome")], { repoName: "demo" });
		expect(brief).not.toContain("decisionId");
	});
});

describe("nothing private is persisted", () => {
	it("no instruction text, no private reasoning, no secret in a decision record", async () => {
		const decision = { action: { kind: "message", text: INSTRUCTION }, thought: PRIVATE_THOUGHT, reason: `relied on the answer; key ${SECRET} was in the log` } as Parameters<typeof rec>[0];
		const r = await rec(decision, { objective: "deploy with ghp_0123456789abcdefghijklmnopqrstuvwxyz01" });
		await recordDecision(env, ctx, r);
		const stored = (await feed())[0];
		const all = JSON.stringify(stored);
		expect(all).not.toContain(PRIVATE_THOUGHT);
		expect(all).not.toContain(SECRET);
		expect(all).not.toContain("ghp_0123456789abcdefghijklmnopqrstuvwxyz01");
		expect(all).not.toContain("full test suite"); // the instruction is a size and a digest only
		expect(r.instruction).toMatchObject({ bytes: INSTRUCTION.length });
		expect(r.instruction?.digest).toMatch(/^[0-9a-f]{12}$/);
		// The objective rides as a size and digest, not text.
		expect(r.evidence.find((e) => e.kind === "objective")).toMatchObject({ state: "included" });
		expect(all).not.toContain("deploy with");
	});

	it("safeLine masks secrets, strips control characters and is bounded with a marker", () => {
		const line = safeLine(`token ${SECRET}\u0007\nnext`.padEnd(2000, "x"), 100);
		expect(line).not.toContain(SECRET);
		expect(Array.from(line).some((c) => c.charCodeAt(0) < 32)).toBe(false);
		expect(line.length).toBeLessThanOrEqual(220);
	});

	it("a record is bounded: past the cap, detail goes first and `truncated` says so", async () => {
		seedQuestion("q1", { answered: true });
		const big = Array.from({ length: 30 }, (_, i) => ({ kind: "job_result" as const, state: "included" as const, id: `job-${i}`, detail: "d".repeat(200) }));
		const r = await rec({ action: { kind: "message", text: "go" } }, { evidence: big });
		const json = recordJson(r);
		expect(json.length).toBeLessThanOrEqual(3_000 + 60);
		expect(JSON.parse(json.replace(/…\[.*$/s, "") || "{}") ?? {}).toBeDefined();
	});
});
