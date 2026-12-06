import type {
	AuthRequest,
	ClientInfo,
	CompleteAuthorizationOptions,
	OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { describe, expect, it, vi } from "vitest";
import { type LoginEnv, loginHandler } from "./oauth-provider.js";
import { serverInfo } from "./tools/server-info.js";
import { MCP_TOOL_COUNT } from "./tool-count.js";
import { PLATFORM_GUIDE } from "./platform-guide.js";
import { SERVER_INSTRUCTIONS } from "./tool-metadata.js";
import { MCP_SERVER_VERSION } from "./server-version.js";

function makeKv(seed: Record<string, string> = {}): KVNamespace {
	const data = new Map(Object.entries(seed));
	return {
		get: async (key: string) => data.get(key) ?? null,
		put: async (key: string, value: string) => {
			data.set(key, value);
		},
		delete: async (key: string) => {
			data.delete(key);
		},
	} as unknown as KVNamespace;
}

const DEFAULT_AUTH_REQ: AuthRequest = {
	responseType: "code",
	clientId: "client-1",
	redirectUri: "http://127.0.0.1:9876/callback",
	scope: [],
	state: "",
	codeChallenge: "abc",
	codeChallengeMethod: "S256",
};

function makeOAuthHelpers(overrides: Partial<OAuthHelpers> = {}): OAuthHelpers {
	return {
		parseAuthRequest: async () => DEFAULT_AUTH_REQ,
		lookupClient: async (clientId: string): Promise<ClientInfo> => ({
			clientId,
			redirectUris: [DEFAULT_AUTH_REQ.redirectUri],
			clientName: "Codex",
			tokenEndpointAuthMethod: "none",
		}),
		completeAuthorization: async (_opts: CompleteAuthorizationOptions) => ({
			redirectTo: "http://127.0.0.1:9876/callback?code=xyz",
		}),
		...overrides,
	} as unknown as OAuthHelpers;
}

function makeEnv(
	overrides: Partial<LoginEnv> = {},
	helpers?: Partial<OAuthHelpers>,
): LoginEnv {
	return {
		API_BASE: "https://api.proagentstore.online",
		AUTH_START: "https://api.proagentstore.online/v1/auth/github/start",
		SESSION_SIGNING_KEY: "test-key",
		OAUTH_KV: makeKv(),
		OAUTH_PROVIDER: makeOAuthHelpers(helpers),
		...overrides,
	} as LoginEnv;
}

const ctx = {} as ExecutionContext;

async function run(env: LoginEnv, url: string, init?: RequestInit): Promise<Response> {
	// `new Request` builds a `Request<unknown, CfProperties>`; a Worker's fetch handler receives the
	// narrower `IncomingRequestCfProperties` the edge attaches. Nothing under test reads `cf`, so the
	// cast is the honest way to say "this stands in for an inbound request" rather than faking the
	// edge metadata. (Invisible until #599 put this file in front of tsc.)
	const req = new Request(url, init) as Request<unknown, IncomingRequestCfProperties>;
	const res = await loginHandler.fetch?.(req, env, ctx);
	if (!res) throw new Error("Expected a Response from loginHandler");
	return res;
}

describe("loginHandler health + root", () => {
	it("serves a health probe", async () => {
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/health");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		// `tools` was asserted here as a literal 41 while the server registered 124 —
		// the test locked the wrong number in rather than catching it. It now reads the
		// same constant the handler does, and `index.test.ts` holds that constant to the
		// real registration count.
		await expect(res.json()).resolves.toEqual({
			ok: true,
			service: "proagentstore-mcp",
			tools: MCP_TOOL_COUNT,
			...serverInfo(),
		});
	});

	it("publishes deployed Worker identity without OAuth or an account lookup", async () => {
		const env = { ...makeEnv(), GIT_COMMIT_SHA: "deployed-sha", DEPLOY_TIMESTAMP: "2026-10-03T00:00:00Z" };
		const res = await run(env, "https://mcp.proagentstore.online/health");
		expect(await res.json()).toMatchObject(serverInfo(env));
	});

	it("serves the human-readable landing page to a browser at /", async () => {
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/", {
			headers: { accept: "text/html,application/xhtml+xml" },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/plain");
		const body = await res.text();
		expect(body).toContain("ProAgentStore MCP Server");
		expect(body).toContain("npx mcp-remote");
	});

	// The landing text used to be the unconditional fallback for every path and
	// method. A 200 with a short non-stream body tells an MCP client "stream
	// opened" and then drops it, and the client's correct response to a dropped
	// stream is to reconnect — ~1/sec, forever, with every response a healthy
	// 200. These four cases are the loop; keep them 405/404.
	it("serves the surface document at /surface", async () => {
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/surface");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("application/json");
		// CORS must allow the console origin so a browser fetch from /console/tools succeeds.
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://proagentstore.online");
		const body = await res.json<{
			version: string;
			toolCount: number;
			instructions: string;
			guide: string;
		}>();
		// AC1: instructions is byte-identical to the constant (imported, not a string copy).
		expect(body.instructions).toBe(SERVER_INSTRUCTIONS);
		// AC1: guide is byte-identical to the constant.
		expect(body.guide).toBe(PLATFORM_GUIDE);
		// AC3: version and toolCount are imported, not typed.
		expect(body.version).toBe(MCP_SERVER_VERSION);
		expect(body.toolCount).toBe(MCP_TOOL_COUNT);
	});

	it("404s unknown paths instead of serving the landing text", async () => {
		for (const path of ["/sse", "/events", "/mcp/stream", "/favicon.ico"]) {
			const res = await run(makeEnv(), `https://mcp.proagentstore.online${path}`);
			expect(res.status, `${path} must not 200`).toBe(404);
		}
	});

	it("405s a client asking / for an event stream", async () => {
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/", {
			headers: { accept: "text/event-stream" },
		});
		expect(res.status).toBe(405);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("/mcp");
	});

	it("405s a JSON-RPC POST to /", async () => {
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(res.status).toBe(405);
	});
});

describe("loginHandler /authorize", () => {
	it("shows a consent page with GitHub and Google buttons", async () => {
		const kv = makeKv();
		const env = makeEnv({ OAUTH_KV: kv });

		const res = await run(
			env,
			"https://mcp.proagentstore.online/authorize?response_type=code&client_id=client-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9876%2Fcallback&code_challenge=abc&code_challenge_method=S256",
		);

		expect(res.status).toBe(200);
		// Browser-binding cookie ties this flow to the authenticating browser.
		const setCookie = res.headers.get("Set-Cookie") ?? "";
		expect(setCookie).toContain("pags_authnonce=");
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Lax");
		const html = await res.text();
		expect(html).toContain("Connect ProAgentStore MCP");
		expect(html).toContain("Codex wants to use ProAgentStore MCP tools");
		expect(html).toContain('action="/authorize/continue"');
		expect(html).toContain('name="provider" value="github"');
		expect(html).toContain('name="provider" value="google"');
	});

	it("offers 30, 90 and 180 days, with 90 selected, and says the client renews by itself (#1749)", async () => {
		const res = await run(makeEnv({ OAUTH_KV: makeKv() }), "https://mcp.proagentstore.online/authorize?response_type=code&client_id=client-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9876%2Fcallback&code_challenge=abc&code_challenge_method=S256");
		const html = await res.text();
		expect(html).toContain('<select name="retention">');
		expect([...html.matchAll(/<option value="(\d+)"( selected)?>/g)].map((m) => [m[1], Boolean(m[2])])).toEqual([["30", false], ["90", true], ["180", false]]);
		expect(html).toContain("renews this connection by itself");
		expect(html).not.toMatch(/never expires|forever|unlimited/i);
	});

	it("stashes the parsed auth request under the consent nonce", async () => {
		const stored: Record<string, string> = {};
		const kv = {
			get: async (key: string) => stored[key] ?? null,
			put: async (key: string, value: string) => {
				stored[key] = value;
			},
			delete: async (key: string) => {
				delete stored[key];
			},
		} as unknown as KVNamespace;

		await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/authorize?response_type=code&client_id=client-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9876%2Fcallback&code_challenge=abc&code_challenge_method=S256",
		);

		const keys = Object.keys(stored).filter((k) => k.startsWith("authreq:"));
		expect(keys).toHaveLength(1);
		expect(JSON.parse(stored[keys[0]])).toMatchObject({
			clientId: "client-1",
			redirectUri: "http://127.0.0.1:9876/callback",
			codeChallenge: "abc",
		});
	});

	it("returns 400 when the auth request is invalid", async () => {
		const env = makeEnv({}, {
			parseAuthRequest: async () => {
				throw new Error("Invalid client. The clientId provided does not match to this client.");
			},
		});

		const res = await run(
			env,
			"https://mcp.proagentstore.online/authorize?response_type=code&client_id=bogus",
		);

		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("Invalid client");
	});
});

describe("loginHandler /authorize/continue", () => {
	it("redirects to GitHub OAuth after the user continues", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});

		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/authorize/continue?nonce=nonce-1&provider=github",
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("Location") ?? "";
		expect(location).toContain(
			"https://api.proagentstore.online/v1/auth/github/start",
		);
		expect(location).toContain("app_id=pags-mcp");
		expect(location).toContain("response_mode=query");
		expect(decodeURIComponent(location)).toContain(
			"return_to=https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1",
		);
	});

	it("redirects to Google OAuth when provider=google", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});

		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/authorize/continue?nonce=nonce-1&provider=google",
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("Location") ?? "";
		expect(location).toContain(
			"https://api.proagentstore.online/v1/auth/google/start",
		);
		expect(location).toContain("app_id=pags-mcp");
	});

	it("defaults to GitHub when no provider is given", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});

		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/authorize/continue?nonce=nonce-1",
		);

		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toContain(
			"https://api.proagentstore.online/v1/auth/github/start",
		);
	});

	it("rejects an unknown or expired nonce", async () => {
		const res = await run(
			makeEnv(),
			"https://mcp.proagentstore.online/authorize/continue?nonce=missing",
		);
		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("invalid or expired nonce");
	});
});

describe("the retention choice (#1749)", () => {
	const callback = async (retention: string | null, extraQuery = "") => {
		const kv = makeKv({ "authreq:nonce-r": JSON.stringify({ ...DEFAULT_AUTH_REQ, scope: ["read"] }) });
		if (retention !== null) await kv.put("authret:nonce-r", retention);
		const completeAuthorization = vi.fn(async (_o: CompleteAuthorizationOptions) => ({ redirectTo: "http://127.0.0.1:9876/callback?code=xyz&state=" }));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const u = String(input instanceof Request ? input.url : input);
			return u.includes("/v1/auth/mcp/exchange") ? new Response(JSON.stringify({ session: "pags-session" }), { status: 200 }) : new Response("{}", { status: 200 });
		});
		await run(makeEnv({ OAUTH_KV: kv }, { completeAuthorization }), `https://mcp.proagentstore.online/oauth/callback?nonce=nonce-r&code=c${extraQuery}`, { headers: { Cookie: "pags_authnonce=nonce-r" } });
		fetchSpy.mockRestore();
		return { props: completeAuthorization.mock.calls[0][0].props as { retentionDays?: number }, kv };
	};

	it("continue stores the chosen retention server-side under the flow's nonce, for the same ten minutes", async () => {
		const puts: Array<[string, string, unknown]> = [];
		const kv = { get: async () => JSON.stringify(DEFAULT_AUTH_REQ), put: async (k: string, v: string, o: unknown) => void puts.push([k, v, o]), delete: async () => undefined } as unknown as KVNamespace;
		await run(makeEnv({ OAUTH_KV: kv }), "https://mcp.proagentstore.online/authorize/continue?nonce=nonce-r&provider=github&retention=180");
		expect(puts).toEqual([["authret:nonce-r", "180", { expirationTtl: 600 }]]);
	});

	it.each([["30", 30], ["90", 90], ["180", 180]])("the %s-day choice reaches the grant as retentionDays %i", async (chosen, days) => {
		expect((await callback(chosen)).props.retentionDays).toBe(days);
	});

	it("no choice, an unrecognised one, or a longer one than offered is 90 days — never longer", async () => {
		for (const v of [null, "", "abc", "365", "181", "0", "-30", "30.5", "9999999"]) expect((await callback(v)).props.retentionDays).toBe(90);
	});

	it("a retention smuggled in the callback URL is ignored: only the stored choice counts", async () => {
		expect((await callback("30", "&retention=180")).props.retentionDays).toBe(30);
		expect((await callback(null, "&retention=180")).props.retentionDays).toBe(90);
	});

	it("the stored choice is single-use, like the sign-in request", async () => {
		const { kv } = await callback("180");
		await expect(kv.get("authret:nonce-r")).resolves.toBeNull();
	});
});

describe("loginHandler /oauth/callback", () => {
	it("validates the session, then completes the authorization grant", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify({
				...DEFAULT_AUTH_REQ,
				scope: ["read", "runtime"],
			}),
		});
		const completeAuthorization = vi.fn(
			async (_opts: CompleteAuthorizationOptions) => ({
				redirectTo: "http://127.0.0.1:9876/callback?code=xyz&state=",
			}),
		);
		const env = makeEnv({ OAUTH_KV: kv }, { completeAuthorization });

		// Two server-to-server calls now: exchange the one-time ?code= for the session (#25),
		// then validate it. The token never travels in the callback URL.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const u = String(input instanceof Request ? input.url : input);
			if (u.includes("/v1/auth/mcp/exchange")) return new Response(JSON.stringify({ session: "pags-session" }), { status: 200 });
			return new Response("{}", { status: 200 }); // /v1/auth/me
		});

		const res = await run(
			env,
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=one-time-code",
			{ headers: { Cookie: "pags_authnonce=nonce-1" } },
		);

		fetchSpy.mockRestore();

		expect(res.status).toBe(302);
		const location = new URL(res.headers.get("Location") ?? "");
		expect(location.origin + location.pathname).toBe("http://127.0.0.1:9876/callback");
		expect(location.searchParams.get("code")).toBe("xyz");
		expect(location.searchParams.get("iss")).toBe("https://mcp.proagentstore.online");
		expect(completeAuthorization).toHaveBeenCalledTimes(1);
		const opts = completeAuthorization.mock.calls[0][0];
		// Granted scope + wrapped grant props mirror the legacy token-wrapping shape.
		expect(opts.scope).toEqual(["read", "runtime"]);
		expect(opts.props).toMatchObject({
			authToken: "pags-session",
			mcpScopes: ["read", "runtime"],
		});
		// The consent nonce is single-use.
		await expect(kv.get("authreq:nonce-1")).resolves.toBeNull();
	});

	it("rejects a session that fails platform validation", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});
		// Code exchange succeeds, but the session then fails /v1/auth/me validation.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const u = String(input instanceof Request ? input.url : input);
			if (u.includes("/v1/auth/mcp/exchange")) return new Response(JSON.stringify({ session: "bad-session" }), { status: 200 });
			return new Response("nope", { status: 401 }); // /v1/auth/me
		});

		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=one-time-code",
			{ headers: { Cookie: "pags_authnonce=nonce-1" } },
		);

		fetchSpy.mockRestore();

		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("invalid session");
	});

	it("rejects an invalid/expired one-time code (exchange 400)", async () => {
		const kv = makeKv({ "authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ) });
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 400 }));
		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=stale-code",
			{ headers: { Cookie: "pags_authnonce=nonce-1" } },
		);
		fetchSpy.mockRestore();
		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("invalid or expired code");
	});

	it("a failed callback tells the owner what to do and a reference, and neither the page nor the log holds the nonce, code or session (#1327)", async () => {
		const kv = makeKv({ "authreq:nonce-secret-1": JSON.stringify(DEFAULT_AUTH_REQ) });
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 400 }));
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-secret-1&code=code-secret-1",
			{ headers: { Cookie: "pags_authnonce=nonce-secret-1" } },
		);
		fetchSpy.mockRestore();
		const body = await res.text();
		const logged = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
		logSpy.mockRestore();
		expect(res.status).toBe(400);
		expect(body).toContain("invalid or expired code");
		expect(body).toMatch(/What to do: .*Start the connection again/);
		const ref = body.match(/Reference: ([0-9a-f]{10}) /)?.[1];
		expect(ref).toBeTruthy();
		expect(logged).toContain(`"event":"mcp.oauth_flow"`);
		expect(logged).toContain(`"stage":"exchange"`);
		expect(logged).toContain(`"ref":"${ref}"`);
		for (const secret of ["nonce-secret-1", "code-secret-1"]) {
			expect(body).not.toContain(secret);
			expect(logged).not.toContain(secret);
		}
	});

	it("the same flow has the same reference at each failing stage, so support can follow it (#1327)", async () => {
		const refOf = async (cookie: string) => {
			const kv = makeKv({ "authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ) });
			const res = await run(makeEnv({ OAUTH_KV: kv }), "https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=c", { headers: { Cookie: cookie } });
			return (await res.text()).match(/Reference: (\S+)/)?.[1];
		};
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const a = await refOf("pags_authnonce=wrong");
		const b = await refOf("");
		logSpy.mockRestore();
		expect(a).toMatch(/^[0-9a-f]{10}$/);
		expect(a).toBe(b);
	});

	it("a completed connection logs its authorized stage with the same reference (#1327)", async () => {
		const kv = makeKv({ "authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ) });
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const u = String(input);
			if (u.includes("/v1/auth/mcp/exchange")) return new Response(JSON.stringify({ session: "good-session" }), { status: 200 });
			return new Response("{}", { status: 200 });
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=one-time-code",
			{ headers: { Cookie: "pags_authnonce=nonce-1" } },
		);
		fetchSpy.mockRestore();
		const logged = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
		logSpy.mockRestore();
		expect(res.status).toBe(302);
		expect(logged).toContain(`"stage":"authorized"`);
		expect(logged).toContain(`"outcome":"ok"`);
		expect(logged).not.toContain("good-session");
	});

	it("rejects a callback whose nonce is not bound to the browser cookie", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});
		// Attacker's nonce in the URL, but the victim's browser has no matching cookie
		// (or a different one) — must be rejected before any session is honored.
		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1&code=one-time-code",
			{ headers: { Cookie: "pags_authnonce=someone-elses-nonce" } },
		);
		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("not bound to this browser");
	});

	it("rejects a callback that is missing the code", async () => {
		const kv = makeKv({
			"authreq:nonce-1": JSON.stringify(DEFAULT_AUTH_REQ),
		});
		const res = await run(
			makeEnv({ OAUTH_KV: kv }),
			"https://mcp.proagentstore.online/oauth/callback?nonce=nonce-1",
		);
		expect(res.status).toBe(400);
		await expect(res.text()).resolves.toContain("missing nonce or code");
	});
});

// #198: the public status surface.
describe("loginHandler /status", () => {
	function stubProbes() {
		vi.stubGlobal("fetch", async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.includes("githubstatus")) return new Response(JSON.stringify({ status: { indicator: "none" } }), { status: 200 });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
	}

	it("serves an HTML page naming every component, uncached, with no session", async () => {
		stubProbes();
		const res = await run(makeEnv(), "https://mcp.proagentstore.online/status");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/html");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const html = await res.text();
		for (const label of ["MCP gateway", "Authentication", "Account / state hydration", "Local-runner dispatch", "Coding-loop orchestration", "Connector: GitHub"]) expect(html).toContain(label);
		vi.unstubAllGlobals();
	});

	it("serves the same report as JSON at /status.json, CORS-open to the store, 503 when degraded", async () => {
		stubProbes();
		const ok = await run(makeEnv(), "https://mcp.proagentstore.online/status.json");
		expect(ok.status).toBe(200);
		expect(ok.headers.get("Access-Control-Allow-Origin")).toBe("https://proagentstore.online");
		const body = await ok.json<{ ok: boolean; components: Record<string, unknown>; version: string }>();
		expect(body.ok).toBe(true);
		expect(body.version).toBe(MCP_SERVER_VERSION);
		expect(Object.keys(body.components).sort()).toEqual(["auth", "coding_loop", "connectors", "gateway", "runner", "state"]);
		vi.stubGlobal("fetch", async () => {
			throw new Error("api down");
		});
		const down = await run(makeEnv(), "https://mcp.proagentstore.online/status.json");
		expect(down.status).toBe(503);
		vi.unstubAllGlobals();
	});
});
