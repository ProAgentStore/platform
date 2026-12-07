/**
 * #1752 — an outside app's scoped grant, driven through the real gate and routes on the real migrated schema.
 *
 * What is proven: a valid grant token can create `web.extract` tasks on its own instance and read the ones it created, and can do NOTHING else; the app
 * binding header must name the token's app; a revoked or capped grant is refused at once. The task itself is #1751's and is stubbed here.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runner = vi.hoisted(() => ({ fail: false, outdated: false, real: false, created: 0 }));
// #1751's task, stubbed: this is about what a token may reach, not about what a lookup does.
vi.mock("../lib/web-extract/start.js", () => ({
	startWebExtract: vi.fn(async (env: unknown, instanceId: string, userId: string, input: unknown) => {
		// #1758: the pause refusal is #1751's own, so that one test runs the real start (it refuses before it touches a runner).
		if (runner.real) return (await vi.importActual<typeof import("../lib/web-extract/start.js")>("../lib/web-extract/start.js")).startWebExtract(env as Env, instanceId, userId, input);
		const { HttpError: Refused } = await import("../lib/auth.js");
		if (runner.fail) throw new Refused(503, "runner_offline");
		if (runner.outdated) throw new Refused(409, "runner_outdated");
		runner.created += 1;
		return { id: `t${runner.created}`, type: "web.extract", status: "running", input: { instruction: "echo" }, title: "Web lookup", logs: ["internal"], echoed: input };
	}),
}));
vi.mock("../lib/web-extract/store.js", () => ({
	getWebExtractRun: vi.fn(async (_env: unknown, _i: string, _u: string, taskId: string) => ({ id: taskId, type: "web.extract", status: "completed", result: { ok: true }, sources: ["https://example.test/a"], visited: ["https://example.test/a"], steps: 3, createdAt: "2026-12-07 00:00:00" })),
}));

// The subscribe path (DOs, billing, notifications) is not under test; what is, is that provisioning goes through it exactly once. Stand-in: the same rows, the same idempotency key.
vi.mock("./instances.js", () => ({
	subscribeToAgent: vi.fn(async (env: Env, session: { uid: string }, agentId: string, opts: { idempotencyKey?: string } = {}) => {
		const key = opts.idempotencyKey ?? null;
		if (key) {
			const hit = (await env.DB.prepare("SELECT id, agent_id, status FROM agent_instances WHERE user_id = ?1 AND idempotency_key = ?2").bind(session.uid, key).first()) as { id: string; agent_id: string; status: string } | null;
			if (hit) return { instanceId: hit.id, agentId: hit.agent_id, status: hit.status, idempotent: true as const };
		}
		const id = crypto.randomUUID();
		await env.DB.prepare("INSERT INTO agent_instances (id, agent_id, user_id, status, config, idempotency_key) VALUES (?1, ?2, ?3, 'active', '{}', ?4)").bind(id, agentId, session.uid, key).run();
		return { instanceId: id, agentId, status: "active" };
	}),
}));

import { HttpError } from "../lib/auth.js";
import { realSchemaD1, type RealSchemaD1, seedTenant } from "../lib/d1-sqlite.js";
import { createAppGrant, type AppGrantRow } from "../lib/app-grants.js";
import { signAppGrantToken, signSession, verifySession } from "../lib/session.js";
import type { Env } from "../types.js";
import { appGrantGate } from "./app-grant-gate.js";
import { appGrantRoutes, instanceAppGrantRoutes } from "./app-grants.js";

const KEY = "app-grant-test-key";
let d1: RealSchemaD1;
let kv: Map<string, string>;
beforeEach(() => {
	runner.fail = false;
	runner.outdated = false;
	runner.real = false;
	runner.created = 0;
});
afterEach(() => d1?.close());

function setup() {
	d1 = realSchemaD1();
	kv = new Map();
	seedTenant(d1, { userId: "u1", instanceIds: ["web", "mail"] });
	seedTenant(d1, { userId: "u2", instanceIds: ["theirs"] });
	// "web" and "mail" are instances of the Web Lookup agent (seeded by migration 0359); "coder" is another agent's, which a grant must never land on.
	d1.exec("UPDATE agent_instances SET agent_id = 'agent_web_lookup' WHERE id IN ('web', 'mail')");
	seedTenant(d1, { userId: "u1", instanceIds: ["coder"] });
	// "mail" holds a connector: a write consent on it makes it ineligible.
	d1.exec("INSERT INTO instance_connector_consent (instance_id, user_id, connector, scope) VALUES ('mail', 'u1', 'github', 'write')");
	const OAUTH_KV = { get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => void kv.delete(k) } as unknown as KVNamespace;
	const env = { SESSION_SIGNING_KEY: KEY, DB: d1.DB, OAUTH_KV } as unknown as Env;
	const app = new Hono<{ Bindings: Env }>();
	app.use("/v1/*", appGrantGate());
	app.route("/v1/app-grants", appGrantRoutes);
	app.route("/v1/instances", instanceAppGrantRoutes);
	// Anything the gate lets through lands here; a grant token must never get this far.
	app.all("/v1/*", (c) => c.json({ reached: true }));
	app.onError((err, c) => (err instanceof HttpError ? c.json({ error: err.message }, err.status as 400) : c.json({ error: String(err) }, 500)));
	const req = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
		const res = await app.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }, env);
		return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as Record<string, unknown> };
	};
	const owner = async (method: string, path: string, body?: unknown, uid = "u1") => req(method, path, { Authorization: `Bearer ${await signSession(uid, KEY, { roles: [] })}` }, body);
	return { env, req, owner };
}

async function granted(env: Env, over: { instanceId?: string; appId?: string } = {}) {
	const grant = (await createAppGrant(env, { userId: "u1", instanceId: over.instanceId ?? "web", appId: over.appId ?? "chordbook", appName: "Chordbook" })) as AppGrantRow;
	const token = await signAppGrantToken({ gid: grant.id, uid: "u1", instanceId: grant.instance_id, app: grant.app }, KEY, 3600);
	const headers = { Authorization: `Bearer ${token}`, "X-FAS-App": over.appId ?? "chordbook" };
	return { grant, token, headers };
}

const extract = { type: "web.extract", input: { instruction: "find the lyrics", formatRules: "chordpro", schema: { type: "object" } } };

describe("what a grant token may do", () => {
	it("creates web.extract tasks on its instance and reads back the ones it created, with only the outcome fields", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		const created = await req("POST", "/v1/instances/web/tasks", headers, extract);
		expect(created.status).toBe(202);
		expect(created.body).toEqual({ id: "t1", type: "web.extract", status: "running" }); // no input echo, no logs, no runner title
		const read = await req("GET", "/v1/instances/web/tasks/t1", headers);
		expect(read.status).toBe(200);
		expect(read.body).toEqual({ id: "t1", type: "web.extract", status: "completed", result: { ok: true }, sources: ["https://example.test/a"], visited: ["https://example.test/a"], steps: 3, createdAt: "2026-12-07 00:00:00" });
	});

	it("`self` names its own instance, so an app never needs the id", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		expect((await req("POST", "/v1/instances/self/tasks", headers, extract)).status).toBe(202);
		expect((await req("GET", "/v1/instances/self/tasks/t1", headers)).status).toBe(200);
		expect((await req("GET", "/v1/instances/self/tasks", headers)).status).toBe(403);
	});

	it("says which instance, app and cap it is, and what it has used today", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		await req("POST", "/v1/instances/web/tasks", headers, extract);
		const self = await req("GET", "/v1/app-grants/self", headers);
		expect(self.status).toBe(200);
		expect(self.body).toEqual({ instanceId: "web", app: "fas:chordbook", appName: "Chordbook", dailyCap: 50, usedToday: 1 });
		expect((await req("GET", "/v1/app-grants/self", { Authorization: headers.Authorization })).status).toBe(403); // the app header still binds it
	});

	it("is not a session anywhere: the platform's session check refuses it", async () => {
		const { env } = setup();
		const { token } = await granted(env);
		expect(await verifySession(token, KEY)).toBeNull();
	});

	it("refuses every other task type, however it is spelled, and any field the app may not set", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		for (const type of ["coding.session", "browser.task", "web.extract ", "WEB.EXTRACT", "echo", ""]) {
			expect((await req("POST", "/v1/instances/web/tasks", headers, { type, input: {} })).status).toBe(403);
		}
		expect((await req("POST", "/v1/instances/web/tasks", headers, { input: {} })).status).toBe(403);
		const extra = await req("POST", "/v1/instances/web/tasks", headers, { ...extract, requiresApproval: false });
		expect(extra.status).toBe(400);
		expect((await req("POST", "/v1/instances/web/tasks", headers, "not json")).status).toBe(400);
		expect(runner.created).toBe(0);
	});

	it("refuses other instances (the owner's own too), chat, files, admin and every route that is not one of the two task routes", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		for (const [method, path] of [
			["POST", "/v1/instances/mail/tasks"],
			["POST", "/v1/instances/theirs/tasks"],
			["GET", "/v1/instances/mail/tasks/t1"],
			["POST", "/v1/instances/web/chat"],
			["GET", "/v1/instances/web/files"],
			["GET", "/v1/instances/web/collections"],
			["GET", "/v1/instances/web/tasks"],
			["POST", "/v1/instances/web/tasks/direct"],
			["POST", "/v1/instances/web/tasks/t1/approve"],
			["DELETE", "/v1/instances/web/tasks/t1"],
			["GET", "/v1/instances/my/instances"],
			["GET", "/v1/instances/web/app-grants"],
			["DELETE", "/v1/instances/web/app-grants/x"],
			["POST", "/v1/app-grants"],
			["GET", "/v1/app-grants/eligible-instances"],
			["GET", "/v1/admin/me"],
			["GET", "/v1/auth/me"],
			["GET", "/v1/keys/status"],
			["POST", "/v1/instances/%E0%A4%A/tasks"],
			["GET", "/v1/instances/web/tasks/%E0%A4%A"],
		] as const) {
			const res = await req(method, path, headers, method === "POST" ? {} : undefined);
			expect(res.status, `${method} ${path}`).toBe(403);
			expect(res.body?.reached).toBeUndefined();
		}
		expect(runner.created).toBe(0);
	});

	it("reads only tasks this grant created", async () => {
		const { env, req } = setup();
		const a = await granted(env);
		const b = await granted(env, { appId: "other-app" });
		await req("POST", "/v1/instances/web/tasks", a.headers, extract);
		expect((await req("GET", "/v1/instances/web/tasks/t1", b.headers)).status).toBe(403);
		expect((await req("GET", "/v1/instances/web/tasks/not-mine", a.headers)).status).toBe(403);
	});
});

describe("the app binding (X-FAS-App)", () => {
	it("a missing, wrong or differently-formed header is 403, and nothing runs", async () => {
		const { env, req } = setup();
		const { token } = await granted(env);
		const auth = { Authorization: `Bearer ${token}` };
		for (const h of [{} as Record<string, string>, { "X-FAS-App": "other-app" }, { "X-FAS-App": "fas:chordbook" }, { "X-FAS-App": "Chordbook" }, { "X-FAS-App": "" }]) {
			const res = await req("POST", "/v1/instances/web/tasks", { ...auth, ...h }, extract);
			expect(res.status, JSON.stringify(h)).toBe(403);
			expect(res.body.error).toBe("app_mismatch");
		}
		expect(runner.created).toBe(0);
		expect((await req("POST", "/v1/instances/web/tasks", { ...auth, "X-FAS-App": "chordbook" }, extract)).status).toBe(202);
	});

	it("a token for one app is useless to another even with that app's own header", async () => {
		const { env, req } = setup();
		const { token } = await granted(env);
		expect((await req("POST", "/v1/instances/web/tasks", { Authorization: `Bearer ${token}`, "X-FAS-App": "other-app" }, extract)).status).toBe(403);
	});
});

describe("revoking", () => {
	it("the owner revokes in the console: the next call, the next refresh and a re-bound exchange all fail; the provider's grant record is deleted", async () => {
		const { env, req, owner } = setup();
		const { grant, headers } = await granted(env);
		// The MCP worker reports the first token: the provider's own grant is now bound to this one.
		kv.set("grant:u1:lib-1", "{}");
		expect((await req("POST", "/v1/app-grants/self/exchange", headers, { kind: "grant", oauth_user_id: "u1", oauth_grant_id: "lib-1" })).status).toBe(200);
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(202);

		const listed = await owner("GET", "/v1/instances/web/app-grants");
		expect((listed.body.grants as Array<{ id: string; appName: string }>).map((g) => [g.id, g.appName])).toEqual([[grant.id, "Chordbook"]]);
		expect((await owner("DELETE", `/v1/instances/web/app-grants/${grant.id}`)).status).toBe(200);

		expect(kv.has("grant:u1:lib-1")).toBe(false);
		for (const call of [() => req("POST", "/v1/instances/web/tasks", headers, extract), () => req("GET", "/v1/instances/web/tasks/t1", headers), () => req("POST", "/v1/app-grants/self/exchange", headers, { kind: "refresh" })]) {
			const res = await call();
			expect(res.status).toBe(403);
			expect(res.body.error).toBe("grant_revoked");
		}
		expect((await owner("GET", "/v1/instances/web/app-grants")).body.grants).toEqual([]);
		const events = d1.sqlite.prepare("SELECT event FROM agent_events WHERE source = 'app_grant' ORDER BY ts").all() as Array<{ event: string }>;
		expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(["app_grant.grant", "app_grant.use", "app_grant.revoke"]));
	});

	it("the app withdrawing the grant at the provider (its record gone) also refuses, and the console stops listing it", async () => {
		const { env, req, owner } = setup();
		const { headers } = await granted(env);
		kv.set("grant:u1:lib-2", "{}");
		await req("POST", "/v1/app-grants/self/exchange", headers, { kind: "grant", oauth_user_id: "u1", oauth_grant_id: "lib-2" });
		kv.delete("grant:u1:lib-2");
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(403);
		expect((await owner("GET", "/v1/instances/web/app-grants")).body.grants).toEqual([]);
	});

	it("another owner can neither list nor revoke it", async () => {
		const { env, owner } = setup();
		const { grant } = await granted(env);
		expect((await owner("GET", "/v1/instances/web/app-grants", undefined, "u2")).status).toBe(404);
		expect((await owner("DELETE", `/v1/instances/web/app-grants/${grant.id}`, undefined, "u2")).status).toBe(404);
		expect(d1.sqlite.prepare("SELECT revoked_at FROM instance_app_grants WHERE id = ?").get(grant.id)).toEqual({ revoked_at: null });
	});
});

describe("the daily cap", () => {
	it("the run after the cap is a 429 with a reason and Retry-After; a run the agent never accepted is not counted", async () => {
		const { env, req } = setup();
		const { grant, headers } = await granted(env);
		d1.exec(`UPDATE instance_app_grants SET daily_cap = 2 WHERE id = '${grant.id}'`);
		runner.fail = true;
		const offline = await req("POST", "/v1/instances/web/tasks", headers, extract); // runner offline: fail fast, and refunded
		expect([offline.status, offline.body.error]).toEqual([503, "runner_offline"]);
		runner.fail = false;
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(202);
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(202);
		const capped = await req("POST", "/v1/instances/web/tasks", headers, extract);
		expect(capped.status).toBe(429);
		expect(capped.body.error).toBe("daily_cap_reached");
		expect(Number(capped.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(runner.created).toBe(2);
		// reads are not runs
		expect((await req("GET", "/v1/instances/web/tasks/t1", headers)).status).toBe(200);
	});
});

describe("a paused instance (#1758)", () => {
	it("refuses a new run with instance_paused, passes it through and counts nothing", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		d1.exec("UPDATE agent_instances SET status = 'paused' WHERE id = 'web'");
		runner.real = true;
		const refused = await req("POST", "/v1/instances/web/tasks", headers, extract);
		expect([refused.status, refused.body.error]).toEqual([409, "instance_paused"]);
		expect((await req("GET", "/v1/app-grants/self", headers)).body.usedToday).toBe(0);
		runner.real = false;
		d1.exec("UPDATE agent_instances SET status = 'active' WHERE id = 'web'");
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(202);
		expect((await req("GET", "/v1/app-grants/self", headers)).body.usedToday).toBe(1);
	});
});

describe("a runner without the network guard (#1759)", () => {
	it("passes runner_outdated through as a 409 and counts nothing", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		runner.outdated = true;
		const refused = await req("POST", "/v1/instances/web/tasks", headers, extract);
		expect([refused.status, refused.body.error]).toEqual([409, "runner_outdated"]);
		expect((await req("GET", "/v1/app-grants/self", headers)).body.usedToday).toBe(0);
	});
});

describe("tokens", () => {
	it("an expired token is 401, a token signed with another key is not honoured", async () => {
		const { env, req } = setup();
		const { grant } = await granted(env);
		const expired = await signAppGrantToken({ gid: grant.id, uid: "u1", instanceId: "web", app: grant.app }, KEY, -10);
		expect((await req("POST", "/v1/instances/web/tasks", { Authorization: `Bearer ${expired}`, "X-FAS-App": "chordbook" }, extract)).status).toBe(401);
		const forged = await signAppGrantToken({ gid: grant.id, uid: "u1", instanceId: "web", app: grant.app }, "another-key", 3600);
		const res = await req("POST", "/v1/instances/web/tasks", { Authorization: `Bearer ${forged}`, "X-FAS-App": "chordbook" }, extract);
		expect(res.body.reached).toBe(true); // not recognised by the gate: it is just a bad bearer for whatever route follows (which refuses it)
		expect(runner.created).toBe(0);
	});

	it("a token whose claims do not match its grant row is refused", async () => {
		const { env, req } = setup();
		const { grant } = await granted(env);
		const wrongUser = await signAppGrantToken({ gid: grant.id, uid: "u2", instanceId: "web", app: grant.app }, KEY, 3600);
		expect((await req("POST", "/v1/instances/web/tasks", { Authorization: `Bearer ${wrongUser}`, "X-FAS-App": "chordbook" }, extract)).status).toBe(403);
		const unknown = await signAppGrantToken({ gid: "nope", uid: "u1", instanceId: "web", app: "fas:chordbook" }, KEY, 3600);
		expect((await req("POST", "/v1/instances/web/tasks", { Authorization: `Bearer ${unknown}`, "X-FAS-App": "chordbook" }, extract)).status).toBe(403);
	});
});

describe("consent: which instances may be granted", () => {
	it("lists only the owner's active instances with no connector, and refuses a grant on any other", async () => {
		const { owner } = setup();
		expect(((await owner("GET", "/v1/app-grants/eligible-instances")).body.instances as Array<{ id: string }>).map((i) => i.id)).toEqual(["web"]);
		const ok = await owner("POST", "/v1/app-grants", { instance_id: "web", app: "chordbook", app_name: "Chordbook" });
		expect(ok.status).toBe(201);
		expect(ok.body).toMatchObject({ instanceId: "web", app: "fas:chordbook", appName: "Chordbook", dailyCap: 50 });
		expect((await owner("POST", "/v1/app-grants", { instance_id: "mail", app: "chordbook" })).status).toBe(422);
		expect((await owner("POST", "/v1/app-grants", { instance_id: "theirs", app: "chordbook" })).status).toBe(422);
		expect((await owner("POST", "/v1/app-grants", { instance_id: "web", app: "Bad App!" })).status).toBe(400);
		expect((await owner("POST", "/v1/app-grants", { instance_id: "web", app: "chordbook", app_name: "x".repeat(61) })).status).toBe(400);
	});

	it("a paused instance is not offered", async () => {
		const { owner } = setup();
		d1.exec("UPDATE agent_instances SET status = 'paused' WHERE id = 'web'");
		expect((await owner("GET", "/v1/app-grants/eligible-instances")).body.instances).toEqual([]);
	});
});

describe("only the Web Lookup agent (#1762)", () => {
	it("is seeded as a published browser-runtime agent with no tools", () => {
		setup();
		const row = d1.sqlite.prepare("SELECT slug, visibility, status, config FROM agents WHERE id = 'agent_web_lookup'").get() as { slug: string; visibility: string; status: string; config: string };
		expect([row.slug, row.visibility, row.status]).toEqual(["web-lookup", "published", "active"]);
		expect(JSON.parse(row.config).capabilities).toEqual({ surfaces: [], runtime: "browser", workflow: null, tools: [] });
	});

	it("does not list, or grant on, an instance of any other agent", async () => {
		const { owner } = setup();
		expect(((await owner("GET", "/v1/app-grants/eligible-instances")).body.instances as Array<{ id: string }>).map((i) => i.id)).toEqual(["web"]);
		const res = await owner("POST", "/v1/app-grants", { instance_id: "coder", app: "chordbook" });
		expect(res.status).toBe(422);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM instance_app_grants").get()).toEqual({ n: 0 });
	});

	it("the gate re-checks the agent on every call: a grant whose instance is not (or no longer is) Web Lookup runs nothing", async () => {
		const { env, req } = setup();
		const { headers } = await granted(env);
		expect((await req("POST", "/v1/instances/web/tasks", headers, extract)).status).toBe(202);
		d1.exec("UPDATE agent_instances SET agent_id = 'agent-1' WHERE id = 'web'");
		for (const [method, path] of [["POST", "/v1/instances/web/tasks"], ["GET", "/v1/instances/web/tasks/t1"], ["GET", "/v1/app-grants/self"]] as const) {
			const res = await req(method, path, headers, method === "POST" ? extract : undefined);
			expect([res.status, res.body.error], `${method} ${path}`).toEqual([403, "wrong_agent"]);
		}
		expect(runner.created).toBe(1);
	});
});

describe("first-time consent provisions the agent (#1762)", () => {
	const machine = (userId: string, id: string, caps: string[], seen = "datetime('now')", node = "laptop.local") => {
		d1.exec(
			`INSERT INTO instance_runtime_nodes (instance_id, user_id, runner_node, placement, endpoint_url, capabilities, runner_version, machine_id, status, last_seen_at)
       VALUES ('coder', '${userId}', '${node}', 'local', 'http://x', '${JSON.stringify(caps)}', '1', '${id}', 'registered', ${seen})`,
		);
	};
	const fresh = () => {
		const t = setup();
		d1.exec("UPDATE agent_instances SET agent_id = 'agent-1' WHERE id IN ('web', 'mail')"); // the owner has no Web Lookup instance yet
		return t;
	};
	const ids = () => (d1.sqlite.prepare("SELECT id FROM agent_instances WHERE agent_id = 'agent_web_lookup'").all() as Array<{ id: string }>).map((r) => r.id);

	it("offers only connected machines that advertise the network guard, and only while there is no instance", async () => {
		const t = fresh();
		machine("u1", "machine-old-runner", ["browser.playwright"]);
		machine("u1", "machine-stale", ["web.extract.netguard"], "datetime('now', '-2 hours')", "stale.local");
		expect((await t.owner("GET", "/v1/app-grants/eligible-instances")).body).toEqual({ instances: [], machines: [] });
		machine("u1", "machine-good-01", ["browser.playwright", "web.extract.netguard"], "datetime('now', '-1 minutes')", "good.local");
		machine("u1", "machine-good-02", ["web.extract.netguard"], "datetime('now')", "newest.local");
		expect((await t.owner("GET", "/v1/app-grants/eligible-instances")).body).toEqual({
			instances: [],
			machines: [{ id: "machine-good-02", name: "newest.local" }, { id: "machine-good-01", name: "good.local" }],
		});
		expect((await t.owner("GET", "/v1/app-grants/eligible-instances", undefined, "u2")).body).toEqual({ instances: [], machines: [] });
	});

	it("Allow creates exactly one instance, pins it to the machine and records one grant; a second submit adds no instance", async () => {
		const t = fresh();
		machine("u1", "machine-good-01", ["web.extract.netguard"]);
		const ask = { provision: true, machine_id: "machine-good-01", idempotency_key: "nonce-1", app: "chordbook", app_name: "Chordbook" };
		const first = await t.owner("POST", "/v1/app-grants", ask);
		expect(first.status).toBe(201);
		expect(first.body).toMatchObject({ app: "fas:chordbook", provisioned: true });
		const [id] = ids();
		expect(ids()).toHaveLength(1);
		expect(first.body.instanceId).toBe(id);
		expect(JSON.parse((d1.sqlite.prepare("SELECT config FROM agent_instances WHERE id = ?").get(id) as { config: string }).config).runnerMachineId).toBe("machine-good-01");

		// the same submit again (concurrent double click): the key returns the same instance, still one
		const again = await t.owner("POST", "/v1/app-grants", ask);
		expect(again.status).toBe(201);
		expect(ids()).toHaveLength(1);
		// and a later consent finds the instance instead of creating another
		const later = await t.owner("POST", "/v1/app-grants", { provision: true, machine_id: "machine-good-01", idempotency_key: "nonce-2", app: "other-app" });
		expect([later.status, later.body.instanceId, later.body.provisioned]).toEqual([201, id, false]);
		expect(ids()).toHaveLength(1);
	});

	it("with no eligible machine it says so and creates nothing", async () => {
		const t = fresh();
		machine("u1", "machine-old-runner", ["browser.playwright"]);
		for (const body of [{ provision: true, app: "chordbook" }, { provision: true, machine_id: "machine-old-runner", app: "chordbook" }, { provision: true, machine_id: "not-mine-123", app: "chordbook" }]) {
			const res = await t.owner("POST", "/v1/app-grants", body);
			expect(res.status).toBe(422);
			expect(String(res.body.error)).toContain("pags up");
		}
		expect(ids()).toEqual([]);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM instance_app_grants").get()).toEqual({ n: 0 });
	});
});
