/**
 * An owner's answer outlives the round it was delivered in (#1389) — as CONTEXT; it is reused as AUTHORITY only for the question it was given to.
 *
 * Two rules, both read from the question store (D1), so they hold across rounds and process restarts:
 *
 *   1. Every APPLIED answer is shown to the Pilot on every later decision as an owner directive that names the question it answered and, when the
 *      question was bound, the action and target it was for (`appliedAnswerDirectives`). It is context: the text says outright that it does not
 *      authorize a different action, target, environment or scope.
 *   2. A question the run is about to park on is answered from an earlier answer only when ALL of these hold (`findBoundAnswer`) — and otherwise
 *      the owner is asked, with the earlier answer still in the prompt as context:
 *        · the new question carries a BINDING (an action and a target, plus any environment / scope) — without one there is nothing to match on;
 *        · an earlier question on this run (or its linked issue) is the SAME question: the identical text and the identical options;
 *        · that earlier question carries the identical binding;
 *        · a person answered it and the run has applied the answer (saved, delivered and applied are different facts — only applied counts);
 *        · it is not superseded: no owner directive has arrived since it was answered, and the store could be read.
 *
 * What is deliberately NOT a rule: word overlap, likeness of the options, or "it looks like the same thing". Two questions that read alike and offer the
 * same Yes/No can authorize different things (a different target, environment, version or action), so likeness never skips an authorization prompt.
 * Anything missing, different, superseded or unreadable fails closed: the owner is asked.
 */
import type { Env } from "../types.js";
import { type AskBinding, canonicalBinding } from "./coding-ask.js";
import { clipMarked } from "./clip-marked.js";

/** How many answers one reload carries — every answer a real run has, with room. */
export const MAX_RUN_ANSWERS = 50;

/** The text of a question as its identity: whitespace collapsed, nothing else changed (case and wording are part of what was asked). */
export const questionIdentity = (s: string): string => s.replace(/\s+/g, " ").trim();

const optionKey = (o: readonly string[]): string => JSON.stringify(o.map(questionIdentity).sort());

/** An answered question as the store holds it: saved (`answeredAt`), delivered to a run, applied by one (`appliedAt`) are three facts. */
export interface AnsweredQuestion {
	id: string;
	question: string;
	options: string[];
	answer: string;
	answeredAt: number;
	appliedAt: number | null;
	runId: string | null;
	/** Who answered: a person, or the coder brain deciding for them. Only a person's answer is ever reused as authority. */
	answeredBy: "human" | "brain" | null;
	/** The canonical action/target/scope binding the question carried (#1389), or null when it was unbound. */
	binding: string | null;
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
			`SELECT id, question, options, decision, answered_at, applied_at, run_id, answered_by, scope_binding FROM coder_questions
			  WHERE instance_id = ?1 AND user_id = ?2 AND answered_at IS NOT NULL AND decision IS NOT NULL AND decision <> ''
			    AND (session_id = ?3 OR (?4 IS NOT NULL AND run_id = ?4) OR (?5 IS NOT NULL AND repo = ?5 AND issue_number = ?6))
			  ORDER BY answered_at DESC, rowid DESC LIMIT ?7`,
		)
			.bind(s.instanceId, s.userId, s.sessionId, s.runId ?? null, s.issue?.repo ?? null, s.issue?.number ?? null, limit)
			.all<{ id: string; question: string; options: string | null; decision: string; answered_at: number; applied_at: number | null; run_id: string | null; answered_by: string | null; scope_binding: string | null }>();
		return (results ?? [])
			.map((r) => {
				let options: string[] = [];
				try {
					const parsed = r.options ? (JSON.parse(r.options) as unknown) : [];
					options = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
				} catch {
					options = [];
				}
				return {
					id: r.id,
					question: r.question,
					options,
					answer: r.decision,
					answeredAt: Number(r.answered_at),
					appliedAt: r.applied_at === null ? null : Number(r.applied_at),
					runId: r.run_id,
					answeredBy: r.answered_by === "human" ? ("human" as const) : r.answered_by === "brain" ? ("brain" as const) : null,
					binding: r.scope_binding,
				};
			})
			.reverse();
	} catch {
		return null;
	}
}

/** Has the owner said anything to this session since `at`? A newer word may narrow or revoke the answer, so an older answer then needs asking again. Unreadable counts as yes. */
async function ownerSpokeSince(env: Pick<Env, "DB">, s: Scope, at: number): Promise<boolean> {
	try {
		const row = await env.DB.prepare("SELECT 1 AS hit FROM coding_session_directives WHERE session_id = ?1 AND instance_id = ?2 AND user_id = ?3 AND created_at > ?4 LIMIT 1")
			.bind(s.sessionId, s.instanceId, s.userId, at)
			.first<{ hit: number }>();
		return Boolean(row);
	} catch {
		return true;
	}
}

/** Why an earlier answer was not reused, for the run's trace. Never carries the answer or the question text. */
export type NotReused = "unbound" | "no_question" | "base_unverified" | "no_match" | "not_applied" | "not_human" | "superseded" | "unreadable";

/**
 * The earlier answer that stands in for THIS question, or the reason none does. The only way an answer is reused as authority: see the header.
 * `reason` is `unbound` when the new question has no binding, `no_match` when no earlier question is the same question with the same binding.
 */
export async function findBoundAnswer(
	env: Pick<Env, "DB">,
	s: Scope,
	ask: { question: string; options: readonly string[]; binding: AskBinding | null | undefined; /** The checkout head the platform has verified now (#1389). Absent or empty: nothing can be reused. */ base?: string | null },
): Promise<{ answer: AnsweredQuestion } | { reason: NotReused }> {
	const bound = canonicalBinding(ask.binding, ask.base);
	if (!bound) return { reason: "unbound" };
	// An answer was given about an action on a checkout state. With no verified state now — dirty, behind, unreadable — it cannot be shown to still apply.
	if (!ask.base?.trim()) return { reason: "base_unverified" };
	if (!questionIdentity(ask.question)) return { reason: "no_question" };
	const answered = await loadAnsweredQuestions(env, s);
	if (!answered) return { reason: "unreadable" };
	const identity = questionIdentity(ask.question);
	const options = optionKey(ask.options);
	const same = answered.filter((a) => a.binding === bound && questionIdentity(a.question) === identity && optionKey(a.options) === options);
	const newest = same[same.length - 1];
	if (!newest) return { reason: "no_match" };
	if (newest.answeredBy !== "human") return { reason: "not_human" };
	if (newest.appliedAt === null) return { reason: "not_applied" };
	if (await ownerSpokeSince(env, s, newest.answeredAt)) return { reason: "superseded" };
	return { answer: newest };
}

/** What the Pilot is told about one applied answer: whom it answered, and — in words — that it is not a standing authorization. */
export function answerDirectiveText(a: Pick<AnsweredQuestion, "question" | "answer" | "binding">): string {
	const q = clipMarked(a.question.replace(/\s+/g, " ").trim(), 240, { within: true });
	let scope = "";
	if (a.binding) {
		try {
			const b = JSON.parse(a.binding) as { action?: string; target?: string; environment?: string; scope?: string };
			const parts = [b.action && `action: ${b.action}`, b.target && `target: ${b.target}`, b.environment && `environment: ${b.environment}`, b.scope && `scope: ${b.scope}`].filter(Boolean);
			if (parts.length) scope = ` It applies only to that question (${parts.join("; ")}).`;
		} catch {
			scope = "";
		}
	}
	const unbound = scope ? "" : " That question named no action or target, so this answer is context only.";
	return `Your earlier question "${q}" was answered by the owner: ${clipMarked(a.answer, 600, { within: true })}.${scope}${unbound} It does not authorize a different action, target, environment or scope — ask the owner again if the current action still needs authorization.`;
}

/**
 * The run's applied answers as owner directives, oldest first, for the Pilot's every decision. `delivery: "answer"` is how the prompt says what they
 * are; `questionId` ties each to the question it answers. Only APPLIED answers: one the run has not consumed yet is delivered to it by its park.
 */
export async function appliedAnswerDirectives(env: Pick<Env, "DB">, s: Scope): Promise<Array<{ text: string; at: number; delivery: string; processed: boolean; questionId: string }> | null> {
	const answered = await loadAnsweredQuestions(env, s);
	if (!answered) return null;
	return answered.filter((a) => a.appliedAt !== null).map((a) => ({ text: answerDirectiveText(a), at: a.answeredAt, delivery: "answer", processed: true, questionId: a.id }));
}
