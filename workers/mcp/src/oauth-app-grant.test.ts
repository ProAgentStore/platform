/**
 * #1752 — a FreeAppStore app's scoped grant, the whole consent round trip through the REAL OAuth provider and the REAL login handler, with the PAGS API
 * stubbed and synthetic credentials only. Proves: the consent and instance choice, that the registered client is the only one that can get the scope, a token
 * that reaches the API's task routes and not MCP, an MCP token that does not reach them, refresh, and revoke.
 *
 * What it does NOT prove is what the PAGS API then allows the token to reach: that is `workers/api/src/routes/app-grant-gate.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real library, unmodified except for its ONE Workers-runtime import (see oauth-lifecycle.test.ts).
vi.mock("@cloudflare/workers-oauth-provider", async () => {
	const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { fileURLToPath, pathToFileURL } = await import("node:url");
	const original = readFileSync(fileURLToPath(new URL("../node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js", import.meta.url).href), "utf8");
	const patched = original.replace('import { WorkerEntrypoint } from "cloudflare:workers";', "class WorkerEntrypoint {}");
	if (patched === original) throw new Error("the library no longer imports cloudflare:workers the expected way; update this test shim");
	const file = join(mkdtempSync(join(tmpdir(), "oauth-lib-")), "oauth-provider.mjs");
	writeFileSync(file, patched);
	return await import(/* @vite-ignore */ pathToFileURL(file).href);
});

import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { FAS_CLIENT_ID, FAS_REDIRECT_URI, splitByGrantKind, withFasClient } from "./oauth-app-grant.js";
import { loginHandler } from "./oauth-provider.js";
import { withProviderEnv } from "./oauth-retention.js";
import { MCP_TOKEN_OPTIONS } from "./oauth-token-exchange.js";
import { signMcpSession } from "./session.js";

const KEY = "synthetic-signing-key-not-a-real-secret";
const FAS_SECRET = "synthetic-fas-client-secret";
const ORIGIN = "https://mcp.synthetic.test";
const API = "https://api.synthetic.test";
const OWNER = "github:synthetic-owner";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 7, 0, 0, 0);

function ttlKv() {
	const data = new Map<string, { value: string; expiresAtMs?: number }>();
	const live = <T extends { expiresAtMs?: number }>(e: T | undefined): T | undefined => (e && (e.expiresAtMs === undefined || e.expiresAtMs > Date.now()) ? e : undefined);
	return {
		get: async (key: string, opts?: { type?: string } | string) => {
			const e = live(data.get(key));
			if (!e) return null;
			return (typeof opts === "object" ? opts.type : opts) === "json" ? JSON.parse(e.value) : e.value;
		},
		put: async (key: string, value: string, opts: { expirationTtl?: number; expiration?: number } = {}) => {
			data.set(key, { value, expiresAtMs: opts.expiration !== undefined ? opts.expiration * 1000 : opts.expirationTtl !== undefined ? Date.now() + opts.expirationTtl * 1000 : undefined });
		},
		delete: async (key: string) => void data.delete(key),
		list: async ({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) => {
			const names = [...data.keys()].filter((k) => k.startsWith(prefix) && live(data.get(k))).sort();
			return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: true, cursor: undefined };
		},
	} as unknown as KVNamespace;
}

type Env = { OAUTH_KV: KVNamespace; SESSION_SIGNING_KEY: string; API_BASE: string; AUTH_START: string; FAS_OAUTH_CLIENT_SECRET?: string; OAUTH_PROVIDER?: OAuthHelpers };

/** What the stubbed PAGS API saw and what it answers. */
const api = {
	instances: [{ id: "web", name: "Web lookup" }] as Array<{ id: string; name: string }>,
	/** Machines the API would create a Web Lookup agent on, offered only while there is no instance. */
	machines: [] as Array<{ id: string; name: string }>,
	/** Instances the stub created for a first-time Allow. */
	created: [] as string[],
	revoked: false,
	down: false,
	calls: [] as Array<{ method: string; path: string; headers: Headers; body: string }>,
};

function stubApi() {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			const body = typeof init?.body === "string" ? init.body : "";
			api.calls.push({ method, path: url.pathname, headers, body });
			if (api.down) throw new Error("network");
			if (url.pathname === "/v1/auth/mcp/exchange") return Response.json({ session: await signMcpSession({ uid: OWNER, roles: ["user"] }, KEY, 3600) });
			if (url.pathname === "/v1/auth/me") return Response.json({ ok: true });
			if (url.pathname === "/v1/app-grants/eligible-instances") return Response.json({ instances: api.instances, machines: api.instances.length ? [] : api.machines });
			if (url.pathname === "/v1/app-grants" && method === "POST") {
				const b = JSON.parse(body) as { instance_id: string; app: string; provision?: boolean; machine_id?: string };
				if (b.provision) {
					if (!api.machines.some((m) => m.id === b.machine_id)) return Response.json({ error: "None of your computers is ready for web lookups." }, { status: 422 });
					if (!api.created.length) api.created.push("created-1"); // idempotent: the same instance for a repeated submit
					return Response.json({ id: "grant-1", instanceId: api.created[0], app: `fas:${b.app}`, dailyCap: 50, provisioned: true }, { status: 201 });
				}
				if (!api.instances.some((i) => i.id === b.instance_id)) return Response.json({ error: "That agent cannot be used" }, { status: 422 });
				return Response.json({ id: "grant-1", instanceId: b.instance_id, app: `fas:${b.app}`, dailyCap: 50 }, { status: 201 });
			}
			if (url.pathname === "/v1/app-grants/self/exchange") return api.revoked ? Response.json({ error: "grant_revoked" }, { status: 403 }) : Response.json({ ok: true });
			if (url.pathname.startsWith("/v1/instances/") || url.pathname === "/v1/app-grants/self") return Response.json({ upstream: true, path: url.pathname }, { status: 202 });
			return new Response("unexpected", { status: 500 });
		}),
	);
}

interface Harness {
	env: Env;
	provider: { fetch: (r: Request, e: Env, c: ExecutionContext) => Promise<Response> };
}

function harness(over: { secret?: string | null } = {}): Harness {
	const env: Env = {
		OAUTH_KV: ttlKv(),
		SESSION_SIGNING_KEY: KEY,
		API_BASE: API,
		AUTH_START: `${API}/v1/auth/github/start`,
		...(over.secret === null ? {} : { FAS_OAUTH_CLIENT_SECRET: over.secret ?? FAS_SECRET }),
	};
	// The worker's own wiring: the stub MCP handler stands where the MCP transport is.
	const mcp = { fetch: async (_r: Request, _e: Env, ctx: ExecutionContext & { props?: unknown }) => Response.json({ mcp: true, props: ctx.props }) };
	const real = new OAuthProvider<Env>({
		apiRoute: ["/mcp", "/v1/instances/", "/v1/app-grants/"],
		apiHandler: splitByGrantKind(mcp as never) as never,
		defaultHandler: loginHandler as never,
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		clientRegistrationEndpoint: "/register",
		scopesSupported: ["read", "write", "runtime", "destructive", "web.extract"],
		allowPlainPKCE: false,
		...MCP_TOKEN_OPTIONS,
	});
	return { env, provider: withFasClient(withProviderEnv(real as never)) as Harness["provider"] };
}

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
const call = (h: Harness, path: string, init?: RequestInit) => h.provider.fetch(new Request(`${ORIGIN}${path}`, init) as never, h.env, ctx);

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pkce() {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	return { verifier, challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))) };
}
const basic = (id = FAS_CLIENT_ID, secret = FAS_SECRET) => `Basic ${btoa(`${id}:${secret}`)}`;
const form = (data: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(data) });

/** The authorize URL the FreeAppStore backend builds. */
async function authorizeUrl(over: Record<string, string> = {}) {
	const { verifier, challenge } = await pkce();
	const q = new URLSearchParams({ response_type: "code", client_id: FAS_CLIENT_ID, redirect_uri: FAS_REDIRECT_URI, scope: "web.extract", state: "state-1", code_challenge: challenge, code_challenge_method: "S256", app: "chordbook", app_name: "Chordbook", ...over });
	return { verifier, path: `/authorize?${q}` };
}

/** Consent → sign-in → the instance page. Returns what the owner's browser holds at that point. */
async function consentAndSignIn(h: Harness, over: Record<string, string> = {}) {
	const { verifier, path } = await authorizeUrl(over);
	const consent = await call(h, path);
	expect(consent.status).toBe(200);
	const html = await consent.text();
	const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] as string;
	const cookie = `pags_authnonce=${nonce}`;
	expect(consent.headers.get("Set-Cookie")).toContain(cookie);
	const cont = await call(h, `/authorize/continue?nonce=${nonce}&provider=github`);
	expect(cont.status).toBe(302);
	const callback = await call(h, `/oauth/callback?nonce=${nonce}&code=one-time`, { headers: { Cookie: cookie } });
	return { verifier, nonce, cookie, consentHtml: html, pickerStatus: callback.status, pickerHtml: await callback.text() };
}

const pick = (h: Harness, s: { nonce: string; cookie: string }, fields: Record<string, string>) => call(h, "/authorize/pick", form({ nonce: s.nonce, ...fields }, { Cookie: s.cookie }));

interface Tokens {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	token_type: string;
	scope?: string;
}

/** The whole happy path, to tokens. */
async function connectApp(h: Harness) {
	const s = await consentAndSignIn(h);
	const allowed = await pick(h, s, { instance_id: "web", decision: "allow" });
	expect(allowed.status).toBe(302);
	const location = new URL(allowed.headers.get("Location") as string);
	expect(`${location.origin}${location.pathname}`).toBe(FAS_REDIRECT_URI);
	expect(location.searchParams.get("state")).toBe("state-1");
	const code = location.searchParams.get("code") as string;
	const res = await call(h, "/token", form({ grant_type: "authorization_code", code, redirect_uri: FAS_REDIRECT_URI, code_verifier: s.verifier }, { Authorization: basic() }));
	return { s, res, tokens: res.status === 200 ? ((await res.json()) as Tokens) : undefined };
}

const useApi = (h: Harness, token: string, path = "/v1/instances/web/tasks", extra: RequestInit = {}) =>
	call(h, path, { method: "POST", ...extra, headers: { Authorization: `Bearer ${token}`, "X-FAS-App": "chordbook", "Content-Type": "application/json", ...(extra.headers as Record<string, string>) }, body: extra.body ?? JSON.stringify({ type: "web.extract", input: {} }) });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
	api.instances = [{ id: "web", name: "Web lookup" }];
	api.machines = [];
	api.created = [];
	api.revoked = false;
	api.down = false;
	api.calls = [];
	stubApi();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("the consent round trip", () => {
	it("names the app and the store, the scope and the cap; then the owner picks among agents with no connectors; then the app gets a one-hour token and a 90-day refresh token", async () => {
		const h = harness();
		const s = await consentAndSignIn(h);
		expect(s.consentHtml).toContain("Chordbook");
		expect(s.consentHtml).toContain("FreeAppStore");
		expect(s.consentHtml).toContain("read-only web lookups");
		expect(s.consentHtml).toContain("50 a day");
		expect(s.pickerStatus).toBe(200);
		expect(s.pickerHtml).toContain("Web lookup");
		expect(s.pickerHtml).not.toContain("<select"); // one agent: named, not a picker
		expect(s.pickerHtml).not.toContain("Only agents with no connectors");

		const { res, tokens } = await connectApp(h);
		expect(res.status).toBe(200);
		expect(tokens?.token_type.toLowerCase()).toBe("bearer");
		expect(tokens?.expires_in).toBe(3600);
		expect(tokens?.scope).toBe("web.extract");
		expect(tokens?.refresh_token).toBeTruthy();
		// What the API was told: the grant was recorded for the chosen agent and app, then the first token was reported.
		const grant = api.calls.find((c) => c.path === "/v1/app-grants" && c.method === "POST");
		expect(JSON.parse(grant?.body ?? "{}")).toEqual({ instance_id: "web", app: "chordbook", app_name: "Chordbook" });
		const reported = api.calls.find((c) => c.path === "/v1/app-grants/self/exchange");
		expect(JSON.parse(reported?.body ?? "{}")).toMatchObject({ kind: "grant", oauth_grant_id: expect.any(String) });
		expect(reported?.headers.get("X-FAS-App")).toBe("chordbook");
	});

	it("the refresh token lives 90 days, not longer", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		const refresh = (token: string) => call(h, "/token", form({ grant_type: "refresh_token", refresh_token: token }, { Authorization: basic() }));
		vi.setSystemTime(T0 + 89 * DAY);
		const renewed = await refresh(tokens?.refresh_token as string);
		expect(renewed.status).toBe(200);
		vi.setSystemTime(T0 + 91 * DAY);
		expect((await refresh(((await renewed.json()) as Tokens).refresh_token)).status).toBe(400);
	});

	it("connecting again (another account or device) leaves the earlier connection working (#1781)", async () => {
		const h = harness();
		const first = await connectApp(h);
		const second = await connectApp(h);
		expect(second.res.status).toBe(200);
		const refresh = (token: string) => call(h, "/token", form({ grant_type: "refresh_token", refresh_token: token }, { Authorization: basic() }));
		expect((await refresh(first.tokens?.refresh_token as string)).status).toBe(200);
		expect((await refresh(second.tokens?.refresh_token as string)).status).toBe(200);
	});

	it("several Web Lookup agents: a picker", async () => {
		api.instances = [{ id: "web", name: "Web Lookup" }, { id: "web2", name: "Web Lookup 2" }];
		const s = await consentAndSignIn(harness());
		expect(s.pickerHtml).toContain("<select");
		expect(s.pickerHtml).toContain("Web Lookup 2");
	});

	it("no Web Lookup agent yet: the screen says Allow creates one on the owner's machine, and Allow makes the agent and the grant in one go", async () => {
		api.instances = [];
		api.machines = [{ id: "machine-1", name: "studio-mac" }];
		const h = harness();
		const s = await consentAndSignIn(h);
		expect(s.pickerHtml).toContain("Allow</strong> creates it");
		expect(s.pickerHtml).toContain("studio-mac");
		expect(s.pickerHtml).not.toContain("<select"); // one machine: named, not a picker
		const allowed = await pick(h, s, { provision: "1", machine_id: "machine-1", decision: "allow" });
		expect(allowed.status).toBe(302);
		const grants = api.calls.filter((c) => c.path === "/v1/app-grants" && c.method === "POST");
		expect(grants).toHaveLength(1);
		expect(JSON.parse(grants[0].body)).toEqual({ provision: true, machine_id: "machine-1", idempotency_key: s.nonce, app: "chordbook", app_name: "Chordbook" });
		// a second submit of the same page is refused before it reaches the API
		expect((await pick(h, s, { provision: "1", machine_id: "machine-1", decision: "allow" })).status).toBe(400);
		expect(api.calls.filter((c) => c.path === "/v1/app-grants" && c.method === "POST")).toHaveLength(1);
		expect(api.created).toHaveLength(1);
	});

	it("several machines: a machine picker", async () => {
		api.instances = [];
		api.machines = [{ id: "machine-1", name: "studio-mac" }, { id: "machine-2", name: "desk-pc" }];
		const s = await consentAndSignIn(harness());
		expect(s.pickerHtml).toContain('<select name="machine_id">');
		expect(s.pickerHtml).toContain("desk-pc");
	});

	it("no Web Lookup agent and no computer ready: says what is needed, offers no Allow, and nothing is created", async () => {
		api.instances = [];
		const h = harness();
		const s = await consentAndSignIn(h);
		expect(s.pickerHtml).toContain("pags up");
		expect(s.pickerHtml).toContain("Nothing has been created");
		expect(s.pickerHtml).not.toContain('value="allow"');
		// A forged Allow is still refused by the API's own check, and nothing is issued.
		const r = await pick(h, s, { provision: "1", machine_id: "machine-1", decision: "allow" });
		expect(r.status).toBe(422);
		expect(r.headers.get("Location")).toBeNull();
		expect(api.created).toEqual([]);
	});

	it("Cancel sends the app back access_denied and grants nothing", async () => {
		const h = harness();
		const s = await consentAndSignIn(h);
		const res = await pick(h, s, { decision: "deny" });
		expect(res.status).toBe(302);
		const location = new URL(res.headers.get("Location") as string);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("state")).toBe("state-1");
		expect(api.calls.some((c) => c.path === "/v1/app-grants" && c.method === "POST")).toBe(false);
	});

	it("the choice is bound to the browser that signed in and can be used once", async () => {
		const h = harness();
		const s = await consentAndSignIn(h);
		expect((await pick(h, { nonce: s.nonce, cookie: "pags_authnonce=other" }, { instance_id: "web", decision: "allow" })).status).toBe(400);
		expect((await pick(h, { nonce: s.nonce, cookie: "" }, { instance_id: "web", decision: "allow" })).status).toBe(400);
		expect((await pick(h, s, { instance_id: "web", decision: "allow" })).status).toBe(302);
		expect((await pick(h, s, { instance_id: "web", decision: "allow" })).status).toBe(400);
	});
});

describe("who may ask for the scope", () => {
	it("only the FreeAppStore client, with its secret and its one redirect URI", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		expect(tokens).toBeTruthy();
		// Wrong secret, no secret, no PKCE verifier.
		const s = await consentAndSignIn(h);
		const allowed = await pick(h, s, { instance_id: "web", decision: "allow" });
		const code = new URL(allowed.headers.get("Location") as string).searchParams.get("code") as string;
		const base = { grant_type: "authorization_code", code, redirect_uri: FAS_REDIRECT_URI, code_verifier: s.verifier };
		expect((await call(h, "/token", form(base, { Authorization: basic(FAS_CLIENT_ID, "wrong") }))).status).toBe(401);
		expect((await call(h, "/token", form({ ...base, client_id: FAS_CLIENT_ID }))).status).toBe(401);
		expect((await call(h, "/token", form({ ...base, code_verifier: "x".repeat(50) }, { Authorization: basic() }))).status).toBe(400);
		expect((await call(h, "/token", form(base, { Authorization: basic() }))).status).toBe(200);
	});

	it("is unavailable until the secret is set, and a changed secret replaces the old one", async () => {
		const none = harness({ secret: null });
		const { path } = await authorizeUrl();
		expect((await call(none, path)).status).toBe(400);
		const h = harness();
		await connectApp(h);
		h.env.FAS_OAUTH_CLIENT_SECRET = "rotated-secret";
		const { path: p2 } = await authorizeUrl();
		await call(h, p2); // re-registers with the new secret
		const rec = await h.env.OAUTH_KV.get<{ clientSecret: string }>(`client:${FAS_CLIENT_ID}`, { type: "json" });
		expect(rec?.clientSecret).toMatch(/^[0-9a-f]{64}$/);
		const s = await consentAndSignIn(h);
		const code = new URL((await pick(h, s, { instance_id: "web", decision: "allow" })).headers.get("Location") as string).searchParams.get("code") as string;
		const base = { grant_type: "authorization_code", code, redirect_uri: FAS_REDIRECT_URI, code_verifier: s.verifier };
		expect((await call(h, "/token", form(base, { Authorization: basic(FAS_CLIENT_ID, FAS_SECRET) }))).status).toBe(401);
		expect((await call(h, "/token", form(base, { Authorization: basic(FAS_CLIENT_ID, "rotated-secret") }))).status).toBe(200);
	});

	it("the FreeAppStore client cannot get any other scope, another redirect URI or a request without a valid app id; nobody else can get this scope", async () => {
		const h = harness();
		for (const over of <Array<Record<string, string>>>[{ scope: "read" }, { scope: "web.extract read" }, { scope: "" }, { redirect_uri: "https://evil.example/cb" }, { app: "Bad App" }, { app: "" }, { app_name: "x".repeat(61) }, { code_challenge_method: "plain" }]) {
			const { path } = await authorizeUrl(over);
			const res = await call(h, path);
			expect(res.status, JSON.stringify(over)).toBeGreaterThanOrEqual(400);
			expect(res.headers.get("Set-Cookie")).toBeNull();
		}
		// A dynamically registered client asking for web.extract.
		const reg = await call(h, "/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Evil", redirect_uris: ["http://127.0.0.1:9/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
		const { client_id } = (await reg.json()) as { client_id: string };
		const { challenge } = await pkce();
		const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://127.0.0.1:9/cb", scope: "web.extract", state: "s", code_challenge: challenge, code_challenge_method: "S256", app: "chordbook" });
		const res = await call(h, `/authorize?${q}`);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("invalid_scope");
	});
});

describe("what the token reaches", () => {
	it("goes to the API's task route with a grant token that is not a session, carrying the app's own header; never to MCP", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		api.calls = [];
		const res = await useApi(h, tokens?.access_token as string);
		expect(res.status).toBe(202);
		const forwarded = api.calls.find((c) => c.path === "/v1/instances/web/tasks");
		expect(forwarded?.body).toBe(JSON.stringify({ type: "web.extract", input: {} }));
		expect(forwarded?.headers.get("X-FAS-App")).toBe("chordbook");
		const bearer = (forwarded?.headers.get("Authorization") ?? "").replace("Bearer ", "");
		const claims = JSON.parse(atob(bearer.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
		expect(claims).toMatchObject({ typ: "app-grant", gid: "grant-1", uid: OWNER, instanceId: "web", app: "fas:chordbook" });
		expect(claims.roles).toBeUndefined(); // a session has roles; this has none and carries a typ, so verifySession refuses it
		// MCP is closed to it.
		const mcp = await call(h, "/mcp", { headers: { Authorization: `Bearer ${tokens?.access_token}` } });
		expect(mcp.status).toBe(403);
		expect(await mcp.text()).not.toContain("props");
	});

	it("the app can read its own grant (the instance it may call), but not the API's internal exchange", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		api.calls = [];
		const get = (path: string, method = "GET") => call(h, path, { method, headers: { Authorization: `Bearer ${tokens?.access_token}`, "X-FAS-App": "chordbook" } });
		expect((await get("/v1/app-grants/self")).status).toBe(202); // the stubbed API's answer, passed through
		expect(api.calls.map((c) => c.path)).toEqual(["/v1/app-grants/self"]);
		api.calls = [];
		for (const [path, method] of [["/v1/app-grants/self/exchange", "POST"], ["/v1/app-grants/eligible-instances", "GET"], ["/v1/app-grants/selfish", "GET"]] as const) {
			expect((await get(path, method)).status, path).toBe(403);
		}
		expect(api.calls).toEqual([]);
	});

	it("an MCP token cannot use the grant surface", async () => {
		const h = harness();
		const reg = await call(h, "/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Codex", redirect_uris: ["http://127.0.0.1:9/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
		const { client_id } = (await reg.json()) as { client_id: string };
		const { verifier, challenge } = await pkce();
		// Drive the real MCP sign-in: the login handler issues a code through completeAuthorization.
		const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://127.0.0.1:9/cb", scope: "read", state: "s", code_challenge: challenge, code_challenge_method: "S256" });
		const consent = await call(h, `/authorize?${q}`);
		const nonce = /name="nonce" value="([^"]+)"/.exec(await consent.text())?.[1] as string;
		await call(h, `/authorize/continue?nonce=${nonce}&provider=github`);
		const done = await call(h, `/oauth/callback?nonce=${nonce}&code=one-time`, { headers: { Cookie: `pags_authnonce=${nonce}` } });
		expect(done.status).toBe(302);
		const code = new URL(done.headers.get("Location") as string).searchParams.get("code") as string;
		const t = await call(h, "/token", form({ grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:9/cb", client_id, code_verifier: verifier }));
		const access = ((await t.json()) as Tokens).access_token;
		api.calls = [];
		expect((await useApi(h, access)).status).toBe(403);
		expect(api.calls.some((c) => c.path.startsWith("/v1/instances/"))).toBe(false);
		expect((await call(h, "/mcp", { headers: { Authorization: `Bearer ${access}` } })).status).toBe(200);
	});

	it("without a token the surface is closed", async () => {
		const h = harness();
		expect((await call(h, "/v1/instances/web/tasks", { method: "POST", body: "{}" })).status).toBe(401);
		expect((await call(h, "/v1/instances/web/tasks", { method: "POST", headers: { Authorization: "Bearer not-a-token" }, body: "{}" })).status).toBe(401);
	});

	it("passes the API's refusals through: the cap's 429 with Retry-After", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		(globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => Response.json({ error: "daily_cap_reached" }, { status: 429, headers: { "Retry-After": "3600" } }));
		const res = await useApi(h, tokens?.access_token as string);
		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBe("3600");
	});
});

describe("revoking", () => {
	it("once the platform says the grant is revoked, the next refresh fails with invalid_grant and no new token is issued", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		const refresh = () => call(h, "/token", form({ grant_type: "refresh_token", refresh_token: tokens?.refresh_token as string }, { Authorization: basic() }));
		api.revoked = true;
		const res = await refresh();
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
	});

	it("a renewal while the platform cannot be asked is refused (503), never granted on a guess; and a healthy refresh reports itself", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		const refresh = (token: string) => call(h, "/token", form({ grant_type: "refresh_token", refresh_token: token }, { Authorization: basic() }));
		api.down = true;
		expect((await refresh(tokens?.refresh_token as string)).status).toBe(503);
		api.down = false;
		api.calls = [];
		const ok = await refresh(tokens?.refresh_token as string);
		expect(ok.status).toBe(200);
		expect(JSON.parse(api.calls.find((c) => c.path === "/v1/app-grants/self/exchange")?.body ?? "{}")).toEqual({ kind: "refresh" });
	});

	it("the app withdrawing its tokens at the provider (RFC 7009) ends the grant: the access and refresh tokens stop working", async () => {
		const h = harness();
		const { tokens } = await connectApp(h);
		const revoked = await call(h, "/token", form({ token: tokens?.refresh_token as string }, { Authorization: basic() }));
		expect(revoked.status).toBe(200);
		expect((await useApi(h, tokens?.access_token as string)).status).toBe(401);
		expect((await call(h, "/token", form({ grant_type: "refresh_token", refresh_token: tokens?.refresh_token as string }, { Authorization: basic() }))).status).toBe(400);
	});
});
