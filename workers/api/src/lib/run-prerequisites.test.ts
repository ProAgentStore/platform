/**
 * #1389 — completed prerequisites a resumed run can trust: only what the platform verified, only as current as the checkout it is verified against.
 * Synthetic fixtures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "./d1-sqlite.js";
import type { RepoWorkingState } from "./repo-observation.js";
import type { RepoSyncVerdict } from "./repo-sync.js";
import { carriedFactsBlock, evaluatePrerequisites, loadPrerequisites, MAX_PREREQUISITES, PREREQUISITE_SUMMARY_MAX, type Prerequisite, recordPrerequisite, verifiedBaseFrom } from "./run-prerequisites.js";
import type { Env } from "../types.js";

const NOW = Date.UTC(2026, 11, 4, 3, 0, 0);
const sync = (over: Partial<RepoSyncVerdict> = {}): RepoSyncVerdict => ({ state: "in_sync", branch: "main", upstream: "origin/main", ahead: 0, behind: 0, localHead: "aaaaaaaa", remoteHead: "aaaaaaaa", fetched: true, fetchError: null, error: null, detail: "", ...over });
const tree = (over: Partial<RepoWorkingState> = {}): RepoWorkingState => ({ branch: "main", dirty: false, changedFiles: 0, ...over }) as RepoWorkingState;

describe("what counts as a checkout the platform verified", () => {
	it("clean, on its branch, fetched and level with its upstream at one head", () => {
		expect(verifiedBaseFrom(sync(), tree(), "main", NOW)).toEqual({ head: "aaaaaaaa", branch: "main", upstream: "origin/main", verifiedAt: NOW });
		expect(verifiedBaseFrom(sync(), tree(), null, NOW)?.head).toBe("aaaaaaaa"); // no configured branch to compare with
	});
	it.each([
		["a dirty tree", sync(), tree({ dirty: true, changedFiles: 2 }), "main"],
		["one changed file", sync(), tree({ changedFiles: 1 }), "main"],
		["behind its upstream", sync({ state: "behind", behind: 3, remoteHead: "bbbbbbbb" }), tree(), "main"],
		["ahead of its upstream", sync({ state: "ahead", ahead: 1 }), tree(), "main"],
		["diverged", sync({ state: "diverged", ahead: 1, behind: 1 }), tree(), "main"],
		["unverified", sync({ state: "unverified" }), tree(), "main"],
		["no upstream", sync({ state: "no_upstream", upstream: null }), tree(), "main"],
		["a fetch that did not happen", sync({ fetched: false }), tree(), "main"],
		["a local head that is not the remote head", sync({ remoteHead: "cccccccc" }), tree(), "main"],
		["an unknown head", sync({ localHead: null, remoteHead: null }), tree(), "main"],
		["a branch that is not the configured one", sync({ branch: "feature" }), tree({ branch: "feature" }), "main"],
		["a working tree on a different branch than the sync says", sync(), tree({ branch: "feature" }), "main"],
		["no working-tree reading at all", sync(), null, "main"],
		["no sync reading at all", null, tree(), "main"],
	])("is NOT verified with %s", (_why, s, t, branch) => {
		expect(verifiedBaseFrom(s, t, branch, NOW)).toBeNull();
	});
});

describe("a receipt is only as current as the checkout it is verified against", () => {
	const r = (head: string | null, kind: Prerequisite["kind"] = "job_result", summary = "Background job job-1 ended succeeded"): Prerequisite => ({ runId: "run-1", key: `k-${head}`, kind, head, summary, ref: null, recordedAt: 1000 });
	it("current only when the heads are the same", () => {
		expect(evaluatePrerequisites([r("aaaaaaaa")], { head: "aaaaaaaa" })[0].state).toBe("current");
	});
	it("STALE when the checkout has moved since", () => {
		expect(evaluatePrerequisites([r("aaaaaaaa")], { head: "bbbbbbbb" })[0].state).toBe("stale");
	});
	it("UNBOUND when it never named a head — a fact that it happened, not that it still holds", () => {
		expect(evaluatePrerequisites([r(null)], { head: "aaaaaaaa" })[0].state).toBe("unbound");
		expect(evaluatePrerequisites([r(null)], null)[0].state).toBe("unbound");
	});
	it("UNVERIFIABLE NOW when the checkout is not verified (dirty, behind, unreadable): never current", () => {
		expect(evaluatePrerequisites([r("aaaaaaaa")], null)[0].state).toBe("unverifiable_now");
	});
});

describe("what the coordinator is told", () => {
	const base = { head: "aaaaaaaa", branch: "main", upstream: "origin/main", verifiedAt: NOW };
	it("says start-up is done, as a reading of a moment, with the instruction to re-check on change — and that nothing new is authorized", () => {
		const text = carriedFactsBlock(base, []) as string;
		expect(text).toContain("Start-up is done");
		expect(text).toContain("clean and level with origin/main at aaaaaaaa on main");
		expect(text).toContain("do not send `git pull --ff-only` again");
		expect(text).toContain("not live");
		expect(text).toContain("They do not authorize anything new");
	});
	it("says nothing at all when there is nothing verified and nothing recorded", () => {
		expect(carriedFactsBlock(null, [])).toBeNull();
	});
	it("states each receipt with its limit: stale, unbound and unverifiable are never worded as done", () => {
		const text = carriedFactsBlock(null, [
			{ kind: "job_result", summary: "Background job a ended succeeded", at: NOW, state: "stale", ref: "a" },
			{ kind: "job_result", summary: "Background job b ended failed", at: NOW, state: "unbound", ref: "b" },
			{ kind: "job_result", summary: "Background job c ended succeeded", at: NOW, state: "unverifiable_now", ref: "c" },
		]) as string;
		expect(text).toContain("the checkout has moved since, so re-verify before relying on it");
		expect(text).toContain("not tied to any checkout state");
		expect(text).toContain("the checkout is not verified right now");
		expect(text).not.toContain("Start-up is done");
		expect(text).not.toContain("still holds for the checkout verified now");
	});
	it("a current base receipt is not repeated beside the base statement", () => {
		const text = carriedFactsBlock(base, [{ kind: "base_verified", summary: "Checkout verified", at: NOW, state: "current", ref: null }]) as string;
		expect(text).not.toContain("Checkout verified (");
	});
});

describe("the store is bounded and first-write-wins", () => {
	let d1: RealSchemaD1;
	let env: Env;
	beforeEach(() => {
		d1 = realSchemaD1();
		env = { DB: d1.DB } as unknown as Env;
	});
	afterEach(() => d1.close());
	const put = (key: string, over: Partial<Prerequisite> = {}) => recordPrerequisite(env, { runId: "run-1", key, kind: "job_result", head: "aaaaaaaa", summary: "Background job j ended succeeded", ref: null, ...over });

	it("a replay writes nothing twice, and the first record stands", async () => {
		expect(await put("job:j", { summary: "first" })).toBe(true);
		expect(await put("job:j", { summary: "second" })).toBe(false);
		expect((await loadPrerequisites(env, "run-1"))?.map((p) => p.summary)).toEqual(["first"]);
	});
	it("a run keeps at most the cap, and one summary is clipped", async () => {
		for (let i = 0; i < MAX_PREREQUISITES + 5; i++) await put(`job:${i}`);
		expect((await loadPrerequisites(env, "run-1"))?.length).toBe(MAX_PREREQUISITES);
		await recordPrerequisite(env, { runId: "run-2", key: "k", kind: "job_result", head: null, summary: "x".repeat(2000), ref: null });
		expect(((await loadPrerequisites(env, "run-2"))?.[0].summary.length ?? 0)).toBeLessThanOrEqual(PREREQUISITE_SUMMARY_MAX + 60);
	});
	it("a run reads only its own receipts", async () => {
		await put("job:j");
		expect(await loadPrerequisites(env, "run-other")).toEqual([]);
	});
	it("an unreadable store is null — never 'none' — and a failed write never throws", async () => {
		const broken = { DB: { prepare: () => { throw new Error("down"); } } } as unknown as Env;
		expect(await loadPrerequisites(broken, "run-1")).toBeNull();
		expect(await recordPrerequisite(broken, { runId: "run-1", key: "k", kind: "job_result", head: null, summary: "s", ref: null })).toBe(false);
	});
	it("only the two platform-verified kinds can be stored", async () => {
		await expect(d1.DB.prepare("INSERT INTO run_prerequisites (run_id, key, kind, summary, recorded_at) VALUES ('r', 'k', 'inferred_from_topic', 's', 1)").run()).rejects.toThrow();
	});
});
