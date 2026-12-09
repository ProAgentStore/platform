import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import { providerErrorTag } from "../lib/provider-error-kind.js";
import { UserAiProviderError } from "../lib/user-ai-errors.js";
import { bindWebExtractRun, claimWebExtractRun, getWebExtractRun } from "../lib/web-extract/store.js";
import { createDiagnosticManifest } from "../lib/web-extract/diagnostic-store.js";
import { readDiagnosticSteps } from "../lib/web-extract/diagnostic-read.js";
import type { Env } from "../types.js";

const { ai, callRunner } = vi.hoisted(() => ({ ai: vi.fn(), callRunner: vi.fn() }));
vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class { constructor(_ctx: unknown, public env: unknown) {} } }));
vi.mock("../lib/user-ai.js", () => ({ runUserWorkersAi: ai }));
vi.mock("../lib/runner-client.js", () => ({ callRunner, getBoundRunnerConn: async () => ({ instanceId: "instance", userId: "owner" }) }));
vi.mock("../lib/apply-decide-budget.js", () => ({ withinBudget: async (_env: unknown, _ctx: unknown, decide: () => Promise<unknown>) => decide() }));
vi.mock("../lib/browser-run.js", () => ({ browserRunTick: async () => false }));
vi.mock("../lib/agent-loop-store.js", () => ({ finishLoopRun: async () => undefined }));
import { WebExtractWorkflow, type WebExtractParams } from "./web-extract.js";

let db: RealSchemaD1;
let env: Env;
const URL = "https://example.com/catalog";
beforeEach(async () => {
	vi.clearAllMocks();
	db = realSchemaD1();
	seedTenant(db, { userId: "owner", instanceIds: ["instance"] });
	env = { DB: db.DB } as unknown as Env;
	const claim = await claimWebExtractRun(env, "instance", "owner");
	await bindWebExtractRun(env, claim as string, "task");
	db.exec("INSERT INTO instance_runtime_tasks(id,instance_id,user_id,type,status,payload,created_at,updated_at) VALUES ('task','instance','owner','web.extract','running','{}',datetime('now'),datetime('now'))");
	await createDiagnosticManifest(env,{taskId:"task",instanceId:"instance",userId:"owner"},{version:1},{instruction:"Synthetic request"});
	callRunner.mockImplementation(async (_conn, path) => path === "/browser/snapshot" ? { url: URL, title: "Catalog", snapshot: '- heading "Catalog" [ref=e1]' } : { url: URL });
});
afterEach(() => db.close());

async function run(cache?:Map<string,unknown>) {
	// Emulate Workflow retries: a thrown error would invoke the SAME inference again.
	const step = { do: async (_name: string, a: unknown, b?: unknown) => {
		if(cache?.has(_name))return structuredClone(cache.get(_name));
		const fn = (typeof a === "function" ? a : b) as () => Promise<unknown>;
		try { const result=await fn();cache?.set(_name,structuredClone(result));return result; } catch (error) {
			if ((a as { retries?: { limit: number } })?.retries?.limit) return fn();
			throw error;
		}
	} } as unknown as WorkflowStep;
	const payload: WebExtractParams = { instanceId: "instance", userId: "owner", taskId: "task", budgetId: "budget", loopRunId: "loop", job: { instruction: "Find catalog details", formatRules: "JSON", schema: { type: "object" } } };
	return new WebExtractWorkflow({} as ExecutionContext, env).run({ payload } as WorkflowEvent<WebExtractParams>, step);
}

describe("web.extract provider refusal diagnostics (#1767)", () => {
	it.each([false, true])("ends without retry and retains progress through task reads (flattened=%s)", async (flattened) => {
		ai.mockResolvedValueOnce({ tool_calls: [{ name: "navigate", arguments: { url: URL } }] });
		const error = new UserAiProviderError(`Synthetic refusal; private provider detail${providerErrorTag("content_filter")}`, 502, undefined, undefined, false, "content_filter");
		ai.mockRejectedValue(flattened ? new Error(error.message) : error);
		const outcome = await run();
		expect(outcome).toEqual({ status: "failed", error: "provider_content_filter", reason: "The AI provider blocked this lookup under its content filtering policy. No result was extracted.", steps: 2, visited: [URL], sources: [] });
		expect(ai).toHaveBeenCalledTimes(2);
		expect(callRunner.mock.calls.filter(([, path]) => path === "/browser/act")).toHaveLength(1);
		expect(callRunner.mock.calls.filter(([, path]) => path === "/browser/complete")).toHaveLength(1);
		expect(await getWebExtractRun(env, "instance", "owner", "task")).toMatchObject(outcome);
		expect(await db.DB.prepare("SELECT status,json_extract(payload, '$.error') AS error FROM instance_runtime_tasks WHERE id='task'").first()).toMatchObject({ status: "failed", error: outcome.reason });
		expect(JSON.stringify(outcome)).not.toContain("private provider detail");
		expect(await db.DB.prepare("SELECT COUNT(*) AS n FROM error_log WHERE source='web-extract'").first()).toEqual({ n: 0 });
	});
});

// The browser/model calls use memoized Workflow results; observational writes must not create new work on replay.
describe("lookup diagnostic crash/replay integration (#1773)",()=>{
 it("keeps observed progress on an unexpected crash rather than resetting it to zero",async()=>{
  ai.mockResolvedValueOnce({tool_calls:[{name:"navigate",arguments:{url:URL}}]});ai.mockRejectedValue(new Error("Synthetic unexpected inference failure"));
  const outcome=await run();expect(outcome).toMatchObject({status:"failed",error:"failed",steps:2,visited:[URL]});
  expect(await getWebExtractRun(env,"instance","owner","task")).toMatchObject({steps:2,visited:[URL]});
  const read=await readDiagnosticSteps(env,{taskId:"task",instanceId:"instance",userId:"owner"});expect(read.steps.some(x=>x.kind==="workflow.failed")).toBe(true);
 });
 it("does not repeat inference/browser work or duplicate diagnostic steps when Workflow results replay",async()=>{
  ai.mockResolvedValueOnce({tool_calls:[{name:"navigate",arguments:{url:URL}}]}).mockResolvedValueOnce({tool_calls:[{name:"finish",arguments:{status:"done",result:{synthetic:true},sources:[URL]}}]});
  const cache=new Map<string,unknown>();const first=await run(cache);const before=await readDiagnosticSteps(env,{taskId:"task",instanceId:"instance",userId:"owner"});
  const second=await run(cache);const after=await readDiagnosticSteps(env,{taskId:"task",instanceId:"instance",userId:"owner"});
  expect(first).toEqual(second);expect(ai).toHaveBeenCalledTimes(2);expect(callRunner.mock.calls.filter(([,p])=>p==="/browser/act")).toHaveLength(1);expect(after.total).toBe(before.total);
 });
});
