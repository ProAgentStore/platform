/**
 * #1389 — an owner's answer outlives the round it was delivered in, and a question already answered is not asked again.
 * Synthetic fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appliedAnswerDirectives, findAnsweredEquivalent, loadAnsweredQuestions, normalizeQuestion, sameQuestion } from "./coding-answered-questions.js";
import type { CodingGoal } from "./coding-loop.js";
import { ownerDirectivesBlock } from "./coding-owner-directives.js";
import { refreshGoalConstraints } from "./coding-standing-constraints.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import type { Env } from "../types.js";

let d1: RealSchemaD1;
let env: Env;
const scope = { instanceId: "i1", userId: "u1", sessionId: "s1", runId: "run-1" };
const ctx = { ...scope, repoId: "r1", runStartedAt: 0 };

function question(id: string, q: string, over: { options?: string[]; answer?: string | null; applied?: boolean; at?: number; run?: string; repo?: string; issue?: number; session?: string } = {}): void {
	const answered = over.answer === undefined ? "drop it" : over.answer;
	d1.sqlite
		.prepare(
			`INSERT INTO coder_questions (id, instance_id, user_id, session_id, run_id, question, options, state, asked_at, expires_at, answered_at, decision, applied_at, repo, issue_number, history)
			 VALUES (?, 'i1', 'u1', ?, ?, ?, ?, ?, 1, 99, ?, ?, ?, ?, ?, '[]')`,
		)
		.run(id, over.session ?? "s1", over.run ?? "run-1", q, JSON.stringify(over.options ?? []), answered === null ? "waiting_human" : "answered_human", answered === null ? null : (over.at ?? 5000), answered, over.applied === false ? null : (over.at ?? 5000) + 1, over.repo ?? null, over.issue ?? null);
}

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec("INSERT OR IGNORE INTO coding_repos (id, instance_id, user_id, name) VALUES ('r1', 'i1', 'u1', 'demo')");
	d1.exec("INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, tmux_session) VALUES ('s1', 'i1', 'r1', 'u1', 'active', 'claude:s1')");
	env = { DB: d1.DB } as unknown as Env;
});
afterEach(() => d1.close());

describe("what counts as the same question", () => {
	it("ignores case, punctuation and whitespace", () => {
		expect(normalizeQuestion("  Keep the OLD api,  or drop it?? ")).toBe("keep the old api or drop it");
		expect(sameQuestion({ question: "Keep the old API or drop it?" }, { question: "keep the old api   or drop it" })).toBe(true);
	});
	it("catches a rewording that keeps the substance (≥70% of the words shared)", () => {
		expect(sameQuestion({ question: "Keep the old API or drop it?" }, { question: "Should we keep the old API or drop it?" })).toBe(true);
	});
	it("does NOT match a different choice that shares a stem, or a different set of options", () => {
		expect(sameQuestion({ question: "Use postgres or mysql?" }, { question: "Use postgres or sqlite?" })).toBe(false);
		expect(sameQuestion({ question: "Keep the old API or drop it?", options: ["keep", "drop"] }, { question: "Keep the old API or drop it?", options: ["keep", "drop", "deprecate"] })).toBe(false);
		expect(sameQuestion({ question: "Which database should we migrate to?" }, { question: "Should the migration be reversible?" })).toBe(false);
	});
	it("option order and case do not matter", () => {
		expect(sameQuestion({ question: "Pick one", options: ["A", "b"] }, { question: "pick one", options: ["B", "a"] })).toBe(true);
	});
});

describe("an applied answer is in the prompt on every later round, and after a restart", () => {
	const fresh = (): CodingGoal => ({ objective: "ship it", repo: "demo", clientType: "claude" });

	it("N rounds later: every refresh carries the answer, naming the question it answers", async () => {
		question("q1", "Keep the old API or drop it?", { answer: "drop it" });
		const goal = fresh();
		for (let round = 0; round < 5; round++) {
			await refreshGoalConstraints(env, goal, ctx);
			const answer = goal.ownerDirectives?.find((d) => d.questionId === "q1");
			expect(answer?.text).toContain('Your earlier question "Keep the old API or drop it?" was answered by the owner: drop it');
			expect(answer?.delivery).toBe("answer");
		}
		expect(ownerDirectivesBlock(goal.ownerDirectives ?? [])).toContain("settled; do not ask this again");
	});

	it("after a process restart: a brand-new goal (nothing in memory) reads it from the question store", async () => {
		question("q1", "Keep the old API or drop it?", { answer: "drop it" });
		const restarted = fresh(); // a fresh engine, a fresh worker: no hint, no carried state
		expect(restarted.userHint).toBeUndefined();
		await refreshGoalConstraints(env, restarted, ctx);
		expect(restarted.ownerDirectives?.map((d) => d.questionId)).toEqual(["q1"]);
	});

	it("saved, delivered and applied are different: an answer the run has not applied is not yet a directive", async () => {
		question("q-saved", "Which region?", { answer: "eu", applied: false });
		question("q-applied", "Which cloud?", { answer: "aws", at: 6000 });
		const all = await loadAnsweredQuestions(env, scope);
		expect(all?.map((a) => [a.id, a.appliedAt !== null])).toEqual([["q-saved", false], ["q-applied", true]]);
		expect((await appliedAnswerDirectives(env, scope))?.map((d) => d.questionId)).toEqual(["q-applied"]);
	});

	it("an unanswered question is never a directive; another run's question is not this run's", async () => {
		question("q-open", "Which region?", { answer: null });
		question("q-other", "Which cloud?", { run: "run-2", session: "s-other" });
		expect(await appliedAnswerDirectives(env, scope)).toEqual([]);
	});

	it("a newer owner message sorts AFTER an older answer, so a later narrowing still supersedes it", async () => {
		question("q1", "Keep the old API or drop it?", { answer: "keep it", at: 5000 });
		d1.exec(`INSERT INTO coding_session_directives (id, session_id, instance_id, user_id, run_id, kind, delivery, content, created_at) VALUES ('dir-1', 's1', 'i1', 'u1', 'run-1', 'steer', 'delivered', 'Actually drop the old API, read-only until I say so', 9000)`);
		const goal = fresh();
		await refreshGoalConstraints(env, goal, ctx);
		expect(goal.ownerDirectives?.map((d) => d.delivery)).toEqual(["answer", "delivered"]);
		expect(goal.ownerDirectives?.at(-1)?.text).toContain("drop the old API");
	});

	it("a failed read keeps the answers the goal already holds", async () => {
		question("q1", "Keep the old API or drop it?");
		const goal = fresh();
		await refreshGoalConstraints(env, goal, ctx);
		const broken = { DB: { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("down"); }, first: async () => { throw new Error("down"); } }) }) } } as unknown as Env;
		await refreshGoalConstraints(broken, goal, ctx);
		expect(goal.ownerDirectives?.some((d) => d.questionId === "q1")).toBe(true);
	});
});

describe("a question already answered is not asked again; a genuinely new one is", () => {
	it("a reworded duplicate of an answered question is found", async () => {
		question("q1", "Keep the old API or drop it?", { options: ["keep it", "drop it"] });
		const hit = await findAnsweredEquivalent(env, scope, { question: "Should we keep the old API or drop it?", options: ["drop it", "keep it"] });
		expect(hit).toMatchObject({ id: "q1", answer: "drop it" });
	});
	it("a genuinely new question is not matched", async () => {
		question("q1", "Keep the old API or drop it?", { options: ["keep it", "drop it"] });
		expect(await findAnsweredEquivalent(env, scope, { question: "Which database should we migrate to?", options: ["postgres", "mysql"] })).toBeNull();
		expect(await findAnsweredEquivalent(env, scope, { question: "Keep the old API or drop it?", options: ["keep it", "drop it", "deprecate"] })).toBeNull();
	});
	it("an unanswered question never stands in for an answer", async () => {
		question("q1", "Keep the old API or drop it?", { answer: null });
		expect(await findAnsweredEquivalent(env, scope, { question: "Keep the old API or drop it?", options: [] })).toBeNull();
	});
	it("the newest answer wins when the owner revised it", async () => {
		question("q-old", "Keep the old API or drop it?", { answer: "keep it", at: 5000 });
		question("q-new", "Keep the old API or drop it?", { answer: "drop it", at: 8000 });
		expect((await findAnsweredEquivalent(env, scope, { question: "Keep the old API or drop it?", options: [] }))?.answer).toBe("drop it");
	});
	it("the linked issue's answers count across runs; another issue's do not", async () => {
		question("q-issue", "Keep the old API or drop it?", { run: "run-0", session: "s0", repo: "o/r", issue: 7 });
		expect((await findAnsweredEquivalent(env, scope, { question: "Keep the old API or drop it?", options: [] }))).toBeNull();
		expect((await findAnsweredEquivalent(env, { ...scope, issue: { repo: "o/r", number: 7 } }, { question: "Keep the old API or drop it?", options: [] }))?.id).toBe("q-issue");
		expect((await findAnsweredEquivalent(env, { ...scope, issue: { repo: "o/r", number: 8 } }, { question: "Keep the old API or drop it?", options: [] }))).toBeNull();
	});
	it("an unreadable store is not a match: the question is asked", async () => {
		const broken = { DB: { prepare: () => { throw new Error("down"); } } } as unknown as Env;
		expect(await findAnsweredEquivalent(broken, scope, { question: "x y z", options: [] })).toBeNull();
		expect(await loadAnsweredQuestions(broken, scope)).toBeNull();
	});
});
