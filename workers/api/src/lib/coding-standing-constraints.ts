/**
 * The owner's standing rules and latest words, reloaded before EVERY Pilot decision (#1015).
 *
 * Two defects shared one cause — the Pilot's view of what the owner wants was fixed at start:
 *
 *   - Entry-point parity. `POST …/sessions/:sid/run` read the instance's Special Instructions and the
 *     repo's rules into the goal; `POST /loop`, queue drains, delegation and continue (all through
 *     `loopDriverFor(...).start`) built the goal from the objective alone, so autonomous runs never
 *     saw the standing rules at all.
 *   - Latest constraints. A message the owner sent mid-run reached the Pilot as one round's
 *     `userHint` and was then cleared, so a later decision re-issued the original objective over an
 *     engine that had already acknowledged a narrower, newer restriction.
 *
 * So the WORKFLOW reads both, for every entry point, and refreshes them per decision: a rules edit
 * and an owner directive bind the very next decision and every one after it.
 */
import type { Env } from "../types.js";
import type { CodingGoal } from "./coding-loop.js";
import { appliedAnswerDirectives } from "./coding-answered-questions.js";
import { listDirectives, RUN_DIRECTIVES_MAX } from "./coding-ownership.js";
import { activeConstraints, constraintSources } from "./coding-scope-constraints.js";
import { resolveRepoCoderPlaybook } from "./repo-coder-playbook.js";

/** The effective playbook text (#1691): template + instance Special Instructions + the repo's own rules, one resolver for every surface (#1692). */
export async function readStandingInstructions(env: Env, input: { instanceId: string; userId: string; repoId: string }): Promise<string | undefined> {
	return (await resolveRepoCoderPlaybook(env, input)).text;
}

/**
 * Refresh `goal.standingInstructions` and `goal.ownerDirectives` in place. A failed read keeps what
 * the goal already holds — losing a rule because one D1 read failed would be the defect itself.
 */
export async function refreshGoalConstraints(
	env: Env,
	goal: CodingGoal,
	ctx: { instanceId: string; userId: string; repoId: string; sessionId: string; runStartedAt: number; runId?: string | null },
): Promise<void> {
	const standing = await readStandingInstructions(env, ctx).catch(() => null);
	if (standing !== null) goal.standingInstructions = standing;
	// EVERY directive of the run, not the newest ten (#1019): an early "read-only" must still bind after ten more messages.
	const directives = await listDirectives(env, { instanceId: ctx.instanceId, userId: ctx.userId, sessionId: ctx.sessionId, sinceMs: ctx.runStartedAt, limit: RUN_DIRECTIVES_MAX }).catch(() => null);
	if (directives) {
		const sent = directives.map((d) => ({ text: d.content, at: d.createdAt, delivery: d.delivery, processed: d.processedAt != null }));
		// The run's APPLIED answers ride every decision beside them (#1389), oldest first, so an answer given in round 1 is still in the prompt in
		// round N and after a restart: they are read from the question store, not carried in memory. A newer owner message sorts after an older
		// answer, so a later narrowing still supersedes it. A failed read keeps what the goal already holds.
		const answers = await appliedAnswerDirectives(env, { instanceId: ctx.instanceId, userId: ctx.userId, sessionId: ctx.sessionId, runId: ctx.runId ?? null }).catch(() => null);
		const kept = (goal.ownerDirectives ?? []).filter((d) => d.delivery === "answer");
		goal.ownerDirectives = [...sent, ...(answers ?? kept)].sort((a, b) => a.at - b.at);
	}
	// Derived from everything just read — the set the loop enforces on the action this decision produces.
	goal.scopeConstraints = activeConstraints(constraintSources(goal));
}
