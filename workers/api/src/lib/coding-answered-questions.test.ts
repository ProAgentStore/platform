/**
 * #1389 — an owner's answer outlives the round it was given in, as context; it is reused as AUTHORITY only for the question it was given to: the
 * identical question, bound to the identical action and target, answered by a person, applied and not superseded. Anything else fails closed.
 * Synthetic fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AskBinding, askBinding, canonicalBinding } from "./coding-ask.js";
import { answerDirectiveText, appliedAnswerDirectives, findBoundAnswer, loadAnsweredQuestions, questionIdentity } from "./coding-answered-questions.js";
import type { CodingGoal } from "./coding-loop.js";
import { ownerDirectivesBlock } from "./coding-owner-directives.js";
import { refreshGoalConstraints } from "./coding-standing-constraints.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import type { Env } from "../types.js";

let d1: RealSchemaD1;
let env: Env;
const scope = { instanceId: "i1", userId: "u1", sessionId: "s1", runId: "run-1" };
const ctx = { ...scope, repoId: "r1", runStartedAt: 0 };
const YES_NO = ["Yes", "No"];
/** The checkout head the platform had verified when the question was asked (#1389). */
const BASE = "aaaaaaaa";
const deploy = (target: string, environment = "production", extra: Partial<AskBinding> = {}): AskBinding => ({ action: "deploy", target, environment, ...extra });

function question(id: string, q: string, over: { options?: string[]; answer?: string | null; applied?: boolean; at?: number; run?: string; repo?: string; issue?: number; session?: string; binding?: AskBinding | null; by?: "human" | "brain"; base?: string | null } = {}): void {
	const answered = over.answer === undefined ? "Yes" : over.answer;
	d1.sqlite
		.prepare(
			`INSERT INTO coder_questions (id, instance_id, user_id, session_id, run_id, question, options, state, asked_at, expires_at, answered_at, decision, applied_at, repo, issue_number, answered_by, scope_binding, history)
			 VALUES (?, 'i1', 'u1', ?, ?, ?, ?, ?, 1, 99, ?, ?, ?, ?, ?, ?, ?, '[]')`,
		)
		.run(
			id,
			over.session ?? "s1",
			over.run ?? "run-1",
			q,
			JSON.stringify(over.options ?? YES_NO),
			answered === null ? "waiting_human" : "answered_human",
			answered === null ? null : (over.at ?? 5000),
			answered,
			over.applied === false || answered === null ? null : (over.at ?? 5000) + 1,
			over.repo ?? null,
			over.issue ?? null,
			answered === null ? null : (over.by ?? "human"),
			canonicalBinding(over.binding === undefined ? null : over.binding, over.base === undefined ? BASE : over.base),
		);
}
const ask = (q: string, binding: AskBinding | null, options: string[] = YES_NO, base: string | null = BASE) => ({ question: q, options, binding, base });
const steer = (at: number) => d1.exec(`INSERT INTO coding_session_directives (id, session_id, instance_id, user_id, run_id, kind, delivery, content, created_at) VALUES ('dir-${at}', 's1', 'i1', 'u1', 'run-1', 'steer', 'delivered', 'Hold off on deploys until I say', ${at})`);
const reused = (r: Awaited<ReturnType<typeof findBoundAnswer>>) => ("answer" in r ? r.answer.id : (r as { reason: string }).reason);

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec("INSERT OR IGNORE INTO coding_repos (id, instance_id, user_id, name) VALUES ('r1', 'i1', 'u1', 'demo')");
	d1.exec("INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, tmux_session) VALUES ('s1', 'i1', 'r1', 'u1', 'active', 'claude:s1')");
	env = { DB: d1.DB } as unknown as Env;
});
afterEach(() => d1.close());

describe("a binding is an action AND a target, canonically", () => {
	it("is absent unless the brain named both", () => {
		expect(askBinding({ action: "deploy" })).toBeNull();
		expect(askBinding({ target: "billing" })).toBeNull();
		expect(askBinding({ action: " ", target: "billing" })).toBeNull();
		expect(askBinding("deploy billing")).toBeNull();
		expect(askBinding(null)).toBeNull();
		expect(askBinding({ action: "deploy", target: "billing", environment: "prod", scope: "v2" })).toEqual({ action: "deploy", target: "billing", environment: "prod", scope: "v2" });
	});
	it("is the same string for the same binding, whatever the case, spacing or key order", () => {
		expect(canonicalBinding({ action: "Deploy", target: "  billing   service ", environment: "PROD" })).toBe(canonicalBinding({ environment: "prod", target: "billing service", action: "deploy" }));
	});
	it("differs when the action, target, environment or scope differs", () => {
		const base = canonicalBinding(deploy("billing"));
		expect(canonicalBinding(deploy("search"))).not.toBe(base);
		expect(canonicalBinding(deploy("billing", "staging"))).not.toBe(base);
		expect(canonicalBinding({ ...deploy("billing"), action: "rollback" })).not.toBe(base);
		expect(canonicalBinding(deploy("billing", "production", { scope: "v2" }))).not.toBe(base);
	});
	it("a question's identity is its exact text: wording and case are part of what was asked", () => {
		expect(questionIdentity("  Deploy   billing\nto prod? ")).toBe("Deploy billing to prod?");
		expect(questionIdentity("Deploy billing to prod?")).not.toBe(questionIdentity("Should we deploy billing to prod?"));
	});
});

describe("the original retry: the same bound question is not asked again", () => {
	it("the identical question, options and binding, answered by a person and applied, is reused", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy billing to production?", deploy("billing"))))).toBe("q1");
	});
	it("the binding may be written in another order or case and the whitespace may differ", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy  billing to production?", { target: "BILLING", environment: "Production", action: "Deploy" })))).toBe("q1");
	});
	it("after a restart (a new env, nothing in memory) it is found again from the store", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		const restarted = { DB: d1.DB } as unknown as Env;
		expect(reused(await findBoundAnswer(restarted, { ...scope }, ask("Deploy billing to production?", deploy("billing"))))).toBe("q1");
	});
	it("the newest answer to the identical bound question wins", async () => {
		question("q-old", "Deploy billing to production?", { binding: deploy("billing"), answer: "No", at: 5000 });
		question("q-new", "Deploy billing to production?", { binding: deploy("billing"), answer: "Yes", at: 8000 });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy billing to production?", deploy("billing"))))).toBe("q-new");
	});
});

describe("distinct scopes with the same generic options never share an answer", () => {
	const Q = "Proceed?";
	it("a different TARGET with the same Yes/No is asked", async () => {
		question("q1", Q, { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("search"))))).toBe("no_match");
	});
	it("a different ENVIRONMENT is asked", async () => {
		question("q1", Q, { binding: deploy("billing", "staging") });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("billing", "production"))))).toBe("no_match");
	});
	it("a different ACTION on the same target is asked", async () => {
		question("q1", Q, { binding: { action: "deploy", target: "billing", environment: "production" } });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, { action: "delete", target: "billing", environment: "production" })))).toBe("no_match");
	});
	it("a different SCOPE or version is asked", async () => {
		question("q1", Q, { binding: deploy("billing", "production", { scope: "v1.4" }) });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("billing", "production", { scope: "v1.5" }))))).toBe("no_match");
	});
	it("a binding that adds or drops a field is a different binding", async () => {
		question("q1", Q, { binding: deploy("billing", "production") });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, { action: "deploy", target: "billing" })))).toBe("no_match");
	});
	it("an answer to ONE of several bound questions is reused only for that one", async () => {
		question("q-a", Q, { binding: deploy("a"), answer: "Yes", at: 5000 });
		question("q-b", Q, { binding: deploy("b"), answer: "No", at: 6000 });
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("a"))))).toBe("q-a");
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("b"))))).toBe("q-b");
		expect(reused(await findBoundAnswer(env, scope, ask(Q, deploy("c"))))).toBe("no_match");
	});
});

describe("likeness alone never skips a prompt", () => {
	it("a reworded question with the same binding is asked", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask("Should we deploy billing to production?", deploy("billing"))))).toBe("no_match");
	});
	it("the same words with different options is asked", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy billing to production?", deploy("billing"), ["Yes", "No", "Later"])))).toBe("no_match");
	});
	it("a new question with NO binding is always asked, even when it is word for word an answered one", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy billing to production?", null)))).toBe("unbound");
	});
	it("an earlier question with NO binding is never reused, even for an identical bound question", async () => {
		question("q1", "Deploy billing to production?", { binding: null });
		expect(reused(await findBoundAnswer(env, scope, ask("Deploy billing to production?", deploy("billing"))))).toBe("no_match");
	});
});

describe("an answer is for the checkout it was given on (#1389)", () => {
	const q = "Deploy billing to production?";
	it("the same question on the SAME verified head is reused", async () => {
		question("q1", q, { binding: deploy("billing"), base: "aaaaaaaa" });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"), YES_NO, "aaaaaaaa")))).toBe("q1");
	});
	it("a MOVED checkout (a different head) asks again, even for the identical bound question", async () => {
		question("q1", q, { binding: deploy("billing"), base: "aaaaaaaa" });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"), YES_NO, "bbbbbbbb")))).toBe("no_match");
	});
	it("with NO verified checkout now (dirty, behind, unreadable) nothing is reused, however exact the match", async () => {
		question("q1", q, { binding: deploy("billing"), base: "aaaaaaaa" });
		for (const none of [null, "", "  "]) expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"), YES_NO, none)))).toBe("base_unverified");
	});
	it("an answer that was given with NO verified checkout is never reused, even once one is verified", async () => {
		question("q1", q, { binding: deploy("billing"), base: null });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("no_match");
	});
	it("a question with no text (a no-field input) is never matched, whatever else matches", async () => {
		question("q1", "", { binding: deploy("billing") });
		for (const blank of ["", "   ", "\n"]) expect(reused(await findBoundAnswer(env, scope, ask(blank, deploy("billing"))))).toBe("no_question");
	});
});

describe("fail closed", () => {
	const q = "Deploy billing to production?";
	it("an answer the run has not applied is not reused", async () => {
		question("q1", q, { binding: deploy("billing"), applied: false });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("not_applied");
	});
	it("an answer the coder brain decided is not reused: only a person's answer is authority", async () => {
		question("q1", q, { binding: deploy("billing"), by: "brain" });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("not_human");
	});
	it("an answer is superseded by anything the owner said after it", async () => {
		question("q1", q, { binding: deploy("billing"), at: 5000 });
		steer(9000);
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("superseded");
	});
	it("an owner message from BEFORE the answer does not supersede it", async () => {
		question("q1", q, { binding: deploy("billing"), at: 5000 });
		steer(4000);
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("q1");
	});
	it("an unreadable store is not a match", async () => {
		const broken = { DB: { prepare: () => { throw new Error("down"); } } } as unknown as Env;
		expect(reused(await findBoundAnswer(broken, scope, ask(q, deploy("billing"))))).toBe("unreadable");
		expect(await loadAnsweredQuestions(broken, scope)).toBeNull();
	});
	it("an unanswered question never stands in for an answer", async () => {
		question("q1", q, { binding: deploy("billing"), answer: null });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("no_match");
	});
	it("another run's question is not this run's; the linked issue's is, only when the issue is named", async () => {
		question("q-other", q, { binding: deploy("billing"), run: "run-0", session: "s0", repo: "o/r", issue: 7 });
		expect(reused(await findBoundAnswer(env, scope, ask(q, deploy("billing"))))).toBe("no_match");
		expect(reused(await findBoundAnswer(env, { ...scope, issue: { repo: "o/r", number: 7 } }, ask(q, deploy("billing"))))).toBe("q-other");
		expect(reused(await findBoundAnswer(env, { ...scope, issue: { repo: "o/r", number: 8 } }, ask(q, deploy("billing"))))).toBe("no_match");
	});
});

describe("an applied answer stays in the prompt as CONTEXT, on every later decision and after a restart", () => {
	const fresh = (): CodingGoal => ({ objective: "ship it", repo: "demo", clientType: "claude" });

	it("N rounds later, and for a restarted run with nothing in memory", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing"), answer: "Yes" });
		for (const goal of [fresh(), fresh(), fresh()]) {
			await refreshGoalConstraints(env, goal, ctx);
			const a = goal.ownerDirectives?.find((d) => d.questionId === "q1");
			expect(a?.text).toContain('Your earlier question "Deploy billing to production?" was answered by the owner: Yes');
			expect(a?.delivery).toBe("answer");
		}
	});
	it("says what it applies to, and that it authorizes nothing else", () => {
		const t = answerDirectiveText({ question: "Deploy billing to production?", answer: "Yes", binding: canonicalBinding(deploy("billing")) });
		expect(t).toContain("action: deploy");
		expect(t).toContain("target: billing");
		expect(t).toContain("environment: production");
		expect(t).toContain("does not authorize a different action, target, environment or scope");
	});
	it("an UNBOUND answer is labelled context only", () => {
		const t = answerDirectiveText({ question: "Proceed?", answer: "Yes", binding: null });
		expect(t).toContain("context only");
		expect(t).toContain("ask the owner again");
	});
	it("the prompt block does not call it settled or standing", async () => {
		question("q1", "Proceed?", { binding: null });
		const goal = fresh();
		await refreshGoalConstraints(env, goal, ctx);
		const block = ownerDirectivesBlock(goal.ownerDirectives ?? []);
		expect(block).toContain("not a standing authorization");
		expect(block).not.toContain("settled");
	});
	it("saved, delivered and applied are different: only an applied answer is a directive", async () => {
		question("q-saved", "Which region?", { answer: "eu", applied: false });
		question("q-applied", "Which cloud?", { answer: "aws", at: 6000 });
		expect((await appliedAnswerDirectives(env, scope))?.map((d) => d.questionId)).toEqual(["q-applied"]);
	});
	it("a newer owner message sorts AFTER an older answer, so a later narrowing still supersedes it", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing"), at: 5000 });
		steer(9000);
		const goal = fresh();
		await refreshGoalConstraints(env, goal, ctx);
		expect(goal.ownerDirectives?.map((d) => d.delivery)).toEqual(["answer", "delivered"]);
	});
	it("a failed read keeps the answers the goal already holds", async () => {
		question("q1", "Deploy billing to production?", { binding: deploy("billing") });
		const goal = fresh();
		await refreshGoalConstraints(env, goal, ctx);
		const broken = { DB: { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("down"); }, first: async () => { throw new Error("down"); } }) }) } } as unknown as Env;
		await refreshGoalConstraints(broken, goal, ctx);
		expect(goal.ownerDirectives?.some((d) => d.questionId === "q1")).toBe(true);
	});
});
