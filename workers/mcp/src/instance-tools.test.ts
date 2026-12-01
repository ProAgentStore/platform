import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { registerInstanceTools } from "./instance-tools/index.js";
import type { McpEnv } from "./http.js";
import type { SafetyContext } from "./safety.js";

// ── Test harness ────────────────────────────────────────────────────────────
//
// The instance tools are thin authenticated proxies over the REST API with a
// safety gate (scope / read-only / confirmation / dry-run) and audit logging.
// We drive them end-to-end through the REAL safety helpers and the REAL http.ts
// `authedCall`, mocking only the true boundaries: `fetch` (the network) and a KV
// (the audit store). That exercises the tool logic, the gate, and the audit path
// for real — nothing under test is stubbed out.

type ToolContent = { content: { type: string; text: string }[] };
type Handler = (args: Record<string, unknown>) => Promise<ToolContent>;
interface CapturedTool {
	name: string;
	description: string;
	schema: Record<string, unknown>;
	handler: Handler;
}

/** A fetch stub whose per-path responses tests can program. */
interface FetchStub {
	calls: Array<{ url: string; method: string; body: string | null; headers: Headers }>;
	respond: (matcher: (url: string, method: string) => boolean, res: { status?: number; body?: unknown }) => void;
	default: { status: number; body: unknown };
}

function makeFetchStub(): FetchStub {
	const rules: Array<{ match: (u: string, m: string) => boolean; status: number; body: unknown }> = [];
	const stub: FetchStub = {
		calls: [],
		default: { status: 200, body: { ok: true } },
		respond(matcher, res) {
			rules.push({ match: matcher, status: res.status ?? 200, body: res.body ?? {} });
		},
	};
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input.toString();
		const method = (init?.method || "GET").toUpperCase();
		const body = (init?.body as string | undefined) ?? null;
		stub.calls.push({ url, method, body, headers: new Headers(init?.headers) });
		// Most route tests deliberately name a path, not its query string. Let their matchers
		// continue to express that intent while keeping the captured URL exact for assertions.
		const path = new URL(url).pathname;
		const rule = rules.find((r) => r.match(url, method) || r.match(path, method));
		const status = rule?.status ?? stub.default.status;
		const payload = rule ? rule.body : stub.default.body;
		return new Response(JSON.stringify(payload), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	});
	return stub;
}

/** In-memory KV that captures audit writes so we can assert on them. */
function makeKv(): { kv: KVNamespace; store: Map<string, string> } {
	const store = new Map<string, string>();
	const kv = {
		get: async (key: string) => store.get(key) ?? null,
		// The cross-owner `audit_all:` copy of each event (#1016) is skipped: one row per event here.
		put: async (key: string, value: string) => {
			if (key.startsWith("audit_all:")) return;
			store.set(key, value);
		},
		delete: async (key: string) => {
			store.delete(key);
		},
		list: async ({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) => ({
			keys: Array.from(store.keys())
				.filter((n) => n.startsWith(prefix))
				.slice(0, limit)
				.map((name) => ({ name })),
			list_complete: true,
			cursor: undefined,
			cacheStatus: null,
		}),
	} as unknown as KVNamespace;
	return { kv, store };
}

interface HarnessOpts {
	groups?: string[];
	scopes?: string[] | null;
	readOnly?: boolean;
	subject?: string;
	env?: McpEnv;
	token?: string | null;
}

interface Harness {
	tools: Map<string, CapturedTool>;
	fetchStub: FetchStub;
	auditStore: Map<string, string>;
	auditEvents(): Record<string, unknown>[];
}

function setup(opts: HarnessOpts = {}): Harness {
	const fetchStub = makeFetchStub();
	const { kv, store } = makeKv();
	const env: McpEnv = { API_BASE: "https://api.test", OAUTH_KV: kv, ...opts.env };
	if (opts.readOnly) env.MCP_READ_ONLY = "1";

	const tools = new Map<string, CapturedTool>();
	const fakeServer = {
		tool(name: string, description: string, schema: Record<string, unknown>, handler: Handler) {
			tools.set(name, { name, description, schema, handler });
		},
	};

	const token = opts.token === undefined ? "session-token" : opts.token;
	const tokenFor = (provided?: string) => provided || token;
	const safetyFor = (provided?: string): SafetyContext => ({
		env,
		subject: provided ? undefined : opts.subject ?? "user-1",
		scopes: provided ? null : opts.scopes ?? ["read", "write", "runtime", "destructive"],
	});

	registerInstanceTools(
		// biome-ignore lint/suspicious/noExplicitAny: minimal fake MCP server
		fakeServer as any,
		env,
		tokenFor,
		safetyFor,
		new Set(opts.groups ?? []),
	);

	return {
		tools,
		fetchStub,
		auditStore: store,
		auditEvents() {
			return Array.from(store.values()).map((v) => JSON.parse(v) as Record<string, unknown>);
		},
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

// ── Registration / gating shape ──────────────────────────────────────────────

describe("registerInstanceTools — registration + surface gating", () => {
	it("always registers the core (surface-independent) instance tools", () => {
		const { tools } = setup();
		for (const name of [
			"describe_instance",
			"list_instance_tools",
			"call_instance_tool",
			"subscribe_agent",
			"my_instances",
			"chat_with_instance",
			"instance_board",
			"get_instance_memory",
			"write_instance_memory",
			"delete_instance_memory",
		]) {
			expect(tools.has(name)).toBe(true);
		}
		// A core tool exposes its documented input fields to the client.
		expect(Object.keys(tools.get("chat_with_instance")!.schema)).toEqual(
			expect.arrayContaining(["token", "instance_id", "message", "dry_run"]),
		);
	});

	it("gates apply/repo/coding tools behind the user's console surfaces", () => {
		const none = setup({ groups: [] }).tools;
		expect(none.has("apply_to_job")).toBe(false);
		expect(none.has("upload_resume")).toBe(false);
		expect(none.has("get_profile")).toBe(false);
		expect(none.has("ingest_repo")).toBe(false);
		expect(none.has("system_status")).toBe(false);
		expect(none.has("get_apply_tips")).toBe(false);

		const apply = setup({ groups: ["apply"] }).tools;
		expect(apply.has("apply_to_job")).toBe(true);
		expect(apply.has("upload_resume")).toBe(true);
		expect(apply.has("get_apply_tips")).toBe(true);
		expect(apply.has("ingest_repo")).toBe(false); // repo tools still hidden

		const repo = setup({ groups: ["repo"] }).tools;
		expect(repo.has("ingest_repo")).toBe(true);
		expect(repo.has("ingest_repo_status")).toBe(true);
		expect(repo.has("remove_repo")).toBe(true);
		expect(repo.has("apply_to_job")).toBe(false);

		const coding = setup({ groups: ["coding"] }).tools;
		expect(coding.has("coding_timeline")).toBe(true); // system_status moved to coding-tools.ts as an alias (#1243)
		expect(coding.has("apply_to_job")).toBe(false);
	});
});

// ── Auth: no session token → authRequired, no network ────────────────────────

describe("authentication", () => {
	it("returns the auth-required error and makes no API call when unauthenticated", async () => {
		const h = setup({ token: null });
		const res = await h.tools.get("my_instances")!.handler({});
		expect(res.content[0].text).toContain("authentication required");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("prefers an explicitly provided token over the connection token", async () => {
		const h = setup({ token: "conn-token" });
		h.fetchStub.respond((u) => u.endsWith("/knowledge"), { body: { documents: [] } });
		await h.tools.get("list_instance_knowledge")!.handler({ instance_id: "i1", token: "explicit-token" });
		expect(h.fetchStub.calls).toHaveLength(1);
		expect(h.fetchStub.calls[0].headers.get("Authorization")).toBe("Bearer explicit-token");
	});
});

// ── Read proxies: correct route + method, bearer header ──────────────────────

describe("read proxies", () => {
	it("describe_instance is a read-scoped, encoded proxy for the secret-safe API projection", async () => {
		const h = setup({ scopes: ["read"] });
		const description = { execution: { kind: "local_cli_apply", engine: "codex", browser: "playwright" }, credentialPosture: { stored: 1, protected: 1 } };
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i%2F1/description"), { body: description });
		const res = await h.tools.get("describe_instance")!.handler({ instance_id: "i/1" });
		expect(h.fetchStub.calls).toHaveLength(1);
		expect(h.fetchStub.calls[0]).toMatchObject({ url: "https://api.test/v1/instances/i%2F1/description", method: "GET" });
		expect(JSON.parse(res.content[0].text)).toEqual(description);
	});

	it("my_instances GETs the instances route and returns the instances, in text AND structured", async () => {
		// The payload is `{instances: […]}` rather than the bare array this used to answer
		// with: the tool declares an outputSchema (#561), and `structuredContent` has to be an
		// object. The text block still carries the same JSON, which is what the spec asks for
		// and what keeps every existing caller reading the same thing.
		const h = setup();
		const instances = [{ id: "i1", agent_id: "a1", status: "active" }];
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/instances"), { body: { instances } });
		const res = (await h.tools.get("my_instances")!.handler({})) as { content: { text: string }[]; structuredContent?: unknown };
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/my/instances");
		expect(h.fetchStub.calls[0].method).toBe("GET");
		expect(h.fetchStub.calls[0].headers.get("Authorization")).toBe("Bearer session-token");
		expect(JSON.parse(res.content[0].text)).toEqual({ instances });
		expect(res.structuredContent).toEqual({ instances });
	});

	it("my_instances carries a RETIRED agent's state and its replacement ids through, unaltered (#979)", async () => {
		// The console reads this same body, from this same route. Parity is not two implementations
		// kept in step: the API resolves the retirement once and both surfaces read the field — so
		// what this asserts is that the proxy does not project it away, which is the only way the
		// two could come to disagree about whether an agent can run.
		const h = setup();
		const retirement = {
			workflow: "JOB_APPLY",
			status: "retired",
			label: "Retired — disabled",
			since: "2026-10-08",
			migration: "Use the Scout → Tailor → Runner pipeline.",
			replacements: [{ role: "scout", instanceId: "i-scout", consolePath: "/instances/i-scout" }],
			missingRoles: ["runner"],
		};
		const instances = [{ id: "legacy", agent_id: "a1", status: "active", retirement, capabilities: { surfaces: ["apply"], retired: { workflow: "JOB_APPLY" } } }];
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/instances"), { body: { instances } });
		const res = (await h.tools.get("my_instances")!.handler({})) as { content: { text: string }[]; structuredContent?: unknown };
		// Both halves of the reply: a model reads the text, a client reads the structure, and a
		// retired agent must not look operational in either.
		expect(JSON.parse(res.content[0].text)).toEqual({ instances });
		expect(res.structuredContent).toEqual({ instances });
		expect(res.content[0].text).toContain("Retired — disabled");
		expect(res.content[0].text).toContain("/instances/i-scout");
	});

	it("my_instances exposes include_paused and requests the paused-inclusive roster only when asked (#826)", async () => {
		const h = setup();
		const instances = [{ id: "active-1", agent_id: "a1", status: "active" }, { id: "paused-1", agent_id: "a2", status: "paused" }];
		h.fetchStub.respond((u) => u.includes("includePaused=1"), { body: { instances } });
		const res = (await h.tools.get("my_instances")!.handler({ include_paused: true })) as { structuredContent?: unknown };
		expect(h.tools.get("my_instances")!.schema).toHaveProperty("include_paused");
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/my/instances?includePaused=1");
		expect(res.structuredContent).toEqual({ instances });
	});

	it("my_instances answers an empty list with the advice in text and the shape in structure", async () => {
		// Prose and structure disagree here on purpose: "subscribe first" is the useful answer
		// for a reader, `{instances: []}` is the useful answer for a caller, and a schema'd
		// tool must supply the second on every path or the SDK rejects the call.
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/instances"), { body: { instances: [] } });
		const res = (await h.tools.get("my_instances")!.handler({})) as { content: { text: string }[]; structuredContent?: unknown };
		expect(res.content[0].text).toContain("subscribe_agent");
		expect(res.structuredContent).toEqual({ instances: [] });
	});

	it("my_instances reports a friendly message when there are no instances", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/my/instances"), { body: { instances: [] } });
		const res = await h.tools.get("my_instances")!.handler({});
		expect(res.content[0].text).toContain("No active instances");
		expect(res.content[0].text).toContain("include_paused");
		expect(h.fetchStub.calls).toHaveLength(1);
	});

	it("my_instances surfaces an upstream error string", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/my/instances"), { status: 500, body: { error: "boom" } });
		const res = await h.tools.get("my_instances")!.handler({});
		expect(res.content[0].text).toContain("Error");
		expect(res.content[0].text).toContain("boom");
	});

	it("instance_messages encodes the limit query param", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/messages"), { body: { messages: [] } });
		await h.tools.get("instance_messages")!.handler({ instance_id: "i1", limit: 7 });
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/i1/messages?limit=7");
	});

	it("agent_trace builds a filtered query string", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/trace"), { body: { events: [] } });
		await h.tools.get("agent_trace")!.handler({
			instance_id: "i/1",
			trace_id: "t1",
			source: "apply",
			level: "error",
			limit: 50,
		});
		const url = new URL(h.fetchStub.calls[0].url);
		// instance id is URL-encoded into the path (encodeURIComponent → %2F)
		expect(url.pathname).toBe("/v1/instances/i%2F1/trace");
		expect(url.searchParams.get("trace_id")).toBe("t1");
		expect(url.searchParams.get("source")).toBe("apply");
		expect(url.searchParams.get("level")).toBe("error");
		expect(url.searchParams.get("limit")).toBe("50");
	});

	it("list_errors only sets query params that were provided", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/v1/errors"), { body: { errors: [] } });
		await h.tools.get("list_errors")!.handler({ scope: "all", source: "auth" });
		const url = new URL(h.fetchStub.calls[0].url);
		expect(url.searchParams.get("scope")).toBe("all");
		expect(url.searchParams.get("source")).toBe("auth");
		expect(url.searchParams.has("limit")).toBe(false);
	});

	it("inbox reads GET /v1/inbox with only the filters given, and relays the reply including a failed source (#1640)", async () => {
		const h = setup();
		const reply = { items: [{ id: "task:t1", kind: "task" }], total: 1, counts: { total: 3 }, sources: [{ kind: "takeover", ok: false, error: "D1" }], complete: false };
		h.fetchStub.respond((u) => u.includes("/v1/inbox"), { body: reply });
		const res = await h.tools.get("inbox")!.handler({ kind: ["task", "application"], instance_id: "i1", sort: "expiring" });
		const url = new URL(h.fetchStub.calls[0].url);
		expect(url.pathname).toBe("/v1/inbox");
		expect(Object.fromEntries(url.searchParams)).toEqual({ kind: "task,application", instance: "i1", sort: "expiring" });
		expect(JSON.parse(res.content[0].text)).toEqual(reply);

		const bare = setup();
		bare.fetchStub.respond((u) => u.includes("/v1/inbox"), { body: { items: [] } });
		await bare.tools.get("inbox")!.handler({});
		expect(new URL(bare.fetchStub.calls[0].url).search).toBe("");
	});

	it("inbox passes the triage and needs-computer filters; inbox_triage PUTs the owner's own mark and dry-runs without calling (#1697)", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/v1/inbox"), { body: { items: [] } });
		await h.tools.get("inbox")!.handler({ triage: "deferred", needs_computer: true });
		expect(Object.fromEntries(new URL(h.fetchStub.calls[0].url).searchParams)).toEqual({ triage: "deferred", needs_computer: "1" });

		const t = setup();
		t.fetchStub.respond((u) => u.includes("/v1/inbox/triage"), { body: { itemId: "coder_question:q1", triage: { status: "discussed" } } });
		await t.tools.get("inbox_triage")!.handler({ item_id: "coder_question:q1", status: "discussed", needs_computer: true });
		expect(t.fetchStub.calls).toHaveLength(1);
		const call = t.fetchStub.calls[0];
		expect(new URL(call.url).pathname).toBe("/v1/inbox/triage");
		expect(call.method).toBe("PUT");
		expect(JSON.parse(call.body!)).toEqual({ item_id: "coder_question:q1", status: "discussed", needs_computer: true });

		const d = setup();
		await d.tools.get("inbox_triage")!.handler({ item_id: "run_parked:r1", status: "new", dry_run: true });
		expect(d.fetchStub.calls).toHaveLength(0);
	});

	it("list_errors defaults to your own scope (no scope param) when scope=me", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/v1/errors"), { body: { errors: [] } });
		await h.tools.get("list_errors")!.handler({ scope: "me" });
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/errors");
	});
});

// ── search_instance_knowledge: POST body shape ───────────────────────────────

describe("search_instance_knowledge", () => {
	it("POSTs the query with a default top_k", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/search"), { body: { matches: [] } });
		await h.tools.get("search_instance_knowledge")!.handler({ instance_id: "i1", query: "how does auth work" });
		const call = h.fetchStub.calls[0];
		expect(call.url).toBe("https://api.test/v1/instances/i1/search");
		expect(call.method).toBe("POST");
		expect(JSON.parse(call.body!)).toEqual({ query: "how does auth work", top_k: 5 });
	});

	it("honors an explicit top_k", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/search"), { body: {} });
		await h.tools.get("search_instance_knowledge")!.handler({ instance_id: "i1", query: "x", top_k: 12 });
		expect(JSON.parse(h.fetchStub.calls[0].body!).top_k).toBe(12);
	});
});

// ── Write tools: scope gating + audit ────────────────────────────────────────

describe("write tools — scope gating + audit", () => {
	it("add_instance_knowledge POSTs the doc and audits a completed write", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/knowledge") && m === "POST", { body: { id: "doc-9" } });
		const res = await h.tools.get("add_instance_knowledge")!.handler({
			instance_id: "i1",
			title: "Notes",
			content: "hello world",
		});
		const call = h.fetchStub.calls[0];
		expect(call.url).toBe("https://api.test/v1/instances/i1/knowledge");
		expect(call.method).toBe("POST");
		expect(JSON.parse(call.body!)).toMatchObject({ title: "Notes", content: "hello world", source: "mcp" });
		expect(res.content[0].text).toContain("Added to instance: Notes");
		const events = h.auditEvents();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ tool: "add_instance_knowledge", action: "completed" });
	});

	it("add_instance_knowledge does NOT audit when the API returns an error", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/knowledge"), { status: 400, body: { error: "bad" } });
		const res = await h.tools.get("add_instance_knowledge")!.handler({
			instance_id: "i1",
			title: "T",
			content: "c",
		});
		expect(res.content[0].text).toContain("Error");
		expect(h.auditEvents()).toHaveLength(0);
	});

	it("blocks a write when the scope is missing, and never calls the API", async () => {
		const h = setup({ scopes: ["read"] });
		const res = await h.tools.get("add_instance_knowledge")!.handler({
			instance_id: "i1",
			title: "T",
			content: "c",
		});
		expect(res.content[0].text).toContain('requires MCP scope "write"');
		expect(h.fetchStub.calls).toHaveLength(0);
		// the denial itself is audited
		const events = h.auditEvents();
		expect(events.some((e) => e.action === "denied" && e.reason === "missing_scope")).toBe(true);
	});

	it("blocks a write in read-only mode", async () => {
		const h = setup({ readOnly: true });
		const res = await h.tools.get("write_instance_memory")!.handler({
			instance_id: "i1",
			key: "k",
			type: "context",
			content: "v",
		});
		expect(res.content[0].text).toContain("read-only mode");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("write_instance_memory PUTs the entry tagged source:user", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/memory") && m === "PUT", { body: { ok: true } });
		await h.tools.get("write_instance_memory")!.handler({
			instance_id: "i1",
			key: "fav_color",
			type: "preference",
			content: "blue",
		});
		const call = h.fetchStub.calls[0];
		expect(call.method).toBe("PUT");
		expect(JSON.parse(call.body!)).toEqual({ key: "fav_color", type: "preference", content: "blue", source: "user" });
	});

	it("set_instance_model PUTs the model to the instance /state and audits (#151)", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/state") && m === "PUT", { body: { ok: true } });
		const res = await h.tools.get("set_instance_model")!.handler({
			instance_id: "i1",
			model: "@cf/meta/llama-4-scout-17b-16e-instruct",
		});
		const call = h.fetchStub.calls[0];
		expect(call.url).toBe("https://api.test/v1/instances/i1/state");
		expect(call.method).toBe("PUT");
		expect(JSON.parse(call.body!)).toEqual({ model: "@cf/meta/llama-4-scout-17b-16e-instruct" });
		expect((res as { content: { text: string }[] }).content[0].text).not.toContain("Error");
		expect(h.auditEvents().some((e) => e.tool === "set_instance_model" && e.action === "completed")).toBe(true);
	});

	it("set_instance_model rejects an empty model without calling the API", async () => {
		const h = setup();
		const res = await h.tools.get("set_instance_model")!.handler({ instance_id: "i1", model: "   " });
		expect((res as { content: { text: string }[] }).content[0].text).toContain("non-empty");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("set_instance_model is gated behind the write scope", async () => {
		const h = setup({ scopes: ["read"] });
		const res = await h.tools.get("set_instance_model")!.handler({ instance_id: "i1", model: "claude-sonnet-4-6" });
		expect((res as { content: { text: string }[] }).content[0].text).toContain('requires MCP scope "write"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("set_translation_config sends only the patched fields", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/translation"), { body: { ok: true } });
		await h.tools.get("set_translation_config")!.handler({
			instance_id: "i1",
			enabled: true,
			target: "English",
			word_tap: false,
		});
		const body = JSON.parse(h.fetchStub.calls[0].body!);
		expect(body).toEqual({ enabled: true, target: "English", wordTap: false });
		expect(body).not.toHaveProperty("fontSize");
	});

	it("create_instance_trigger normalizes the snake_case config into camelCase", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/v1/triggers") , { body: { id: "trg1" } });
		await h.tools.get("create_instance_trigger")!.handler({
			instance_id: "i1",
			name: "Daily sync",
			type: "cron",
			action: "sync_connector",
			schedule: "@daily",
			config: { provider: "google_drive", grant_id: "g1", folder_id: "f1", source_url: "http://x" },
		});
		const body = JSON.parse(h.fetchStub.calls[0].body!);
		expect(body).toMatchObject({
			instanceId: "i1",
			name: "Daily sync",
			type: "cron",
			action: "sync_connector",
			schedule: "@daily",
			config: { provider: "google_drive", grantId: "g1", folderId: "f1", sourceUrl: "http://x" },
		});
	});
});

// ── Dry run: no API call, audited as dry_run ─────────────────────────────────

describe("dry-run mode", () => {
	it("returns a wouldDo plan and never calls the API", async () => {
		const h = setup();
		const res = await h.tools.get("add_instance_knowledge")!.handler({
			instance_id: "i1",
			title: "T",
			content: "some content here",
			dry_run: true,
		});
		const body = JSON.parse(res.content[0].text);
		expect(body).toMatchObject({ dryRun: true, tool: "add_instance_knowledge" });
		expect(body.wouldDo).toMatchObject({ endpoint: "/v1/instances/i1/knowledge", title: "T", source: "mcp" });
		expect(h.fetchStub.calls).toHaveLength(0);
		expect(h.auditEvents().some((e) => e.action === "dry_run")).toBe(true);
	});

	it("apply_to_job starts the supported JOB_APPLY application through POST /apply, and audits it (#1062)", async () => {
		const h = setup({ groups: ["apply"] });
		expect(Object.keys(h.tools.get("apply_to_job")!.schema).sort()).toEqual(["instance_id", "token", "url"]);
		h.fetchStub.respond((u, m) => u === "/v1/instances/i1/apply" && m === "POST", { status: 202, body: { workflowId: "wf_1", taskId: "task_1", status: "running", url: "https://jobs.example/apply/1" } });
		const res = await h.tools.get("apply_to_job")!.handler({ instance_id: "i1", url: "https://jobs.example/apply/1" });
		expect(JSON.parse(res.content[0].text)).toMatchObject({ workflowId: "wf_1", taskId: "task_1", status: "running" });
		expect(h.fetchStub.calls).toHaveLength(1);
		expect(h.fetchStub.calls[0]).toMatchObject({ method: "POST", url: expect.stringMatching(/\/v1\/instances\/i1\/apply$/) });
		expect(JSON.parse(h.fetchStub.calls[0].body!)).toEqual({ url: "https://jobs.example/apply/1" });
		expect(h.auditEvents().some((e) => e.tool === "apply_to_job" && e.action === "completed")).toBe(true);
	});

	it("apply_to_job passes a refused start through as an error — a duplicate is not reported as started (#1062)", async () => {
		const h = setup({ groups: ["apply"] });
		h.fetchStub.respond((u, m) => u === "/v1/instances/i1/apply" && m === "POST", { status: 409, body: { error: "An application is already in progress on this agent — finish or cancel it before starting another." } });
		const res = await h.tools.get("apply_to_job")!.handler({ instance_id: "i1", url: "https://jobs.example/apply/2" });
		expect(res.content[0].text).toMatch(/^Error: .*already in progress/);
		expect(h.auditEvents().some((e) => e.tool === "apply_to_job" && e.action === "completed")).toBe(false);
	});

	it("apply_to_job requires destructive scope for its default real submission", async () => {
		const h = setup({ groups: ["apply"], scopes: ["read", "write", "runtime"] });
		const res = await h.tools.get("apply_to_job")!.handler({
			instance_id: "i1",
			url: "https://jobs.example/apply/1",
		});
		expect(res.content[0].text).toContain('requires MCP scope "destructive"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});
});

// ── Destructive tools: require confirmation ──────────────────────────────────

describe("destructive tools — confirmation gate", () => {
	it("cancel_instance refuses without the exact confirm string", async () => {
		const h = setup();
		const res = await h.tools.get("cancel_instance")!.handler({ instance_id: "i1" });
		expect(res.content[0].text).toContain('confirm="cancel_instance"');
		expect(h.fetchStub.calls).toHaveLength(0);
		expect(h.auditEvents().some((e) => e.reason === "missing_confirmation")).toBe(true);
	});

	it("cancel_instance proceeds with the confirm string and audits success", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/cancel") && m === "POST", { body: { success: true } });
		const res = await h.tools.get("cancel_instance")!.handler({ instance_id: "i1", confirm: "cancel_instance" });
		expect(res.content[0].text).toBe("Canceled");
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/i1/cancel");
		expect(h.auditEvents().some((e) => e.tool === "cancel_instance" && e.action === "completed")).toBe(true);
	});

	it("delete_instance_knowledge requires destructive scope AND confirmation", async () => {
		// Missing destructive scope → blocked before confirmation is even considered.
		const noScope = setup({ scopes: ["read", "write", "runtime"] });
		const denied = await noScope.tools.get("delete_instance_knowledge")!.handler({
			instance_id: "i1",
			document_id: "d1",
		});
		expect(denied.content[0].text).toContain('requires MCP scope "destructive"');
		expect(noScope.fetchStub.calls).toHaveLength(0);

		// With scope but no confirm → confirmation error.
		const ok = setup();
		const needsConfirm = await ok.tools.get("delete_instance_knowledge")!.handler({
			instance_id: "i1",
			document_id: "d1",
		});
		expect(needsConfirm.content[0].text).toContain('confirm="delete_instance_knowledge"');

		// With scope + confirm → DELETE fires.
		ok.fetchStub.respond((_u, m) => m === "DELETE", { body: { ok: true } });
		await ok.tools.get("delete_instance_knowledge")!.handler({
			instance_id: "i1",
			document_id: "d1",
			confirm: "delete_instance_knowledge",
		});
		expect(ok.fetchStub.calls[0].method).toBe("DELETE");
		expect(ok.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/i1/knowledge/d1");
	});
});

// ── subscribe_agent: happy path + already-subscribed fallback ─────────────────

describe("subscribe_agent", () => {
	it("subscribes and reports the new instance", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/subscribe") && m === "POST", {
			body: { instanceId: "inst-5", agentId: "a1", status: "active" },
		});
		const res = await h.tools.get("subscribe_agent")!.handler({ agent_id: "a1" });
		expect(res.content[0].text).toContain("Instance: inst-5");
		expect(res.content[0].text).toContain("Status: active");
		expect(h.auditEvents().some((e) => e.tool === "subscribe_agent" && e.action === "completed")).toBe(true);
	});

	it("falls back to finding the existing instance on 'Already subscribed'", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/subscribe") && m === "POST", {
			status: 409,
			body: { error: "Already subscribed to this agent" },
		});
		h.fetchStub.respond((u) => u.endsWith("/my/instances"), {
			body: { instances: [{ id: "inst-existing", agent_id: "a1", status: "active" }] },
		});
		const res = await h.tools.get("subscribe_agent")!.handler({ agent_id: "a1" });
		expect(res.content[0].text).toContain("Already subscribed");
		expect(res.content[0].text).toContain("inst-existing");
	});

	it("passes idempotency_key to the API in the POST body (#716)", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/subscribe") && m === "POST", {
			body: { instanceId: "inst-7", agentId: "a1", status: "active" },
		});
		await h.tools.get("subscribe_agent")!.handler({ agent_id: "a1", idempotency_key: "my-key-xyz" });
		const call = h.fetchStub.calls.find((c) => c.url.endsWith("/subscribe"));
		expect(call).toBeTruthy();
		const sent = JSON.parse(call!.body!);
		expect(sent.idempotencyKey).toBe("my-key-xyz");
	});

	it("reports an idempotent replay with the appropriate label (#716)", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/subscribe") && m === "POST", {
			body: { instanceId: "inst-original", agentId: "a1", status: "active", idempotent: true },
		});
		const res = await h.tools.get("subscribe_agent")!.handler({ agent_id: "a1", idempotency_key: "my-key-xyz" });
		expect(res.content[0].text).toContain("Already subscribed (idempotent retry)");
		expect(res.content[0].text).toContain("inst-original");
	});

	it("omits idempotencyKey from the body when the tool arg is absent", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/subscribe") && m === "POST", {
			body: { instanceId: "inst-8", agentId: "a1", status: "active" },
		});
		await h.tools.get("subscribe_agent")!.handler({ agent_id: "a1" });
		const call = h.fetchStub.calls.find((c) => c.url.endsWith("/subscribe"));
		const sent = JSON.parse(call!.body!);
		expect(sent.idempotencyKey).toBeUndefined();
	});
});

// ── chat_with_instance: runtime scope + response extraction ───────────────────

describe("chat_with_instance", () => {
	it("posts the message and returns the assistant content", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/chat") && m === "POST", {
			body: { message: { content: "Hi there" } },
		});
		const res = await h.tools.get("chat_with_instance")!.handler({ instance_id: "i1", message: "hello" });
		expect(res.content[0].text).toBe("Hi there");
		// `origin` rides alongside the message so the trace can tell an MCP turn from a console
		// one. It is NOT `channel` — that field threads the DO's messages (#701).
		expect(JSON.parse(h.fetchStub.calls[0].body!)).toEqual({ message: "hello", origin: "mcp" });
	});

	it("records the turn's traceId, which is the join to the prose it does not copy", async () => {
		// ADR 0004: the audit event points at the content. `instance_messages` and the
		// `chat.in`/`chat.out` trace rows for this turn all carry this same id, so the
		// 1,519-byte prompt the event stores as four bytes is one join away.
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/chat") && m === "POST", {
			body: { message: { content: "Hi there", traceId: "9f1c2b84-6d3e-4a55-9c07-2f8ab41d7e63" } },
		});

		await h.tools.get("chat_with_instance")!.handler({ instance_id: "i1", message: "hello" });

		const events = h.auditEvents();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			tool: "chat_with_instance",
			action: "completed",
			input: { instance_id: "i1", messageBytes: 5, traceId: "9f1c2b84-6d3e-4a55-9c07-2f8ab41d7e63" },
		});
	});

	it("omits traceId rather than inventing one when the API does not return it", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/chat") && m === "POST", { body: { message: { content: "Hi" } } });

		await h.tools.get("chat_with_instance")!.handler({ instance_id: "i1", message: "hello" });

		const [event] = h.auditEvents();
		expect(event.input).not.toHaveProperty("traceId");
	});

	it("requires runtime scope (blocked with only read+write)", async () => {
		const h = setup({ scopes: ["read", "write"] });
		const res = await h.tools.get("chat_with_instance")!.handler({ instance_id: "i1", message: "hi" });
		expect(res.content[0].text).toContain('requires MCP scope "runtime"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});
});

// ── instance_board: grouping of the flat board into configured columns ────────

describe("instance_board grouping", () => {
	it("buckets items into their configured columns and counts jobs", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/board"), {
			body: {
				columns: [
					{ id: "waiting", title: "Waiting", statuses: ["queued"] },
					{ id: "done", title: "Submitted", statuses: ["submitted"] },
					{ id: "other", title: "Other", catchAll: true },
				],
				items: [
					{ jobKey: "j1", title: "Job A", subtitle: "Acme", status: "queued", attempts: [1] },
					{ jobKey: "j2", title: "Job B", status: "submitted", userStatus: "submitted" },
					{ jobKey: "j3", title: "Job C", status: "weird" },
				],
			},
		});
		const res = await h.tools.get("instance_board")!.handler({ instance_id: "i1" });
		const out = JSON.parse(res.content[0].text);
		expect(out.jobCount).toBe(3);
		expect(out.columns).toEqual(["Waiting", "Submitted", "Other"]);
		expect(out.board.Waiting[0]).toMatchObject({ jobKey: "j1", label: "Job A (Acme)", attempts: 1 });
		expect(out.board.Submitted[0]).toMatchObject({ jobKey: "j2", moved: true });
		// unmatched status lands in the catchAll column
		expect(out.board.Other[0].jobKey).toBe("j3");
	});

	it("returns a structured error object when the board fetch reports an error", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/board"), { status: 500, body: { error: "no board" } });
		const res = await h.tools.get("instance_board")!.handler({ instance_id: "i1" });
		expect(JSON.parse(res.content[0].text)).toEqual({ error: "no board" });
	});
});

// ── Per-ticket conversation over MCP (#150) ──────────────────────────────────
//
// These exist so agent review is symmetric with human review: a supervisor could read a
// subordinate's board but not question anything on it. The two properties that make the
// thread trustworthy are what these tests pin — that it is GROUNDED in one ticket's record,
// and that it cannot ACT.

describe("ticket_thread / ask_ticket (#150 — a ticket a supervisor can question)", () => {
	it("ticket_thread reads ONE ticket's turns, scoped to that task id", async () => {
		// Scoping is the point: the same question on two tickets must get two answers, so the
		// tool must never fall back to the instance-wide event stream.
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1/thread") && m === "GET", {
			body: { turns: [{ id: "q1", role: "user", text: "why?" }, { id: "a1", role: "agent", text: "because X" }] },
		});
		const res = await h.tools.get("ticket_thread")!.handler({ instance_id: "i1", task_id: "t1" });
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/i1/tasks/t1/thread");
		expect(h.fetchStub.calls[0].method).toBe("GET");
		const out = JSON.parse(res.content[0].text);
		expect(out.turnCount).toBe(2);
		expect(out.turns[1]).toMatchObject({ role: "agent", text: "because X" });
	});

	it("both tools carry the grounding rule in the PAYLOAD, not only the description", async () => {
		// The caller here is a model. A tool description is read once at registration; the note
		// travels next to the answer it is about to summarise, which is where "not recorded"
		// gets smoothed into a plausible account of what happened.
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1/thread") && m === "GET", { body: { turns: [] } });
		h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1/thread") && m === "POST", {
			body: { answer: { id: "a1", role: "agent", text: "That isn't in this ticket's record." } },
		});
		const read = JSON.parse((await h.tools.get("ticket_thread")!.handler({ instance_id: "i1", task_id: "t1" })).content[0].text);
		const ask = JSON.parse((await h.tools.get("ask_ticket")!.handler({ instance_id: "i1", task_id: "t1", question: "did it merge?" })).content[0].text);
		for (const note of [read.note, ask.note]) {
			expect(note).toContain("not recorded");
			expect(note).toContain("cannot act");
		}
		// The answer itself is passed through verbatim — the tool must not soften a refusal.
		expect(ask.answer.text).toBe("That isn't in this ticket's record.");
	});

	it("ask_ticket POSTs the question to that ticket's thread and audits it", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1/thread") && m === "POST", {
			body: { question: { id: "q1" }, answer: { id: "a1", role: "agent", text: "because X" } },
		});
		await h.tools.get("ask_ticket")!.handler({ instance_id: "i1", task_id: "t1", question: "why?" });
		const call = h.fetchStub.calls[0];
		expect(call.url).toBe("https://api.test/v1/instances/i1/tasks/t1/thread");
		expect(call.method).toBe("POST");
		expect(JSON.parse(call.body!)).toEqual({ message: "why?" });
		expect(h.auditEvents()).toMatchObject([{ tool: "ask_ticket", action: "completed" }]);
	});

	// ── The per-call approval gate is not approvable from here (#722) ────────────────────────
	//
	// The gate's entire value is that a PERSON saw the call before it went out. MCP is a model
	// talking to the platform: if an agent could approve a held-back send, the pause bought
	// nothing — another agent's refused call becomes one tool call away from going out.
	describe("approve_instance_task and the ask-gate", () => {
		const heldBack = {
			id: "t9",
			status: "needs_approval",
			type: "tool_approval",
			action: { action: "call_tool", config: {}, params: { tool: "gmail_send", args: { to: "x@y.z" } } },
		};

		it("refuses a call_tool ticket, names the tool, and never reaches the approve route", async () => {
			const h = setup();
			h.fetchStub.respond((u, m) => u.endsWith("/tasks/t9") && m !== "POST", { body: heldBack });
			const out = await h.tools.get("approve_instance_task")!.handler({ instance_id: "i1", task_id: "t9" });
			expect(JSON.stringify(out)).toContain("gmail_send");
			expect(JSON.stringify(out)).toContain("cannot be approved over MCP");
			expect(h.fetchStub.calls.some((c) => c.url.endsWith("/approve"))).toBe(false);
			// Recorded as a denial, not a completion — a refusal that audits as success is how a
			// gate stops being visible in the record it is supposed to leave.
			expect(h.auditEvents()).toMatchObject([{ tool: "approve_instance_task", action: "denied" }]);
		});

		it("still approves every OTHER kind of ticket — this is not a blanket block", async () => {
			// run_pipeline and friends are internal work, and they are not what the gate exists for.
			const h = setup();
			h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1") && m !== "POST", {
				body: { id: "t1", status: "needs_approval", action: { action: "run_pipeline", config: { pipeline: "p" } } },
			});
			h.fetchStub.respond((u, m) => u.endsWith("/tasks/t1/approve") && m === "POST", { body: { ok: true } });
			await h.tools.get("approve_instance_task")!.handler({ instance_id: "i1", task_id: "t1" });
			expect(h.fetchStub.calls.some((c) => c.url.endsWith("/tasks/t1/approve"))).toBe(true);
		});

		it("fails CLOSED when the ticket cannot be read", async () => {
			// "Unknown whether this is a held-back send" must not resolve to "approve it".
			const h = setup();
			h.fetchStub.respond((u, m) => u.endsWith("/tasks/t9") && m !== "POST", { status: 500, body: { error: "boom" } });
			const out = await h.tools.get("approve_instance_task")!.handler({ instance_id: "i1", task_id: "t9" });
			expect(JSON.stringify(out)).toContain("could not be read");
			expect(h.fetchStub.calls.some((c) => c.url.endsWith("/approve"))).toBe(false);
		});
	});

	it("ask_ticket takes NO argument that could act on the ticket", () => {
		// The no-action rule has to be structural, not a promise in prose: a thread that could
		// run a ticket's declared work would hand the approval gate a free-text bypass. Approving
		// stays with approve_instance_task / run_instance_task.
		const h = setup();
		const schema = h.tools.get("ask_ticket")!.schema;
		expect(Object.keys(schema).sort()).toEqual(["dry_run", "instance_id", "question", "task_id", "token"]);
		for (const forbidden of ["action", "approve", "status", "config", "params", "run"]) {
			expect(schema).not.toHaveProperty(forbidden);
		}
		// ticket_thread is a pure read — no dry_run, because it changes nothing to preview.
		expect(Object.keys(h.tools.get("ticket_thread")!.schema).sort()).toEqual(["instance_id", "task_id", "token"]);
	});

	it("ask_ticket needs the write scope (it persists a turn and spends the owner's tokens)", async () => {
		const h = setup({ scopes: ["read"] });
		const res = await h.tools.get("ask_ticket")!.handler({ instance_id: "i1", task_id: "t1", question: "why?" });
		expect(res.content[0].text).toContain('requires MCP scope "write"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("ticket_thread stays readable under a read-only connection", async () => {
		// Reading the audit trail must survive MCP_READ_ONLY — that mode exists to stop writes,
		// not to blind a reviewer.
		const h = setup({ readOnly: true });
		h.fetchStub.respond((u) => u.endsWith("/thread"), { body: { turns: [{ id: "q1", role: "user", text: "why?" }] } });
		const out = JSON.parse((await h.tools.get("ticket_thread")!.handler({ instance_id: "i1", task_id: "t1" })).content[0].text);
		expect(out.turnCount).toBe(1);
	});

	it("ask_ticket dry-run names the endpoint without asking anything", async () => {
		const h = setup();
		const res = await h.tools.get("ask_ticket")!.handler({ instance_id: "i1", task_id: "t1", question: "why?", dry_run: true });
		expect(res.content[0].text).toContain("/v1/instances/i1/tasks/t1/thread");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("neither tool invents a thread when the API errors", async () => {
		// A fabricated empty thread reads as "nobody asked anything", which is a claim about the
		// audit trail. Surface the error instead, and do not audit a write that never happened.
		const h = setup();
		h.fetchStub.respond((u) => u.endsWith("/thread"), { status: 404, body: { error: "Task not found" } });
		const read = JSON.parse((await h.tools.get("ticket_thread")!.handler({ instance_id: "i1", task_id: "gone" })).content[0].text);
		const ask = JSON.parse((await h.tools.get("ask_ticket")!.handler({ instance_id: "i1", task_id: "gone", question: "why?" })).content[0].text);
		expect(read).toEqual({ error: "Task not found" });
		expect(ask).toEqual({ error: "Task not found" });
		expect(h.auditEvents().filter((e) => e.action === "completed")).toHaveLength(0);
	});
});

// ── coding_loop: in-memory orchestration state machine ───────────────────────

describe("coding loop tools drive the server's durable, budgeted run (#502)", () => {
	// These three used to run the loop INLINE here: `/chat`, then up to 49 rounds of
	// `/loop-decide` + `/chat`, all before the tool returned. Neither endpoint touches the budget,
	// so it was up to 50 unbudgeted BYOK Claude calls with no pool, no reservation and no
	// account-ceiling check — and the "running" state lived in a Map in this Worker, so nothing
	// could cancel it and nothing else could see it. The escape #374 closed for the browser Loop.
	const withInstance = (h: Harness) => {
		h.fetchStub.respond((u) => u.endsWith("/my/instances"), {
			body: { instances: [{ id: "i1", agent_id: "coder", status: "active" }] },
		});
	};

	it("sends repo_id as repoId so a multi-repo instance's run lands on the named repo (#877)", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", {
			body: { runId: "run-2", driver: "CODING_SESSION", budgetId: "bud-2", maxIterations: 10, status: "running" },
		});
		await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "fix it", repo_id: " repo_template ", queue_if_busy: true });
		const started = h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST");
		expect(JSON.parse(started?.body ?? "{}")).toMatchObject({ repoId: "repo_template", requireRepoChoice: true, queueIfBusy: true });
	});

	it("sends no maxIterations when the caller names none, so the server applies the coding default (#1731)", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", { status: 201, body: { runId: "run-3", driver: "coding", budgetId: "bud-3", maxIterations: 30, status: "running" } });
		await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "fix it" });
		const sent = JSON.parse(h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST")?.body ?? "{}");
		expect(sent).not.toHaveProperty("maxIterations");
	});

	it("relays the API's refusal of a repo_id that is not on the instance, unchanged (#877)", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", {
			status: 409,
			body: { error: "That repository (repo_other) is not on this agent — reload the Coding tab and try again. Its repositories: repo_a (a)." },
		});
		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x", repo_id: "repo_other" });
		expect(res.content[0].text).toContain("not on this agent");
		expect(res.content[0].text).not.toContain("runId");
	});

	it("starts the run through POST /loop — the one path that opens a budget pool", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", {
			body: { runId: "run-1", driver: "CODING_SESSION", budgetId: "bud-1", maxIterations: 5, status: "running" },
		});

		const res = await h.tools.get("coding_loop_start")!.handler({
			instance_id: "coder",
			objective: "do the thing",
			max_iterations: 5,
		});

		const started = h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST");
		expect(started).toBeDefined();
		// `queueIfBusy: false` is sent EXPLICITLY rather than omitted (#788): the default must be
		// stated on the wire, so the API's "don't silently auto-queue" rule is a fact about the
		// request rather than about whichever side happens to default it.
		// No repo_id → none sent, and `requireRepoChoice` asks the API to REFUSE rather than guess on a
		// multi-repo instance (#877); a single-repo instance is unaffected.
		expect(JSON.parse(started?.body ?? "{}")).toEqual({ requestId: expect.any(String), objective: "do the thing", maxIterations: 5, requireRepoChoice: true, queueIfBusy: false, repairCheckout: false });
		// It must NOT reimplement the loop here any more.
		expect(h.fetchStub.calls.some((c) => c.url.includes("/loop-decide"))).toBe(false);
		expect(h.fetchStub.calls.some((c) => c.url.endsWith("/i1/chat"))).toBe(false);

		const body = JSON.parse(res.content[0].text) as { runId: string; budgetId: string };
		expect(body.runId).toBe("run-1");
		expect(body.budgetId).toBe("bud-1");
		const audited = h.auditEvents().find((e) => e.tool === "coding_loop_start" && e.action === "completed");
		expect((audited?.result as { budgetId?: string })?.budgetId).toBe("bud-1");
	});

	it("does not report a refusal as a started run", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", { status: 409, body: { error: "already being worked on" } });

		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x" });

		expect(JSON.parse(res.content[0].text).error).toBeDefined();
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_start" && e.action === "completed")).toBe(false);
	});

	it("joins a provisioning receipt without reporting or auditing a started run (#886)", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", { status: 202, body: { requestId: "req-1", startState: "provisioning" } });
		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x", request_id: "req-1" });
		expect(JSON.parse(res.content[0].text)).toMatchObject({ requestId: "req-1", startState: "provisioning" });
		const sent = JSON.parse(h.fetchStub.calls.find((c) => c.method === "POST")?.body ?? "{}");
		expect(sent.requestId).toBe("req-1");
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_start" && e.action === "completed")).toBe(false);
	});

	it("a lost start response returns uncertainty with the same safe retry key (#886)", async () => {
		const h = setup();
		withInstance(h);
		const originalFetch = globalThis.fetch;
		vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "POST") return Promise.reject(new Error("connection lost"));
			return originalFetch(input, init);
		});
		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x", request_id: "req-lost" });
		expect(JSON.parse(res.content[0].text)).toMatchObject({ startState: "unknown", requestId: "req-lost", poll: { tool: "coding_loop_status" }, retry: { input: { request_id: "req-lost" } } });
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_start" && e.action === "completed")).toBe(false);
	});

	// ── Queued follow-up objectives (#788) ──

	// ── stash_checkout / discard_checkout: an unconfirmed outcome must be settleable (#1514) ──

	describe("stash_checkout and discard_checkout outcomes (#1514)", () => {
		const stash = (h: ReturnType<typeof setup>, input: Record<string, unknown> = {}) => h.tools.get("stash_checkout")!.handler({ instance_id: "coder", repo_id: "r1", ...input });
		const sentBody = (h: ReturnType<typeof setup>) => JSON.parse(h.fetchStub.calls.find((c) => c.url.endsWith("/checkout/stash") && c.method === "POST")?.body ?? "{}");

		it("a gateway-lost stash reply is unknown, names only outcomes that exist, and is settled by repeating the same labelled call", async () => {
			const h = setup();
			withInstance(h);
			h.fetchStub.respond((u, m) => u.endsWith("/checkout/stash") && m === "POST", { status: 502, body: { error: "Bad gateway" } });
			const out = JSON.parse((await stash(h)).content[0].text);
			expect(out).toMatchObject({ outcome: "unknown", confirmation: { reason: "gateway-error", httpStatus: 502 } });
			expect(out.possibleOutcomes).toEqual(["not-started", "stashed"]); // a stash cannot have discarded anything
			const label = sentBody(h).label;
			expect(label).toMatch(/^mcp stash /); // generated, so it is its own receipt key
			expect(out.retry).toMatchObject({ tool: "stash_checkout", input: { repo_id: "r1", label } });
			expect(out.poll).toMatchObject({ tool: "stash_checkout", input: { label } });
			expect(out.detail).toContain("nothing is stashed twice");
		});

		it("a caller's own label is sent unchanged, so a repeat reconciles against the first call", async () => {
			const h = setup();
			withInstance(h);
			h.fetchStub.respond((u, m) => u.endsWith("/checkout/stash") && m === "POST", { body: { ok: true, action: "stash", reconciled: true, result: { reconciled: true } } });
			await stash(h, { label: "FAS 349 recovery" });
			expect(sentBody(h).label).toBe("FAS 349 recovery");
		});

		it("calls without a label get different labels, so one call never borrows another's receipt", async () => {
			const h = setup();
			withInstance(h);
			h.fetchStub.respond((u, m) => u.endsWith("/checkout/stash") && m === "POST", { body: { ok: true } });
			await stash(h);
			await stash(h);
			const labels = h.fetchStub.calls.filter((c) => c.url.endsWith("/checkout/stash")).map((c) => JSON.parse(c.body ?? "{}").label);
			expect(new Set(labels).size).toBe(2);
		});

		it("the API's own determinate refusal (503 unreachable, nothing started) is passed through whole, not turned into unknown", async () => {
			const h = setup();
			withInstance(h);
			const refusal = { ok: false, reason: "unreachable", outcome: "not-started", machine: "pink-laptop", error: "The machine pink-laptop has no live runner connection, so the stash was NOT run and nothing was changed." };
			h.fetchStub.respond((u, m) => u.endsWith("/checkout/stash") && m === "POST", { status: 503, body: refusal });
			const out = JSON.parse((await stash(h)).content[0].text);
			expect(out).toMatchObject({ error: refusal.error, reason: "unreachable", outcome: "not-started" });
			expect(out.possibleOutcomes).toBeUndefined();
		});

		it("a discard whose reply was lost never offers an automatic repeat, and does not list stashed", async () => {
			const h = setup();
			withInstance(h);
			h.fetchStub.respond((u, m) => u.endsWith("/checkout/discard") && m === "POST", { status: 502, body: {} });
			const out = JSON.parse((await h.tools.get("discard_checkout")!.handler({ instance_id: "coder", repo_id: "r1", confirm: "discard_checkout" })).content[0].text);
			expect(out).toMatchObject({ outcome: "unknown", possibleOutcomes: ["not-started", "discarded"], poll: { tool: "coding_repos_list" } });
			expect(out.retry).toBeUndefined();
			expect(out.detail).toContain("NOT repeated automatically");
		});
	});

	// ── Repair runs (#804) ──

	it("repair_checkout is passed through, and needs no objective — the platform writes that one", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", { status: 201, body: { runId: "run-9", driver: "coding", budgetId: "bud-1", maxIterations: 10, status: "running" } });

		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", repair_checkout: true });

		const sent = JSON.parse(h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST")?.body ?? "{}");
		expect(sent.repairCheckout).toBe(true);
		expect(sent.objective).toBeUndefined();
		expect(JSON.parse(res.content[0].text).runId).toBe("run-9");
		const audited = h.auditEvents().find((e) => e.tool === "coding_loop_start" && e.action === "completed");
		expect((audited?.input as { repairCheckout?: boolean })?.repairCheckout).toBe(true);
	});

	it("a work run still requires an objective — the flag is the only thing that waives it", async () => {
		const h = setup();
		withInstance(h);
		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder" });
		expect(JSON.parse(res.content[0].text).error).toMatch(/objective is required/);
		expect(h.fetchStub.calls.some((c) => c.url.endsWith("/i1/loop") && c.method === "POST")).toBe(false);
	});

	it("a normal run sends repairCheckout:false explicitly, so the API's default is never relied on", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", { status: 201, body: { runId: "run-1", driver: "coding", budgetId: "bud-1" } });
		await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x" });
		const sent = JSON.parse(h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST")?.body ?? "{}");
		expect(sent.repairCheckout).toBe(false);
	});

	it("queue_if_busy is passed through so the API can queue instead of refusing", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", {
			status: 202,
			body: { queued: true, entry: { id: "objq-7", status: "pending" }, blocked: "repo is already being worked on" },
		});

		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "the next thing", queue_if_busy: true });

		const sent = h.fetchStub.calls.find((c) => c.url.endsWith("/i1/loop") && c.method === "POST");
		expect(JSON.parse(sent?.body ?? "{}").queueIfBusy).toBe(true);
		expect(JSON.parse(res.content[0].text).entry.id).toBe("objq-7");
	});

	it("a queued objective is audited as queued, not as a started run", async () => {
		// `action: "completed"` with `runId: null` would claim a run began and lose the only handle
		// on what actually happened.
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "POST", {
			status: 202,
			body: { queued: true, entry: { id: "objq-7" } },
		});

		await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x", queue_if_busy: true });

		const audited = h.auditEvents().find((e) => e.tool === "coding_loop_start");
		expect(audited?.action).toBe("queued");
		expect((audited?.result as { queueEntryId?: string })?.queueEntryId).toBe("objq-7");
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_start" && e.action === "completed")).toBe(false);
	});

	it("coding_loop_queue reads the queue, and narrows to one repo when asked", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.includes("/i1/loop/queue") && m === "GET", {
			body: { entries: [{ id: "objq-1", objective: "next" }] },
		});

		const res = await h.tools.get("coding_loop_queue")!.handler({ instance_id: "coder", repo_id: "r1" });

		const read = h.fetchStub.calls.find((c) => c.url.includes("/loop/queue"));
		expect(read?.url).toContain("repo_id=r1");
		expect(JSON.parse(res.content[0].text).entries[0].id).toBe("objq-1");
	});

	it("coding_loop_queue_cancel DELETEs the entry and audits it", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.includes("/loop/queue/objq-1") && m === "DELETE", { body: { ok: true, status: "cancelled" } });

		const res = await h.tools.get("coding_loop_queue_cancel")!.handler({ instance_id: "coder", entry_id: "objq-1" });

		expect(JSON.parse(res.content[0].text)).toMatchObject({ ok: true, entryId: "objq-1" });
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_queue_cancel" && e.action === "completed")).toBe(true);
	});

	it("a cancel the server refuses is not audited as completed", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.includes("/loop/queue/objq-1") && m === "DELETE", {
			status: 409,
			body: { error: "that objective is already started and can no longer be cancelled" },
		});

		const res = await h.tools.get("coding_loop_queue_cancel")!.handler({ instance_id: "coder", entry_id: "objq-1" });

		expect(JSON.parse(res.content[0].text).error).toBeDefined();
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_queue_cancel" && e.action === "completed")).toBe(false);
	});

	it("reads status from the server's run record, not from memory in this Worker", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.includes("/i1/loop/run-1") && m === "GET", {
			body: { runId: "run-1", status: "running", iteration: 3, maxIterations: 5, budgetId: "bud-1" },
		});

		const res = await h.tools.get("coding_loop_status")!.handler({ instance_id: "coder", run_id: "run-1" });

		const body = JSON.parse(res.content[0].text) as { iteration: number; budgetId: string };
		expect(body.iteration).toBe(3);
		expect(body.budgetId).toBe("bud-1");
	});

	it("reads the coding timeline by run_id, with the same cursors as coding_timeline", async () => {
		const h = setup({ groups: ["coding"] });
		withInstance(h);
		h.fetchStub.respond((u, m) => u.includes("/i1/coding/timeline") && m === "GET", {
			body: {
				runId: "run-1",
				sessionId: "sess-1",
				runState: "thinking",
				runnerConnected: true,
				events: [{ seq: 12, type: "terminal", content: "tail", toolCalls: [] }],
				nextSeq: 12,
				hasMore: false,
			},
		});

		const res = await h.tools.get("coding_loop_trace")!.handler({
			instance_id: "coder",
			run_id: "run-1",
			since_seq: 7,
			limit: 3,
		});

		const call = h.fetchStub.calls.find((c) => c.url.includes("/i1/coding/timeline"))!;
		const qs = new URL(call.url).searchParams;
		expect(call.method).toBe("GET");
		expect(qs.get("run_id")).toBe("run-1");
		expect(qs.get("since")).toBe("7");
		expect(qs.get("before")).toBeNull();
		expect(qs.get("limit")).toBe("3");
		expect(JSON.parse(res.content[0].text)).toMatchObject({ runId: "run-1", sessionId: "sess-1", runState: "thinking" });
	});

	it("lists recent runs when no run id is given — a run survives the client that started it", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "GET", {
			body: { runs: [{ runId: "run-2", status: "running", iteration: 1 }] },
		});

		const res = await h.tools.get("coding_loop_status")!.handler({ instance_id: "coder" });
		expect(JSON.parse(res.content[0].text).runs).toHaveLength(1);
	});

	it("stops the newest running run when no id is given, and names the one it stopped", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "GET", {
			body: {
				runs: [
					{ runId: "run-3", status: "failed" },
					{ runId: "run-2", status: "running" },
					{ runId: "run-1", status: "running" },
				],
			},
		});
		h.fetchStub.respond((u, m) => u.includes("/loop/run-2/cancel") && m === "POST", { body: { ok: true, status: "cancelling" } });

		const res = await h.tools.get("coding_loop_stop")!.handler({ instance_id: "coder" });

		expect(JSON.parse(res.content[0].text)).toMatchObject({ ok: true, runId: "run-2" });
		expect(h.auditEvents().some((e) => e.tool === "coding_loop_stop" && e.action === "completed")).toBe(true);
	});

	it("says so plainly when there is nothing running", async () => {
		const h = setup();
		withInstance(h);
		h.fetchStub.respond((u, m) => u.endsWith("/i1/loop") && m === "GET", { body: { runs: [{ runId: "run-1", status: "done" }] } });

		const res = await h.tools.get("coding_loop_stop")!.handler({ instance_id: "coder" });
		expect(res.content[0].text).toContain("No running loop");
		expect(h.fetchStub.calls.some((c) => c.url.includes("/cancel"))).toBe(false);
	});
});

// ── delete_supervision: the destructive gate, asserted as an absence ─────────
//
// `contract.test.ts` derives that this tool demands `confirm` and previews with `dry_run`,
// by reading its refusal text. What it cannot say is whether the DELETE was nevertheless
// sent — a tool that refuses in words and mutates anyway reads identical from there. That
// is the failure mode worth pinning here, because cutting a supervision edge is silent:
// `delegate_goal` re-checks membership on the resolved id, so afterwards nothing errors,
// the subordinate merely stops being reachable.

describe("delete_supervision requires confirmation before it cuts anything", () => {
	const args = { supervisor_instance_id: "sup-1", supervision_id: "link-9" };

	it("sends no DELETE when confirm is missing or wrong", async () => {
		const h = setup();
		const missing = await h.tools.get("delete_supervision")!.handler({ ...args });
		expect(missing.content[0].text).toContain('requires confirm="delete_supervision"');
		const wrong = await h.tools.get("delete_supervision")!.handler({ ...args, confirm: "yes" });
		expect(wrong.content[0].text).toContain('requires confirm="delete_supervision"');
		expect(h.fetchStub.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
	});

	it("previews the link without confirm and without touching the network", async () => {
		// Dry run runs BEFORE the confirmation on purpose and in every tool: asking what a
		// destructive call would do must not itself require the destructive token.
		const h = setup();
		const res = await h.tools.get("delete_supervision")!.handler({ ...args, dry_run: true });
		const body = JSON.parse(res.content[0].text) as { dryRun: boolean; wouldDo: { method: string } };
		expect(body.dryRun).toBe(true);
		expect(body.wouldDo.method).toBe("DELETE");
		expect(h.fetchStub.calls).toHaveLength(0);
		expect(h.auditEvents().some((e) => e.tool === "delete_supervision" && e.action === "dry_run")).toBe(true);
	});

	it("deletes and audits once confirmed", async () => {
		const h = setup();
		const res = await h.tools.get("delete_supervision")!.handler({ ...args, confirm: "delete_supervision" });
		expect(res.content[0].text).toContain("ok");
		const del = h.fetchStub.calls.filter((c) => c.method === "DELETE");
		expect(del).toHaveLength(1);
		expect(del[0].url).toContain("/v1/instances/sup-1/supervision/link-9");
		expect(h.auditEvents().some((e) => e.tool === "delete_supervision" && e.action === "completed")).toBe(true);
	});

	it("refuses on a connection holding write but not destructive", async () => {
		const h = setup({ scopes: ["read", "write", "runtime"] });
		const res = await h.tools.get("delete_supervision")!.handler({ ...args, confirm: "delete_supervision" });
		expect(res.content[0].text).toContain('requires MCP scope "destructive"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});
});

// ── Pausing an edge: the reversible twin of the delete above (#667) ──────────
//
// `agent_connections.enabled` (#644) and `agent_supervision.enabled` (#664) each got a writer and
// a `PATCH …/{id} {enabled}` route and neither got a tool, so over MCP the only way to stop an
// edge was `delete_supervision` — the destructive act the pause exists to avoid, since it takes
// the subordinate's standing direction, or the connection's routing filter and target pipeline,
// with it. These pin the three things that make the pause a pause: it is a PATCH, it carries a
// real boolean, and it is `write` rather than `destructive` so a default connection can reach it.

describe("set_supervision_enabled / set_connection_enabled — the pause (#667)", () => {
	const sup = { supervisor_instance_id: "sup-1", supervision_id: "link-9" };
	const conn = { instance_id: "inst-1", connection_id: "c-9" };

	it("PATCHes the edge and audits, without deleting anything", async () => {
		const h = setup();
		await h.tools.get("set_supervision_enabled")!.handler({ ...sup, enabled: false });
		await h.tools.get("set_connection_enabled")!.handler({ ...conn, enabled: false });
		const patches = h.fetchStub.calls.filter((c) => c.method === "PATCH");
		expect(patches.map((c) => c.url)).toEqual([
			"https://api.test/v1/instances/sup-1/supervision/link-9",
			"https://api.test/v1/instances/inst-1/connections/c-9",
		]);
		expect(h.fetchStub.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
		for (const tool of ["set_supervision_enabled", "set_connection_enabled"]) {
			expect(h.auditEvents().some((e) => e.tool === tool && e.action === "completed")).toBe(true);
		}
	});

	// The route rejects `"false"` and `0` rather than coercing them — coercion on the one field
	// whose job is to STOP work would silently do the opposite of what was asked — so a body
	// carrying a string would be a 400, not a pause.
	it("puts a JSON boolean on the wire, in both directions", async () => {
		const h = setup();
		await h.tools.get("set_supervision_enabled")!.handler({ ...sup, enabled: false });
		await h.tools.get("set_connection_enabled")!.handler({ ...conn, enabled: true });
		const bodies = h.fetchStub.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
		expect(bodies).toEqual(['{"enabled":false}', '{"enabled":true}']);
	});

	// The schema is what the SDK enforces before a handler ever runs, so this is the boundary
	// that keeps a model's `"false"` from arriving as a pause it did not ask for.
	it("declares `enabled` as a strict boolean the SDK will not coerce", () => {
		const { tools } = setup();
		for (const name of ["set_supervision_enabled", "set_connection_enabled"]) {
			const enabled = tools.get(name)!.schema.enabled as z.ZodTypeAny;
			expect(enabled.safeParse(false).success).toBe(true);
			expect(enabled.safeParse(true).success).toBe(true);
			for (const bad of ["false", "true", 0, 1, null]) {
				expect(enabled.safeParse(bad).success).toBe(false);
			}
		}
	});

	// `write`, not `destructive`: this IS the reversible form of the delete, and a default
	// connection never holds `destructive`. Classing a pause there would have left the gap open.
	it("is reachable on a default connection and refused read-only", async () => {
		const dflt = setup({ scopes: ["read", "write"] });
		await dflt.tools.get("set_connection_enabled")!.handler({ ...conn, enabled: false });
		expect(dflt.fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);

		const ro = setup({ readOnly: true });
		const res = await ro.tools.get("set_supervision_enabled")!.handler({ ...sup, enabled: false });
		expect(res.content[0].text).toMatch(/read-only/i);
		expect(ro.fetchStub.calls).toHaveLength(0);
	});
});

// ── coding_loop_start: the gate runs before the server does any work ─────────

describe("coding_loop_start dry run", () => {
	it("commits no model spend and does not even resolve the instance", async () => {
		// The instance lookup is a network call, so it has to sit AFTER the dry-run branch
		// (and after the scope check) or a preview would still make the server fetch.
		const h = setup({ groups: ["coding"] });
		const res = await h.tools.get("coding_loop_start")!.handler({
			instance_id: "coder",
			objective: "do the thing",
			max_iterations: 50,
			dry_run: true,
		});
		const body = JSON.parse(res.content[0].text) as { dryRun: boolean; wouldDo: { effect: string; endpoint: string } };
		expect(body.dryRun).toBe(true);
		// The number a caller is really committing to when it leaves max_iterations at the cap.
		expect(body.wouldDo.effect).toContain("50 steps");
		expect(body.wouldDo.endpoint).toContain("/loop");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("refuses without the runtime scope before making any call", async () => {
		const h = setup({ groups: ["coding"], scopes: ["read"] });
		const res = await h.tools.get("coding_loop_start")!.handler({ instance_id: "coder", objective: "x" });
		expect(res.content[0].text).toContain('requires MCP scope "runtime"');
		expect(h.fetchStub.calls).toHaveLength(0);
	});
});

// ── upload_resume: input validation before any network / audit ────────────────

describe("upload_resume validation", () => {
	it("rejects invalid base64 without calling the API", async () => {
		const h = setup({ groups: ["apply"] });
		const res = await h.tools.get("upload_resume")!.handler({
			instance_id: "i1",
			content_base64: "%%%not-base64%%%",
		});
		expect(res.content[0].text).toContain("not valid base64");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("rejects a non-http(s) url", async () => {
		const h = setup({ groups: ["apply"] });
		const res = await h.tools.get("upload_resume")!.handler({
			instance_id: "i1",
			url: "ftp://evil/resume.pdf",
		});
		expect(res.content[0].text).toContain("must be an http(s) URL");
		expect(h.fetchStub.calls).toHaveLength(0);
	});

	it("re-parses the on-file résumé when no source is given", async () => {
		const h = setup({ groups: ["apply"] });
		h.fetchStub.respond((u, m) => u.endsWith("/apply-resume/parse") && m === "POST", { body: { parsed: true } });
		const res = await h.tools.get("upload_resume")!.handler({ instance_id: "i1" });
		expect(h.fetchStub.calls[0].url).toBe("https://api.test/v1/instances/i1/apply-resume/parse");
		expect(JSON.parse(res.content[0].text)).toEqual({ parsed: true });
	});
});

// ── call_instance_tool: generic connector invoker gated as a write ────────────

describe("call_instance_tool proxy", () => {
	it("POSTs the input to the url-encoded tool route", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.includes("/tools/") && m === "POST", { body: { result: "ok" } });
		await h.tools.get("call_instance_tool")!.handler({
			instance_id: "i1",
			tool: "github list issues",
			input: { repo: "a/b" },
		});
		const call = h.fetchStub.calls[0];
		expect(call.url).toBe("https://api.test/v1/instances/i1/tools/github%20list%20issues");
		expect(call.method).toBe("POST");
		expect(JSON.parse(call.body!)).toEqual({ repo: "a/b" });
	});

	it("writes an audit row — key names and a size, never the argument values (#701)", async () => {
		// This tool recorded nothing on EITHER side: no MCP audit row, and no `agent_events`
		// row either, because the API traces `runRegistryTool` only for a delegated call. So an
		// MCP-driven `github_create_issue` existed in no log anywhere — and it is the one gap a
		// correlation id cannot close, because there is no persisted content to point AT.
		const h = setup();
		h.fetchStub.respond((u, m) => u.includes("/tools/") && m === "POST", { body: { number: 12 } });

		await h.tools.get("call_instance_tool")!.handler({
			instance_id: "i1",
			tool: "github_create_issue",
			input: { repo: "a/b", title: "x", body: "y".repeat(4000) },
		});

		const [event] = h.auditEvents();
		expect(event).toMatchObject({
			tool: "call_instance_tool",
			action: "completed",
			input: { instance_id: "i1", invoked: "github_create_issue", argKeys: ["repo", "title", "body"] },
			result: { ok: true },
		});
		expect((event.input as { argBytes: number }).argBytes).toBeGreaterThan(4000);
		// The issue body was counted, not copied.
		expect(JSON.stringify(event)).not.toContain("yyyy");
	});

	it("records a failed invocation as not-ok rather than as a success", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.includes("/tools/") && m === "POST", { status: 500, body: { error: "boom" } });

		await h.tools.get("call_instance_tool")!.handler({ instance_id: "i1", tool: "github_create_issue" });

		const [event] = h.auditEvents();
		expect(event.result).toEqual({ ok: false });
	});

	it("is blocked in read-only mode (it is a write-scoped invoker)", async () => {
		const h = setup({ readOnly: true });
		const res = await h.tools.get("call_instance_tool")!.handler({
			instance_id: "i1",
			tool: "github_list_issues",
		});
		expect(res.content[0].text).toContain("read-only mode");
		expect(h.fetchStub.calls).toHaveLength(0);
	});
});

// ── Drive / WorkDrive connector grants (#15) ─────────────────────────────────
//
// A `sync_connector` trigger needs a `grantId`, and that id was only obtainable from the
// console or a hand-rolled REST call — so an MCP-first operator could create the trigger but
// never find the value it requires.
describe("connector grant tools", () => {
	it("registers all four, surface-independently", () => {
		const { tools } = setup({ groups: [] });
		for (const n of ["connector_status", "list_instance_connector_grants", "grant_instance_connector_folder", "delete_instance_connector_grant"]) {
			expect(tools.has(n)).toBe(true);
		}
	});

	it("routes each provider at its own API base", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/v1/drive/status"), { body: { connected: true, configured: true } });
		h.fetchStub.respond((u) => u.includes("/v1/workdrive/status"), { body: { connected: false, configured: true } });

		await h.tools.get("connector_status")!.handler({ provider: "google_drive" });
		expect(h.fetchStub.calls.at(-1)!.url).toContain("/v1/drive/status");
		await h.tools.get("connector_status")!.handler({ provider: "zoho_workdrive" });
		expect(h.fetchStub.calls.at(-1)!.url).toContain("/v1/workdrive/status");
	});

	it("surfaces the grant id, which is the whole reason these tools exist", async () => {
		const h = setup();
		h.fetchStub.respond((u) => u.includes("/instances/i1/grants"), {
			body: { grants: [{ id: "grant_abc", resourceName: "Invoices", resourceType: "folder" }] },
		});
		const res = await h.tools.get("list_instance_connector_grants")!.handler({ instance_id: "i1", provider: "google_drive" });
		expect(res.content[0].text).toContain("grant_abc");
	});

	it("refuses a grant with neither url nor resource_id, without calling the API", async () => {
		const h = setup();
		const before = h.fetchStub.calls.length;
		const res = await h.tools.get("grant_instance_connector_folder")!.handler({ instance_id: "i1", provider: "google_drive" });
		expect(res.content[0].text).toMatch(/url.*resource_id/i);
		expect(h.fetchStub.calls.length).toBe(before);
	});

	// Granting widens what an agent can read, so a read-only MCP session must not do it.
	it("blocks granting in read-only mode", async () => {
		const h = setup({ readOnly: true });
		const res = await h.tools.get("grant_instance_connector_folder")!.handler({ instance_id: "i1", provider: "google_drive", url: "https://drive.google.com/x" });
		expect(res.content[0].text.toLowerCase()).toContain("read-only");
	});

	it("revoking requires the exact confirm string", async () => {
		const h = setup();
		h.fetchStub.respond((u, m) => u.includes("/grants/grant_abc") && m === "DELETE", { body: { success: true } });

		const unconfirmed = await h.tools.get("delete_instance_connector_grant")!.handler({ instance_id: "i1", provider: "google_drive", grant_id: "grant_abc" });
		expect(unconfirmed.content[0].text.toLowerCase()).toContain("confirm");

		const wrong = await h.tools.get("delete_instance_connector_grant")!.handler({ instance_id: "i1", provider: "google_drive", grant_id: "grant_abc", confirm: "yes" });
		expect(wrong.content[0].text.toLowerCase()).toContain("confirm");

		const ok = await h.tools.get("delete_instance_connector_grant")!.handler({ instance_id: "i1", provider: "google_drive", grant_id: "grant_abc", confirm: "delete_instance_connector_grant" });
		expect(ok.content[0].text).toContain("revoked");
	});

	it("dry-run describes the call without making it", async () => {
		const h = setup();
		const before = h.fetchStub.calls.length;
		const res = await h.tools.get("grant_instance_connector_folder")!.handler({ instance_id: "i1", provider: "google_drive", url: "https://drive.google.com/x", dry_run: true });
		expect(res.content[0].text.toLowerCase()).toContain("dry");
		expect(h.fetchStub.calls.length).toBe(before);
	});
});

describe("remove_repo — a failed removal must not be reported as one (#325)", () => {
	// `authedCall` RETURNS `{error: "API <status>"}` on a non-2xx instead of throwing, so
	// discarding its result made this tool answer "Removed all repositories." for a call
	// that removed nothing, and write `action:"completed"` to the audit log — the record an
	// operator consults to answer whether the destructive removal actually happened. The
	// vectors survive and keep being cited from an index the caller was told is gone.
	it("surfaces the API failure and writes no completed audit event", async () => {
		const h = setup({ groups: ["repo"] });
		h.fetchStub.respond((u, m) => u.includes("/ingest-repo/clear") && m === "POST", {
			status: 500,
			body: { error: "vectorize unavailable" },
		});

		const res = await h.tools.get("remove_repo")!.handler({ instance_id: "i1", repo_url: "owner/repo" });

		expect(res.content[0].text).toMatch(/^Error removing owner\/repo/);
		expect(h.auditEvents().some((e) => e.tool === "remove_repo" && e.action === "completed")).toBe(false);
	});

	it("still reports and audits a removal that really happened", async () => {
		const h = setup({ groups: ["repo"] });
		h.fetchStub.respond((u, m) => u.includes("/ingest-repo/clear") && m === "POST", { body: { success: true } });

		const res = await h.tools.get("remove_repo")!.handler({ instance_id: "i1", repo_url: "owner/repo" });

		expect(res.content[0].text).toBe("Removed owner/repo.");
		expect(h.auditEvents().some((e) => e.tool === "remove_repo" && e.action === "completed")).toBe(true);
	});
});

describe("set_budget_limits — a patch must not clear what it does not name (#501)", () => {
	// The tool called itself a patch and sent `?? null` for every argument the caller left out,
	// into a route that was a full replace. "Raise my token ceiling" therefore also wiped the
	// per-tree limits and the Loop iteration cap the owner had set in the console — and deleted
	// the row entirely when both of its two fields were null.
	it("sends ONLY the fields the caller supplied", async () => {
		const h = setup();
		await h.tools.get("set_budget_limits")!.handler({ token_ceiling: 300_000_000 });

		const call = h.fetchStub.calls.find((c) => c.url.includes("/v1/budget/limits") && c.method === "PUT");
		expect(call).toBeDefined();
		expect(JSON.parse(call?.body ?? "{}")).toEqual({ tokenCeiling: 300_000_000 });
	});

	it("forwards an explicit null as a clear, and keeps the other five absent", async () => {
		const h = setup();
		await h.tools.get("set_budget_limits")!.handler({ token_ceiling: null });

		const call = h.fetchStub.calls.find((c) => c.url.includes("/v1/budget/limits") && c.method === "PUT");
		expect(JSON.parse(call?.body ?? "{}")).toEqual({ tokenCeiling: null });
	});

	it("can set the four per-tree/loop fields #477 added", async () => {
		const h = setup();
		await h.tools.get("set_budget_limits")!.handler({
			per_tree_cost_micros: 9_000_000,
			per_tree_delegations: 77,
			per_tree_max_depth: 6,
			loop_max_iterations: 200,
		});

		const call = h.fetchStub.calls.find((c) => c.url.includes("/v1/budget/limits") && c.method === "PUT");
		expect(JSON.parse(call?.body ?? "{}")).toEqual({
			perTreeCostMicros: 9_000_000,
			perTreeDelegations: 77,
			perTreeMaxDepth: 6,
			loopMaxIterations: 200,
		});
	});

	it("dry_run previews the real body and names what it will leave alone", async () => {
		const h = setup();
		const res = await h.tools.get("set_budget_limits")!.handler({ token_ceiling: 1_000, dry_run: true });

		expect(h.fetchStub.calls.length).toBe(0);
		const preview = JSON.parse(res.content[0].text) as {
			dryRun: boolean;
			wouldDo: { body: Record<string, unknown>; unchanged: string[] };
		};
		expect(preview.dryRun).toBe(true);
		expect(preview.wouldDo.body).toEqual({ tokenCeiling: 1_000 });
		expect(preview.wouldDo.unchanged).toEqual([
			"chargedMicrosCeiling",
			"perTreeCostMicros",
			"perTreeDelegations",
			"perTreeMaxDepth",
			"loopMaxIterations",
			"spendAlertMicros",
		]);
	});
});

// ── recent_instances (#787): the caller's own recency view ───────────────────

describe("recent_instances", () => {
	const touch = (h: Harness, subject: string, instance: string, tool: string, at: string) =>
		h.auditStore.set(`recent:${subject}:${instance}`, JSON.stringify({ instance, tool, at }));

	it("joins the session's touches against the roster and each instance's latest run, newest first, capped at 5", async () => {
		const h = setup();
		// Six touches, out of key order, so the cap and the sort are both exercised. `i-gone` is a
		// touch on an instance the roster no longer has (cancelled since), and `coder` is a SLUG a
		// coding tool accepted — it resolves to the first instance of that agent, which is `i1`,
		// already listed by id, so it must not appear twice.
		touch(h, "user-1", "i1", "coding_loop_status", "2026-09-09T10:00:00.000Z");
		touch(h, "user-1", "i2", "chat_with_instance", "2026-09-09T09:00:00.000Z");
		touch(h, "user-1", "i3", "coding_timeline", "2026-09-09T08:00:00.000Z");
		touch(h, "user-1", "i4", "call_instance_tool", "2026-09-09T07:00:00.000Z");
		touch(h, "user-1", "i5", "coding_loop_start", "2026-09-09T06:00:00.000Z");
		touch(h, "user-1", "i6", "coding_loop_status", "2026-09-09T05:00:00.000Z");
		touch(h, "user-1", "i-gone", "coding_loop_status", "2026-09-09T11:00:00.000Z");
		touch(h, "user-1", "coder", "coding_loop_status", "2026-09-09T09:30:00.000Z");
		touch(h, "user-2", "theirs", "coding_loop_status", "2026-09-09T12:00:00.000Z");
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/instances"), {
			body: {
				instances: [
					{ id: "i1", agent_id: "a1", slug: "coder", name: "platform coder", status: "active" },
					{ id: "i2", agent_id: "a2", slug: "assistant", status: "active" },
					{ id: "i3", agent_id: "a1", slug: "coder", status: "active" },
					{ id: "i4", agent_id: "a3", slug: "browser", status: "active" },
					{ id: "i5", agent_id: "a1", slug: "coder", status: "active" },
					{ id: "i6", agent_id: "a1", slug: "coder", status: "active" },
				],
			},
		});
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i1/loop"), {
			body: {
				runs: [
					{
						runId: "run-new",
						instanceId: "i1",
						objective: "Work GitHub issue #787 ".padEnd(400, "x"),
						status: "running",
						stopReason: null,
						iteration: 3,
						maxIterations: 15,
						startedAt: 1_757_400_000_000,
						finishedAt: null,
						lastProgressAt: 1_757_400_100_000,
						lastAliveAt: 1_757_400_200_000,
						waitingUntil: 1_757_486_400_000,
						waitingReason: "human",
						health: "waiting",
						waitNote: "Waiting on a human — GIVES UP then, at 2026-09-10T06:40:00.000Z.",
						sessionId: "csess_1",
					},
					{ runId: "run-old", status: "closed", stopReason: "completed", health: "ended", startedAt: 1, finishedAt: 2 },
				],
			},
		});
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i2/loop"), { body: { runs: [] } });
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i3/loop"), {
			body: { runs: [{ runId: "run-3", objective: "fix", status: "closed", stopReason: "provider_credit", health: "ended", waitingReason: null, waitingUntil: null, waitNote: null, startedAt: 5, finishedAt: 6 }] },
		});
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i4/loop"), { status: 403, body: { error: "forbidden" } });
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i5/loop"), { body: { runs: [] } });

		const res = await h.tools.get("recent_instances")!.handler({});
		const body = JSON.parse(res.content[0].text) as { instances: Array<Record<string, unknown>>; limit: number; total: number; truncated: boolean; working: number };

		expect(body.instances.map((i) => i.instanceId)).toEqual(["i1", "i2", "i3", "i4", "i5"]);
		// Six qualified, five returned: the cut is reported, not implied (#192). The activity route
		// answered nothing recognisable here (the stub's default body), which reads as "nothing working".
		expect(body).toMatchObject({ limit: 5, total: 6, truncated: true, working: 0 });
		expect(body.instances[0]).toMatchObject({
			instanceId: "i1",
			name: "platform coder",
			slug: "coder",
			status: "active",
			reason: "recent-touch",
			lastInteractionAt: "2026-09-09T10:00:00.000Z",
			lastTool: "coding_loop_status",
		});
		// The run is the NEWEST one, passed through: `health` and `waitNote` are the API's verdicts,
		// never re-derived here (#580), and the human-handoff deadline travels with its reason.
		expect(body.instances[0].run).toMatchObject({
			runId: "run-new",
			health: "waiting",
			status: "running",
			stopReason: null,
			waitingReason: "human",
			waitingUntil: 1_757_486_400_000,
			waitNote: "Waiting on a human — GIVES UP then, at 2026-09-10T06:40:00.000Z.",
		});
		// The objective is a preview, not the issue body.
		expect((body.instances[0].run as { objective: string }).objective.length).toBeLessThanOrEqual(161);
		expect((body.instances[0].run as { objective: string }).objective.endsWith("…")).toBe(true);
		// Never ran: `run: null` with no error beside it.
		expect(body.instances[1]).toMatchObject({ instanceId: "i2", name: null, run: null });
		expect(body.instances[1]).not.toHaveProperty("runError");
		// A failed run: the unambiguous stop reason (#773) is right there.
		expect(body.instances[2].run).toMatchObject({ health: "ended", stopReason: "provider_credit" });
		// The API refused the run lookup: said so, rather than reading as "never ran".
		expect(body.instances[3]).toMatchObject({ instanceId: "i4", status: "active", run: null, runError: "forbidden" });
		// Only the instances that made the cut were looked up.
		const loopCalls = h.fetchStub.calls.filter((c) => c.url.includes("/loop"));
		expect(loopCalls.map((c) => c.method)).toEqual(["GET", "GET", "GET", "GET", "GET"]);
		expect(loopCalls.some((c) => c.url.includes("/i6/"))).toBe(false);
		// A read: nothing was audited.
		expect(h.auditEvents().filter((e) => e.tool === "recent_instances")).toEqual([]);
	});

	it("answers an empty list with a hint and metadata, and makes no roster or run call", async () => {
		const h = setup();
		// Nothing working either: the activity route answers no instances.
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/activity"), { body: { asOf: 1, instances: [] } });
		const res = await h.tools.get("recent_instances")!.handler({});
		const body = JSON.parse(res.content[0].text) as { instances: unknown[]; hint: string; limit: number; total: number; truncated: boolean; working: number };
		expect(body.instances).toEqual([]);
		expect(body.hint).toContain("my_instances");
		expect(body).toMatchObject({ limit: 5, total: 0, truncated: false, working: 0 });
		// The activity read is the ONLY call: no roster, no /loop.
		expect(h.fetchStub.calls.map((c) => c.url.replace(/^.*\/v1/, "/v1"))).toEqual(["/v1/instances/my/activity"]);
	});

	// ── #192: a working instance is never dropped by the cap, and a cut is never silent ──

	/** Six touched instances plus one, `i9`, that this caller never touched but which has a run open. */
	const rosterWithNine = (h: Harness) =>
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/instances"), {
			body: {
				instances: [
					{ id: "i1", agent_id: "a1", slug: "coder", name: "platform coder", status: "active" },
					{ id: "i2", agent_id: "a2", slug: "assistant", status: "active" },
					{ id: "i3", agent_id: "a1", slug: "coder", status: "active" },
					{ id: "i4", agent_id: "a3", slug: "browser", status: "active" },
					{ id: "i5", agent_id: "a1", slug: "coder", status: "active" },
					{ id: "i6", agent_id: "a1", slug: "coder", status: "active" },
					{ id: "i9", agent_id: "a9", slug: "pas-coder", name: "PAS ProAppStore platform Coder", status: "active" },
				],
			},
		});
	const sixTouches = (h: Harness) => {
		touch(h, "user-1", "i1", "coding_loop_status", "2026-09-09T10:00:00.000Z");
		touch(h, "user-1", "i2", "chat_with_instance", "2026-09-09T09:00:00.000Z");
		touch(h, "user-1", "i3", "coding_timeline", "2026-09-09T08:00:00.000Z");
		touch(h, "user-1", "i4", "call_instance_tool", "2026-09-09T07:00:00.000Z");
		touch(h, "user-1", "i5", "coding_loop_start", "2026-09-09T06:00:00.000Z");
		touch(h, "user-1", "i6", "coding_loop_status", "2026-09-09T05:00:00.000Z");
	};

	it("leaves a disabled (paused) instance out of the recents unless include_paused is set (#1383)", async () => {
		const h = setup();
		touch(h, "user-1", "i1", "coding_loop_status", "2026-09-09T10:00:00.000Z");
		touch(h, "user-1", "i2", "coding_loop_status", "2026-09-09T09:00:00.000Z");
		h.fetchStub.respond((u) => u.includes("/v1/instances/my/instances"), { body: { instances: [{ id: "i1", agent_id: "a1", slug: "coder", status: "active" }, { id: "i2", agent_id: "a1", slug: "coder", status: "paused" }] } });
		h.fetchStub.respond((u) => u.includes("/v1/instances/my/activity"), { body: { instances: [] } });
		h.fetchStub.respond((u) => u.endsWith("/loop"), { body: { runs: [] } });
		const ids = async (args: Record<string, unknown>) => (JSON.parse((await h.tools.get("recent_instances")!.handler(args)).content[0].text) as { instances: Array<{ instanceId: string }> }).instances.map((i) => i.instanceId);
		expect(await ids({})).toEqual(["i1"]);
		expect(await ids({ include_paused: true })).toEqual(["i1", "i2"]);
		// …and the activity read is asked for the paused ones only when they were.
		const activityUrls = h.fetchStub.calls.filter((c) => c.url.includes("/v1/instances/my/activity")).map((c) => c.url);
		expect(activityUrls.some((u) => u.includes("include_paused=1"))).toBe(true);
		expect(activityUrls.some((u) => !u.includes("include_paused"))).toBe(true);
	});

	it("puts an instance with an open run FIRST even though this caller never touched it over MCP (#192)", async () => {
		const h = setup();
		sixTouches(h);
		rosterWithNine(h);
		// The supervisor delegated a run to i9; nothing on this MCP session ever named it.
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/activity"), {
			body: {
				asOf: 1,
				instances: [
					{ instanceId: "i3", health: "idle", queueDepth: 0, lastOutcome: { runId: "r3", status: "closed", stopReason: "completed", finishedAt: 6, startedAt: 5, lastAliveAt: 6 } },
					{ instanceId: "i9", health: "working", queueDepth: 0, lastOutcome: { runId: "run-9", status: "running", stopReason: null, finishedAt: null, startedAt: 1_757_400_000_000, lastAliveAt: 1_757_400_500_000 } },
				],
			},
		});
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/i9/loop"), {
			body: { runs: [{ runId: "run-9", objective: "Work GitHub issue #179", status: "running", stopReason: null, health: "working", waitingReason: null, waitingUntil: null, waitNote: null, startedAt: 1_757_400_000_000, finishedAt: null }] },
		});

		const res = await h.tools.get("recent_instances")!.handler({});
		const body = JSON.parse(res.content[0].text) as { instances: Array<Record<string, unknown>>; limit: number; total: number; truncated: boolean; working: number; hint?: string };

		// i9 leads despite having no touch; the cap of 5 then admits i1..i4 and drops i5, i6.
		expect(body.instances.map((i) => i.instanceId)).toEqual(["i9", "i1", "i2", "i3", "i4"]);
		expect(body.instances[0]).toMatchObject({
			instanceId: "i9",
			name: "PAS ProAppStore platform Coder",
			reason: "active-run",
			lastInteractionAt: null,
			lastTool: null,
		});
		expect(body.instances[0].run).toMatchObject({ runId: "run-9", health: "working", status: "running" });
		expect(body.instances[1]).toMatchObject({ instanceId: "i1", reason: "recent-touch", lastTool: "coding_loop_status" });
		// The cut is explicit: 7 qualified, 5 returned, 1 of them working.
		expect(body).toMatchObject({ limit: 5, total: 7, truncated: true, working: 1 });
		expect(body.hint).toContain("2 more instance(s) qualified");
		expect(body).not.toHaveProperty("requestedLimit");
		// /loop was fetched only for the five listed.
		const loopIds = h.fetchStub.calls.filter((c) => c.url.includes("/loop")).map((c) => c.url.match(/instances\/([^/]+)\/loop/)![1]);
		expect(loopIds).toEqual(["i9", "i1", "i2", "i3", "i4"]);
	});

	it("honours limit, reports total/truncated, and keeps a touched working instance's touch fields (#192)", async () => {
		const h = setup();
		sixTouches(h);
		rosterWithNine(h);
		// i4 is working AND was touched: it leads, and still carries its lastInteractionAt / lastTool.
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/activity"), {
			body: { asOf: 1, instances: [{ instanceId: "i4", health: "working", queueDepth: 1, lastOutcome: { runId: "run-4", status: "running", stopReason: null, finishedAt: null, startedAt: 10, lastAliveAt: 20 } }] },
		});

		const res = await h.tools.get("recent_instances")!.handler({ limit: 2 });
		const body = JSON.parse(res.content[0].text) as { instances: Array<Record<string, unknown>>; limit: number; total: number; truncated: boolean; working: number };
		expect(body.instances.map((i) => i.instanceId)).toEqual(["i4", "i1"]);
		expect(body.instances[0]).toMatchObject({ reason: "active-run", lastInteractionAt: "2026-09-09T07:00:00.000Z", lastTool: "call_instance_tool" });
		expect(body).toMatchObject({ limit: 2, total: 6, truncated: true, working: 1 });
		expect(h.fetchStub.calls.filter((c) => c.url.includes("/loop"))).toHaveLength(2);

		// A limit large enough returns everything and says so.
		const all = JSON.parse((await h.tools.get("recent_instances")!.handler({ limit: 10 })).content[0].text) as { instances: unknown[]; truncated: boolean; total: number };
		expect(all.instances).toHaveLength(6);
		expect(all).toMatchObject({ total: 6, truncated: false });
	});

	it("clamps limit above the maximum and reports the clamp; tolerates an activity read failure (#192)", async () => {
		const h = setup();
		sixTouches(h);
		rosterWithNine(h);
		// The activity route is down: the tool still answers from the caller's own touches.
		h.fetchStub.respond((u) => u.endsWith("/v1/instances/my/activity"), { status: 500, body: { error: "boom" } });

		const res = await h.tools.get("recent_instances")!.handler({ limit: 50 });
		const body = JSON.parse(res.content[0].text) as { instances: Array<Record<string, unknown>>; limit: number; requestedLimit?: number; total: number; truncated: boolean; working: number };
		expect(body).toMatchObject({ limit: 20, requestedLimit: 50, total: 6, truncated: false, working: 0 });
		expect(body.instances.map((i) => i.instanceId)).toEqual(["i1", "i2", "i3", "i4", "i5", "i6"]);
		expect(body.instances.every((i) => i.reason === "recent-touch")).toBe(true);
	});

	it("is a read: refused without the read scope, allowed in read-only mode", async () => {
		const denied = setup({ scopes: ["write", "runtime", "destructive"] });
		const refusal = await denied.tools.get("recent_instances")!.handler({});
		expect(refusal.content[0].text).toContain('requires MCP scope "read"');

		const ro = setup({ readOnly: true });
		const ok = await ro.tools.get("recent_instances")!.handler({});
		expect(JSON.parse(ok.content[0].text)).toMatchObject({ instances: [] });
	});

	it("requires a session and surfaces a roster error", async () => {
		const anon = setup({ token: null });
		expect((await anon.tools.get("recent_instances")!.handler({})).content[0].text).toContain("authentication required");

		const h = setup();
		touch(h, "user-1", "i1", "coding_loop_status", "2026-09-09T10:00:00.000Z");
		h.fetchStub.respond((u) => u.endsWith("/my/instances"), { status: 500, body: { error: "boom" } });
		expect((await h.tools.get("recent_instances")!.handler({})).content[0].text).toBe("Error: boom");
	});
});
