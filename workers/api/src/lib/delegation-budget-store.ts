// The delegation budget in D1 (#184, migration 0061). The arithmetic lives in the pure
// `delegation-budget.ts`; this module is the persistence, and specifically the ATOMIC draw.
//
// The atomicity is the whole correctness argument. Two sibling delegations running concurrently
// must not both pass an admission check against the same pool and then both spend — so the
// reservation is a single UPDATE whose WHERE clause carries the affordability test. Whoever
// D1 applies second sees the first one's reservation already subtracted and matches zero rows.
// A read-then-write would race; this cannot.

import { accountUsageSince, spendPercentileMicros } from "./usage.js";
import type { Env } from "../types.js";
import {
	canAdmit,
	DEFAULT_LIMITS,
	formatMicros,
	formatTokens,
	sanitizeLimits,
	type AdmissionRefusal,
	type BudgetLimits,
	type BudgetState,
	type Micros,
} from "./delegation-budget.js";
import { MAX_ITERATIONS_CAP } from "./agent-loop.js";

interface BudgetRow {
	id: string;
	user_id: string;
	root_instance_id: string;
	cost_micros_limit: number;
	cost_micros_reserved: number;
	cost_micros_spent: number;
	delegations_limit: number;
	delegations_used: number;
	max_depth: number;
	status: string;
	exhausted_reason: string | null;
	exhausted_at_depth: number | null;
	created_at: string;
	updated_at: string;
}

export interface BudgetView extends BudgetState {
	id: string;
	rootInstanceId: string;
	// `'closed'` is omitted: `closeBudget` was the only writer and it has no production caller,
	// so no row has ever held this value. The schema comment in migration 0061 still names it
	// (shipped history, not editable) and `status-domain.ts` records it as dead vocabulary (#594).
	status: "open" | "exhausted";
	exhaustedReason: AdmissionRefusal | null;
	exhaustedAtDepth: number | null;
	createdAt: string;
	updatedAt: string;
}

function toView(row: BudgetRow): BudgetView {
	return {
		id: row.id,
		rootInstanceId: row.root_instance_id,
		costMicrosLimit: row.cost_micros_limit,
		costMicrosReserved: row.cost_micros_reserved,
		costMicrosSpent: row.cost_micros_spent,
		delegationsLimit: row.delegations_limit,
		delegationsUsed: row.delegations_used,
		maxDepth: row.max_depth,
		status: (row.status === "exhausted" ? "exhausted" : "open"),
		exhaustedReason: (row.exhausted_reason as AdmissionRefusal | null) ?? null,
		exhaustedAtDepth: row.exhausted_at_depth,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/**
 * How many iterations of headroom a derived default should allow.
 *
 * A budget sized at one run's cost would stop every multi-step objective on its second step.
 */
const DERIVED_HEADROOM_RUNS = 25;

/**
 * Hard-floor constants for the account-wide daily circuit breakers.
 *
 * These are never changed at runtime — they are the bottom of the resolution stack:
 *   1. per-account D1 row  (account_budget_limits WHERE user_id = <uid>)
 *   2. platform-default D1 row  (account_budget_limits WHERE user_id = '__platform__')
 *   3. env var  (ACCOUNT_DAILY_CHARGED_MICROS_CEILING / ACCOUNT_DAILY_TOKEN_CEILING)
 *   4. these constants  ← always the safe fallback
 *
 * Money ceiling: $50 / 24h of CHARGED spend only (see #343 — notional list-price value
 * from subscription engines was counted before, triggering the breaker with no bill).
 * Token ceiling: 250M / 24h, all tokens regardless of payer, because a runaway on a
 * subscription key consumes tokens not dollars.
 */
export const DAILY_CEILING_MICROS = 50_000_000; // $50 / 24h of CHARGED spend
export const DAILY_TOKEN_CEILING = 250_000_000;
const DAILY_WINDOW_HOURS = 24;

/** Maximum value an operator may store in account_budget_limits (sane cap, not unbounded). */
const MAX_OVERRIDE_CHARGED_MICROS = 10_000_000_000; // $10 000 / 24h
const MAX_OVERRIDE_TOKEN_CEILING = 100_000_000_000; // 100B tokens / 24h
const MAX_OVERRIDE_PER_TREE_MICROS = 1_000_000_000; // $1 000 per tree

interface BudgetLimitRow {
	user_id: string;
	token_ceiling: number | null;
	charged_micros_ceiling: number | null;
	per_tree_cost_micros: number | null;
	delegations: number | null;
	max_depth: number | null;
	loop_max_iterations: number | null;
}

interface EffectiveCeilings {
	chargedMicrosCeiling: number;
	tokenCeiling: number;
	/** The ceiling passed to sanitizeLimits in openBudget (per-tree). */
	perTreeCostMicros: number;
	perTreeDelegations: number;
	perTreeMaxDepth: number;
	/** Maximum iterations a Loop run may perform (caps sanitizeMaxIterations). */
	loopMaxIterations: number;
}

/**
 * Resolve the effective account-level ceilings for one user (issue #474, migration 0113).
 *
 * Resolution order (first non-null wins per field):
 *   1. per-account D1 row
 *   2. platform-default D1 row  (user_id = '__platform__')
 *   3. env var
 *   4. hard constant
 *
 * Fails open: any D1 error falls through to the env/constant tier. A D1 blip must not
 * freeze every agent just because the ceiling table is momentarily unreachable.
 */
export async function resolveAccountCeilings(
	env: Pick<Env, "DB" | "ACCOUNT_DAILY_CHARGED_MICROS_CEILING" | "ACCOUNT_DAILY_TOKEN_CEILING">,
	userId: string,
): Promise<EffectiveCeilings> {
	let perAccount: BudgetLimitRow | null = null;
	let platform: BudgetLimitRow | null = null;
	try {
		const rows = await env.DB.prepare(
			`SELECT user_id, token_ceiling, charged_micros_ceiling, per_tree_cost_micros, delegations, max_depth, loop_max_iterations
			   FROM account_budget_limits
			  WHERE user_id IN (?1, '__platform__')`,
		)
			.bind(userId)
			.all<BudgetLimitRow>();
		for (const r of rows.results ?? []) {
			if (r.user_id === userId) perAccount = r;
			else platform = r;
		}
	} catch {
		// Table absent (migration not yet applied) or D1 blip — fall through to env/constant.
	}

	const pick = (
		field: keyof Omit<BudgetLimitRow, "user_id">,
		envVal: string | undefined,
		hardConstant: number,
		max: number,
	): number => {
		const raw =
			(perAccount as BudgetLimitRow | null)?.[field] ??
			(platform as BudgetLimitRow | null)?.[field] ??
			null;
		if (raw !== null && Number.isFinite(raw) && raw > 0) return Math.min(Math.floor(raw), max);
		if (envVal !== undefined) {
			const n = Number(envVal);
			if (Number.isFinite(n) && n > 0) return Math.min(Math.floor(n), max);
		}
		return hardConstant;
	};

	return {
		chargedMicrosCeiling: pick("charged_micros_ceiling", env.ACCOUNT_DAILY_CHARGED_MICROS_CEILING, DAILY_CEILING_MICROS, MAX_OVERRIDE_CHARGED_MICROS),
		tokenCeiling: pick("token_ceiling", env.ACCOUNT_DAILY_TOKEN_CEILING, DAILY_TOKEN_CEILING, MAX_OVERRIDE_TOKEN_CEILING),
		perTreeCostMicros: pick("per_tree_cost_micros", undefined, DEFAULT_LIMITS.costMicros, MAX_OVERRIDE_PER_TREE_MICROS),
		perTreeDelegations: pick("delegations", undefined, DEFAULT_LIMITS.delegations, 10_000),
		perTreeMaxDepth: pick("max_depth", undefined, DEFAULT_LIMITS.maxDepth, 20),
		loopMaxIterations: pick("loop_max_iterations", undefined, MAX_ITERATIONS_CAP, 1_000),
	};
}

/**
 * Open a pool for a new delegation tree.
 *
 * When the caller does not name a cost limit, it is DERIVED from what this user's runs actually
 * cost (95th percentile × headroom) rather than taken from the static placeholder. A guessed
 * ceiling is how a safety feature becomes an obstacle: too low and it interrupts legitimate work,
 * which is precisely the regression the UX conditions on #184 forbid. With too little history to
 * be meaningful the static default stands, so a new account is still bounded.
 *
 * Limits are clamped to the ceiling either way — an agent asking for more than the maximum gets
 * the maximum, because raising a budget is a human action.
 *
 * The ceiling itself is now resolved from D1 (per-account → platform-default → env → constant)
 * so an operator can raise the per-tree limit for power users without a deploy (#474).
 */
export async function openBudget(
	env: Env,
	userId: string,
	rootInstanceId: string,
	requested?: Partial<BudgetLimits>,
): Promise<BudgetView> {
	// The derived figure also RAISES the ceiling. Without that, sanitizeLimits would clamp it
	// straight back to the static default and the derivation would be decorative — the whole
	// point is that a user whose real runs cost more than the placeholder is not cut off at it.
	// A caller-supplied number is still clamped; it is just clamped to a ceiling informed by
	// measurement rather than by a guess.
	const accountCeilings = await resolveAccountCeilings(env, userId);
	let ceiling: BudgetLimits = {
		costMicros: accountCeilings.perTreeCostMicros,
		delegations: accountCeilings.perTreeDelegations,
		maxDepth: accountCeilings.perTreeMaxDepth,
	};
	let effective = requested;
	const p95 = await spendPercentileMicros(env, userId, { percentile: 0.95 });
	if (p95 !== null && p95 > 0) {
		const derived = Math.max(ceiling.costMicros, p95 * DERIVED_HEADROOM_RUNS);
		ceiling = { ...ceiling, costMicros: derived };
		if (requested?.costMicros === undefined) effective = { ...requested, costMicros: derived };
	}
	const limits = sanitizeLimits(effective, ceiling);
	const id = crypto.randomUUID();
	await env.DB.prepare(
		`INSERT INTO delegation_budgets
		   (id, user_id, root_instance_id, cost_micros_limit, delegations_limit, max_depth, status, created_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', datetime('now'), datetime('now'))`,
	)
		.bind(id, userId, rootInstanceId, limits.costMicros, limits.delegations, limits.maxDepth)
		.run();
	const row = await env.DB.prepare("SELECT * FROM delegation_budgets WHERE id = ?1").bind(id).first<BudgetRow>();
	return toView(row as BudgetRow);
}

export async function getBudget(env: Env, userId: string, id: string): Promise<BudgetView | null> {
	const row = await env.DB.prepare("SELECT * FROM delegation_budgets WHERE id = ?1 AND user_id = ?2")
		.bind(id, userId)
		.first<BudgetRow>();
	return row ? toView(row) : null;
}

export interface ReservationResult {
	ok: boolean;
	/**
	 * Why the reservation was refused. `account_ceiling` is deliberately DISTINCT from
	 * `cost_exhausted`: one says this TREE's pool is spent (a terminal fact about the pool), the
	 * other says the ACCOUNT's rolling 24h backstop tripped (a transient fact about the account).
	 * They were indistinguishable, so the workflow marked the SHARED tree budget `exhausted` when
	 * the account backstop fired — a pool with $4.90 of $5.00 left was closed, every sibling loop
	 * drawing on it failed with "This run's budget is already closed", and when the 24h window
	 * rolled off the pool was STILL exhausted with no route to reopen it.
	 */
	reason?: AdmissionRefusal | "not_found" | "closed" | "account_ceiling";
	message?: string;
	/** Pass back to `settle` so the exact held amount is released. */
	reserved?: Micros;
}

/**
 * Reserve headroom for one step, atomically.
 *
 * Two guards, deliberately in different places:
 *  • depth and the delegation count are checked in SQL as part of the same UPDATE, so a
 *    concurrent sibling cannot slip past the count;
 *  • affordability is the `(limit - reserved - spent) >= need` term in the WHERE clause, which
 *    is what makes concurrent reservations serialize instead of overbooking.
 *
 * A zero-row update means someone else got there first — re-read to say WHY, rather than
 * reporting a generic failure for what is usually "the pool is spent".
 */
/**
 * Soft-launch switch (#485): the account daily circuit breakers only BLOCK when BUDGET_ENFORCE is
 * "1"/"true". Default (unset) = observe-only — usage is still measured against the ceilings, but a
 * run over them is never stopped. They are off because BYOK spend is only an estimate of the user's
 * own bill, the token ceiling once silently stopped legit overnight Coder work, and the structural
 * per-tree caps (delegations / depth, enforced in the atomic UPDATE below) already bound runaway
 * recursion. Turn on at paid launch, when subscription-pool token spend becomes real platform cost.
 */
export function isBudgetEnforced(env: Env): boolean {
	return env.BUDGET_ENFORCE === "1" || env.BUDGET_ENFORCE === "true";
}

/**
 * Why the account's rolling 24h backstop refuses new work right now, or null. Observe-only unless
 * BUDGET_ENFORCE (#485): the ceilings are still measured, but only stop a run when enforced.
 *
 * Shared by `reserve` (every step) and by run starts that refuse before opening anything (#1754).
 */
export async function accountCeilingRefusal(env: Env, userId: string): Promise<string | null> {
	const [window, ceilings] = await Promise.all([
		accountUsageSince(env, userId, DAILY_WINDOW_HOURS),
		resolveAccountCeilings(env, userId),
	]);
	if (!isBudgetEnforced(env)) return null;
	if (window.chargedMicros >= ceilings.chargedMicrosCeiling) {
		// Names what was counted and over what window. "The $50 daily limit has been hit" sent
		// the user of #343 to a provider dashboard that showed nothing for that day, because
		// the figure that tripped it was never on any bill.
		return (
			`Stopped: ${formatMicros(window.chargedMicros)} of charged AI spend in the last ${DAILY_WINDOW_HOURS}h across all your runs, ` +
			`against a ${formatMicros(ceilings.chargedMicrosCeiling)} account circuit breaker. That counts only calls billed to your own provider ` +
			`API key or paid by the platform — subscription and unattributed coding-engine usage is excluded, because it is tokens rather ` +
			`than money. See Usage for the breakdown; it resets as older usage ages out. To raise this limit, ask your platform operator.`
		);
	}
	if (window.tokens >= ceilings.tokenCeiling) {
		return (
			`Stopped: ${formatTokens(window.tokens)} tokens consumed in the last ${DAILY_WINDOW_HOURS}h across all your runs, against a ` +
			`${formatTokens(ceilings.tokenCeiling)} account circuit breaker. This one is in tokens, not dollars, because most coding-engine ` +
			`work draws a subscription allowance rather than a bill. It resets as older usage ages out. To raise this limit, ask your platform operator.`
		);
	}
	return null;
}

export async function reserve(
	env: Env,
	userId: string,
	budgetId: string,
	opts: { depth: number; estimatedCostMicros: Micros },
): Promise<ReservationResult> {
	const need = Math.max(0, Math.floor(opts.estimatedCostMicros));

	// Account backstop, checked BEFORE the pool: a per-tree budget is blind to the account, so
	// without this a thousand small trees each stay inside their own limit while the bill grows.
	// Deliberately not part of the atomic UPDATE — it is a coarse circuit breaker over a rolling
	// window, and racing two admissions past it by one step is not the failure mode it guards.
	//
	// TWO ceilings in two units, because there are two resources and no exchange rate between
	// them. Both report `account_ceiling`: the workflows key off that reason to keep the SHARED
	// tree pool open for what is a transient account-level fact, and a second reason string would
	// silently lose them that (they would markExhausted a pool with headroom left, the exact
	// regression the reason code was introduced to fix).
	//
	// Ceilings are resolved from D1 (per-account → platform-default → env → constant) so an
	// operator can adjust them without a deploy (#474, migration 0113).
	const refusal = await accountCeilingRefusal(env, userId);
	if (refusal) return { ok: false, reason: "account_ceiling", message: refusal };

	const res = await env.DB.prepare(
		`UPDATE delegation_budgets
		    SET cost_micros_reserved = cost_micros_reserved + ?3,
		        delegations_used     = delegations_used + 1,
		        updated_at           = datetime('now')
		  WHERE id = ?1
		    AND user_id = ?2
		    AND status = 'open'
		    AND ?4 <= max_depth
		    AND delegations_used < delegations_limit
		    AND (cost_micros_limit - cost_micros_reserved - cost_micros_spent) >= ?3`,
	)
		.bind(budgetId, userId, need, Math.max(0, Math.floor(opts.depth)))
		.run();

	if ((res.meta?.changes ?? 0) > 0) return { ok: true, reserved: need };

	// Refused. Re-read so the human is told which limit stopped them — "budget exhausted at
	// depth 3" is actionable; a bare failure is not.
	const current = await getBudget(env, userId, budgetId);
	if (!current) return { ok: false, reason: "not_found", message: "That delegation budget no longer exists." };
	// The message names the state the pool is ACTUALLY in; the reason code deliberately does not
	// (#594).
	//
	// Before #594 AC3 this line said "This run's budget is already closed" for all non-open states,
	// and the only non-open state a real pool can reach is `exhausted` — `closed` has no production
	// writer (see the deleted `closeBudget` below and `status-domain.ts`). So every user who ever
	// saw that sentence had an EXHAUSTED budget.
	//
	// The REASON stays `closed`, and that is not laziness: `workflows/agent-loop.ts:113` and
	// `coding-decide-budget.ts:38` both read it as "do not call markExhausted", which is correct
	// for an exhausted pool too. The reason code is control flow for two callers; the message is
	// what a human reads.
	if (current.status !== "open") {
		// `status` is now `"open" | "exhausted"` — this branch is reached only when exhausted.
		const why = `This run's delegation budget is EXHAUSTED — it reached its ${current.exhaustedReason === "delegations_exhausted" ? "limit on the number of delegations" : current.exhaustedReason === "too_deep" ? "maximum delegation depth" : "spend limit"}${
			current.exhaustedAtDepth === null ? "" : ` at depth ${current.exhaustedAtDepth}`
		}. Work already done is intact; nothing new can draw on this pool. There is no self-service way to raise it — ask your platform operator.`;
		return { ok: false, reason: "closed", message: why };
	}
	const verdict = canAdmit(current, opts);
	return {
		ok: false,
		reason: verdict.reason ?? "cost_exhausted",
		message: verdict.message ?? "This run hit its budget.",
	};
}

/**
 * Settle a reservation with the actual cost.
 *
 * Releases exactly what was held and charges what was really spent — so an underspend gives
 * change back to the tree instead of silently shrinking it, and an overspend is charged in full
 * because the money is already gone and a pool that hides it would lie. Clamped at zero so a
 * duplicate settle cannot drive the reservation negative and hand out free headroom.
 */
export async function settle(
	env: Env,
	userId: string,
	budgetId: string,
	reserved: Micros,
	actual: Micros,
): Promise<void> {
	const held = Math.max(0, Math.floor(reserved));
	const spent = Math.max(0, Math.floor(actual));
	await env.DB.prepare(
		`UPDATE delegation_budgets
		    SET cost_micros_reserved = MAX(0, cost_micros_reserved - ?3),
		        cost_micros_spent    = cost_micros_spent + ?4,
		        updated_at           = datetime('now')
		  WHERE id = ?1 AND user_id = ?2`,
	)
		.bind(budgetId, userId, held, spent)
		.run();
}

/**
 * Record that the tree stopped because it ran out, and why.
 *
 * A distinct status from a failure: the work already done is INTACT, and nothing here destroys
 * what was paid for. That is the whole reason `exhausted` is not `failed`.
 *
 * ── What this docblock used to promise, and does not (#594)
 *
 * It said the work was "resumable once a human raises the limit". `raiseBudget` below is the only
 * path out of `exhausted` and it is **reachable from no route** — `grep -rn "raiseBudget" workers
 * store packages docs platform-docs` returns its definition and test callers, nothing else. So an
 * exhausted pool is a terminal state in practice, and the sentence described a path a user cannot
 * walk. `ReservationResult`'s own docblock records the consequence being hit for real: when the
 * account backstop wrongly exhausted a shared pool with $4.90 of $5.00 left, "the pool was STILL
 * exhausted with no route to reopen it".
 *
 * Wiring an exit is a product decision, not a missing line: who may raise a budget, by how much,
 * through which surface, and whether approving it is itself an audited act. Until that is decided,
 * `reserve` says so out loud rather than implying a self-service remedy exists.
 */
export async function markExhausted(
	env: Env,
	userId: string,
	budgetId: string,
	reason: AdmissionRefusal,
	atDepth: number,
): Promise<void> {
	await env.DB.prepare(
		`UPDATE delegation_budgets
		    SET status = 'exhausted', exhausted_reason = ?3, exhausted_at_depth = ?4, updated_at = datetime('now')
		  WHERE id = ?1 AND user_id = ?2 AND status = 'open'`,
	)
		.bind(budgetId, userId, reason, Math.max(0, Math.floor(atDepth)))
		.run();
}

/**
 * Raise an exhausted pool and re-open it — the "continue (+$5)" action.
 *
 * Only a human path may call this: it is the one place a budget goes UP, which is exactly why
 * agents draw through `reserve` and never touch limits.
 *
 * NO PRODUCTION CALLER TODAY (#594). The rule above is why: "only a human path may call this" was
 * written before there was a human path, and none has been built, so this is a correct
 * implementation of an action nobody can take. Kept rather than deleted because the *rule* is the
 * valuable part and re-deriving it later is how an agent ends up raising its own ceiling — but
 * `markExhausted` no longer promises it, and `reserve`'s refusal no longer implies it.
 *
 * The WHERE clause no longer guards `status != 'closed'` because `closed` is dead vocabulary: the
 * only writer (`closeBudget`) has been removed, so the guard could never matter. The meaningful
 * constraint is that only an OPEN or EXHAUSTED budget can be raised; a truly finished tree would
 * need a lifecycle hook that does not exist yet (#594 AC4).
 */
export async function raiseBudget(
	env: Env,
	userId: string,
	budgetId: string,
	extraCostMicros: Micros,
	extraDelegations = 0,
): Promise<boolean> {
	const res = await env.DB.prepare(
		`UPDATE delegation_budgets
		    SET cost_micros_limit = cost_micros_limit + ?3,
		        delegations_limit = delegations_limit + ?4,
		        status = 'open', exhausted_reason = NULL, exhausted_at_depth = NULL,
		        updated_at = datetime('now')
		  WHERE id = ?1 AND user_id = ?2`,
	)
		.bind(budgetId, userId, Math.max(0, Math.floor(extraCostMicros)), Math.max(0, Math.floor(extraDelegations)))
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

// `closeBudget` was the only writer of `delegation_budgets.status = 'closed'`, and it had no
// production caller, so `'closed'` was dead vocabulary (#594 AC4). The function is deleted:
//   • `status-domain.ts` records `closed` as `"none"` (dead vocabulary) with a decision.
//   • `BudgetView.status` no longer includes `"closed"`.
//   • `raiseBudget`'s WHERE no longer guards `status != 'closed'`.
//   • The schema comment in migration 0061 still names `closed` (shipped history), which is why
//     the status-domain entry retains the value rather than deleting it.
//
// A `closeBudget` WILL be re-added when a delegation-tree lifecycle hook exists — nothing today
// knows when a tree is finished because a root run ending does not mean a sibling delegation is not
// still drawing, so closing on the first terminal run would refuse legitimate work. That is a
// design decision, not a missing line (#594 AC2 + AC4 reasoning).
