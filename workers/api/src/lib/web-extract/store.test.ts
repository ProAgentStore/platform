import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "../d1-sqlite.js";
import { browserSettingsForDispatch } from "../browser-settings-dispatch.js";
import type { Env } from "../../types.js";
import { WEB_EXTRACT_LIMITS } from "./constants.js";
import { bindWebExtractRun, claimWebExtractRun, finishWebExtractRun, getWebExtractRun, isWebExtractRun, markWebExtractRunning, sweepExpiredWebExtractRuns, touchWebExtractRun } from "./store.js";

let d1: RealSchemaD1;
let env: Env;
beforeEach(() => {
	d1 = realSchemaD1();
	env = { DB: d1.DB } as unknown as Env;
	d1.exec(`INSERT INTO users(id,github_login) VALUES ('u','u'),('other','other'); INSERT INTO agents(id,owner_id,slug,name,config) VALUES ('a','u','a','A','{}'); INSERT INTO agent_instances(id,agent_id,user_id,status,config) VALUES ('i','a','u','active','{}'),('i2','a','u','active','{}')`);
});
afterEach(() => d1.close());

async function newRun(instance = "i", task = `task_${crypto.randomUUID()}`) {
	const claim = await claimWebExtractRun(env, instance, "u");
	expect(claim).toBeTruthy();
	await bindWebExtractRun(env, claim as string, task);
	return task;
}

describe("web.extract run record (#1751)", () => {
	it("allows one queued-or-running run per instance, and a new one once it ends", async () => {
		const first = await newRun();
		expect(await claimWebExtractRun(env, "i", "u")).toBeNull();
		await markWebExtractRunning(env, first);
		expect(await claimWebExtractRun(env, "i", "u")).toBeNull();
		expect(await claimWebExtractRun(env, "i2", "u")).toBeTruthy(); // another instance is independent
		await finishWebExtractRun(env, first, { status: "failed", sources: [], error: "blocked", steps: 1, visited: [] });
		expect(await claimWebExtractRun(env, "i", "u")).toBeTruthy();
	});

	it("closes a run that stopped reporting, so a dead one can never wedge the instance", async () => {
		const stale = await newRun();
		d1.exec(`UPDATE web_extract_runs SET updated_at = '2000-01-01 00:00:00' WHERE id = '${stale}'`);
		expect(await claimWebExtractRun(env, "i", "u")).toBeTruthy();
		expect(await getWebExtractRun(env, "i", "u", stale)).toMatchObject({ status: "failed", error: "failed" });
	});

	it("answers { status, result, sources, error } and never rewrites a finished run", async () => {
		const id = await newRun();
		await touchWebExtractRun(env, id, ["https://example.com/a"], 2);
		expect(await getWebExtractRun(env, "i", "u", id)).toMatchObject({ id, type: "web.extract", status: "queued", sources: [], visited: ["https://example.com/a"] });
		await finishWebExtractRun(env, id, { status: "completed", result: { title: "T" }, sources: ["https://example.com/a"], steps: 3, visited: ["https://example.com/a"] });
		const done = await getWebExtractRun(env, "i", "u", id);
		expect(done).toMatchObject({ status: "completed", result: { title: "T" }, sources: ["https://example.com/a"], steps: 3 });
		expect(done).not.toHaveProperty("error");
		await finishWebExtractRun(env, id, { status: "failed", sources: [], error: "failed", steps: 9, visited: [] });
		expect(await getWebExtractRun(env, "i", "u", id)).toMatchObject({ status: "completed", steps: 3 });
	});

	it("is scoped to its owner", async () => {
		const id = await newRun();
		expect(await getWebExtractRun(env, "i", "other", id)).toBeNull();
		expect(await getWebExtractRun(env, "i2", "u", id)).toBeNull();
		expect(await isWebExtractRun(env, "i", "u", id)).toBe(true);
		expect(await isWebExtractRun(env, "i", "other", id)).toBe(false);
	});

	it("keeps results only for the retention window, then deletes them", async () => {
		const old = await newRun("i", "task_old");
		await finishWebExtractRun(env, old, { status: "completed", result: { a: 1 }, sources: ["https://example.com/"], steps: 1, visited: [] });
		const fresh = await newRun("i", "task_fresh");
		const eightDays = new Date(Date.now() - (WEB_EXTRACT_LIMITS.retentionDays + 1) * 86_400_000).toISOString().replace("T", " ").slice(0, 19);
		d1.exec(`UPDATE web_extract_runs SET created_at = '${eightDays}' WHERE id = 'task_old'`);
		expect(await sweepExpiredWebExtractRuns(env)).toBe(1);
		expect(await getWebExtractRun(env, "i", "u", old)).toBeNull();
		expect(await getWebExtractRun(env, "i", "u", fresh)).not.toBeNull();
	});
});

describe("fresh throwaway profile on every web.extract dispatch (#1751)", () => {
	const persistentSettings = () => d1.exec(`UPDATE agent_instances SET config = '{"browserProfilePolicy":"persistent","browserEngine":"chrome"}' WHERE id = 'i'`);

	it("forces an ephemeral profile at task creation, even when the instance is set to a persistent one", async () => {
		persistentSettings();
		const wire = await browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.250", { type: "web.extract", input: {} });
		expect(wire.browserProfilePolicy).toBe("ephemeral");
		const ordinary = await browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.250", { type: "browser.task", input: {} });
		expect(ordinary.browserProfilePolicy).toBe("persistent");
	});

	it("forces it on every later browser call for the run, and for that run only", async () => {
		persistentSettings();
		const id = await newRun();
		for (const path of ["/browser/act", "/browser/snapshot", "/browser/complete", "/browser/event"]) {
			expect((await browserSettingsForDispatch(env, "i", "u", path, null, "0.4.250", { taskId: id })).browserProfilePolicy, path).toBe("ephemeral");
		}
		expect((await browserSettingsForDispatch(env, "i", "u", "/browser/act", null, "0.4.250", { taskId: "task_somebody_else" })).browserProfilePolicy).toBe("persistent");
		expect((await browserSettingsForDispatch(env, "i", "other", "/browser/act", null, "0.4.250", { taskId: id })).browserProfilePolicy).not.toBe("ephemeral");
	});

	it("always dispatches Chromium, whatever engine the instance is set to (#1759): never WebKit or Firefox", async () => {
		const id = await newRun();
		for (const engine of ["webkit", "firefox", "chrome", "msedge"]) {
			d1.exec(`UPDATE agent_instances SET config = '{"browserProfilePolicy":"persistent","browserEngine":"${engine}"}' WHERE id = 'i'`);
			expect((await browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.268", { type: "web.extract", input: {} })).browserEngine, engine).toBe("chromium");
			expect((await browserSettingsForDispatch(env, "i", "u", "/browser/act", null, "0.4.268", { taskId: id })).browserEngine, engine).toBe("chromium");
			expect((await browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.268", { type: "browser.task", input: {} })).browserEngine, engine).toBe(engine);
		}
	});

	it("never goes out as the legacy (real-profile) path, and refuses a runner too old to honour the setting", async () => {
		// No browser settings at all on the instance: an ordinary task would take the runner's legacy
		// profile. A web.extract task must still be told ephemeral.
		const wire = await browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.250", { type: "web.extract", input: {} });
		expect(wire).toMatchObject({ browserProfilePolicy: "ephemeral" });
		await expect(browserSettingsForDispatch(env, "i", "u", "/tasks", null, "0.4.100", { type: "web.extract", input: {} })).rejects.toThrow(/requires CLI/);
	});
});
