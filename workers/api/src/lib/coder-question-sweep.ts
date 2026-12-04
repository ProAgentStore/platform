/**
 * The coder brain's timers (#1025 §4) — one more sweep on the existing every-minute tick
 * (`scheduled()` in index.ts; the issue's comment: no new scheduler). Timers are not held in
 * memory: each tick reads `coder_questions` and acts on what is due, so they survive a restart.
 *
 *   waiting_human ─(human timeout, brain on)→ brain_deciding ─┬→ answered_brain  (delivered through the
 *                                                              │                   same answer path a person uses)
 *                                                              └→ escalated ─(escalation timeout)→ unresolved
 *   any open state ─(a person answers)→ answered_human      (wins until a run uses an answer — recordAnswer)
 *   any open state ─(the run stopped waiting)→ expired
 *
 * Brain off: nothing here acts — the question stays with the person (and expires when the run
 * stops waiting). Turning the brain off mid-wait leaves an escalated or waiting question with the
 * person; a decision already in flight is discarded by its failed compare-and-swap only if a person
 * answered first, so the off switch is honoured at the NEXT tick.
 */
import { codingQuestionSource, questionSourceTail } from "./coding-question-source.js";
import { clipMarked } from "./clip-marked.js";
import type { Env } from "../types.js";
import { readCoderBrain, type CoderBrainSettings } from "./coder-brain.js";
import { type BrainModelCall, type DecisionContext, byokBrainCall, decideCoderQuestion } from "./coder-brain-decide.js";
import { type CoderQuestion, captureCoderQuestion, openCoderQuestions, transitionCoderQuestion, unresolvedInstruction } from "./coder-question-store.js";
import { runDueParkWakes, wakeParkedRun } from "./coding-park.js";
import { recoverDeadParkedRun } from "./park-recovery.js";
import { gatherGrounding } from "./coder-brain-grounding.js";
import { resolveCodingPause } from "./coding-answer.js";
import { appendTimeline, lastTerminal } from "./coding-timeline.js";
import { codingRunRefusal } from "./billing.js";
import { deepLinkFor } from "./console-links.js";
import { logEvent } from "./events.js";
import { listIssueComments, listRecentCommits, postIssueComment, readIssue, readRepoText } from "./github-issues.js";
import { notifyUser } from "../routes/push.js";

/** Past both timeouts the run also needs time for the sweep's minute and one model call. */
export const BRAIN_WAIT_MARGIN_MS = 10 * 60_000;
/** The brain-off wait: the handoff's own 15 minutes (coding-pause.ts `HANDOFF_GIVE_UP_MS`). */
export const HUMAN_ONLY_WAIT_MS = 15 * 60_000;

/** How long a PARKED question (#1076) goes before the owner is re-told it is still waiting (#1417). Independent
 *  of the brain/human timeouts above: a parked question is exempt from the expiry clock, so without this it could
 *  go untouched indefinitely once the first post on the issue scrolled out of view. */
export const PARKED_NUDGE_MS = 24 * 60 * 60_000;

/** How long a run parked on a question should wait, given the instance's brain settings. */
export function questionWaitMs(brain: CoderBrainSettings | null): number {
	if (!brain?.enabled) return HUMAN_ONLY_WAIT_MS;
	return Math.max(HUMAN_ONLY_WAIT_MS, (brain.humanTimeoutMinutes + brain.escalationTimeoutMinutes) * 60_000 + BRAIN_WAIT_MARGIN_MS);
}

export interface CoderQuestionEffects {
	/** Post on the question's issue with its owner's token. False when it could not be posted. */
	postComment: (q: CoderQuestion, body: string) => Promise<boolean>;
	notify: (q: CoderQuestion, title: string, body: string, alert: boolean) => Promise<void>;
	/** Deliver a value to the parked run through the person's own answer path. */
	deliver: (q: CoderQuestion, value: string) => Promise<void>;
	/** Gather the brain's context: the issue, comments, CLAUDE.md, recent commits, the pane tail read now, and the #1026 grounding. */
	context: (q: CoderQuestion) => Promise<DecisionContext>;
	/** The model call for this instance's configured brain model. */
	model: (q: CoderQuestion, model: string) => BrainModelCall;
	/** The Pro gate (#870): a refusal sentence, or null. */
	proRefusal: (userId: string) => Promise<string | null>;
	/** Audit: coding_timeline + agent_events. */
	audit: (q: CoderQuestion, line: string) => Promise<void>;
}

export function defaultEffects(env: Env): CoderQuestionEffects {
	return {
		postComment: (q, body) => (q.repo && q.issueNumber ? postIssueComment(env, q.userId, q.repo, q.issueNumber, body) : Promise.resolve(false)),
		notify: async (q, title, body, alert) => {
			const url = q.taskId ? deepLinkFor({ kind: "task", instanceId: q.instanceId, taskId: q.taskId }) : deepLinkFor({ kind: "coding-session", instanceId: q.instanceId, sessionId: q.sessionId });
			// Where the question comes from, in words and as a link, and whether that context needs a refresh (#1363). DB only.
			const source = await codingQuestionSource(env, { instanceId: q.instanceId, userId: q.userId, sessionId: q.sessionId, runId: q.runId }, { askedAt: q.askedAt });
			await notifyUser(env, q.userId, "coder_question", title, `${body}${questionSourceTail(source)}`, url, { kind: alert ? "alert" : "update", instanceId: q.instanceId, key: `coder-question:${q.id}:${title}` }).catch(() => undefined);
		},
		// A run parked on the question (#1076) reads the value from the row once woken; the runner push is
		// only for a run still in a live wait, and is not needed (or possible) for a parked one.
		deliver: async (q, value) => {
			if (q.runId && (await wakeParkedRun(env, q.runId, "answer"))) return;
			await resolveCodingPause(env, q.instanceId, q.userId, q.sessionId, value);
		},
		context: async (q) => {
			const issue = q.repo && q.issueNumber ? await readIssue(env, q.userId, q.repo, q.issueNumber).catch(() => null) : null;
			const comments = q.repo && q.issueNumber ? await listIssueComments(env, q.userId, q.repo, q.issueNumber).catch(() => []) : [];
			const claudeMd = q.repo ? await readRepoText(env, q.userId, q.repo, "CLAUDE.md").catch(() => null) : null;
			const recentCommits = q.repo ? await listRecentCommits(env, q.userId, q.repo).catch(() => []) : [];
			// Read at decision time from the session's own stored snapshot: the question row never holds pane content.
			const paneTail = await lastTerminal(env, q.sessionId).catch(() => null);
			const commentTexts = comments.map((c) => `${c.author}: ${c.body}`);
			const grounding = await gatherGrounding(env, { userId: q.userId, instanceId: q.instanceId, repo: q.repo, issueNumber: q.issueNumber, question: q.question, why: q.why, options: q.options, issueBody: issue?.body ?? "", comments: commentTexts, paneTail }).catch(() => ({}));
			return {
				question: q.question,
				options: q.options,
				why: q.why,
				repo: q.repo,
				issue: issue ? { number: issue.number, title: issue.title, body: issue.body ?? "", labels: issue.labels } : null,
				comments: commentTexts,
				claudeMd,
				recentCommits,
				paneTail,
				...grounding,
			};
		},
		model: (q, model) => byokBrainCall(env, q.userId, q.instanceId, model),
		proRefusal: (userId) => codingRunRefusal(env, userId),
		audit: async (q, line) => {
			await appendTimeline(env, { sessionId: q.sessionId, instanceId: q.instanceId, userId: q.userId, type: "brain", content: line }).catch(() => undefined);
			await logEvent(env, { source: "coder-brain", event: "coder_question", message: line, level: "info", userId: q.userId, instanceId: q.instanceId, traceId: q.runId ?? q.sessionId, context: { questionId: q.id } }).catch(() => undefined);
		},
	};
}

const optionsLine = (q: CoderQuestion) => (q.options.length ? `\n\nOptions: ${q.options.map((o) => `\`${o}\``).join(" · ")}` : "");
const repoIssue = (q: CoderQuestion) => (q.repo && q.issueNumber ? `${q.repo}#${q.issueNumber}` : q.repo ?? "the session");

/**
 * Called from the run's ask (workflow-run.ts): record the question, post it on the issue, and say how
 * long the run should wait. The push itself is the run's own (coding-pause.ts), sent in the same step.
 */
export async function captureAndAnnounceQuestion(
	env: Env,
	input: { instanceId: string; userId: string; sessionId: string; runId?: string | null; taskId?: string | null; question: string; options: string[]; why?: string | null; scopeBinding?: string | null },
	effects: Pick<CoderQuestionEffects, "postComment" | "audit"> = defaultEffects(env),
): Promise<{ question: CoderQuestion; waitMs: number; humanMs: number }> {
	const brain = await readCoderBrain(env, input.instanceId, input.userId);
	const waitMs = questionWaitMs(brain);
	const isNew = !(await env.DB.prepare("SELECT 1 AS hit FROM coder_questions WHERE session_id = ?1 AND COALESCE(task_id,'') = ?2 AND question = ?3 AND COALESCE(scope_binding, '') = ?4 AND state IN ('waiting_human','brain_deciding','escalated')").bind(input.sessionId, input.taskId ?? "", input.question, input.scopeBinding ?? "").first());
	const q = await captureCoderQuestion(env, { ...input, waitMs });
	const humanMs = brain?.enabled ? brain.humanTimeoutMinutes * 60_000 : waitMs;
	if (isNew) {
		const by = brain?.enabled
			? `If nobody answers within ${brain.humanTimeoutMinutes} minutes, the coder brain may decide — only if this issue, its comments and CLAUDE.md settle it — and will say so here.`
			: "The run is parked until it is answered — answer any time; it continues from where it stopped.";
		if (q.repo && q.issueNumber) {
			const ok = await effects.postComment(q, `**❓ The coder stopped on a question:** ${q.question}${optionsLine(q)}${q.why ? `\n\nWhy it asks: ${q.why}` : ""}\n\nAnswer it on the run's card or with \`answer_instance_input\`. ${by}`).catch(() => false);
			await effects.audit(q, ok ? `Question posted on ${repoIssue(q)}: ${q.question}` : `Question recorded; it could not be posted on ${repoIssue(q)}.`);
		} else await effects.audit(q, `Question recorded (no issue linked): ${q.question}`);
	}
	return { question: q, waitMs, humanMs };
}

/** Is this question's run parked on it, waiting at zero compute (#1076)? */
async function parkedOn(env: Env, q: CoderQuestion): Promise<boolean> {
	if (!q.runId) return false;
	const r = await env.DB.prepare("SELECT 1 AS hit FROM agent_loop_runs WHERE run_id = ?1 AND status = 'running' AND waiting_reason = 'decision' AND workflow_instance_id IS NOT NULL").bind(q.runId).first();
	return !!r;
}

/** One sweep tick. Returns what it did, for the scheduled() log and the tests. */
export async function runDueCoderQuestions(env: Env, now = Date.now(), effects?: Partial<CoderQuestionEffects>): Promise<{ checked: number; decided: number; escalated: number; unresolved: number; expired: number; nudged: number }> {
	const out = { checked: 0, decided: 0, escalated: 0, unresolved: 0, expired: 0, nudged: 0 };
	const base = defaultEffects(env);
	for (const q of await openCoderQuestions(env)) {
		out.checked++;
		const fx: CoderQuestionEffects = { ...base, ...effects };
		try {
			// A question whose run is PARKED on it (#1076) is still being waited for, whatever its clock said.
			const parked = await parkedOn(env, q);
			if (now >= q.expiresAt && !parked) {
				if (await transitionCoderQuestion(env, q.id, ["waiting_human", "brain_deciding", "escalated"], "expired", "the run stopped waiting with no answer", { resolvedAt: now }, now)) {
					out.expired++;
					await fx.audit(q, "Question expired: the run stopped waiting without an answer.");
				}
				continue;
			}
			// The instance's own state, read every tick: off, paused or cancelled means hands off.
			const inst = await env.DB.prepare("SELECT status FROM agent_instances WHERE id = ?1").bind(q.instanceId).first<{ status: string }>();
			if (inst?.status !== "active") continue;
			// A parked question is otherwise exempt from the expiry clock above — correctly, since it is still
			// genuinely waiting — which used to also exempt it from ever telling the owner again (#1417): four
			// runs sat parked on questions for a week with nobody nudged. Re-surface it every PARKED_NUDGE_MS,
			// independent of the brain (a parked question with the brain off gets no other attention at all).
			if (parked && now - (q.nudgedAt ?? q.askedAt) >= PARKED_NUDGE_MS) {
				const days = Math.floor((now - q.askedAt) / 86_400_000);
				if (await transitionCoderQuestion(env, q.id, [q.state], q.state, `re-surfaced to the owner: parked ${days} day(s) with no answer`, { nudgedAt: now }, now)) {
					out.nudged++;
					await fx.notify(q, "⏳ Still parked on your answer", `${repoIssue(q)}: "${q.question}" has been waiting ${days} day(s) for an answer. Answer it on the run's card or with answer_instance_input to continue.`, true);
					await fx.audit(q, `Nudged the owner: parked ${days} day(s) with no answer.`);
				}
			}
			const brain = await readCoderBrain(env, q.instanceId, q.userId);
			if (!brain?.enabled) continue;
			if (q.state === "waiting_human" && now >= q.askedAt + brain.humanTimeoutMinutes * 60_000) {
				const r = await decide(env, q, brain, fx, now);
				if (r === "decided") out.decided++;
				else if (r === "escalated") out.escalated++;
			} else if (q.state === "escalated" && q.escalatedAt && now >= q.escalatedAt + brain.escalationTimeoutMinutes * 60_000) {
				if (await unresolve(q, fx, now, env)) out.unresolved++;
			}
		} catch (e) {
			await fx.audit(q, `Coder brain sweep error: ${e instanceof Error ? clipMarked(e.message, 200, { within: true }) : String(e)}`).catch(() => undefined);
		}
	}
	// The resumption backstop (#1076): a parked run whose answer, brain decision or cancel is on record
	// but whose wake event was lost is woken here, on the same every-minute tick. One whose Workflow is
	// gone is closed (#1231), so its answer reaches the issue and its queue drains.
	await runDueParkWakes(env, now, (runId) => recoverDeadParkedRun(env, runId, now)).catch(() => 0);
	return out;
}

async function decide(env: Env, q: CoderQuestion, brain: CoderBrainSettings, fx: CoderQuestionEffects, now: number): Promise<"decided" | "escalated" | "none"> {
	// Claim: one decision per question, and a person's answer (any state → answered_human) beats it.
	if (!(await transitionCoderQuestion(env, q.id, ["waiting_human"], "brain_deciding", `no answer in ${brain.humanTimeoutMinutes} minutes; the brain is deciding`, {}, now))) return "none";
	await fx.audit(q, `No answer in ${brain.humanTimeoutMinutes} minutes — the coder brain is deciding.`);
	const refusal = await fx.proRefusal(q.userId);
	const decisionsSoFar = Number(
		(await env.DB.prepare("SELECT COUNT(*) AS n FROM coder_questions WHERE session_id = ?1 AND COALESCE(run_id,'') = ?2 AND answered_by = 'brain'").bind(q.sessionId, q.runId ?? "").first<{ n: number }>())?.n ?? 0,
	);
	const outcome = refusal
		? { decided: false as const, reason: `the coder brain needs Pro (${clipMarked(refusal, 120, { within: true })})`, promptHash: null }
		: await decideCoderQuestion(await fx.context(q), { decisionsSoFar, maxDecisions: brain.maxDecisionsPerRun, threshold: brain.confidenceThreshold }, fx.model(q, brain.model));

	if (outcome.decided) {
		const d = outcome.result;
		// The compare-and-swap is the human-precedence check: if a person answered while the model ran,
		// this fails and the decision is discarded — never delivered, never posted.
		const won = await transitionCoderQuestion(env, q.id, ["brain_deciding"], "answered_brain", `decided: ${d.decision}`, { answeredBy: "brain", answeredVia: "brain", answeredAt: now, resolvedAt: now, decision: d.decision, confidence: d.confidence, reason: d.reason, model: brain.model, promptHash: outcome.promptHash, evidence: d.evidence, risks: d.risks }, now);
		if (!won) {
			await fx.audit(q, "A person answered while the brain was deciding — the brain's decision was discarded.");
			return "none";
		}
		await fx.deliver(q, `Decided by the coder brain (no answer from the owner in ${brain.humanTimeoutMinutes} minutes): ${d.decision}. Reason: ${d.reason}`);
		const comment = `**🧠 Decided by coder brain:** ${d.decision}\n\n**Reason:** ${d.reason}\n\n**Evidence:** ${d.evidence.join("; ")}${d.risks.length ? `\n\n**Risks:** ${d.risks.join("; ")}` : ""}\n\n**Options considered:** ${(d.optionsConsidered.length ? d.optionsConsidered : q.options).join(", ") || "(free answer)"}\n\nConfidence ${d.confidence.toFixed(2)} (threshold ${brain.confidenceThreshold}), model \`${brain.model}\`. Nobody answered within ${brain.humanTimeoutMinutes} minutes; reply on this issue if this is wrong.`;
		await fx.postComment(q, comment).catch(() => false);
		await fx.notify(q, "🧠 Coder brain decided", `${repoIssue(q)}: "${q.question}" → ${d.decision}. ${clipMarked(d.reason, 200, { within: true })}`, false);
		await fx.audit(q, `Answered by the coder brain (${brain.model}, confidence ${d.confidence.toFixed(2)}, evidence: ${d.evidence.join("; ")}): ${d.decision} — ${d.reason}`);
		return "decided";
	}
	const escalated = await transitionCoderQuestion(env, q.id, ["brain_deciding"], "escalated", `declined: ${outcome.reason}`, {
		escalatedAt: now,
		reason: outcome.reason,
		model: brain.model,
		...(outcome.promptHash ? { promptHash: outcome.promptHash } : {}),
		...(outcome.confidence !== undefined ? { confidence: outcome.confidence } : {}),
		...(outcome.evidence?.length ? { evidence: outcome.evidence } : {}),
		...(outcome.risks?.length ? { risks: outcome.risks } : {}),
	}, now);
	if (!escalated) return "none";
	const settle = outcome.whatWouldSettleIt ? `\n\n**What would settle it:** ${outcome.whatWouldSettleIt}` : "";
	await fx.postComment(q, `**⚠️ The coder brain could not decide** because ${outcome.reason}.${settle}\n\nThe question is still waiting: ${q.question}${optionsLine(q)}\n\nPlease answer it within ${brain.escalationTimeoutMinutes} minutes; after that the coder finishes what does not depend on it and closes this issue with what is left.`).catch(() => false);
	await fx.notify(q, "⚠️ Coder still needs your answer", `${repoIssue(q)}: ${q.question} — the brain could not decide because ${outcome.reason}. ${brain.escalationTimeoutMinutes} minutes left.`, true);
	await fx.audit(q, `The coder brain declined (${brain.model}${outcome.confidence !== undefined ? `, confidence ${outcome.confidence.toFixed(2)}` : ""}${outcome.evidence?.length ? `, evidence: ${outcome.evidence.join("; ")}` : ""}): ${outcome.reason}; escalated to the owner.`);
	return "escalated";
}

async function unresolve(q: CoderQuestion, fx: CoderQuestionEffects, now: number, env: Env): Promise<boolean> {
	if (!(await transitionCoderQuestion(env, q.id, ["escalated"], "unresolved", "no answer after escalation; the coder finishes what it can", { resolvedAt: now }, now))) return false;
	await fx.deliver(q, unresolvedInstruction(q));
	await fx.postComment(q, `**⏹ Decision unresolved:** ${q.question}${optionsLine(q)}\n\nThe coder brain declined because ${q.reason ?? "no reason recorded"}, and nobody answered after escalation. The coder is finishing everything that does not depend on it, will commit to main, and will close this issue listing what was done, what is left and the decision needed.`).catch(() => false);
	await fx.notify(q, "⏹ Coder question unresolved", `${repoIssue(q)}: "${q.question}" went unanswered. The coder is finishing what it can and will close the issue with what is left.`, true);
	await fx.audit(q, "Unresolved: the coder was told to finish what it can, commit to main and close the issue with the full details.");
	return true;
}
