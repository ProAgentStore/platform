/**
 * An owner's answer must outlive the round it was delivered in (#1389).
 *
 * A delivered answer used to reach the Pilot as ONE round's `userHint`; any later round — after a usage-limit wait, an interruption, a fresh engine —
 * no longer had it, and the run asked the same question again. Two rules fix that, both read from the question store (D1), so they hold across
 * rounds and process restarts:
 *
 *   1. Every APPLIED answer is presented to the Pilot on every later decision, as an owner directive that names the question it answers
 *      (`appliedAnswerDirectives`). "Applied" is the run having consumed it; an answer that is only saved or only delivered is not yet in the prompt,
 *      and says so wherever the three are told apart (`AnswerFact`).
 *   2. Before the run parks on a question, it is compared with the questions this run (and its linked issue) already has answers to
 *      (`findAnsweredEquivalent`). A match continues with that answer and a note instead of asking again.
 *
 * What counts as the same question is deliberately narrow, because a loose match would answer a different question with a stale answer: the same
 * option set (when either offers options) AND the same words — identical once case and punctuation are removed, or at least 70% of the distinct
 * words shared. Rewording ("Should we keep the old API or drop it?") matches; a different choice that shares a stem ("Use postgres or mysql?" vs
 * "Use postgres or sqlite?") does not.
 */
import type { Env } from "../types.js";
import { clipMarked } from "./clip-marked.js";

/** The share of distinct words two questions must have in common to be the same question. */
export const SAME_QUESTION_OVERLAP = 0.7;
/** How many answers one reload carries — every answer a real run has, with room. */
export const MAX_RUN_ANSWERS = 50;

const words = (s: string): string[] =>
	s
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]+/gu, " ")
		.split(/\s+/)
		.filter(Boolean);

const wordSet = (s: string): Set<string> => new Set(words(s));
const optionKey = (o: readonly string[]): string => [...new Set(o.map((x) => words(x).join(" ")).filter(Boolean))].sort().join("|");

/** The question as it is compared: case, punctuation and whitespace out. */
export const normalizeQuestion = (s: string): string => words(s).join(" ");

/** Are these the same question? See the header for how narrow that is. */
export function sameQuestion(a: { question: string; options?: readonly string[] }, b: { question: string; options?: readonly string[] }): boolean {
	const ao = optionKey(a.options ?? []);
	const bo = optionKey(b.options ?? []);
	if (ao !== bo) return false; // a different set of choices is a different question, however alike the words
	const na = normalizeQuestion(a.question);
	const nb = normalizeQuestion(b.question);
	if (!na || !nb) return false;
	if (na === nb) return true;
	const A = wordSet(a.question);
	const B = wordSet(b.question);
	let shared = 0;
	for (const w of A) if (B.has(w)) shared++;
	const union = A.size + B.size - shared;
	return union > 0 && shared / union >= SAME_QUESTION_OVERLAP;
}

/** An answered question as the store holds it: saved (`answeredAt`), delivered to a run, applied by one (`appliedAt`) are three facts. */
export interface AnsweredQuestion {
	id: string;
	question: string;
	options: string[];
	answer: string;
	answeredAt: number;
	appliedAt: number | null;
	runId: string | null;
}

interface Scope {
	instanceId: string;
	userId: string;
	sessionId: string;
	runId?: string | null;
	issue?: { repo: string; number: number } | null;
}

/** The questions this run — and the issue it is linked to — has an answer for, oldest first. Null when the store cannot be read (never "none"). */
export async function loadAnsweredQuestions(env: Pick<Env, "DB">, s: Scope, limit = MAX_RUN_ANSWERS): Promise<AnsweredQuestion[] | null> {
	try {
		const { results } = await env.DB.prepare(
			`SELECT id, question, options, decision, answered_at, applied_at, run_id FROM coder_questions
			  WHERE instance_id = ?1 AND user_id = ?2 AND answered_at IS NOT NULL AND decision IS NOT NULL AND decision <> ''
			    AND (session_id = ?3 OR (?4 IS NOT NULL AND run_id = ?4) OR (?5 IS NOT NULL AND repo = ?5 AND issue_number = ?6))
			  ORDER BY answered_at DESC, rowid DESC LIMIT ?7`,
		)
			.bind(s.instanceId, s.userId, s.sessionId, s.runId ?? null, s.issue?.repo ?? null, s.issue?.number ?? null, limit)
			.all<{ id: string; question: string; options: string | null; decision: string; answered_at: number; applied_at: number | null; run_id: string | null }>();
		return (results ?? [])
			.map((r) => {
				let options: string[] = [];
				try {
					const parsed = r.options ? (JSON.parse(r.options) as unknown) : [];
					options = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
				} catch {
					options = [];
				}
				return { id: r.id, question: r.question, options, answer: r.decision, answeredAt: Number(r.answered_at), appliedAt: r.applied_at === null ? null : Number(r.applied_at), runId: r.run_id };
			})
			.reverse();
	} catch {
		return null;
	}
}

/** The answered question this one repeats, newest answer first; null when it is a genuinely new question. */
export async function findAnsweredEquivalent(env: Pick<Env, "DB">, s: Scope, ask: { question: string; options: readonly string[] }): Promise<AnsweredQuestion | null> {
	const answered = await loadAnsweredQuestions(env, s);
	if (!answered) return null; // unreadable is not a match: the question is asked
	for (let i = answered.length - 1; i >= 0; i--) if (sameQuestion(answered[i], ask)) return answered[i];
	return null;
}

/** What the Pilot is told about one applied answer. Names the question, so it cannot be mistaken for a general instruction. */
export function answerDirectiveText(a: Pick<AnsweredQuestion, "question" | "answer">): string {
	return `Your earlier question "${clipMarked(a.question.replace(/\s+/g, " ").trim(), 240, { within: true })}" was answered by the owner: ${clipMarked(a.answer, 600, { within: true })}`;
}

/**
 * The run's applied answers as owner directives, oldest first, for the Pilot's every decision. `delivery: "answer"` is how the prompt says what
 * they are; `questionId` ties each to the question it answers. Only APPLIED answers: one the run has not consumed yet is delivered to it by its park.
 */
export async function appliedAnswerDirectives(env: Pick<Env, "DB">, s: Scope): Promise<Array<{ text: string; at: number; delivery: string; processed: boolean; questionId: string }> | null> {
	const answered = await loadAnsweredQuestions(env, s);
	if (!answered) return null;
	return answered.filter((a) => a.appliedAt !== null).map((a) => ({ text: answerDirectiveText(a), at: a.answeredAt, delivery: "answer", processed: true, questionId: a.id }));
}
