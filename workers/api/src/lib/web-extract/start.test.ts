import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "../d1-sqlite.js";
import { HttpError } from "../auth.js";
import type { Env } from "../../types.js";

const runtime = vi.hoisted(() => ({ live: true, taskTypes: ["echo", "web.extract"] as unknown, capabilities: ["browser.playwright", "web.extract.netguard"] as unknown, calls: [] as Array<{ path: string; init?: RequestInit }>, n: 0 }));
vi.mock("../../routes/instances-runtime.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../routes/instances-runtime.js")>()),
	requireLiveRuntime: async () => {
		if (!runtime.live) throw new HttpError(503, "No runner connected. Start it with: pags up");
		return { instance_id: "i", user_id: "u" };
	},
	callRuntime: async (_env: Env, _row: unknown, path: string, init?: RequestInit) => {
		runtime.calls.push({ path, init });
		if (path === "/capabilities") return Response.json({ taskTypes: runtime.taskTypes, capabilities: runtime.capabilities });
		if (path === "/tasks") return Response.json({ id: `task_${++runtime.n}`, type: "web.extract", status: "running" });
		return Response.json({ ok: true });
	},
	mirrorRuntimeTasks: async () => undefined,
}));

import { parseWebExtractInput, startWebExtract } from "./start.js";
import { getWebExtractRun } from "./store.js";

let d1: RealSchemaD1;
let env: Env;
const created: unknown[] = [];
const INPUT = { instruction: "Find the lyrics of Earth Angel by The Penguins", formatRules: "ChordPro", schema: { type: "object", properties: { title: { type: "string" } } } };

beforeEach(() => {
	d1 = realSchemaD1();
	created.length = 0;
	runtime.live = true;
	runtime.taskTypes = ["echo", "web.extract"];
	runtime.capabilities = ["browser.playwright", "web.extract.netguard"];
	runtime.calls = [];
	runtime.n = 0;
	env = { DB: d1.DB, WEB_EXTRACT: { create: async (o: unknown) => { created.push(o); return { id: "wf" }; } } } as unknown as Env;
	d1.exec(`INSERT INTO users(id,github_login) VALUES ('u','u'); INSERT INTO agents(id,owner_id,slug,name,config) VALUES ('a','u','a','A','{}'); INSERT INTO agent_instances(id,agent_id,user_id,status,config) VALUES ('i','a','u','active','{}')`);
});
afterEach(() => d1.close());

const status = (p: Promise<unknown>) => p.then(() => 0, (e: HttpError) => e.status);

describe("web.extract input (#1751)", () => {
	it("accepts the documented input and refuses past each cap instead of cutting", () => {
		expect(parseWebExtractInput(INPUT)).toMatchObject({ instruction: INPUT.instruction, formatRules: "ChordPro" });
		expect(() => parseWebExtractInput({ ...INPUT, instruction: "x".repeat(4097) })).toThrow(/instruction is over 4096/);
		expect(() => parseWebExtractInput({ ...INPUT, formatRules: "x".repeat(8193) })).toThrow(/formatRules is over 8192/);
		expect(() => parseWebExtractInput({ ...INPUT, schema: { type: "object", description: "x".repeat(8200) } })).toThrow(/schema is over 8192/);
		// bytes, not characters
		expect(() => parseWebExtractInput({ ...INPUT, instruction: "é".repeat(2100) })).toThrow(/over 4096/);
	});

	it("copy mode (#1780): formatRules and schema are optional and ignored; an unknown mode is a 400", () => {
		expect(parseWebExtractInput({ mode: "copy", instruction: " Find the page " })).toEqual({ mode: "copy", instruction: "Find the page", formatRules: "", schema: {} });
		expect(parseWebExtractInput({ mode: "copy", instruction: "x", formatRules: 5, schema: "nonsense" })).toMatchObject({ mode: "copy" });
		expect(() => parseWebExtractInput({ mode: "copy", instruction: " " })).toThrow(/instruction is required/);
		for (const mode of ["scrape", "", null, 1]) expect(() => parseWebExtractInput({ ...INPUT, mode }), String(mode)).toThrow(/input\.mode/);
		expect(parseWebExtractInput({ ...INPUT, mode: undefined })).not.toHaveProperty("mode");
	});

	it("refuses missing or unusable input", () => {
		for (const bad of [undefined, null, "x", {}, { ...INPUT, instruction: " " }, { ...INPUT, schema: undefined }, { ...INPUT, schema: { type: "array" } }, { ...INPUT, schema: { type: "object", $ref: "#" } }, { ...INPUT, formatRules: 5 }]) {
			expect(() => parseWebExtractInput(bad), JSON.stringify(bad)).toThrow(HttpError);
		}
	});
});

describe("starting a web.extract run (#1751)", () => {
	it("fails fast with runner_offline when no local runner is attached, queueing nothing", async () => {
		runtime.live = false;
		await expect(startWebExtract(env, "i", "u", INPUT)).rejects.toMatchObject({ status: 503, message: "runner_offline" });
		expect(runtime.calls).toEqual([]);
		expect(created).toEqual([]);
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM web_extract_runs").first()).toEqual({ n: 0 });
	});

	it("fails closed on a runner that does not know the task type (it would not sandbox it)", async () => {
		runtime.taskTypes = ["echo"];
		await expect(startWebExtract(env, "i", "u", INPUT)).rejects.toMatchObject({ status: 409, message: "runner_outdated" });
		runtime.taskTypes = undefined;
		await expect(startWebExtract(env, "i", "u", INPUT)).rejects.toMatchObject({ message: "runner_outdated" });
		expect(runtime.calls.some((c) => c.path === "/tasks")).toBe(false);
	});

	it("refuses a runner that lacks the connect-time network guard (#1759): runner_outdated, no task, nothing claimed", async () => {
		for (const caps of [["browser.playwright"], undefined, "web.extract.netguard"]) {
			runtime.capabilities = caps;
			await expect(startWebExtract(env, "i", "u", INPUT)).rejects.toMatchObject({ status: 409, message: "runner_outdated" });
		}
		expect(runtime.calls.some((c) => c.path === "/tasks")).toBe(false);
		expect(created).toEqual([]);
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM web_extract_runs").first()).toEqual({ n: 0 });
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM agent_loop_runs").first()).toEqual({ n: 0 });
	});

	it("starts a copy-mode run with no formatRules or schema: the workflow gets mode copy", async () => {
		await startWebExtract(env, "i", "u", { mode: "copy", instruction: "Find the page" });
		expect(created).toHaveLength(1);
		expect((created[0] as { params: { job: unknown } }).params.job).toEqual({ mode: "copy", instruction: "Find the page", formatRules: "", schema: {} });
	});

	it("starts one run: no approval is ever requested, the workflow gets the validated job, the answer is polled by id", async () => {
		const out = await startWebExtract(env, "i", "u", { ...INPUT, requiresApproval: true });
		expect(out).toMatchObject({ id: "task_1", type: "web.extract", status: "running" });
		const post = runtime.calls.find((c) => c.path === "/tasks");
		const body = JSON.parse(String(post?.init?.body));
		expect(body).toMatchObject({ type: "web.extract", requiresApproval: false });
		expect(body.input).toEqual({ instruction: INPUT.instruction }); // the schema and rules stay out of the board card
		expect(created).toEqual([{ id: "task_1", params: { instanceId: "i", userId: "u", taskId: "task_1", job: { instruction: INPUT.instruction, formatRules: "ChordPro", schema: INPUT.schema }, budgetId: expect.any(String), loopRunId: expect.any(String) } }]);
		expect(await getWebExtractRun(env, "i", "u", "task_1")).toMatchObject({ status: "queued", sources: [] });
	});

	it("runs one at a time per instance", async () => {
		await startWebExtract(env, "i", "u", INPUT);
		expect(await status(startWebExtract(env, "i", "u", INPUT))).toBe(409);
	});

	it("frees the slot when the runner rejects the task or the workflow cannot start", async () => {
		const failing = { ...env, WEB_EXTRACT: { create: async () => { throw new Error("no workflow"); } } } as unknown as Env;
		await expect(startWebExtract(failing, "i", "u", INPUT)).rejects.toThrow("no workflow");
		expect(await getWebExtractRun(env, "i", "u", "task_1")).toMatchObject({ status: "failed" });
		expect(runtime.calls.some((c) => c.path === "/tasks/task_1/cancel")).toBe(true);
		await expect(startWebExtract(env, "i", "u", INPUT)).resolves.toMatchObject({ id: "task_2" });
	});
});

describe("web.extract spend pool and stop (#1754)", () => {
	it("opens its own pool and an agent_loop_runs row, so stop_work and pausing the instance can reach it", async () => {
		await startWebExtract(env, "i", "u", INPUT);
		const { params } = created[0] as { params: { budgetId: string; loopRunId: string } };
		const run = await d1.DB.prepare("SELECT status, instance_id, budget_id, cancel_requested FROM agent_loop_runs WHERE run_id = ?1").bind(params.loopRunId).first();
		expect(run).toEqual({ status: "running", instance_id: "i", budget_id: params.budgetId, cancel_requested: 0 });
		expect(await d1.DB.prepare("SELECT status FROM delegation_budgets WHERE id = ?1").bind(params.budgetId).first()).toEqual({ status: "open" });
		const { listActiveRuns, requestCancel, isCancelRequested } = await import("../agent-loop-store.js");
		const active = await listActiveRuns(env, "u", "i");
		expect(active.map((r) => r.runId)).toEqual([params.loopRunId]);
		expect(await requestCancel(env, "u", params.loopRunId)).toBe(true);
		expect(await isCancelRequested(env, params.loopRunId)).toBe(true);
	});

	it("refuses a new run with account_spend_limit once the account pool is exhausted, opening and counting nothing", async () => {
		const tight = { ...env, BUDGET_ENFORCE: "1", ACCOUNT_DAILY_TOKEN_CEILING: "1000" } as unknown as Env;
		d1.exec(`INSERT INTO ai_usage(id,user_id,provider,model,kind,input_tokens,output_tokens,cost_micros) VALUES ('x','u','anthropic','m','chat',900,200,10)`);
		await expect(startWebExtract(tight, "i", "u", INPUT)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/^account_spend_limit: Stopped: .* tokens consumed/) });
		expect(runtime.calls).toEqual([]);
		expect(created).toEqual([]);
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM agent_loop_runs").first()).toEqual({ n: 0 });
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM web_extract_runs").first()).toEqual({ n: 0 });
	});

	it("refuses a new run on a paused or cancelled instance with instance_paused, then starts again after resume (#1758)", async () => {
		for (const stopped of ["paused", "canceled"]) {
			d1.exec(`UPDATE agent_instances SET status = '${stopped}' WHERE id = 'i'`);
			await expect(startWebExtract(env, "i", "u", INPUT)).rejects.toMatchObject({ status: 409, message: "instance_paused" });
		}
		expect(runtime.calls).toEqual([]);
		expect(created).toEqual([]);
		for (const t of ["agent_loop_runs", "web_extract_runs"]) expect(await d1.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).toEqual({ n: 0 });
		d1.exec("UPDATE agent_instances SET status = 'active' WHERE id = 'i'");
		await expect(startWebExtract(env, "i", "u", INPUT)).resolves.toMatchObject({ id: "task_1", status: "running" });
	});

	it("closes the run row when the workflow cannot start", async () => {
		const failing = { ...env, WEB_EXTRACT: { create: async () => { throw new Error("no workflow"); } } } as unknown as Env;
		await expect(startWebExtract(failing, "i", "u", INPUT)).rejects.toThrow("no workflow");
		expect(await d1.DB.prepare("SELECT status FROM agent_loop_runs").first()).toEqual({ status: "failed" });
	});
});
