import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "../d1-sqlite.js";
import { buildInstanceBoard } from "../board.js";
import { readBoardProjection } from "../board-projection.js";
import { sqlTimeToIso } from "../sql-time.js";
import { clearFinishedRuntimeTasks, mirrorRuntimeTask, mirroredRuntimeTask, mirroredRuntimeTasks } from "../../routes/instances-runtime.js";
import type { Env } from "../../types.js";
import { bindWebExtractRun, claimWebExtractRun, finishWebExtractRun, getWebExtractRun, markWebExtractRunning, sweepExpiredWebExtractRuns } from "./store.js";

let d1: RealSchemaD1;
let env: Env;
const migration = readFileSync(fileURLToPath(new URL("../../../migrations/0360_web_extract_task_mirror.sql", import.meta.url)), "utf8");
const rawTask = (id: string, status = "running") => ({ id, type: "web.extract", status, title: "Web lookup", input: { instruction: "Public page lookup" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" });
const stored = (id: string) => mirroredRuntimeTask(env, "i", "u", id) as Promise<Record<string, unknown> | null>;

beforeEach(() => {
	d1 = realSchemaD1();
	env = { DB: d1.DB } as unknown as Env;
	d1.exec(`INSERT INTO users(id,github_login) VALUES ('u','u'),('other','other'); INSERT INTO agents(id,owner_id,slug,name,config) VALUES ('a','u','a','A','{}'); INSERT INTO agent_instances(id,agent_id,user_id,status,config) VALUES ('i','a','u','active','{}'),('i2','a','u','active','{}'),('other-i','a','other','active','{}')`);
});
afterEach(() => d1.close());

async function start(id: string) {
	const claim = await claimWebExtractRun(env, "i", "u");
	expect(claim).toBeTruthy();
	await bindWebExtractRun(env, claim as string, id);
	await mirrorRuntimeTask(env, "i", "u", rawTask(id));
	await markWebExtractRunning(env, id);
}

describe("authoritative web.extract board outcomes (#1763)", () => {
	it.each(["completed", "failed", "cancelled"] as const)("updates both board views to %s without waiting for a runner poll", async (status) => {
		await start("task");
		await finishWebExtractRun(env, "task", { status, result: status === "completed" ? { body: "PRIVATE_RESULT" } : undefined, sources: [], error: status === "completed" ? undefined : "failed", reason: status === "completed" ? undefined : "The lookup stopped.", steps: 3, visited: [] });
		const mirror = await stored("task");
		expect(mirror).toMatchObject({ status, title: "Web lookup", input: { instruction: "Public page lookup" }, completedAt: expect.any(String) });
		expect(JSON.stringify(mirror)).not.toContain("PRIVATE_RESULT");
		expect(mirror).not.toHaveProperty("result");
		if (status === "completed") expect(mirror).not.toHaveProperty("error");
		else expect(mirror?.error).toBe("The lookup stopped.");
		expect((await buildInstanceBoard(env, "i", "u")).items.find((card) => card.latestTaskId === "task")).toMatchObject({ status, runStatus: status });
		expect((await readBoardProjection(env, "i", "u")).find((card) => card.native.taskId === "task")).toMatchObject({ native: { status } });
		const terminal = await getWebExtractRun(env, "i", "u", "task");
		expect(mirror?.completedAt).toBe(sqlTimeToIso(terminal?.finishedAt as string));
	});

	it.each(["completed", "failed", "cancelled"] as const)("does not regress %s after late or conflicting runner snapshots or repeated finish", async (status) => {
		await start("task");
		await finishWebExtractRun(env, "task", { status, sources: [], error: status === "completed" ? undefined : "failed", reason: "Terminal outcome", steps: 2, visited: [] });
		const finishedAt = (await stored("task"))?.completedAt;
		for (const late of ["queued", "running", "completed", "failed", "cancelled"])
			await mirrorRuntimeTask(env, "i", "u", { ...rawTask("task", late), error: "Stale runner error" });
		await finishWebExtractRun(env, "task", { status: status === "completed" ? "failed" : "completed", sources: [], steps: 9, visited: [] });
		expect(await stored("task")).toMatchObject({ status, completedAt: finishedAt });
		expect((await stored("task"))?.error).not.toBe("Stale runner error");
	});

	it("preserves cleared cards and human board placement", async () => {
		await start("hidden");
		d1.exec("UPDATE instance_runtime_tasks SET hidden = 1 WHERE id = 'hidden'; INSERT INTO board_items(instance_id,user_id,job_key,user_status,title,position) VALUES ('i','u','hidden','needs_human','My label',7)");
		await finishWebExtractRun(env, "hidden", { status: "completed", sources: [], steps: 1, visited: [] });
		await mirrorRuntimeTask(env, "i", "u", rawTask("hidden"));
		expect(await mirroredRuntimeTasks(env, "i", "u")).toEqual([]);
		expect(d1.sqlite.prepare("SELECT hidden FROM instance_runtime_tasks WHERE id='hidden'").get()).toEqual({ hidden: 1 });
		expect(d1.sqlite.prepare("SELECT user_status,title,position FROM board_items WHERE job_key='hidden'").get()).toEqual({ user_status: "needs_human", title: "My label", position: 7 });
	});

	it("cannot overwrite completion when an in-flight runner mirror already read the running state", async () => {
		await start("racing");
		let ready!: () => void, release!: () => void;
		const reachedWrite = new Promise<void>((resolve) => { ready = resolve; });
		const mayWrite = new Promise<void>((resolve) => { release = resolve; });
		const delayed = { ...env, DB: new Proxy(env.DB, { get(db, key) {
			if (key !== "prepare") return Reflect.get(db, key);
			return (sql: string) => {
				const statement = db.prepare(sql);
				if (!sql.includes("INSERT INTO instance_runtime_tasks")) return statement;
				return new Proxy(statement, { get(target, prop) {
					if (prop !== "bind") return Reflect.get(target, prop);
					return (...values: unknown[]) => {
						const bound = target.bind(...values);
						return new Proxy(bound, { get(prepared, name) {
							if (name !== "run") return Reflect.get(prepared, name);
							return async () => { ready(); await mayWrite; return prepared.run(); };
						} });
					};
				} });
			};
		} }) } as Env;
		const pendingMirror = mirrorRuntimeTask(delayed, "i", "u", rawTask("racing"));
		await reachedWrite;
		await finishWebExtractRun(env, "racing", { status: "completed", sources: [], steps: 1, visited: [] });
		release();
		await pendingMirror;
		expect(await stored("racing")).toMatchObject({ status: "completed" });
	});

	it("keeps terminal cards terminal after the short-lived extracted result is swept", async () => {
		await start("task");
		await finishWebExtractRun(env, "task", { status: "completed", sources: [], steps: 1, visited: [] });
		d1.exec("UPDATE web_extract_runs SET created_at='2000-01-01 00:00:00' WHERE id='task'");
		await sweepExpiredWebExtractRuns(env);
		await mirrorRuntimeTask(env, "i", "u", rawTask("task"));
		expect(await stored("task")).toMatchObject({ status: "completed" });
		expect(await clearFinishedRuntimeTasks(env, "i", "u")).toBe(1);
	});

	it("also closes the mirror when a silent run is failed during the next claim", async () => {
		await start("stale");
		d1.exec("UPDATE web_extract_runs SET updated_at='2000-01-01 00:00:00' WHERE id='stale'");
		expect(await claimWebExtractRun(env, "i", "u")).toBeTruthy();
		expect(await stored("stale")).toMatchObject({ status: "failed", error: "The lookup stopped reporting and was closed." });
	});

	it("does not change ordinary task transitions or let another tenant overwrite a lookup", async () => {
		await start("lookup");
		await finishWebExtractRun(env, "lookup", { status: "completed", sources: [], steps: 1, visited: [] });
		d1.sqlite.prepare("UPDATE instance_runtime_tasks SET status='running', payload=? WHERE id='lookup'").run(JSON.stringify(rawTask("lookup")));
		await mirrorRuntimeTask(env, "other-i", "other", { ...rawTask("lookup"), title: "Other owner" });
		await mirrorRuntimeTask(env, "i2", "u", { ...rawTask("lookup"), title: "Other instance" });
		// A foreign request must not even reconcile the other owner's stale record.
		expect(await stored("lookup")).toMatchObject({ status: "running", title: "Web lookup" });
		await mirrorRuntimeTask(env, "i", "u", rawTask("lookup"));
		expect(await stored("lookup")).toMatchObject({ status: "completed", title: "Web lookup" });
		await mirrorRuntimeTask(env, "i", "u", { id: "ordinary", type: "ticket", status: "running" });
		await mirrorRuntimeTask(env, "i", "u", { id: "ordinary", type: "ticket", status: "needs_human" });
		expect(await stored("ordinary")).toMatchObject({ status: "needs_human", type: "ticket" });
	});

	it("backfills only existing matching terminal lookup cards, preserving metadata and tombstones", async () => {
		await start("old");
		await finishWebExtractRun(env, "old", { status: "completed", result: { body: "PRIVATE_RESULT" }, sources: [], steps: 2, visited: [] });
		// Reproduce the old mirror state while the authoritative run is completed.
		d1.sqlite.prepare("UPDATE instance_runtime_tasks SET status='running', payload=?, hidden=1 WHERE id='old'").run(JSON.stringify({ ...rawTask("old"), error: "Stale error" }));
		d1.exec("INSERT INTO web_extract_runs(id,instance_id,user_id,status,created_at,updated_at,finished_at) VALUES ('no-card','i','u','completed',datetime('now'),datetime('now'),datetime('now'))");
		await mirrorRuntimeTask(env, "other-i", "other", rawTask("unrelated"));
		d1.exec("INSERT INTO web_extract_runs(id,instance_id,user_id,status,created_at,updated_at,finished_at) VALUES ('mismatch','i','u','completed',datetime('now'),datetime('now'),datetime('now'))");
		await mirrorRuntimeTask(env, "other-i", "other", rawTask("mismatch"));
		d1.exec(migration);
		expect(await stored("old")).toMatchObject({ status: "completed", title: "Web lookup", input: rawTask("old").input });
		expect(await stored("old")).not.toHaveProperty("error");
		expect(JSON.stringify(await stored("old"))).not.toContain("PRIVATE_RESULT");
		expect(d1.sqlite.prepare("SELECT hidden FROM instance_runtime_tasks WHERE id='old'").get()).toEqual({ hidden: 1 });
		expect(await stored("no-card")).toBeNull();
		expect(await mirroredRuntimeTask(env, "other-i", "other", "unrelated")).toMatchObject({ status: "running" });
		expect(await mirroredRuntimeTask(env, "other-i", "other", "mismatch")).toMatchObject({ status: "running" });
	});
});
