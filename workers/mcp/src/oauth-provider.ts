import { parseRetentionDays, renewClientRegistration } from "./oauth-retention.js";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { serverInfo } from "./tools/server-info.js";
import { probeHealth, renderStatusHtml } from "./health.js";
import { apiBase, type McpEnv } from "./http.js";
import { parseScopes } from "./safety.js";
import { verifyMcpSession } from "./session.js";
import { MCP_TOOL_COUNT } from "./tool-count.js";
import { PLATFORM_GUIDE } from "./platform-guide.js";
import { SERVER_INSTRUCTIONS } from "./tool-metadata.js";
import { redirectWithIssuer } from "./oauth-discovery.js";
import { MCP_SERVER_VERSION } from "./server-version.js";

type AuthProvider = "github" | "google";

/**
 * Environment seen by the OAuth default handler. `OAUTH_PROVIDER` is injected by
 * `@cloudflare/workers-oauth-provider` before the default handler runs and exposes
 * the helper methods (parseAuthRequest / lookupClient / completeAuthorization).
 */
export type LoginEnv = McpEnv & { OAUTH_PROVIDER: OAuthHelpers };

/**
 * Default (non-API) request handler for the OAuth provider.
 *
 * The `@cloudflare/workers-oauth-provider` library owns dynamic client
 * registration (`/register`), the token endpoint (`/token`), PKCE verification,
 * token issuance/encryption, and the `.well-known/*` metadata. This handler only
 * implements the interactive consent + login-delegation surface:
 *
 *   GET /authorize           — consent page with GitHub / Google buttons
 *   GET /authorize/continue  — redirect to the platform login start endpoint
 *   GET /oauth/callback       — platform login callback → completeAuthorization
 *   GET /health               — health probe
 *   GET /status               — public status page: per-component verdicts + latency (#198)
 *   GET /status.json          — the same report as JSON
 *   GET /                     — human-readable landing text (browsers only)
 *
 * Anything else 404s. It must not fall through to the landing text — see the
 * comment on the fallback for why a blanket 200 here is a request-loop bug.
 */
export const loginHandler: ExportedHandler<LoginEnv> = {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const issuer = `${url.protocol}//${url.host}`;

		if (path === "/authorize" && request.method === "GET") {
			return authorize(request, env);
		}
		if (path === "/authorize/continue" && request.method === "GET") {
			return continueAuthorize(request, env, issuer);
		}
		if (path === "/oauth/callback" && request.method === "GET") {
			return oauthCallback(request, env, issuer);
		}
		if (path === "/health") {
			// Public build identity lets clients diagnose deployments even with a stale tool catalog.
			return new Response(
				JSON.stringify({ ok: true, service: "proagentstore-mcp", tools: MCP_TOOL_COUNT, ...serverInfo(env) }),
				{
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
						"Access-Control-Allow-Origin": "https://proagentstore.online",
					},
				},
			);
		}
		if (path === "/status" || path === "/status.json") {
			// The user-visible health page (#198): the same measurement `platform_health` makes
			// over MCP, with no session — anyone whose client is timing out can open it in a
			// browser and see which component is slow. Never cached: a stale "operational" page
			// is worse than none. Placed BEFORE the `path !== "/"` 404 arm below, like /surface.
			const report = await probeHealth({ env, traceId: request.headers.get("x-trace-id")?.slice(0, 64) ?? undefined });
			if (path === "/status.json") {
				return new Response(JSON.stringify(report), {
					status: report.ok ? 200 : 503,
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
						"Access-Control-Allow-Origin": "https://proagentstore.online",
					},
				});
			}
			return new Response(renderStatusHtml(report), {
				status: report.ok ? 200 : 503,
				headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
			});
		}
		if (path === "/surface") {
			// The two strings a connecting MCP client is told: the server `instructions`
			// delivered at `initialize`, and what `platform_guide` returns. Neither is a secret
			// (both are handed to any client that connects), and both were previously readable
			// only from inside a checkout — an owner debugging a misbehaving client had no URL
			// to fetch (#753). This route makes them inspectable from the console and from a
			// plain curl. No auth: requiring a session would put the audit behind the same
			// connection the owner is trying to audit.
			//
			// Placed BEFORE the `path !== "/"` 404 arm below — a route added after that check
			// is dead. Does NOT fall through to ROOT_TEXT, avoiding the request-loop risk
			// described on that arm.
			return new Response(
				JSON.stringify({
					version: MCP_SERVER_VERSION,
					toolCount: MCP_TOOL_COUNT,
					instructions: SERVER_INSTRUCTIONS,
					guide: PLATFORM_GUIDE,
				}),
				{
					headers: {
						"Content-Type": "application/json",
						"Access-Control-Allow-Origin": "https://proagentstore.online",
					},
				},
			);
		}

		// Everything below used to fall through to an unconditional 200 + ROOT_TEXT,
		// on EVERY path and EVERY method. That is an unbounded request loop waiting
		// to happen: MCP's HTTP transport opens a long-lived event stream with a GET,
		// so to a client that asked for one, 200 means "stream opened" — and a 1.2KB
		// body that ends in 37ms looks exactly like a stream that opened and dropped.
		// The spec-correct client response to a dropped stream is to reconnect, so it
		// redials, ~1/sec, forever. `GET /sse` was the sharp edge: pointing a client
		// at `--transport sse .../sse` produced the loop directly.
		//
		// The flood is invisible to every guard we have — 200s only, no exceptions,
		// no AI tokens, no D1 writes, and the MCP rate limiter counts `tools/call`
		// messages carrying an account, which a bare GET has neither of.
		//
		// So: unknown paths 404, and `/` says "wrong number" (405, per spec) to
		// anything that looks like a protocol client rather than a browser.
		if (path !== "/" && path !== "") {
			return new Response("Not found", { status: 404 });
		}
		const wantsStream = (request.headers.get("accept") ?? "").includes("text/event-stream");
		if (wantsStream || request.method === "POST") {
			return wrongEndpoint(issuer);
		}
		return new Response(ROOT_TEXT, {
			headers: { "Content-Type": "text/plain" },
		});
	},
};

/**
 * The JSON-RPC 405 the MCP spec requires from an endpoint with no stream to
 * offer. Returning this instead of a 200 is what stops a misconfigured client
 * from reconnecting in a tight loop. OPTIONS and HEAD deliberately never reach
 * here, so CORS preflight is unaffected.
 */
function wrongEndpoint(issuer: string): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: null,
			error: {
				code: -32000,
				message: `Method Not Allowed — the MCP endpoint is ${issuer}/mcp`,
			},
		}),
		{
			status: 405,
			headers: { "Content-Type": "application/json", Allow: "GET, HEAD" },
		},
	);
}

const ROOT_TEXT =
	"ProAgentStore MCP Server\n\nConnect: npx mcp-remote https://mcp.proagentstore.online/mcp\n\nUse chat_with_agent for public trial previews. Use subscribe_agent, my_instances, add_instance_knowledge, and chat_with_instance for text private instances. Use list_instance_triggers, create_instance_trigger, run_instance_trigger, list_instance_trigger_events, and delete_instance_trigger for webhooks, crons, and connector syncs. Use register_instance_runtime, run_instance_task, approve_instance_task, cancel_instance_task, and instance_task_events for browser-capable private instances.\n\nSafety: OAuth scopes are read/write/runtime/destructive. Mutating tools support dry_run where useful. Destructive and repository overwrite tools require exact confirm values. Use mcp_audit_log to inspect recent MCP events.\n\nTools include: list_agents, my_agents, my_instances, subscribe_agent, chat_with_instance, trigger management, register/manage instance runtimes, run/approve/cancel instance tasks, scaffold_agent, create_agent, update_agent, get/update agent board config, list/read/write agent files, add/list knowledge, analytics, deploy status, MCP audit log, platform guide, SDK reference.";

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(ch) =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[ch] || ch,
	);
}

function startEndpointFor(authStart: string, provider: AuthProvider): string {
	const base = authStart.replace(/\/(?:github|google)\/start$/, "");
	if (base === authStart) return authStart;
	return `${base}/${provider}/start`;
}

/**
 * Render the consent page. The user picks an identity provider; the parsed
 * OAuth authorization request is stashed in KV under a one-time nonce so it can
 * be restored after the platform login round-trip.
 */
async function authorize(request: Request, env: LoginEnv): Promise<Response> {
	let authReq: AuthRequest;
	try {
		authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
	} catch (err) {
		return new Response((err as Error).message || "invalid_request", {
			status: 400,
		});
	}

	// PKCE (S256) is mandatory. The library only runs PKCE verification when a
	// code_challenge is present, so a client sending code_challenge_method with no
	// challenge would skip PKCE and fall back to redirect_uri matching. Reject it —
	// the pre-migration server hard-required code_challenge.
	if (!authReq.codeChallenge) {
		return new Response("code_challenge required (PKCE S256)", { status: 400 });
	}

	const client = await env.OAUTH_PROVIDER.lookupClient(authReq.clientId);

	const nonce = crypto.randomUUID();
	await env.OAUTH_KV?.put(`authreq:${nonce}`, JSON.stringify(authReq), {
		expirationTtl: 600,
	});

	const clientName = client?.clientName
		? escapeHtml(client.clientName)
		: "your MCP client";

	return new Response(
		`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Connect ProAgentStore MCP</title>
  <style>
    body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#111827}
    main{max-width:440px;padding:32px;border:1px solid #e5e7eb;border-radius:12px;background:white;box-shadow:0 12px 32px rgba(15,23,42,.08)}
    h1{font-size:22px;margin:0 0 12px}
    p{line-height:1.5;margin:0 0 20px;color:#374151}
    .actions{display:flex;flex-direction:column;gap:12px}
    a{display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;border:1px solid transparent}
    a.github,button.github{background:#111827;color:white}
    a.google,button.google{background:white;color:#111827;border-color:#d1d5db}
    button{font:inherit;display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:8px;font-weight:700;border:1px solid transparent;cursor:pointer}
    label{display:flex;flex-direction:column;gap:6px;font-weight:600;font-size:14px}
    select{font:inherit;padding:8px 10px;border-radius:8px;border:1px solid #d1d5db}
    .note{font-size:13px;margin:0;color:#4b5563}
  </style>
</head>
<body>
  <main>
    <h1>Connect ProAgentStore MCP</h1>
    <p>${clientName} wants to use ProAgentStore MCP tools as your account.</p>
    <form class="actions" method="get" action="/authorize/continue">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
      <label>Stay connected for
        <select name="retention">
          <option value="30">30 days</option>
          <option value="90" selected>90 days</option>
          <option value="180">180 days</option>
        </select>
      </label>
      <p class="note">${clientName} renews this connection by itself, so you are not asked to sign in again before then. After it ends you reconnect once. Access stays limited to the permissions you approve.</p>
      <button class="github" type="submit" name="provider" value="github" autofocus>Continue with GitHub</button>
      <button class="google" type="submit" name="provider" value="google">Continue with Google</button>
    </form>
  </main>
</body>
</html>`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				// Bind this authorization request to THIS browser: the callback must present
				// the same nonce back in a cookie. Without it, an attacker can run /authorize
				// themselves and lure a victim through /authorize/continue with the attacker's
				// nonce, stapling the victim's session onto the attacker's request (login CSRF
				// / authorization-code injection). SameSite=Lax so it survives the OAuth round-trip.
				"Set-Cookie": `pags_authnonce=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`,
			},
		},
	);
}

/** Read a single cookie value from the request's Cookie header. */
function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(/;\s*/)) {
		const eq = part.indexOf("=");
		if (eq > 0 && part.slice(0, eq) === name) return part.slice(eq + 1);
	}
	return null;
}

/** Redirect the user to the platform login start endpoint for the chosen provider. */
async function continueAuthorize(
	request: Request,
	env: LoginEnv,
	issuer: string,
): Promise<Response> {
	const url = new URL(request.url);
	const nonce = url.searchParams.get("nonce");
	if (!nonce) return new Response("missing nonce", { status: 400 });
	const reqRaw = await env.OAUTH_KV?.get(`authreq:${nonce}`);
	if (!reqRaw) return new Response("invalid or expired nonce", { status: 400 });

	// The owner's retention choice (#1749), kept server-side under the flow's own nonce so the callback cannot be steered to a longer one by editing its URL.
	// Same 10-minute window as the sign-in request itself; an absent or unrecognised value is the default, never a longer one.
	await env.OAUTH_KV?.put(`authret:${nonce}`, String(parseRetentionDays(url.searchParams.get("retention"))), { expirationTtl: 600 });

	const provider: AuthProvider =
		url.searchParams.get("provider") === "google" ? "google" : "github";
	const authStart =
		env.AUTH_START || "https://api.proagentstore.online/v1/auth/github/start";
	const authUrl = new URL(startEndpointFor(authStart, provider));
	authUrl.searchParams.set("response_mode", "query");
	authUrl.searchParams.set("app_id", "pags-mcp");
	const callbackUrl = new URL("/oauth/callback", issuer);
	callbackUrl.searchParams.set("nonce", nonce);
	authUrl.searchParams.set("return_to", callbackUrl.toString());
	return new Response(null, {
		status: 302,
		headers: { Location: authUrl.toString() },
	});
}


/** A short correlation id for one authorization flow: a hash of the flow's nonce, so the nonce itself (which binds the browser) is never logged or shown. */
async function flowRef(nonce: string | null): Promise<string> {
	if (!nonce) return "no-nonce";
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce));
	return [...new Uint8Array(digest)].filter((_, i) => i < 5).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One structured line per stage of the connect flow (#1327), keyed by the flow's reference. Stages and outcomes only —
 * never a code, nonce, session or token — so support can follow a reconnect through the worker log by its reference.
 */
function flowEvent(stage: string, ref: string, outcome: "ok" | "failed", detail?: Record<string, unknown>): void {
	console.log(JSON.stringify({ event: "mcp.oauth_flow", stage, ref, outcome, ...detail }));
}

/**
 * A failed callback, as the owner sees it: what failed, what to do about it, and the reference to quote. Plain text, the same
 * statuses as before, with the original message first so a client matching on it keeps working.
 */
async function flowFailure(stage: string, nonce: string | null, status: number, message: string, recovery: string, detail?: Record<string, unknown>): Promise<Response> {
	const ref = await flowRef(nonce);
	flowEvent(stage, ref, "failed", { status, ...detail });
	return new Response(`${message}\n\nWhat to do: ${recovery}\nReference: ${ref} (quote this to support; it holds no secret).`, {
		status,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
	});
}

async function validatePagsSession(
	apiBaseUrl: string,
	session: string,
): Promise<boolean> {
	const res = await fetch(`${apiBaseUrl}/v1/auth/me`, {
		headers: { Authorization: `Bearer ${session}` },
	});
	return res.ok;
}

/**
 * Platform login callback. Resolves the PAGS session (returned directly by
 * ProAgentStore's own OAuth), validates it, then hands control back to the OAuth
 * library which mints the authorization code and redirects to the client's redirect_uri.
 *
 * The stored grant `props` mirror what the legacy implementation put in KV, so
 * the MCP transport (PagsMcp) keeps reading `authToken` / `mcpScopes` /
 * `mcpSubject` from `this.props` unchanged.
 */
async function oauthCallback(
	request: Request,
	env: LoginEnv,
	issuer: string,
): Promise<Response> {
	const url = new URL(request.url);
	const nonce = url.searchParams.get("nonce");
	const apiBaseUrl = apiBase(env);
	// The auth backend hands back a single-use `?code=` (never the raw session token in the URL,
	// which leaks to logs / Referer / history — #25). We exchange it server-to-server below.
	const code = url.searchParams.get("code");

	if (!nonce || !code) {
		return flowFailure("callback", nonce, 400, "missing nonce or code", "Start the connection again from your client; the sign-in did not come back with a code.");
	}

	// Browser binding: the nonce must match the cookie set at /authorize, proving this is
	// the same browser that started the flow. Blocks login-CSRF / code injection where a
	// victim is lured through an attacker-initiated authorization request.
	const cookieNonce = readCookie(request, "pags_authnonce");
	if (!cookieNonce || cookieNonce !== nonce) {
		return flowFailure("callback", nonce, 400, "authorization flow not bound to this browser", "Open the connection from the same browser you started it in, then try again.", { reason: cookieNonce ? "cookie_mismatch" : "cookie_missing" });
	}

	const reqRaw = await env.OAUTH_KV?.get(`authreq:${nonce}`);
	if (!reqRaw) return flowFailure("callback", nonce, 400, "invalid or expired nonce", "The sign-in took longer than 10 minutes or was already used. Start the connection again from your client.");
	await env.OAUTH_KV?.delete(`authreq:${nonce}`);
	const retentionDays = parseRetentionDays(await env.OAUTH_KV?.get(`authret:${nonce}`));
	await env.OAUTH_KV?.delete(`authret:${nonce}`);

	// Exchange the one-time code for the session — POST, server-to-server. The token exists only
	// in this response body, never a URL. Single-use + 60s TTL, enforced by the API.
	const exRes = await fetch(`${apiBaseUrl}/v1/auth/mcp/exchange`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code }),
	}).catch(() => null);
	const exBody = exRes?.ok ? await exRes.json<{ session?: string }>().catch(() => ({ session: undefined })) : { session: undefined };
	const session = exBody.session;
	if (!session) {
		return flowFailure("exchange", nonce, 400, "invalid or expired code", "The sign-in code was already used or expired. Start the connection again from your client; do not reuse the old window.", { exchangeStatus: exRes?.status ?? "no-response" });
	}

	if (!(await validatePagsSession(apiBaseUrl, session))) {
		return flowFailure("session", nonce, 400, "invalid session", "ProAgentStore did not accept the new sign-in. Sign in again and retry; if it repeats, quote the reference to support.");
	}

	const authReq = JSON.parse(reqRaw) as AuthRequest;
	const scopes = parseScopes(authReq.scope);
	const subject = env.SESSION_SIGNING_KEY
		? (await verifyMcpSession(session, env.SESSION_SIGNING_KEY))?.uid
		: undefined;

	// The client this authorization is for stays registered at least as long as the grant it is about to get (#1749).
	await renewClientRegistration(env.OAUTH_PROVIDER as never, authReq.clientId);

	const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
		request: authReq,
		// CF tokens/codes are `userId:grantId:secret`, so the userId must be
		// colon-free. PAGS uids can be `google:<id>`; sanitize for the library and
		// keep the real uid in props.mcpSubject below.
		userId: (subject || session).replace(/:/g, "_"),
		scope: scopes,
		metadata: { via: "pags-mcp" },
		props: {
			authToken: session,
			mcpScopes: scopes,
			mcpSubject: subject,
			// How long this authorization may keep renewing (#1749): applied by `mcpTokenExchange` at the code exchange.
			retentionDays,
		},
	});

	flowEvent("authorized", await flowRef(nonce), "ok", { scopes: scopes.length, subject: Boolean(subject) });
	return new Response(null, {
		status: 302,
		headers: { Location: redirectWithIssuer(redirectTo, issuer) },
	});
}
