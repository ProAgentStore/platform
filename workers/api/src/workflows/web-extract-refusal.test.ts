import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import { providerErrorTag } from "../lib/provider-error-kind.js";
import { UserAiProviderError } from "../lib/user-ai-errors.js";
import { bindWebExtractRun, claimWebExtractRun, getWebExtractRun } from "../lib/web-extract/store.js";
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
	callRunner.mockImplementation(async (_conn, path) => path === "/browser/snapshot" ? { url: URL, title: "Catalog", snapshot: '- heading "Catalog" [ref=e1]' } : { url: URL });
});
afterEach(() => db.close());

async function run() {
	// Emulate Workflow retries: a thrown error would invoke the SAME inference again.
	const step = { do: async (_name: string, a: unknown, b?: unknown) => {
		const fn = (typeof a === "function" ? a : b) as () => Promise<unknown>;
		try { return await fn(); } catch (error) {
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
