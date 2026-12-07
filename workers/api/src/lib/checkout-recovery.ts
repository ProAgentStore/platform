/**
 * Automatic recovery of an abandoned checkout that blocks the queue (#1755) — maintenance, never delivery.
 *
 * A run stopped at the sync gate leaves a repo admission blocker (#1515) and the queue holds behind it until somebody
 * repairs the checkout. When the leftover is provably an ended run's own work — and ONLY then — the platform makes ONE
 * attempt per blocker to preserve it on a local ref, verify the copy, and fast-forward, then lets the queue resume. The
 * runner (`checkout-recover.ts`) holds every safety rule; this module owns the parts only the cloud knows:
 *
 *   * which runs of this repo have ENDED, and when (the attribution windows — there is no ledger of engine-written paths);
 *   * that nothing owns the checkout now (`repoOwners`) and no other recovery holds the same machine + folder (`lock_key`);
 *   * that the attempt happens once (`UNIQUE (instance, repo, fingerprint)` — the database refuses a second claim);
 *   * ONE record, read by both the MCP queue listing and the Board, so the two never tell different stories.
 *
 * It starts no run, spends no budget, creates no branch or pull request, publishes nothing and deletes nothing. A refusal
 * or an uncertain result leaves the blocker where it is: the manual tools (`stash_checkout`, a repair run) are unchanged.
 */
import { describeOwner, repoOwners } from "./coding-ownership.js";
import { getRepo } from "./coding-store.js";
import { clearRepoBlocker, listRepoBlockers, type RepoBlocker } from "./repo-admission-blocker.js";
import { callRunner, getBoundRunnerConn, type RunnerConn } from "./runner-client.js";
import { isRunnerUnreachable } from "./runner-unreachable.js";
import { clipMarked } from "./clip-marked.js";
import type { Env } from "../types.js";

export type RecoveryState = "claimed" | "preserved" | "refused" | "changed" | "uncertain" | "failed";

export interface CheckoutRecovery {
	repoId: string;
	state: RecoveryState;
	reason: string | null;
	backupRef: string | null;
	backupCommit: string | null;
	head: string | null;
	files: number | null;
	machine: string | null;
	at: number;
}

/** What the runner answers (`checkout-recover.ts`), redeclared: this worker does not import the runner package. */
interface RecoverWire {
	ok: boolean;
	outcome: "preserved" | "nothing" | "unsafe" | "changed" | "uncertain" | "failed";
	reason?: string;
	files: number;
	head: string | null;
	digest: string | null;
	backup: { kind: "local-ref"; ref: string; commit: string } | null;
	clean: boolean;
	pulled: { changed: boolean; refused?: string; error?: string } | null;
}

/** The CLI release whose runner serves `/coding/checkout-recover`. */
export const CHECKOUT_RECOVER_MIN_CLI = "0.4.270";
const RECOVER_TIMEOUT_MS = 90_000;
const LOCK_TTL_MS = 5 * 60_000;
const MAX_WINDOWS = 200;

/** One attempt per blocker: the blocker's own start (kept until it clears) and the run that found it. */
export const blockerFingerprint = (b: RepoBlocker): string => `${b.since ?? 0}:${b.runId ?? "-"}`;

/** A folder path without trailing separators, so two spellings of one folder share a lock. */
function trimSlashes(p: string): string {
	let end = p.length;
	while (end > 0 && (p[end - 1] === "/" || p[end - 1] === String.fromCharCode(92))) end--;
	return p.slice(0, end);
}

const short = (s: string | null): string => (s ? s.slice(0, 8) : "an unknown commit");

/** The one sentence both the MCP queue listing and the Board show for a recovery record. */
export function describeRecovery(r: CheckoutRecovery): string {
	const why = r.reason ? ` ${clipMarked(r.reason, 240, { within: true })}` : "";
	switch (r.state) {
		case "preserved":
			return `Automatic recovery (maintenance, not a run): ${r.files ?? "the"} leftover file${r.files === 1 ? "" : "s"} from an ended run ${r.files === 1 ? "was" : "were"} saved and verified on the machine's local ref \`${r.backupRef}\` (${short(r.backupCommit)}), the checkout was fast-forwarded to ${short(r.head)}, and the queue resumed. Nothing was pushed, merged or deleted; \`git stash apply ${r.backupCommit}\` in that checkout brings the work back.`;
		case "claimed":
			return `Automatic recovery was started and its result is UNKNOWN.${why} It is not retried automatically — inspect the checkout, then use stash_checkout or a repair run.`;
		case "uncertain":
			return `Automatic recovery could not confirm its result.${r.backupRef ? ` The work is kept on \`${r.backupRef}\` (${short(r.backupCommit)}).` : ""}${why} It is not retried automatically — use stash_checkout or a repair run.`;
		case "changed":
			return `Automatic recovery stood down: the checkout changed while it was being checked, so it was left alone.${why} It is not retried automatically.`;
		case "failed":
			return `Automatic recovery failed and changed nothing it could not undo.${why} It is not retried automatically.`;
		default:
			return `Automatic recovery was not safe here and touched nothing.${why} A person decides: use stash_checkout, discard_checkout or a repair run.`;
	}
}

/** How a blocked repo reads on every surface (MCP queue listing, Board): what holds the queue, and who acts next. One function, so the two never differ. */
export function repoHoldView(b: RepoBlocker, rec: CheckoutRecovery | null): { what: string; nextOwner: "owner" | "platform"; receipt: string | null } {
	if (rec?.state === "preserved") return { what: `${b.message} ${describeRecovery(rec)}`, nextOwner: "platform", receipt: describeRecovery(rec) };
	if (rec) return { what: `${b.message} ${describeRecovery(rec)}`, nextOwner: "owner", receipt: describeRecovery(rec) };
	return { what: b.message, nextOwner: "platform", receipt: null };
}

/** The queue listing's `repoBlockers`: each blocker with its recovery record and receipt — the same view the Board renders. */
export async function repoBlockersWithRecovery(env: Env, instanceId: string, userId: string) {
	const [blockers, recs] = await Promise.all([listRepoBlockers(env, instanceId, userId), listRecoveries(env, instanceId, userId)]);
	return blockers.map((b) => {
		const rec = recs.find((r) => r.repoId === b.repoId) ?? null;
		const view = repoHoldView(b, rec);
		return { ...b, recovery: rec, receipt: view.receipt, nextOwner: view.nextOwner };
	});
}

interface Row { repo_id: string; state: string; reason: string | null; backup_ref: string | null; backup_commit: string | null; head: string | null; files: number | null; machine: string | null; updated_at: number }
const toRecovery = (r: Row): CheckoutRecovery => ({ repoId: r.repo_id, state: r.state as RecoveryState, reason: r.reason, backupRef: r.backup_ref, backupCommit: r.backup_commit, head: r.head, files: r.files, machine: r.machine, at: Number(r.updated_at) });

/** The newest recovery record per repo of this instance, for the queue listing and the Board. A failed read is no record. */
export async function listRecoveries(env: Env, instanceId: string, userId: string): Promise<CheckoutRecovery[]> {
	try {
		const { results } = await env.DB.prepare(
			`SELECT repo_id, state, reason, backup_ref, backup_commit, head, files, machine, updated_at FROM checkout_recoveries c
			  WHERE instance_id = ?1 AND user_id = ?2 AND updated_at = (SELECT MAX(updated_at) FROM checkout_recoveries WHERE instance_id = c.instance_id AND repo_id = c.repo_id)
			  ORDER BY updated_at DESC LIMIT 50`,
		).bind(instanceId, userId).all<Row>();
		return (results ?? []).map(toRecovery);
	} catch {
		return [];
	}
}

async function finish(env: Env, id: string, patch: { state: RecoveryState; reason?: string | null; backupRef?: string | null; backupCommit?: string | null; head?: string | null; files?: number | null; machine?: string | null }, now: number): Promise<void> {
	try {
		await env.DB.prepare("UPDATE checkout_recoveries SET state = ?2, reason = ?3, backup_ref = ?4, backup_commit = ?5, head = ?6, files = ?7, machine = COALESCE(?8, machine), updated_at = ?9 WHERE id = ?1")
			.bind(id, patch.state, patch.reason ? clipMarked(patch.reason, 400, { within: true }) : null, patch.backupRef ?? null, patch.backupCommit ?? null, patch.head ?? null, patch.files ?? null, patch.machine ?? null, now)
			.run();
	} catch {
		/* the claim row stays `claimed`, which reads as "result unknown" — never as success */
	}
}

/** Ended runs of this repo as [start, end] windows: the only times the platform can say an engine was writing there. */
async function runWindows(env: Env, instanceId: string, userId: string, repoId: string): Promise<Array<{ from: number; to: number }>> {
	const { results } = await env.DB.prepare(
		`SELECT r.started_at AS f, r.finished_at AS t FROM agent_loop_runs r JOIN coding_sessions s ON s.id = r.session_id
		  WHERE r.instance_id = ?1 AND r.user_id = ?2 AND s.repo_id = ?3 AND r.finished_at IS NOT NULL AND r.status IN ('completed','failed','needs_human','cancelled')
		  ORDER BY r.started_at DESC LIMIT ?4`,
	).bind(instanceId, userId, repoId, MAX_WINDOWS).all<{ f: number; t: number }>();
	return (results ?? []).map((w) => ({ from: Number(w.f), to: Number(w.t) }));
}

export interface RecoverDeps {
	conn?: RunnerConn | null;
	call?: typeof callRunner;
	now?: number;
}

/**
 * At most one automatic recovery per blocker. Returns the record (new or earlier) and whether the checkout is now clear
 * (the blocker was cleared and the queue may proceed). Never throws and never starts a run.
 */
export async function autoRecoverBlockedRepo(env: Env, input: { instanceId: string; userId: string; blocker: RepoBlocker }, deps: RecoverDeps = {}): Promise<{ recovered: boolean; recovery: CheckoutRecovery | null }> {
	const { instanceId, userId, blocker } = input;
	const repoId = blocker.repoId;
	const now = deps.now ?? Date.now();
	const fingerprint = blockerFingerprint(blocker);
	try {
		const earlier = await env.DB.prepare("SELECT repo_id, state, reason, backup_ref, backup_commit, head, files, machine, updated_at FROM checkout_recoveries WHERE instance_id = ?1 AND repo_id = ?2 AND fingerprint = ?3").bind(instanceId, repoId, fingerprint).first<Row>();
		if (earlier) return { recovered: false, recovery: toRecovery(earlier) };

		const repo = await getRepo(env, instanceId, userId, repoId);
		if (!repo) return { recovered: false, recovery: null };
		const conn = deps.conn !== undefined ? deps.conn : await getBoundRunnerConn(env, instanceId, userId).catch(() => null);
		const machine = conn?.runnerNode ?? null;
		const lockKey = `${machine ?? instanceId}|${trimSlashes(repo.workdir ?? repo.id)}`.toLowerCase();
		const id = crypto.randomUUID();
		// The claim. The UNIQUE key makes "one attempt per blocker" the database's rule; the lock keeps two instances off one folder.
		const busy = await env.DB.prepare("SELECT 1 AS hit FROM checkout_recoveries WHERE lock_key = ?1 AND state = 'claimed' AND updated_at > ?2 LIMIT 1").bind(lockKey, now - LOCK_TTL_MS).first();
		const claimed = busy ? null : await env.DB.prepare("INSERT OR IGNORE INTO checkout_recoveries (id, instance_id, user_id, repo_id, fingerprint, lock_key, state, blocker_run_id, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,'claimed',?7,?8,?8)").bind(id, instanceId, userId, repoId, fingerprint, lockKey, blocker.runId, now).run();
		if (!claimed || (claimed.meta?.changes ?? 0) === 0) return { recovered: false, recovery: null }; // another recovery holds it; this drain just holds

		const stop = async (state: RecoveryState, reason: string, extra: Partial<{ machine: string | null; head: string | null; files: number | null; backupRef: string | null; backupCommit: string | null }> = {}): Promise<{ recovered: false; recovery: CheckoutRecovery }> => {
			await finish(env, id, { state, reason, ...extra }, now);
			return { recovered: false, recovery: { repoId, state, reason, backupRef: extra.backupRef ?? null, backupCommit: extra.backupCommit ?? null, head: extra.head ?? null, files: extra.files ?? null, machine: extra.machine ?? null, at: now } };
		};

		const owners = await repoOwners(env, { instanceId, userId, repoId }, now).catch(() => null);
		if (owners === null) return stop("refused", "who is working in this checkout could not be read");
		if (owners[0]) return stop("refused", describeOwner(owners[0], repo.name));
		if (!conn) return stop("refused", "the machine that holds this checkout has no live runner connection");
		const windows = await runWindows(env, instanceId, userId, repoId);
		const call = deps.call ?? callRunner;
		const body = { workDir: repo.workdir || undefined, repoId: repo.id, label: `auto-recover ${fingerprint}`.slice(0, 80), branch: repo.branch || undefined, windows };
		try {
			const seen = await call<RecoverWire>(conn, "/coding/checkout-recover", { ...body, inspectOnly: true }, { timeoutMs: RECOVER_TIMEOUT_MS });
			if (seen.outcome === "nothing" && seen.files === 0) return stop("refused", "the checkout has no local changes — the blocker is something else (behind, off-branch or unreadable)", { machine });
			if (!seen.ok || seen.outcome !== "nothing") return stop("refused", seen.reason ?? "not safe", { machine, head: seen.head, files: seen.files });
			const r = await call<RecoverWire>(conn, "/coding/checkout-recover", { ...body, expect: { head: seen.head, digest: seen.digest } }, { timeoutMs: RECOVER_TIMEOUT_MS });
			const extra = { machine, head: r.head, files: r.files, backupRef: r.backup?.ref ?? null, backupCommit: r.backup?.commit ?? null };
			if (r.ok && r.outcome === "preserved" && r.clean && r.backup) {
				await finish(env, id, { state: "preserved", reason: r.reason ?? null, ...extra }, now);
				const cleared = await clearRepoBlocker(env, { instanceId, userId, repoId });
				return { recovered: cleared, recovery: { repoId, state: "preserved", reason: null, backupRef: extra.backupRef, backupCommit: extra.backupCommit, head: r.head, files: r.files, machine, at: now } };
			}
			if (r.outcome === "changed") return stop("changed", r.reason ?? "the checkout changed", extra);
			if (r.outcome === "uncertain") return stop("uncertain", r.reason ?? "the result could not be confirmed", extra);
			if (r.outcome === "unsafe") return stop("refused", r.reason ?? "not safe", extra);
			return stop("failed", r.reason ?? "the machine reported a failure", extra);
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			if (/→ 404|not found/i.test(message)) return stop("refused", `the machine's CLI is older than ${CHECKOUT_RECOVER_MIN_CLI}, which serves automatic recovery`, { machine });
			// The act may or may not have landed: the row stays what it is (`claimed`) unless the machine plainly never answered the inspect.
			if (isRunnerUnreachable(e)) return stop("uncertain", "the machine went away before it answered, so whether anything was saved is unknown", { machine });
			return stop("failed", `the machine declined or failed the recovery: ${clipMarked(message, 160, { within: true })}`, { machine });
		}
	} catch (e) {
		return { recovered: false, recovery: { repoId, state: "failed", reason: `recovery could not run: ${clipMarked(e instanceof Error ? e.message : String(e), 120, { within: true })}`, backupRef: null, backupCommit: null, head: null, files: null, machine: null, at: now } };
	}
}
