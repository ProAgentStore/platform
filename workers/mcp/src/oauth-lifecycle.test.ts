/**
 * #1749 — the whole MCP connection lifecycle through the REAL OAuth provider, on simulated time, with synthetic credentials only.
 *
 * What is under test is the deployed wiring (`MCP_TOKEN_OPTIONS`, `withProviderEnv`, the retention the consent page records) driven the way a Codex-style
 * public client drives it: dynamic client registration, PKCE S256, the `resource` parameter, then refresh-token renewal with no browser. Nothing here
 * touches a real session, a real client or a real workflow: the signing key, the owner and every token are made up, and the clock is faked.
 *
 * This is SYNTHETIC proof. It does not prove a real scheduled Codex client renews unattended; that needs a real client against the deployed build.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real library, unmodified except for its ONE Workers-runtime import (`WorkerEntrypoint`, an empty base class here): plain Node cannot load the
// `cloudflare:` scheme, so a copy with that line replaced is loaded from a temp directory and served as the module. Everything else is the library's own code.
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
import { renewClientRegistration, withProviderEnv } from "./oauth-retention.js";
import { MCP_TOKEN_OPTIONS } from "./oauth-token-exchange.js";
import { readMcpSessionClaims, signMcpSession, verifyMcpSession } from "./session.js";

const KEY = "synthetic-signing-key-not-a-real-secret";
const ORIGIN = "https://mcp.synthetic.test";
const REDIRECT = "http://127.0.0.1:9876/callback";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 6, 0, 0, 0);
const OWNER = "google:synthetic-owner-1";

/** KV as it behaves for this library: keys expire by their TTL on the (faked) clock; `list` pages by prefix. */
function ttlKv() {
	const data = new Map<string, { value: string; expiresAtMs?: number }>();
	const live = <T extends { expiresAtMs?: number }>(e: T | undefined): T | undefined => (e && (e.expiresAtMs === undefined || e.expiresAtMs > Date.now()) ? e : undefined);
	return {
		data,
		get: async (key: string, opts?: { type?: string } | string) => {
			const e = live(data.get(key));
			if (!e) return null;
			return (typeof opts === "object" ? opts.type : opts) === "json" ? JSON.parse(e.value) : e.value;
		},
		put: async (key: string, value: string, opts: { expirationTtl?: number; expiration?: number } = {}) => {
			const expiresAtMs = opts.expiration !== undefined ? opts.expiration * 1000 : opts.expirationTtl !== undefined ? Date.now() + opts.expirationTtl * 1000 : undefined;
			data.set(key, { value, expiresAtMs });
		},
		delete: async (key: string) => void data.delete(key),
		list: async ({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) => {
			const names = [...data.keys()].filter((k) => k.startsWith(prefix) && live(data.get(k))).sort();
			return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: true, cursor: undefined };
		},
	} as unknown as KVNamespace & { data: Map<string, { value: string; expiresAtMs?: number }> };
}

type Env = { OAUTH_KV: KVNamespace; SESSION_SIGNING_KEY?: string; OAUTH_PROVIDER?: OAuthHelpers };

interface Harness {
	env: Env;
	authorizeCalls: number;
	provider: { fetch: (r: Request, e: Env, c: ExecutionContext) => Promise<Response> };
}

/** What the real login handler leaves in a grant — the API-minted 30-day session included — then the library's own endpoints. */
function harness(over: { signingKey?: string; legacy?: boolean; kv?: ReturnType<typeof ttlKv> } = {}): Harness {
	const env: Env = { OAUTH_KV: over.kv ?? ttlKv(), SESSION_SIGNING_KEY: over.signingKey ?? KEY };
	const h = { env, authorizeCalls: 0 } as Harness;
	const login = {
		async fetch(request: Request, e: Env): Promise<Response> {
			const url = new URL(request.url);
			if (url.pathname !== "/authorize") return new Response("not found", { status: 404 });
			h.authorizeCalls++;
			const authReq = await e.OAUTH_PROVIDER?.parseAuthRequest(request);
			if (!authReq) return new Response("bad request", { status: 400 });
			await renewClientRegistration(e.OAUTH_PROVIDER as never, authReq.clientId); // as the login handler does at every explicit authorization
			const apiSession = await signMcpSession({ uid: OWNER, roles: ["user"] }, KEY, 30 * 86_400);
			const retention = url.searchParams.get("retention");
			const { redirectTo } = await (e.OAUTH_PROVIDER as OAuthHelpers).completeAuthorization({
				request: authReq,
				userId: OWNER.replace(/:/g, "_"),
				scope: authReq.scope,
				metadata: { via: "synthetic" },
				props: { authToken: apiSession, mcpScopes: authReq.scope, mcpSubject: OWNER, ...(retention ? { retentionDays: Number(retention) } : {}) },
			});
			return new Response(null, { status: 302, headers: { Location: redirectTo } });
		},
	};
	const api = {
		async fetch(request: Request, _e: Env, ctx: ExecutionContext & { props?: Record<string, unknown> }): Promise<Response> {
			const p = ctx.props ?? {};
			return Response.json({ ok: true, path: new URL(request.url).pathname, authToken: p.authToken, mcpScopes: p.mcpScopes, retentionDays: p.retentionDays });
		},
	};
	// The options the worker is built with — spread from the same constant — minus the MCP transport and the login UI, which are stubbed above.
	const options = over.legacy
		? { accessTokenTTL: 30 * 86_400 } // what shipped before #1749 (#1353): a 30-day access token and the library's default 30-day refresh
		: { ...MCP_TOKEN_OPTIONS };
	const real = new OAuthProvider<Env>({
		apiRoute: "/mcp",
		apiHandler: api as never,
		defaultHandler: login as never,
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		clientRegistrationEndpoint: "/register",
		scopesSupported: ["read", "write", "runtime", "destructive"],
		allowPlainPKCE: false,
		...options,
	});
	h.provider = withProviderEnv(real as never) as Harness["provider"];
	return h;
}

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
const call = (h: Harness, path: string, init?: RequestInit) => h.provider.fetch(new Request(`${ORIGIN}${path}`, init) as never, h.env, ctx);

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pkce() {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	return { verifier, challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))) };
}

interface Tokens {
	access_token: string;
	refresh_token?: string;
	expires_in: number;
	token_type: string;
	scope?: string;
}
interface Connected {
	clientId: string;
	tokens: Tokens;
	code: string;
	verifier: string;
}

/** Register a public client and connect it: the one browser step a client ever needs. */
async function connect(h: Harness, retention: number | null, scope = "read write"): Promise<Connected> {
	const reg = await call(h, "/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ client_name: "Codex (synthetic)", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
	});
	expect(reg.status).toBe(201);
	const { client_id: clientId } = (await reg.json()) as { client_id: string };
	const { verifier, challenge } = await pkce();
	const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope, state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
	if (retention !== null) q.set("retention", String(retention));
	const auth = await call(h, `/authorize?${q}`);
	expect(auth.status).toBe(302);
	const code = new URL(auth.headers.get("Location") as string).searchParams.get("code") as string;
	const tokens = await exchange(h, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp` });
	expect(tokens.status).toBe(200);
	return { clientId, tokens: (await tokens.json()) as Tokens, code, verifier };
}

const exchange = (h: Harness, form: Record<string, string>) =>
	call(h, "/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
const refresh = (h: Harness, c: { clientId: string }, refreshToken: string) => exchange(h, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: c.clientId });
const useToken = (h: Harness, accessToken: string) => call(h, "/mcp", { headers: { Authorization: `Bearer ${accessToken}` } });
const at = (ms: number) => vi.setSystemTime(T0 + ms);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("the access token is short, and the embedded session is short with it", () => {
	it("issues a one-hour access token and a refresh token, and re-mints the PAGS session inside the grant", async () => {
		const h = harness();
		const c = await connect(h, null);
		expect(c.tokens.expires_in).toBe(3600);
		expect(c.tokens.refresh_token).toBeTruthy();
		const res = await useToken(h, c.tokens.access_token);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { authToken: string; retentionDays: number; mcpScopes: string[] };
		// The session the API minted was good for 30 days; the one the grant now carries is good for the access token's hour plus a margin.
		const session = await verifyMcpSession(body.authToken, KEY);
		expect(session?.uid).toBe(OWNER);
		expect((session?.exp ?? 0) - Math.floor(T0 / 1000)).toBe(3600 + 300);
		expect(body.retentionDays).toBe(90);
		expect(body.mcpScopes).toEqual(["read", "write"]);
	});

	it("a lapsed access token is refused, and nothing outlives it", async () => {
		const h = harness();
		const c = await connect(h, null);
		at(3600 * 1000 + 60_000);
		expect((await useToken(h, c.tokens.access_token)).status).toBe(401);
	});
});

describe("the renewal window is the owner's choice: 30, 90 or 180 days, 90 by default", () => {
	it.each([[30], [90], [180], [null]])("a connection chosen as %s renews until its cap and then requires a reconnect", async (chosen) => {
		const days = chosen ?? 90;
		const h = harness();
		const c = await connect(h, chosen);
		// Just inside the cap: a refresh token minted at connect still renews, with no new browser sign-in.
		at((days - 1) * DAY);
		const ok = await refresh(h, c, c.tokens.refresh_token as string);
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as Tokens).expires_in).toBeLessThanOrEqual(3600);
		expect(h.authorizeCalls).toBe(1);
		// Past the cap: the grant is over. A precise, safe error — and no token.
		at(0);
		const h2 = harness();
		const c2 = await connect(h2, chosen);
		at((days + 1) * DAY);
		const late = await refresh(h2, c2, c2.tokens.refresh_token as string);
		expect(late.status).toBe(400);
		const err = (await late.json()) as { error: string; error_description?: string };
		expect(err.error).toBe("invalid_grant");
		expect(JSON.stringify(err)).not.toMatch(/eyJ|session|secret|key/i);
	});

	it("an offered window is never exceeded: an unrecognised or longer value connects with the 90-day default", async () => {
		for (const bad of [365, 9999, 0, -5, 45]) {
			at(0);
			const h = harness();
			const c = await connect(h, bad);
			at(91 * DAY);
			expect((await refresh(h, c, c.tokens.refresh_token as string)).status).toBe(400);
		}
	});
});

describe("unattended renewal: a scheduled client keeps working with no browser until the cap", () => {
	it("refreshes daily-to-monthly for 90 days; the session the grant started with has long expired, the renewed one never has", async () => {
		const h = harness();
		const c = await connect(h, 90);
		const original = ((await (await useToken(h, c.tokens.access_token)).json()) as { authToken: string }).authToken;
		let refreshToken = c.tokens.refresh_token as string;
		let lastAccess = c.tokens.access_token;
		for (const day of [10, 29, 45, 58, 80, 89]) {
			at(day * DAY);
			const res = await refresh(h, c, refreshToken);
			expect(res.status, `refresh on day ${day}`).toBe(200);
			const t = (await res.json()) as Tokens;
			// Rotation: every renewal hands back a NEW refresh token.
			expect(t.refresh_token).toBeTruthy();
			expect(t.refresh_token).not.toBe(refreshToken);
			refreshToken = t.refresh_token as string;
			lastAccess = t.access_token;
			const used = await useToken(h, lastAccess);
			expect(used.status, `use on day ${day}`).toBe(200);
			const body = (await used.json()) as { authToken: string; mcpScopes: string[]; retentionDays: number };
			// Correct scope, preserved choice, and a session that is valid NOW.
			expect(body.mcpScopes).toEqual(["read", "write"]);
			expect(body.retentionDays).toBe(90);
			expect((await verifyMcpSession(body.authToken, KEY))?.uid).toBe(OWNER);
		}
		// The 30-day session the API minted at connect has expired — a design that kept it would have failed at day 30.
		expect(await verifyMcpSession(original, KEY)).toBeNull();
		// The cap is not extended by renewing: day 91 ends it.
		at(91 * DAY);
		expect((await refresh(h, c, refreshToken)).status).toBe(400);
		// No browser step happened after the first one.
		expect(h.authorizeCalls).toBe(1);
	});

	it("a CLI restart with only a lapsed access token and the stored refresh token refreshes transparently", async () => {
		const h = harness();
		const c = await connect(h, 30);
		at(5 * DAY);
		expect((await useToken(h, c.tokens.access_token)).status).toBe(401); // the client's access token is long gone
		const res = await refresh(h, c, c.tokens.refresh_token as string);
		expect(res.status).toBe(200);
		expect((await useToken(h, ((await res.json()) as Tokens).access_token)).status).toBe(200);
		expect(h.authorizeCalls).toBe(1);
	});
});

describe("rotation, replay and binding", () => {
	it("a refresh token is single-use in effect: once its successor has been USED, every older token is refused", async () => {
		const h = harness();
		const c = await connect(h, null);
		const r1 = c.tokens.refresh_token as string;
		at(60_000);
		const second = (await (await refresh(h, c, r1)).json()) as Tokens;
		const r2 = second.refresh_token as string;
		expect(r2).not.toBe(r1);
		// A client that lost the response may retry with the token it still holds: that is not a replay. It is answered with a NEW token…
		at(120_000);
		const retry = await refresh(h, c, r1);
		expect(retry.status).toBe(200);
		const r3 = ((await retry.json()) as Tokens).refresh_token as string;
		expect(new Set([r1, r2, r3]).size).toBe(3);
		// …and once that successor is used, nothing older works: neither the original nor the token the lost response carried.
		at(180_000);
		const fourth = await refresh(h, c, r3);
		expect(fourth.status).toBe(200);
		at(240_000);
		for (const stale of [r1, r2]) {
			const replay = await refresh(h, c, stale);
			expect(replay.status).toBe(400);
			expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
		}
		// The live chain is unaffected by those refusals.
		expect((await refresh(h, c, ((await fourth.json()) as Tokens).refresh_token as string)).status).toBe(200);
	});

	it("a refresh token is bound to its client: another client cannot use it", async () => {
		const h = harness();
		const a = await connect(h, null);
		const b = await connect(h, null);
		const res = await refresh(h, b, a.tokens.refresh_token as string);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(/invalid_grant|invalid_client/);
	});

	it("an authorization code is single-use: replaying it issues nothing", async () => {
		const h = harness();
		const c = await connect(h, null);
		const replay = await exchange(h, { grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, client_id: c.clientId, code_verifier: c.verifier, resource: `${ORIGIN}/mcp` });
		expect(replay.status).toBe(400);
		expect(await replay.text()).not.toContain("access_token");
	});

	it("PKCE is enforced: the wrong verifier gets no tokens", async () => {
		const h = harness();
		const reg = (await (await call(h, "/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json()) as { client_id: string };
		const { challenge } = await pkce();
		const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope: "read", state: "s", code_challenge: challenge, code_challenge_method: "S256" });
		const code = new URL((await call(h, `/authorize?${q}`)).headers.get("Location") as string).searchParams.get("code") as string;
		const res = await exchange(h, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: "not-the-verifier-not-the-verifier-not-the-verifier" });
		expect(res.status).toBe(400);
		expect(await res.text()).not.toContain("access_token");
	});
});

describe("revocation and failure are closed, with a precise and safe error", () => {
	it("a revoked grant cannot refresh and its access token stops working", async () => {
		const h = harness();
		const c = await connect(h, null);
		const grantId = (await (h.env.OAUTH_PROVIDER as OAuthHelpers).listUserGrants(OWNER.replace(/:/g, "_"))).items[0].id;
		await (h.env.OAUTH_PROVIDER as OAuthHelpers).revokeGrant(grantId, OWNER.replace(/:/g, "_"));
		expect((await refresh(h, c, c.tokens.refresh_token as string)).status).toBe(400);
		expect((await useToken(h, c.tokens.access_token)).status).toBe(401);
	});

	it("a refresh the worker cannot re-sign (its signing key changed) is refused, not answered with the old session", async () => {
		const kv = ttlKv();
		const c = await connect(harness({ kv }), null);
		at(2 * DAY);
		const rotated = harness({ kv, signingKey: "a-different-synthetic-key" });
		const res = await refresh(rotated, c, c.tokens.refresh_token as string);
		expect(res.status).toBe(400);
		const err = (await res.json()) as { error: string; error_description: string };
		expect(err.error).toBe("invalid_grant");
		expect(err.error_description).toMatch(/reconnect/i);
		expect(JSON.stringify(err)).not.toMatch(/eyJ|[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{20,}/);
		expect(res.headers.get("content-type") ?? "").toContain("json");
	});

	it("a refresh with no signing key configured is refused the same way", async () => {
		const kv = ttlKv();
		const c = await connect(harness({ kv }), null);
		at(DAY);
		const h = harness({ kv });
		h.env.SESSION_SIGNING_KEY = undefined;
		expect((await refresh(h, c, c.tokens.refresh_token as string)).status).toBe(400);
	});
});

describe("grants that already exist do not silently gain validity", () => {
	it("a grant made before this change keeps its own expiry: short tokens now, no new window", async () => {
		const kv = ttlKv();
		// Made under the old wiring: a 30-day access token, the library's default 30-day refresh window, no stored retention.
		const old = await connect(harness({ kv, legacy: true }), null);
		expect(old.tokens.expires_in).toBe(30 * 86_400);
		// Day 10, under the new wiring: it renews — with a one-hour access token and a freshly minted short session — and its cap has not moved.
		at(10 * DAY);
		const nu = harness({ kv });
		const res = await refresh(nu, old, old.tokens.refresh_token as string);
		expect(res.status).toBe(200);
		const t = (await res.json()) as Tokens;
		expect(t.expires_in).toBe(3600);
		const body = (await (await useToken(nu, t.access_token)).json()) as { authToken: string; retentionDays?: number };
		expect((await verifyMcpSession(body.authToken, KEY))?.uid).toBe(OWNER);
		expect(body.retentionDays).toBeUndefined(); // no preference was ever saved for it, and none is invented
		// Day 31 — past its original 30 days — it is over, however recently it renewed.
		at(31 * DAY);
		expect((await refresh(nu, old, t.refresh_token as string)).status).toBe(400);
	});
});

describe("the claims a re-minted session carries are the owner's own, and only theirs", () => {
	it("keeps uid, roles and device binding from the session this key signed, and never reads an unsigned or forged one", async () => {
		const original = await signMcpSession({ uid: OWNER, roles: ["user", "admin"], did: "device-synthetic-1" }, KEY, 60);
		const remint = await signMcpSession((await readMcpSessionClaims(original, KEY)) as never, KEY, 3600);
		const claims = await readMcpSessionClaims(remint, KEY);
		expect(claims).toMatchObject({ uid: OWNER, roles: ["user", "admin"], did: "device-synthetic-1" });
		expect(await readMcpSessionClaims(original, "another-key")).toBeNull();
		expect(await readMcpSessionClaims(`${original.split(".")[0]}.forged`, KEY)).toBeNull();
		expect(await readMcpSessionClaims("not-a-token", KEY)).toBeNull();
	});

	it("an EXPIRED session still yields its claims for a refresh, but is never accepted as a session", async () => {
		const short = await signMcpSession({ uid: OWNER, roles: ["user"] }, KEY, 10);
		at(60_000);
		expect(await verifyMcpSession(short, KEY)).toBeNull();
		expect((await readMcpSessionClaims(short, KEY))?.uid).toBe(OWNER);
	});
});
