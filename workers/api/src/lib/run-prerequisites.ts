/**
 * Completed prerequisites a resumed run can trust (#1389) — durable, bounded, and only ever from what the platform itself verified.
 *
 * A run that resumes (a new workflow start, a fresh engine, a new round) used to begin as if it were at step zero: the prompt re-told it to pull, its step
 * log read "(none yet)", and nothing said that a baseline had already finished. The receipts here are what the platform KNOWS, so it can say so:
 *
 *   · `base_verified` — at a run's start the platform's own read found the checkout clean, on its configured branch and level with its upstream, at a head.
 *   · `job_result`    — a background job's terminal result the platform recorded and handed to the run (#1736).
 *
 * What is deliberately NOT here: anything inferred from a topic, from words that resemble finished work, or from output no platform check confirmed. A fact
 * is a receipt only if a platform read or a recorded terminal event produced it.
 *
 * Fail closed. A receipt is `current` only while the head it was verified at is the head the platform has verified now. A moved head, a dirty or unverified
 * checkout, or a receipt that never named a head is `stale`, `unbound` or `unverifiable_now` — shown as a recorded fact with its limit stated, never as
 * "done". Reading it can only tell the coordinator what was true; the sync gate and every approval check still run exactly as before.
 */
import type { Env } from "../types.js";
import { clipMarked } from "./clip-marked.js";
import type { RepoWorkingState } from "./repo-observation.js";
import type { RepoSyncVerdict } from "./repo-sync.js";

/** The most receipts a run keeps, and how much one may say. */
export const MAX_PREREQUISITES = 20;
export const PREREQUISITE_SUMMARY_MAX = 200;

/** A checkout the platform itself verified: clean, on its configured branch, level with its upstream — and the head it was verified at. */
export interface VerifiedBase {
	head: string;
	branch: string;
	upstream: string;
	verifiedAt: number;
}

/** Is the checkout, as the platform's own reads found it, safe to call verified? Every condition must hold; any doubt is `null`. */
export function verifiedBaseFrom(sync: RepoSyncVerdict | null | undefined, state: RepoWorkingState | null | undefined, configuredBranch: string | null | undefined, now: number): VerifiedBase | null {
	if (!sync || !state) return null;
	if (sync.state !== "in_sync" || !sync.fetched) return null;
	if (sync.ahead !== 0 || sync.behind !== 0) return null;
	if (!sync.localHead || sync.localHead !== sync.remoteHead) return null;
	if (!sync.branch || !sync.upstream) return null;
	if (configuredBranch && sync.branch !== configuredBranch) return null;
	if (state.branch && state.branch !== sync.branch) return null;
	if (state.dirty || state.changedFiles !== 0) return null;
	return { head: sync.localHead, branch: sync.branch, upstream: sync.upstream, verifiedAt: now };
}

export type PrerequisiteKind = "base_verified" | "job_result";

export interface Prerequisite {
	runId: string;
	key: string;
	kind: PrerequisiteKind;
	head: string | null;
	summary: string;
	ref: string | null;
	recordedAt: number;
}

/** Record a receipt. First write wins and a run is capped, so a replay or a loop cannot grow it; best-effort — it never fails the run it describes. */
export async function recordPrerequisite(env: Pick<Env, "DB">, p: Omit<Prerequisite, "recordedAt"> & { recordedAt?: number }): Promise<boolean> {
	try {
		const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_prerequisites WHERE run_id = ?1").bind(p.runId).first<{ n: number }>();
		if ((count?.n ?? 0) >= MAX_PREREQUISITES) return false;
		const res = await env.DB.prepare("INSERT OR IGNORE INTO run_prerequisites (run_id, key, kind, head, summary, ref, recorded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
			.bind(p.runId, p.key, p.kind, p.head, clipMarked(p.summary.replace(/\s+/g, " ").trim(), PREREQUISITE_SUMMARY_MAX, { within: true }), p.ref, p.recordedAt ?? Date.now())
			.run();
		return (res.meta?.changes ?? 0) > 0;
	} catch {
		return false;
	}
}

/** A run's receipts, oldest first. Null when the store cannot be read (never "none"). */
export async function loadPrerequisites(env: Pick<Env, "DB">, runId: string): Promise<Prerequisite[] | null> {
	try {
		const { results } = await env.DB.prepare("SELECT run_id, key, kind, head, summary, ref, recorded_at FROM run_prerequisites WHERE run_id = ?1 ORDER BY recorded_at DESC, rowid DESC LIMIT ?2")
			.bind(runId, MAX_PREREQUISITES)
			.all<{ run_id: string; key: string; kind: PrerequisiteKind; head: string | null; summary: string; ref: string | null; recorded_at: number }>();
		return (results ?? []).map((r) => ({ runId: r.run_id, key: r.key, kind: r.kind, head: r.head, summary: r.summary, ref: r.ref, recordedAt: Number(r.recorded_at) })).reverse();
	} catch {
		return null;
	}
}

export type PrerequisiteState = "current" | "stale" | "unbound" | "unverifiable_now";

export interface EvaluatedPrerequisite {
	kind: PrerequisiteKind;
	summary: string;
	at: number;
	state: PrerequisiteState;
	ref: string | null;
}

/**
 * Each receipt against the checkout the platform has verified NOW (or none).
 *   current           the receipt's head is the head verified now
 *   stale             it was verified at a different head: the checkout moved since
 *   unbound           it never named a head, so it cannot be tied to any checkout state
 *   unverifiable_now  the checkout is not verified now (dirty, behind, unreadable), so nothing can be confirmed against it
 */
export function evaluatePrerequisites(receipts: readonly Prerequisite[], base: Pick<VerifiedBase, "head"> | null): EvaluatedPrerequisite[] {
	return receipts.map((r) => {
		const state: PrerequisiteState = r.head === null ? "unbound" : base === null ? "unverifiable_now" : r.head === base.head ? "current" : "stale";
		return { kind: r.kind, summary: r.summary, at: r.recordedAt, state, ref: r.ref };
	});
}

const STATE_WORDS: Record<PrerequisiteState, string> = {
	current: "still holds for the checkout verified now",
	stale: "recorded against an EARLIER checkout state — the checkout has moved since, so re-verify before relying on it",
	unbound: "recorded, but not tied to any checkout state — a fact that it happened, not proof it still holds",
	unverifiable_now: "recorded, but the checkout is not verified right now (dirty, behind or unreadable) — re-verify before relying on it",
};

/**
 * What the coordinator is told, in its prompt: the base the platform verified (when it did) and each receipt with its limit. Ids and short platform-written
 * summaries only. Null when there is nothing to say — an ordinary first start adds nothing to the prompt.
 */
export function carriedFactsBlock(base: VerifiedBase | null, receipts: readonly EvaluatedPrerequisite[]): string | null {
	const lines: string[] = [];
	if (base) {
		lines.push(
			`- Start-up is done: at ${new Date(base.verifiedAt).toISOString()} the platform read the checkout itself and found it clean and level with ${base.upstream} at ${base.head} on ${base.branch}. That satisfies the FIRST STEP for that state — do not send \`git pull --ff-only\` again for it. It is a reading of that moment, not live: if the checkout has changed since, or anything suggests upstream moved, re-check before relying on it.`,
		);
	}
	for (const r of receipts) {
		if (r.kind === "base_verified" && r.state === "current" && base) continue; // said above
		lines.push(`- ${r.summary} (${new Date(r.at).toISOString()}) — ${STATE_WORDS[r.state]}.`);
	}
	if (!lines.length) return null;
	return `\nVERIFIED BY THE PLATFORM, from this run's own records (not from the engine's output) — facts that carry across rounds and restarts. They do not authorize anything new: a question or an action that needs approval is still asked.\n${lines.join("\n")}`;
}
