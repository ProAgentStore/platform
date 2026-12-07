/**
 * #1755 — one automatic, verified recovery per safe, abandoned checkout blocker; then the queue resumes.
 *
 * Real schema (D1 over sqlite), real queue store; the engine start is faked. The machine is either a stub (to force
 * each outcome) or the RUNNER'S OWN `recoverCheckout` over a temp synthetic git repo — never a live checkout.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoverCheckout } from "../../../../packages/browser-runner/src/coding/checkout-recover.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import type { Env } from "../types.js";

const start = vi.fn();
const machine = { call: vi.fn(), online: true };
vi.mock("./provider-account-hold.js", () => ({ automaticProviderHold: async () => null }));
vi.mock("../routes/push.js", () => ({ notifyUser: async () => undefined }));
vi.mock("./agent-capabilities.js", () => ({ capabilitiesForInstance: async () => ({ workflow: "CODING_SESSION" }) }));
vi.mock("./delegation-budget-store.js", () => ({ openBudget: async () => ({ id: "bud-1" }), resolveAccountCeilings: async () => ({ loopMaxIterations: 10 }) }));
vi.mock("./loop-drivers.js", async (orig) => ({
	loopDriverFor: () => ({ id: "coding", label: "the engine", start: (...a: unknown[]) => start(...a) }),
	startRefusalIsWaitable: (await orig<typeof import("./loop-drivers.js")>()).startRefusalIsWaitable,
}));
vi.mock("./runner-client.js", async (orig) => ({
	...(await orig<typeof import("./runner-client.js")>()),
	getBoundRunnerConn: async () => (!machine.online ? null : { runnerNode: "m1", endpointUrl: "x", token: "t", instanceId: "i1", userId: "u1", env: {}, relayName: "r" }),
	callRunner: (...a: unknown[]) => machine.call(...a),
}));

const { tryDequeueAndStart } = await import("./objective-queue-start.js");
const { enqueueObjective } = await import("./objective-queue.js");
const { readRepoBlocker, setRepoBlocker } = await import("./repo-admission-blocker.js");
const { autoRecoverBlockedRepo, describeRecovery, listRecoveries, repoBlockersWithRecovery } = await import("./checkout-recovery.js");
const { readBoardProjection } = await import("./board-projection.js");

let d1: RealSchemaD1;
let env: Env;
let root: string;
let work: string;
let origin: string;
const key = { instanceId: "i1", userId: "u1", repoId: "r1" };
const BLOCKER = "The checkout is dirty and 1 commit behind origin/main, so a fast-forward cannot run (#801).";
const git = (dir: string, ...argv: string[]) => execFileSync("git", argv, { cwd: dir, encoding: "utf-8" });
const T0 = Date.now() - 30 * 60_000; // the ended run's window

function makeRepo() {
	root = mkdtempSync(join(tmpdir(), "pags-recovery-api-"));
	origin = join(root, "origin.git");
	work = join(root, "work");
	execFileSync("git", ["init", "--bare", "-b", "main", origin]);
	const seed = join(root, "seed");
	execFileSync("git", ["clone", "-q", origin, seed]);
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"]]) git(seed, "config", k, v);
	writeFileSync(join(seed, "a.txt"), "one\n");
	git(seed, "add", ".");
	git(seed, "commit", "-q", "-m", "init");
	git(seed, "push", "-q", "origin", "HEAD:main");
	execFileSync("git", ["clone", "-q", origin, work]);
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"]]) git(work, "config", k, v);
	writeFileSync(join(seed, "a.txt"), "one\ntwo\n");
	git(seed, "commit", "-qam", "upstream");
	git(seed, "push", "-q", "origin", "HEAD:main");
	git(work, "fetch", "-q");
}
/** Run A's leftovers: an edit to a tracked file and a new file, written inside A's ended window. */
function abandon() {
	writeFileSync(join(work, "a.txt"), "A's unfinished edit\n");
	mkdirSync(join(work, "sub"));
	writeFileSync(join(work, "sub", "n.txt"), "A's new file\n");
	const at = new Date(T0 + 5 * 60_000);
	for (const f of ["a.txt", "sub/n.txt", "sub"]) utimesSync(join(work, f), at, at);
}

beforeEach(() => {
	start.mockReset();
	machine.call.mockReset();
	machine.online = true;
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	makeRepo();
	d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, workdir, branch) VALUES ('r1', 'i1', 'u1', 'owner/repo', '${work.replace(/\\/g, "/")}', 'main')`);
	d1.exec("INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, client_type, status) VALUES ('s-old', 'i1', 'r1', 'u1', 'claude', 'ended')");
	d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at, finished_at, session_id) VALUES ('run-old', 'u1', 'i1', 'old', 'failed', 10, ${T0}, ${T0 + 10 * 60_000}, 's-old')`);
	env = { DB: d1.DB } as unknown as Env;
	let n = 0;
	start.mockImplementation(async () => ({ ok: true, runId: `run-${++n}`, driver: "coding" }));
	// The machine is the runner's own recovery, over the temp repo.
	machine.call.mockImplementation(async (_c: unknown, path: string, body: Record<string, unknown>) => {
		expect(path).toBe("/coding/checkout-recover");
		return recoverCheckout(body.workDir as string, body as never);
	});
});
afterEach(() => {
	d1.close();
	rmSync(root, { recursive: true, force: true });
});

const block = (runId = "run-blocked") => setRepoBlocker(env, { ...key, message: BLOCKER, runId, now: 1000 });

describe("the one automatic recovery", () => {
	it("A dirties and abandons; B starts: the work is preserved and verified, the tree fast-forwarded, the queue resumes", async () => {
		abandon();
		await block();
		await enqueueObjective(env, { instanceId: "i1", userId: "u1", repoId: "r1", objective: "B: the next objective" });
		const out = await tryDequeueAndStart(env, "i1", "r1", "u1");
		expect(out).toMatchObject({ drained: true });
		expect(start).toHaveBeenCalledTimes(1);
		expect(await readRepoBlocker(env, "i1", "r1")).toBeNull();
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("one\ntwo\n");
		expect(git(work, "status", "--porcelain").trim()).toBe("");
		const [rec] = await listRecoveries(env, "i1", "u1");
		expect(rec).toMatchObject({ state: "preserved", files: 2 });
		expect(git(work, "show", `${rec.backupCommit}:a.txt`)).toBe("A's unfinished edit\n");
		expect(git(work, "show", `${rec.backupCommit}^3:sub/n.txt`)).toBe("A's new file\n");
		expect(git(origin, "for-each-ref", "refs/pags/").trim()).toBe(""); // nothing was published
		// maintenance, not delivery: the recovery is not a run
		const runs = await d1.DB.prepare("SELECT COUNT(*) AS n FROM agent_loop_runs").first<{ n: number }>();
		expect(runs?.n).toBe(1);
	});

	it("makes exactly ONE attempt per blocker, even when drains race", async () => {
		abandon();
		await block();
		const blocker = (await readRepoBlocker(env, "i1", "r1"))!;
		const call = vi.fn().mockResolvedValue({ ok: false, outcome: "unsafe", reason: "nope", files: 2, head: "h", digest: "d", backup: null, clean: false, pulled: null });
		const rs = await Promise.all([1, 2, 3].map(() => autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { call: call as never, conn: { runnerNode: "m1" } as never })));
		expect(call).toHaveBeenCalledTimes(1); // inspect only; the refusal ended it
		expect(rs.filter((r) => r.recovery?.state === "refused").length).toBeGreaterThanOrEqual(1);
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { call: call as never, conn: { runnerNode: "m1" } as never });
		expect(call).toHaveBeenCalledTimes(1); // a later drain never retries it
		expect(await readRepoBlocker(env, "i1", "r1")).not.toBeNull();
	});

	it("a NEW blocker (a fresh stop) earns its own attempt", async () => {
		abandon();
		await block("run-1");
		const call = vi.fn().mockResolvedValue({ ok: false, outcome: "unsafe", reason: "nope", files: 2, head: "h", digest: "d", backup: null, clean: false, pulled: null });
		const deps = { call: call as never, conn: { runnerNode: "m1" } as never };
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker: (await readRepoBlocker(env, "i1", "r1"))! }, deps);
		d1.exec("UPDATE coding_repos SET admission_blocker = NULL, admission_blocker_at = NULL, admission_blocker_run_id = NULL");
		await setRepoBlocker(env, { ...key, message: BLOCKER, runId: "run-2", now: 5000 });
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker: (await readRepoBlocker(env, "i1", "r1"))! }, deps);
		expect(call).toHaveBeenCalledTimes(2);
	});

	it("refuses and changes nothing when a session still owns the checkout", async () => {
		abandon();
		await block();
		d1.exec("INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at, session_id) VALUES ('run-live', 'u1', 'i1', 'live', 'running', 10, " + Date.now() + ", 's-old')");
		d1.exec("UPDATE coding_sessions SET status = 'active' WHERE id = 's-old'");
		const out = await tryDequeueAndStart(env, "i1", "r1", "u1");
		expect(out).toMatchObject({ drained: false });
		expect(machine.call).not.toHaveBeenCalled();
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("A's unfinished edit\n");
		expect(await readRepoBlocker(env, "i1", "r1")).not.toBeNull();
	});

	it("does not run while another recovery holds the same machine and folder", async () => {
		abandon();
		await block();
		d1.exec(`INSERT INTO checkout_recoveries (id, instance_id, user_id, repo_id, fingerprint, lock_key, state, created_at, updated_at) VALUES ('x', 'i2', 'u1', 'rX', 'f', '${`m1|${work.replace(/\\/g, "/")}`.toLowerCase()}', 'claimed', ${Date.now()}, ${Date.now()})`);
		const r = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker: (await readRepoBlocker(env, "i1", "r1"))! });
		expect(r.recovered).toBe(false);
		expect(machine.call).not.toHaveBeenCalled();
	});

	it("an unpublished commit, an unattributable file or a changed tree is a named refusal that leaves the queue held", async () => {
		abandon();
		writeFileSync(join(work, "stranger.txt"), "written outside any run\n"); // mtime is now: not in A's window
		await block();
		await enqueueObjective(env, { instanceId: "i1", userId: "u1", repoId: "r1", objective: "B" });
		const out = (await tryDequeueAndStart(env, "i1", "r1", "u1")) as { drained: boolean; held?: string };
		expect(out.drained).toBe(false);
		expect(out.held).toContain("repo_blocked");
		expect(out.held).toContain("Automatic recovery was not safe here and touched nothing");
		expect(start).not.toHaveBeenCalled();
		expect(readFileSync(join(work, "stranger.txt"), "utf-8")).toBe("written outside any run\n");
		expect(git(work, "stash", "list").trim()).toBe("");
	});

	it("race: the tree changes between inspection and act -> `changed`, nothing stashed, blocker stays", async () => {
		abandon();
		await block();
		let calls = 0;
		machine.call.mockImplementation(async (_c: unknown, _p: string, body: Record<string, unknown>) => {
			if (++calls === 2) {
				writeFileSync(join(work, "a.txt"), "a person edited it just now" + String.fromCharCode(10)); // between the look and the act ...
				const at = new Date(T0 + 6 * 60_000);
				utimesSync(join(work, "a.txt"), at, at); // ... with a write time that still looks like the old run's, so only the digest can tell
			}
			return recoverCheckout(body.workDir as string, body as never);
		});
		const r = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker: (await readRepoBlocker(env, "i1", "r1"))! });
		expect(r.recovery?.state).toBe("changed");
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("a person edited it just now\n");
		expect(git(work, "stash", "list").trim()).toBe("");
		expect(await readRepoBlocker(env, "i1", "r1")).not.toBeNull();
	});

	it("uncertainty AFTER the act began is never retried: the record stays uncertain and the machine is not asked again", async () => {
		abandon();
		await block();
		let calls = 0;
		machine.call.mockImplementation(async (_c: unknown, _p: string, body: Record<string, unknown>) => {
			if (++calls === 2) throw new Error("Runner disconnected: connected but not responding"); // the act call: it may or may not have landed
			return recoverCheckout(body.workDir as string, body as never);
		});
		const blocker = (await readRepoBlocker(env, "i1", "r1"))!;
		const r = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker });
		expect(r.recovered).toBe(false);
		expect(["uncertain", "failed"]).toContain(r.recovery?.state); // either way: an act that may have landed is final
		expect(await readRepoBlocker(env, "i1", "r1")).not.toBeNull();
		machine.call.mockClear();
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: Date.now() + 24 * 3_600_000 });
		expect(machine.call).not.toHaveBeenCalled();
	});

	it("MCP and Board read ONE record: the same receipt, the next owner named", async () => {
		abandon();
		writeFileSync(join(work, "stranger.txt"), "x\n");
		await block();
		await enqueueObjective(env, { instanceId: "i1", userId: "u1", repoId: "r1", objective: "B waits" });
		await tryDequeueAndStart(env, "i1", "r1", "u1");
		const [mcp] = await repoBlockersWithRecovery(env, "i1", "u1");
		expect(mcp.receipt).toBe(describeRecovery(mcp.recovery!));
		expect(mcp.nextOwner).toBe("owner");
		const cards = await readBoardProjection(env, "i1", "u1");
		const card = cards.find((c) => c.title.includes("B waits"));
		expect(card?.lane).toBe("blocked");
		expect(card?.blocker?.what).toContain(mcp.receipt!);
	});
});

describe("post-release #1755: a refusal that changed nothing does not spend the blocker's one attempt", () => {
	const blockerNow = async () => (await readRepoBlocker(env, "i1", "r1"))!;
	const rowOf = async () => d1.DB.prepare("SELECT state, unavailable_kind, next_check_at, attempts, reason, earlier_reason, updated_at FROM checkout_recoveries").first<Record<string, unknown>>();
	const stashCount = () => git(work, "stash", "list").trim().split("\n").filter(Boolean).length;

	it("offline first, compatible machine later: the first drain is a proven no-op refusal; the next normal drain preserves the edits and repairs exactly once", async () => {
		abandon();
		await block();
		await enqueueObjective(env, { instanceId: "i1", userId: "u1", repoId: "r1", objective: "B: next" });
		machine.online = false;
		const first = (await tryDequeueAndStart(env, "i1", "r1", "u1")) as { drained: boolean; held?: string };
		expect(first.drained).toBe(false);
		expect(first.held).toContain("could not start and changed nothing");
		expect(machine.call).not.toHaveBeenCalled();
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("A's unfinished edit\n");
		expect(stashCount()).toBe(0);
		expect(await rowOf()).toMatchObject({ state: "unavailable", unavailable_kind: "offline", next_check_at: null });
		// still offline: re-asking costs nothing and writes nothing
		const before = (await rowOf())?.updated_at;
		await tryDequeueAndStart(env, "i1", "r1", "u1");
		await tryDequeueAndStart(env, "i1", "r1", "u1");
		expect(machine.call).not.toHaveBeenCalled();
		expect((await rowOf())?.updated_at).toBe(before);
		// the compatible runner comes online: the ordinary drain re-evaluates
		machine.online = true;
		const out = await tryDequeueAndStart(env, "i1", "r1", "u1");
		expect(out).toMatchObject({ drained: true });
		expect(start).toHaveBeenCalledTimes(1);
		expect(stashCount()).toBe(1);
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("one\ntwo\n");
		const [rec] = await listRecoveries(env, "i1", "u1");
		expect(rec.state).toBe("preserved");
		expect(git(work, "show", `${rec.backupCommit}:a.txt`)).toBe("A's unfinished edit\n");
		expect(rec.earlier).toContain("no live runner connection"); // the prior receipt is retained
		expect(describeRecovery(rec)).toContain("Earlier check");
		expect(await rowOf()).toMatchObject({ state: "preserved", attempts: 2 });
		// and it is not repeated
		const count = machine.call.mock.calls.length;
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker: { repoId: "r1", message: BLOCKER, since: 1000, runId: "run-blocked" } });
		expect(machine.call.mock.calls.length).toBe(count);
	});

	it("an old CLI (404 on the read-only inspect) is unavailable, throttled, and retried once the delay has passed", async () => {
		abandon();
		await block();
		const blocker = await blockerNow();
		let supported = false;
		machine.call.mockImplementation(async (_c: unknown, _p: string, body: Record<string, unknown>) => {
			if (!supported) throw new Error("POST /coding/checkout-recover → 404");
			return recoverCheckout(body.workDir as string, body as never);
		});
		const t0 = Date.now();
		const r1 = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: t0 });
		expect(r1.recovery).toMatchObject({ state: "unavailable", unavailableKind: "unsupported" });
		expect(describeRecovery(r1.recovery!)).toContain("Update the CLI");
		expect(machine.call).toHaveBeenCalledTimes(1);
		// repeated drains inside the window do not ask the machine again
		for (const dt of [1_000, 60_000, 4 * 60_000]) await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: t0 + dt });
		expect(machine.call).toHaveBeenCalledTimes(1);
		// past the window, still old: one more check, and the delay doubles
		const t1 = t0 + 6 * 60_000;
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: t1 });
		expect(machine.call).toHaveBeenCalledTimes(2);
		expect(Number((await rowOf())?.next_check_at)).toBe(t1 + 10 * 60_000);
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: t1 + 9 * 60_000 });
		expect(machine.call).toHaveBeenCalledTimes(2);
		// the CLI is updated: the next check after the window repairs it, once
		supported = true;
		const r = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: t1 + 11 * 60_000 });
		expect(r.recovered).toBe(true);
		expect(stashCount()).toBe(1);
		expect(r.recovery?.earlier).toContain("older than");
	});

	it("never retries ambiguous, mutated, in-flight, refused-as-unsafe or successful outcomes, however long ago", async () => {
		abandon();
		await block();
		const blocker = await blockerNow();
		const far = Date.now() + 48 * 3_600_000;
		for (const state of ["uncertain", "failed", "changed", "refused", "claimed", "preserved"]) {
			d1.exec("DELETE FROM checkout_recoveries");
			d1.exec(`INSERT INTO checkout_recoveries (id, instance_id, user_id, repo_id, fingerprint, lock_key, state, reason, created_at, updated_at) VALUES ('x-${state}', 'i1', 'u1', 'r1', '${blocker.since}:${blocker.runId}', 'k', '${state}', 'because', 1, ${Date.now() - 24 * 3_600_000})`);
			machine.call.mockClear();
			const r = await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker }, { now: far });
			expect(machine.call, state).not.toHaveBeenCalled();
			expect(r.recovery?.state, state).toBe(state);
			expect((await rowOf())?.state, state).toBe(state);
		}
		expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("A's unfinished edit\n");
	});

	it("race: two drains that both see the machine come back take ONE attempt", async () => {
		abandon();
		await block();
		const blocker = await blockerNow();
		machine.online = false;
		await autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker });
		machine.online = true;
		await Promise.all([1, 2, 3].map(() => autoRecoverBlockedRepo(env, { instanceId: "i1", userId: "u1", blocker })));
		expect(machine.call).toHaveBeenCalledTimes(2); // one inspect + one act, by one winner
		expect(stashCount()).toBe(1);
	});

	it("Board and MCP read the same unavailable receipt, and the same preserved one with the earlier receipt kept", async () => {
		abandon();
		await block();
		await enqueueObjective(env, { instanceId: "i1", userId: "u1", repoId: "r1", objective: "B waits" });
		machine.online = false;
		await tryDequeueAndStart(env, "i1", "r1", "u1");
		const [mcp] = await repoBlockersWithRecovery(env, "i1", "u1");
		expect(mcp.recovery?.state).toBe("unavailable");
		expect(mcp.nextOwner).toBe("owner");
		expect(mcp.receipt).toContain("Bring the machine online");
		const card = (await readBoardProjection(env, "i1", "u1")).find((c) => c.title.includes("B waits"));
		expect(card).toMatchObject({ lane: "blocked", needsYou: true });
		expect(card?.blocker?.what).toContain(mcp.receipt!);
		machine.online = true;
		await tryDequeueAndStart(env, "i1", "r1", "u1");
		const [done] = await listRecoveries(env, "i1", "u1");
		expect(done.state).toBe("preserved");
		expect(describeRecovery(done)).toContain("no live runner connection");
	});

	it("the migration heals released refusals by their exact wording and nothing else", async () => {
		const { readFileSync: read } = await import("node:fs");
		d1.exec("DELETE FROM checkout_recoveries");
		const ins = (id: string, state: string, reason: string, ref: string | null) =>
			d1.exec(`INSERT INTO checkout_recoveries (id, instance_id, user_id, repo_id, fingerprint, state, reason, backup_ref, created_at, updated_at) VALUES ('${id}', 'i1', 'u1', 'r1', '${id}', '${state}', '${reason.replace(/'/g, "''")}', ${ref ? `'${ref}'` : "NULL"}, 1, 1)`);
		ins("old-cli", "refused", "the machine's CLI is older than 0.4.270, which serves automatic recovery", null);
		ins("offline", "refused", "the machine that holds this checkout has no live runner connection", null);
		ins("unsafe", "refused", "3 commits here are not on the remote", null);
		ins("saved", "refused", "the machine's CLI is older than 0.4.270, which serves automatic recovery", "refs/pags/recovered/x");
		ins("done", "preserved", "ok", "refs/pags/recovered/y");
		const sql = read(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations", "0358_checkout_recovery_retry.sql"), "utf-8").split(String.fromCharCode(10)).map((l) => l.replace(/--.*$/, "")).join(String.fromCharCode(10));
		for (const stmt of sql.split(";").map((x) => x.trim()).filter((x) => x.startsWith("UPDATE"))) d1.exec(stmt);
		const rows = Object.fromEntries(((await d1.DB.prepare("SELECT id, state, unavailable_kind FROM checkout_recoveries").all<{ id: string; state: string; unavailable_kind: string | null }>()).results ?? []).map((r) => [r.id, `${r.state}/${r.unavailable_kind}`]));
		expect(rows).toEqual({ "old-cli": "unavailable/unsupported", offline: "unavailable/offline", unsafe: "refused/null", saved: "refused/null", done: "preserved/null" });
	});
});
