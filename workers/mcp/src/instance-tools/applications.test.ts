/**
 * The Applications MCP tools (#958) post the console's own request to the console's own route —
 * which is what makes "console and MCP land identical lifecycle and audit results" true by
 * construction. The bodies asserted here are the ones `store/console/src/lib/applications.ts`
 * `actionBody` builds (its test pins the same shapes).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpEnv } from "../http.js";
import type { SafetyContext } from "../safety.js";
import { z } from "zod";
import { registerApplicationTools } from "./applications.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

function tools(scopes: SafetyContext["scopes"] = ["read", "write", "runtime"], response: unknown = { ok: true }) {
	const seen: Array<{ url: string; method: string; body: unknown }> = [];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		seen.push({ url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
		return new Response(JSON.stringify(response), { status: 200, headers: { "Content-Type": "application/json" } });
	});
	const handlers = new Map<string, Handler>();
	const schemas = new Map<string, z.ZodRawShape>();
	const descriptions = new Map<string, string>();
	const env: McpEnv = { API_BASE: "https://api.test" };
	registerApplicationTools({ tool: (name: string, d: string, schema: z.ZodRawShape, h: Handler) => { handlers.set(name, h); schemas.set(name, schema); descriptions.set(name, d); } } as never, {
		env,
		tokenFor: (p?: string) => p || "session-token",
		safetyFor: (): SafetyContext => ({ env, subject: "user-1", scopes }),
	});
	return { seen, schemas, descriptions, names: [...handlers.keys()], call: (name: string, args: Record<string, unknown>) => (handlers.get(name) as Handler)(args).then((r) => r.content[0].text) };
}

afterEach(() => vi.unstubAllGlobals());

describe("the Applications tools (#958, #953)", () => {
	it("publishes the issue's typed tools", () => {
		expect(tools().names.sort()).toEqual([
			"application_handoff",
			"application_reconciliation",
			"application_run",
			"application_run_supervision",
			"application_runs",
			"application_trace",
			"approve_application",
			"assert_application_not_submitted",
			"cancel_application",
			"clear_application_tailor_uploaded_source",
			"create_application_handoff",
			"generate_application_materials",
			"get_application",
			"get_application_runner_settings",
			"get_application_tailor_settings",
			"get_application_tailor_uploaded_source_readiness",
			"get_application_tailor_uploaded_sources",
			"jobs_pipeline_runs",
			"list_applications",
			"migrate_legacy_applications",
			"rekey_job_applications",
			"repair_job_leads",
			"request_application_reconciliation",
			"request_application_review",
			"resume_application",
			"resume_application_handoff",
			"retry_application",
			"set_application_runner_settings",
			"set_application_tailor_settings",
			"set_application_tailor_uploaded_source",
			"start_application_fill",
			"tailoring_run",
			"transfer_prepared_application",
			"triage_application",
		]);
	});

	it("reads the Tailor's selected uploaded sources and live readiness unchanged", async () => {
		const { seen, call } = tools();
		await call("get_application_tailor_uploaded_sources", { instance_id: "t1" });
		await call("get_application_tailor_uploaded_source_readiness", { instance_id: "t1" });
		expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
			"GET https://api.test/v1/instances/t1/application-tailor/uploaded-sources",
			"GET https://api.test/v1/instances/t1/application-tailor/uploaded-sources/readiness",
		]);
	});

	it("selects and clears only the explicit uploaded-source selection route", async () => {
		const { seen, call } = tools();
		await call("set_application_tailor_uploaded_source", { instance_id: "t 1", role: "resume", file_id: "file/1" });
		await call("clear_application_tailor_uploaded_source", { instance_id: "t 1", role: "profile" });
		expect(seen).toEqual([
			{ url: "https://api.test/v1/instances/t%201/application-tailor/uploaded-sources/resume", method: "PUT", body: { fileId: "file/1" } },
			{ url: "https://api.test/v1/instances/t%201/application-tailor/uploaded-sources/profile", method: "DELETE", body: undefined },
		]);
	});

	it("does not send any source selection request for a dry run", async () => {
		const { seen, call } = tools();
		expect(await call("set_application_tailor_uploaded_source", { instance_id: "t1", role: "resume", file_id: "file-1", dry_run: true })).toMatch(/dryRun/);
		expect(await call("clear_application_tailor_uploaded_source", { instance_id: "t1", role: "profile", dry_run: true })).toMatch(/dryRun/);
		expect(seen).toEqual([]);
	});

	it("keeps uploaded-source reads read-scoped and selections write-scoped", async () => {
		const reads = tools(["read"]);
		expect(await reads.call("get_application_tailor_uploaded_sources", { instance_id: "t1" })).toContain("ok");
		expect(await reads.call("get_application_tailor_uploaded_source_readiness", { instance_id: "t1" })).toContain("ok");
		expect(await reads.call("set_application_tailor_uploaded_source", { instance_id: "t1", role: "resume", file_id: "file-1" })).toMatch(/requires MCP scope "write"/);
		expect(reads.seen).toHaveLength(2);
	});

	// #971 — the live-run reads. The gap these close is that NOTHING reached `/application-runs/*`
	// or the Tailor's `/applications/:id`, so a run's policy, pause, submit-gate verdicts, event
	// trace and supervisor checkpoints were HTTP-only: the apply pipeline had no answer to the
	// question `coding_session_capture` answers for a coding agent.
	it("reads the Runner's own run routes", async () => {
		const { seen, call } = tools();
		await call("application_runs", { instance_id: "r1" });
		await call("application_runs", { instance_id: "r1", limit: 5 });
		await call("application_run", { instance_id: "r1", run_id: "run-1" });
		await call("application_run_supervision", { instance_id: "r1", run_id: "run-1" });
		expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
			"GET https://api.test/v1/instances/r1/application-runs",
			"GET https://api.test/v1/instances/r1/application-runs?limit=5",
			"GET https://api.test/v1/instances/r1/application-runs/run-1",
			"GET https://api.test/v1/instances/r1/application-runs/run-1/supervision",
		]);
		// Reads, every one: a live view pulls the machine, but it starts, resumes and dispatches
		// nothing — so none of them may be a POST.
		expect(seen.every((s) => s.method === "GET")).toBe(true);
	});

	it("ids are sent as given, encoded — a run id is opaque", async () => {
		const { seen, call } = tools();
		await call("application_run", { instance_id: "r 1", run_id: "run/1" });
		expect(seen[0].url).toBe("https://api.test/v1/instances/r%201/application-runs/run%2F1");
	});

	it("the live reads need only the read scope", async () => {
		const { seen, call } = tools(["read"]);
		for (const [name, args] of [
			["application_runs", {}],
			["application_run", { run_id: "run-1" }],
			["application_run_supervision", { run_id: "run-1" }],
			["application_handoff", { run_id: "run-1", handoff_id: "handoff-1" }],
			["application_reconciliation", { run_id: "run-1" }],
		] as const) {
			expect(await call(name, { instance_id: "t1", ...args }), name).toContain("\"ok\"");
		}
		expect(seen).toHaveLength(5);
	});

	it("reads only safe handoff and reconciliation state, and requests each exact-run operation explicitly", async () => {
		const { seen, call } = tools();
		await call("application_handoff", { instance_id: "r 1", run_id: "run/1", handoff_id: "handoff/1" });
		await call("application_reconciliation", { instance_id: "r 1", run_id: "run/1" });
		await call("create_application_handoff", { instance_id: "r 1", run_id: "run/1" });
		await call("request_application_reconciliation", { instance_id: "r 1", run_id: "run/1" });
		expect(seen).toEqual([
			{ url: "https://api.test/v1/instances/r%201/application-handoffs/handoff%2F1", method: "GET", body: undefined },
			{ url: "https://api.test/v1/instances/r%201/application-runs/run%2F1/reconciliation", method: "GET", body: undefined },
			{ url: "https://api.test/v1/instances/r%201/application-runs/run%2F1/handoff", method: "POST", body: {} },
			{ url: "https://api.test/v1/instances/r%201/application-runs/run%2F1/reconciliation", method: "POST", body: {} },
		]);
	});

	it("does not contact a Runner during #1013 handoff/reconciliation dry runs and gates both at runtime", async () => {
		const { seen, call } = tools(["read", "write", "runtime"]);
		expect(await call("create_application_handoff", { instance_id: "r1", run_id: "run-1", dry_run: true })).toMatch(/dryRun/);
		expect(await call("request_application_reconciliation", { instance_id: "r1", run_id: "run-1", dry_run: true })).toMatch(/dryRun/);
		expect(seen).toEqual([]);
		const noRuntime = tools(["read", "write"]);
		expect(await noRuntime.call("create_application_handoff", { instance_id: "r1", run_id: "run-1" })).toMatch(/runtime/);
		expect(await noRuntime.call("request_application_reconciliation", { instance_id: "r1", run_id: "run-1" })).toMatch(/runtime/);
		expect(noRuntime.seen).toEqual([]);
	});
	it("previews explicit owner pause and forwards it only through the exact runtime handoff", async () => {
		const { seen, call } = tools(["read", "write", "runtime"]);
		expect(await call("create_application_handoff", { instance_id: "r1", run_id: "run-1", pause: true, dry_run: true })).toContain("AI browser dispatch would be paused");
		expect(seen).toEqual([]);
		await call("create_application_handoff", { instance_id: "r1", run_id: "run-1", pause: true });
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/r1/application-runs/run-1/handoff", method: "POST", body: { pause: true } }]);
	});

});

describe("the Runner's submission policy over MCP (#953)", () => {
	it("publishes and forwards bounded browser command timeouts in seconds", async () => {
		const { seen, call, schemas } = tools();
		const schema = z.object(schemas.get("set_application_runner_settings")!);
		for (const browserCommandTimeoutSeconds of [1, 600, 3600, "600"]) {
			const args = schema.parse({ instance_id: "ap", settings: { browserCommandTimeoutSeconds } });
			await call("set_application_runner_settings", args);
			expect(seen.at(-1)?.body).toEqual({ browserCommandTimeoutSeconds: Number(browserCommandTimeoutSeconds) });
		}
		for (const value of [0, 3601, 1.5, null]) expect(schema.safeParse({ instance_id: "ap", settings: { browserCommandTimeoutSeconds: value } }).success).toBe(false);
	});

	it.each(["conservative", "balanced", "autonomous"])("publishes and forwards escalation level %s without changing submission authorization", async (escalationLevel) => {
		const { seen, call, schemas } = tools();
		const schema = z.object(schemas.get("set_application_runner_settings")!);
		const args = schema.parse({ instance_id: "ap", settings: { escalationLevel, model: "gpt-6-astra", reasoningEffort: "high" } });
		await call("set_application_runner_settings", args);
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/ap/application-runner/settings", method: "PUT", body: { escalationLevel, model: "gpt-6-astra", reasoningEffort: "high" } }]);
	});

	it("rejects unsupported escalation levels and leaves omitted settings absent from a patch", () => {
		const schema = z.object(tools().schemas.get("set_application_runner_settings")!);
		expect(schema.safeParse({ instance_id: "ap", settings: { escalationLevel: "always" } }).success).toBe(false);
		expect(schema.parse({ instance_id: "ap", settings: { maxPages: 3 } }).settings).toEqual({ maxPages: 3 });
	});

	it("returns effective escalation and model settings unchanged and previews without writing", async () => {
		const { call } = tools();
		const settings = { escalationLevel: "autonomous", model: "gpt-6-astra", reasoningEffort: "high", autoSubmit: { enabled: false } };
		const fetch = vi.fn(async () => new Response(JSON.stringify({ settings }), { headers: { "Content-Type": "application/json" } }));
		vi.stubGlobal("fetch", fetch);
		expect(JSON.parse(await call("get_application_runner_settings", { instance_id: "ap" }))).toEqual({ settings });
		expect(await call("set_application_runner_settings", { instance_id: "ap", settings: { escalationLevel: "autonomous" }, dry_run: true })).toMatch(/dryRun/);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("reads and patches the settings route", async () => {
		const { seen, call } = tools();
		await call("get_application_runner_settings", { instance_id: "ap" });
		await call("set_application_runner_settings", { instance_id: "ap", settings: { maxPages: 3 } });
		expect(seen).toEqual([
			{ url: "https://api.test/v1/instances/ap/application-runner/settings", method: "GET", body: undefined },
			{ url: "https://api.test/v1/instances/ap/application-runner/settings", method: "PUT", body: { maxPages: 3 } },
		]);
	});

	// #1771, #1772: auto-submit is the Jobs app's owner-only rule, not a Runner setting: the tool publishes no field for it and no confirmation string.
	it("publishes no auto-submit setting and no auto-submit confirmation", () => {
		const shape = tools().schemas.get("set_application_runner_settings")!;
		expect(Object.keys(shape)).not.toContain("confirm");
		const schema = z.object(shape);
		expect(schema.parse({ instance_id: "ap", settings: { maxPages: 3, autoSubmit: { enabled: true } } }).settings).toEqual({ maxPages: 3 });
		expect(tools().descriptions.get("set_application_runner_settings")).toMatch(/not a Runner setting/);
	});
});

// ── #1772: the retired application tools answer with a pointer to the Jobs app ──────────────────
describe("the retired application tools (#1772)", () => {
	const RETIRED = ["list_applications", "get_application", "application_trace", "tailoring_run", "triage_application", "approve_application", "assert_application_not_submitted", "cancel_application", "generate_application_materials", "start_application_fill", "request_application_review", "transfer_prepared_application", "retry_application", "resume_application", "rekey_job_applications"];

	it.each(RETIRED)("%s answers with the Jobs pointer, reads nothing and writes nothing, whatever it is sent", async (name) => {
		const { seen, call } = tools(["read"]);
		for (const args of [{}, { instance_id: "t1", application_id: "a1", expected_status: "blocked", dry_run: false, confirm: name }]) {
			const body = JSON.parse(await call(name, args));
			expect(body).toMatchObject({ error: "moved_to_jobs", board: "https://jobs.proappstore.online/#/applications", mcp_endpoint: "https://mcp.proappstore.online/mcp/apps/jobs" });
			expect(typeof body.use).toBe("string");
		}
		expect(seen).toEqual([]);
	});

	it("names the Jobs tool that replaces each", async () => {
		const { call } = tools(["read"]);
		const use = async (name: string) => JSON.parse(await call(name, {})).use;
		expect(await use("list_applications")).toBe("list_my_applications");
		expect(await use("get_application")).toBe("get_my_application");
		expect(await use("triage_application")).toBe("upsert_application");
		expect(await use("cancel_application")).toBe("release_application");
		expect(await use("approve_application")).toBe("decide_decision");
		expect(await use("rekey_job_applications")).toBe("migrate_legacy_applications");
	});

	it("takes no required argument and holds no scope above read", () => {
		const { schemas } = tools();
		for (const name of RETIRED) expect(z.object(schemas.get(name)!).safeParse({}).success, name).toBe(true);
	});
});

describe("the Jobs-queue runs and the legacy move (#1772)", () => {
	it("jobs_pipeline_runs reads the instance's Jobs-queue runs and needs only the read scope", async () => {
		const { seen, call } = tools(["read"]);
		await call("jobs_pipeline_runs", { instance_id: "t 1" });
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/t%201/jobs-pipeline", method: "GET", body: undefined }]);
	});

	it("migrate_legacy_applications is a dry run by default (write scope) and sends no confirmation", async () => {
		const { seen, call } = tools(["read", "write"]);
		await call("migrate_legacy_applications", { instance_id: "t1" });
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/t1/jobs-pipeline/migrate-legacy", method: "POST", body: { dry_run: true } }]);
	});

	it("a real move needs the destructive scope and confirm equal to the tool name, and sends nothing without them", async () => {
		const noScope = tools(["read", "write"]);
		expect(await noScope.call("migrate_legacy_applications", { instance_id: "t1", dry_run: false, confirm: "migrate_legacy_applications" })).toMatch(/requires MCP scope "destructive"/);
		expect(noScope.seen).toEqual([]);
		const { seen, call } = tools(["read", "write", "destructive"]);
		expect(await call("migrate_legacy_applications", { instance_id: "t1", dry_run: false })).toMatch(/requires confirm="migrate_legacy_applications"/);
		expect(seen).toEqual([]);
		await call("migrate_legacy_applications", { instance_id: "t1", dry_run: false, confirm: "migrate_legacy_applications" });
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/t1/jobs-pipeline/migrate-legacy", method: "POST", body: { dry_run: false, confirm: "migrate_legacy_applications" } }]);
	});
});

describe("full browser tool acceptance (#1532)", () => {
	it("publishes only the two access modes and exact separate acknowledgement", () => {
		const schema = z.object(tools().schemas.get("set_application_runner_settings")!);
		const base = { instance_id: "r1", settings: { toolAccess: "full" } };
		expect(schema.safeParse({ ...base, confirm_full_browser_tools: "full_playwright_v1" }).success).toBe(true);
		expect(schema.safeParse({ ...base, confirm_full_browser_tools: "yes" }).success).toBe(false);
		expect(schema.safeParse({ ...base, settings: { toolAccess: "unrestricted" } }).success).toBe(false);
	});
	it.each([undefined, "yes", "other"])("refuses full access without the exact separate acceptance: %s", async (confirm_full_browser_tools) => {
		const { seen, call } = tools();
		expect(await call("set_application_runner_settings", { instance_id: "r1", settings: { toolAccess: "full" }, confirm_full_browser_tools })).toContain('confirm_full_browser_tools="full_playwright_v1"');
		expect(seen).toEqual([]);
	});
	it("passes full-tool acceptance to the owner-scoped API without enabling auto-submit", async () => {
		const { seen, call } = tools();
		await call("set_application_runner_settings", { instance_id: "r1", settings: { toolAccess: "full" }, confirm_full_browser_tools: "full_playwright_v1" });
		expect(seen).toEqual([{ url: "https://api.test/v1/instances/r1/application-runner/settings", method: "PUT", body: { toolAccess: "full", acknowledgeFullBrowserTools: "full_playwright_v1" } }]);
	});
	it("full tools still need their own acceptance", async () => {
		const { seen, call } = tools();
		expect(await call("set_application_runner_settings", { instance_id: "r1", settings: { toolAccess: "full" } })).toContain('confirm_full_browser_tools="full_playwright_v1"');
		expect(seen).toEqual([]);
	});
	it("disables without acknowledgement and does not manufacture an acceptance receipt", async () => {
		const { seen, call } = tools();
		await call("set_application_runner_settings", { instance_id: "r1", settings: { toolAccess: "guarded" } });
		expect(seen[0].body).toEqual({ toolAccess: "guarded" });
	});
	it("previews the unsafe-code risks without acknowledgement or an API write", async () => {
		const { seen, call } = tools();
		const preview = await call("set_application_runner_settings", { instance_id: "r1", settings: { toolAccess: "full" }, dry_run: true });
		expect(preview).toContain("machine files, network and processes");
		expect(preview).toContain("no sandbox or reliable no-submit");
		expect(seen).toEqual([]);
	});
	it("preserves the API's disclosure and server-stamped receipt on readback", async () => {
		const t = tools();
		const result = { settings: { toolAccess: "full", toolAccessAcceptance: { revision: "full_playwright_v1", instanceId: "r1", acceptedBy: "owner", acceptedAt: "2026-11-05T00:00:00Z" } }, toolAccessDisclosure: { revision: "full_playwright_v1", title: "Full browser tools", risks: ["Not a sandbox"] } };
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify(result), { status: 200 }));
		expect(JSON.parse(await t.call("get_application_runner_settings", { instance_id: "r1" }))).toEqual(result);
	});
});