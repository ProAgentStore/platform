/**
 * Scoped OAuth grants for outside apps (#1752, epic #1750): a FreeAppStore app asks the owner, once, to run `web.extract` on ONE instance.
 *
 * It reuses the provider that serves MCP rather than adding a second OAuth server. What is different about this grant:
 *   · the only client is the FreeAppStore backend (a registered, confidential client with one fixed redirect URI); apps never talk to this server;
 *   · the scope is `web.extract` and nothing else; the owner confirms the Web Lookup agent on the consent flow (created on first Allow);
 *   · the grant is NOT a PAGS session. Its token reaches `/v1/instances/<its instance>/tasks` through {@link appGrantApiHandler}, which forwards to the
 *     PAGS API with a `typ`-pinned grant token that only the API's app-grant gate accepts, and never `/mcp`;
 *   · access ~1 h, refresh 90 d; every refresh asks the API whether the grant still stands, so a revoke ends it at once (`appGrantTokenExchange`, in
 *     `oauth-token-exchange.ts`: it needs the library as a value, which only loads inside the Workers runtime, and this file must stay loadable anywhere).
 *
 * The platform side (the grant row, cap, audit, the gate) is `workers/api/src/routes/app-grant-gate.ts`; this file is the OAuth half.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { apiBase } from "./http.js";
import type { LoginEnv } from "./oauth-provider.js";
import { redirectWithIssuer } from "./oauth-discovery.js";
import { escapeHtml, CONSENT_STYLE, readCookie } from "./oauth-page.js";
import type { GrantProps } from "./oauth-retention.js";
import { readMcpSessionClaims, signAppGrantToken, signMcpSession } from "./session.js";

/** The one registered client. Its secret is the worker secret `FAS_OAUTH_CLIENT_SECRET`, set with `ops put`; it is never generated or printed here. */
export const FAS_CLIENT_ID = "freeappstore-backend";
/** The only redirect URI that client may use: the FreeAppStore backend's callback for the ProAgentStore provider. */
export const FAS_REDIRECT_URI = "https://api.freeappstore.online/v1/keys/proagentstore/callback";
export const APP_GRANT_SCOPE = "web.extract";
/** What the consent screen promises. A copy of the API's `APP_GRANT_DEFAULT_DAILY_CAP` (this worker cannot import it); the API enforces the real one. */
export const APP_GRANT_DAILY_CAP = 50;
/** A grant's refresh window: the owner's decision is renewed every 90 days at most, and a revoke ends it sooner. */
export const APP_GRANT_REFRESH_SECONDS = 90 * 86_400;
export const APP_HEADER = "X-FAS-App";

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PICK_TTL_SECONDS = 600;

const sha256Hex = async (value: string): Promise<string> =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Make sure the FreeAppStore client is registered with the secret the worker holds. The library stores a client as a JSON record holding the SHA-256 of its
 * secret, but can only create one with a random id and secret; this writes the same record for the fixed id, and rewrites it when the secret or redirect
 * URI changes (rotation). Without the secret the client does not exist, and this flow answers `invalid_client`.
 */
export async function ensureFasClient(env: { OAUTH_KV?: KVNamespace; FAS_OAUTH_CLIENT_SECRET?: string }): Promise<void> {
	const secret = env.FAS_OAUTH_CLIENT_SECRET;
	if (!secret || !env.OAUTH_KV) return;
	const key = `client:${FAS_CLIENT_ID}`;
	const hash = await sha256Hex(secret);
	const current = await env.OAUTH_KV.get<{ clientSecret?: string; redirectUris?: string[] }>(key, { type: "json" });
	if (current?.clientSecret === hash && current.redirectUris?.length === 1 && current.redirectUris[0] === FAS_REDIRECT_URI) return;
	await env.OAUTH_KV.put(
		key,
		JSON.stringify({
			clientId: FAS_CLIENT_ID,
			clientSecret: hash,
			redirectUris: [FAS_REDIRECT_URI],
			clientName: "FreeAppStore",
			clientUri: "https://freeappstore.online",
			grantTypes: ["authorization_code", "refresh_token"],
			responseTypes: ["code"],
			registrationDate: Math.floor(Date.now() / 1000),
			tokenEndpointAuthMethod: "client_secret_basic",
		}),
	);
}

/** An authorization request for an app grant, as stashed for the sign-in round trip. */
export type AppGrantAuthRequest = AuthRequest & { appGrant: { appId: string; appName: string } };
export const isAppGrantRequest = (r: AuthRequest): r is AppGrantAuthRequest => typeof (r as Partial<AppGrantAuthRequest>).appGrant === "object" && (r as Partial<AppGrantAuthRequest>).appGrant !== null;

/** Is this authorization request an app-grant one: for the FreeAppStore client or asking for the grant scope? Such a request is never an MCP connection. */
export const wantsAppGrant = (authReq: AuthRequest): boolean => authReq.clientId === FAS_CLIENT_ID || authReq.scope.includes(APP_GRANT_SCOPE);

const text = (message: string, status = 400): Response => new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

function page(title: string, body: string, cookieNonce?: string): Response {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
${CONSENT_STYLE}
  </style>
</head>
<body>
  <main>
${body}
  </main>
</body>
</html>`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				...(cookieNonce ? { "Set-Cookie": `pags_authnonce=${cookieNonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600` } : {}),
			},
		},
	);
}

/**
 * Step 1, GET /authorize for an app grant: validate what the app asked for, stash it, and show who wants what before the owner signs in.
 * Anything but the FreeAppStore client asking for exactly `web.extract` with PKCE S256 is refused.
 */
export async function authorizeAppGrant(request: Request, env: LoginEnv, authReq: AuthRequest): Promise<Response> {
	if (authReq.clientId !== FAS_CLIENT_ID) return text("invalid_scope: web.extract is only available to the FreeAppStore backend");
	if (authReq.scope.length !== 1 || authReq.scope[0] !== APP_GRANT_SCOPE) return text(`invalid_scope: this client may request only ${APP_GRANT_SCOPE}`);
	if (!authReq.codeChallenge || authReq.codeChallengeMethod !== "S256") return text("code_challenge required (PKCE S256)");
	const params = new URL(request.url).searchParams;
	const appId = params.get("app") ?? "";
	if (!APP_ID.test(appId)) return text("app must be the FreeAppStore app id (lowercase letters, digits and hyphens)");
	// Display only: it is never used to decide anything, and a mislabelled one only misleads the owner who is looking at the app id beside it.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	const appName = (params.get("app_name") ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim() || appId;
	if (appName.length > 60) return text("app_name is at most 60 characters");

	const nonce = crypto.randomUUID();
	const stored: AppGrantAuthRequest = { ...authReq, appGrant: { appId, appName } };
	await env.OAUTH_KV?.put(`authreq:${nonce}`, JSON.stringify(stored), { expirationTtl: PICK_TTL_SECONDS });
	const name = escapeHtml(appName);
	return page(
		`Allow ${appName} to use your agent`,
		`    <h1>Allow ${name} to use your agent?</h1>
    <p><strong>${name}</strong> (FreeAppStore, app <code>${escapeHtml(appId)}</code>) wants to run <strong>read-only web lookups</strong> on one of your ProAgentStore agents, up to <strong>${APP_GRANT_DAILY_CAP} a day</strong>.</p>
    <p class="note">The agent only reads public web pages and hands back text. ${name} gets no access to your account, chat, files, email or other agents, and cannot ask the agent for anything else. After you sign in you confirm the agent, and you can revoke this at any time from that agent's connections in the console.</p>
    <form class="actions" method="get" action="/authorize/continue">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
      <button class="github" type="submit" name="provider" value="github" autofocus>Continue with GitHub</button>
      <button class="google" type="submit" name="provider" value="google">Continue with Google</button>
    </form>`,
		nonce,
	);
}

/** Where a refused or cancelled app-grant request goes back to: the client's redirect URI with the standard error. */
function deniedRedirect(authReq: AuthRequest, issuer: string): Response {
	const url = new URL(authReq.redirectUri);
	url.searchParams.set("error", "access_denied");
	if (authReq.state) url.searchParams.set("state", authReq.state);
	return new Response(null, { status: 302, headers: { Location: redirectWithIssuer(url.toString(), issuer) } });
}

interface PickState {
	authReq: AppGrantAuthRequest;
	/** The owner's identity, not a bearer: the grant is made by re-signing a short session from it. */
	claims: { uid: string; roles: string[]; did?: string };
}

/**
 * Step 2, after sign-in: the owner has proven who they are; show the instances this grant may go on. Nothing is granted yet. Called by the sign-in callback
 * with the session it just validated.
 */
export async function offerInstances(env: LoginEnv, nonce: string, authReq: AppGrantAuthRequest, session: string): Promise<Response> {
	const claims = env.SESSION_SIGNING_KEY ? await readMcpSessionClaims(session, env.SESSION_SIGNING_KEY) : null;
	if (!claims) return text("This sign-in could not be used for a grant. Start again from the app.", 400);
	const res = await fetch(`${apiBase(env)}/v1/app-grants/eligible-instances`, { headers: { Authorization: `Bearer ${session}` } }).catch(() => null);
	if (!res?.ok) return text("ProAgentStore could not list your agents just now. Try again in a moment.", 503);
	const { instances, machines } = (await res.json()) as { instances: Array<{ id: string; name: string }>; machines?: Array<{ id: string; name: string }> };
	const name = escapeHtml(authReq.appGrant.appName);
	await env.OAUTH_KV?.put(`authpick:${nonce}`, JSON.stringify({ authReq, claims: { uid: claims.uid, roles: claims.roles, ...(claims.did ? { did: claims.did } : {}) } } satisfies PickState), { expirationTtl: PICK_TTL_SECONDS });
	const nonceField = `<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">`;
	const cancel = `<form method="post" action="/authorize/pick">${nonceField}<button type="submit" name="decision" value="deny">Cancel</button></form>`;
	const choose = (label: string, field: string, items: Array<{ id: string; name: string }>) =>
		items.length === 1
			? `<p>${label}: <strong>${escapeHtml(items[0].name)}</strong></p><input type="hidden" name="${field}" value="${escapeHtml(items[0].id)}">`
			: `<label>${label}
        <select name="${field}">${items.map((i) => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)}</option>`).join("")}</select>
      </label>`;
	const buttons = `<button class="github" type="submit" name="decision" value="allow" autofocus>Allow</button>
      <button class="google" type="submit" name="decision" value="deny">Cancel</button>`;
	if (instances.length > 0) {
		return page(
			"Choose the agent",
			`    <h1>Allow ${name} to use your Web Lookup agent?</h1>
    <p><strong>${name}</strong> (FreeAppStore) will be able to run read-only web lookups on your <strong>Web Lookup</strong> agent, up to ${APP_GRANT_DAILY_CAP} a day.</p>
    <form class="actions" method="post" action="/authorize/pick">
      ${nonceField}
      ${choose("Agent", "instance_id", instances)}
      ${buttons}
    </form>`,
		);
	}
	if ((machines ?? []).length > 0) {
		return page(
			"Set up Web Lookup",
			`    <h1>Allow ${name} to use a Web Lookup agent?</h1>
    <p><strong>${name}</strong> (FreeAppStore) will be able to run read-only web lookups, up to ${APP_GRANT_DAILY_CAP} a day, on a <strong>Web Lookup</strong> agent. You do not have one yet: <strong>Allow</strong> creates it for you and runs it on your own computer, in a fresh browser.</p>
    <form class="actions" method="post" action="/authorize/pick">
      ${nonceField}
      <input type="hidden" name="provision" value="1">
      ${choose("Runs on", "machine_id", machines ?? [])}
      ${buttons}
    </form>`,
		);
	}
	return page(
		"No computer ready",
		`    <h1>A computer running ProAgentStore is needed</h1>
    <p>${name} runs its web lookups in a browser on your own computer, and none of yours is connected and up to date. Install or update the ProAgentStore CLI, run <code>pags up</code> on a computer you leave on, then connect ${name} again. Nothing has been created.</p>
    ${cancel}`,
	);
}

/**
 * Step 3, POST /authorize/pick: the owner's decision. Bound to the browser that started the flow by the same cookie as the sign-in, and single-use. On Allow the
 * grant is recorded on the API (which re-checks that the agent is the owner's Web Lookup agent with no connectors, and in the first-time case creates and pins it), then the library issues the authorization code.
 */
export async function pickInstance(request: Request, env: LoginEnv, issuer: string): Promise<Response> {
	const form = await request.formData().catch(() => null);
	const nonce = typeof form?.get("nonce") === "string" ? (form.get("nonce") as string) : "";
	if (!nonce || readCookie(request, "pags_authnonce") !== nonce) return text("authorization flow not bound to this browser", 400);
	const raw = await env.OAUTH_KV?.get(`authpick:${nonce}`);
	if (!raw) return text("invalid or expired nonce: the choice took longer than 10 minutes or was already used. Start again from the app.");
	await env.OAUTH_KV?.delete(`authpick:${nonce}`);
	const { authReq, claims } = JSON.parse(raw) as PickState;
	if (form?.get("decision") !== "allow") return deniedRedirect(authReq, issuer);
	const instanceId = form.get("instance_id");
	const machineId = form.get("machine_id");
	const provision = form.get("provision") === "1" && typeof machineId === "string" && machineId !== "";
	if (!env.SESSION_SIGNING_KEY || (!provision && (typeof instanceId !== "string" || !instanceId))) return text("choose an agent");

	const owner = await signMcpSession(claims, env.SESSION_SIGNING_KEY, 120);
	const res = await fetch(`${apiBase(env)}/v1/app-grants`, {
		method: "POST",
		headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
		// First time: the API creates the Web Lookup agent on the chosen machine and records the grant in one go. The nonce is the idempotency key.
		body: JSON.stringify({ ...(provision ? { provision: true, machine_id: machineId, idempotency_key: nonce } : { instance_id: instanceId }), app: authReq.appGrant.appId, app_name: authReq.appGrant.appName }),
	}).catch(() => null);
	if (!res) return text("ProAgentStore could not record the grant just now. Try again in a moment.", 503);
	if (!res.ok) {
		const reason = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "The grant could not be made.";
		return text(`${reason}\n\nNothing was granted. Start again from the app.`, res.status === 422 ? 422 : 400);
	}
	const grant = (await res.json()) as { id: string; instanceId: string; app: string; dailyCap: number };

	const { appGrant: _consented, ...oauthRequest } = authReq;
	const props: GrantProps = {
		authToken: "", // issued per token by `appGrantTokenExchange`
		mcpScopes: [],
		mcpSubject: claims.uid,
		appGrant: { id: grant.id, instanceId: grant.instanceId, app: grant.app, dailyCap: grant.dailyCap },
	};
	const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
		request: oauthRequest,
		// The library's tokens are `userId:grantId:secret`, so the userId must be colon-free (see the sign-in callback).
		userId: claims.uid.replace(/:/g, "_"),
		scope: [APP_GRANT_SCOPE],
		metadata: { via: "pags-app-grant" },
		props,
		// Every FAS app shares one client: the library default would revoke the owner's other app grants on each connect (#1781).
		// App grants are revoked through their own lifecycle (console, RFC 7009 from FAS).
		revokeExistingGrants: false,
	});
	return new Response(null, { status: 302, headers: { Location: redirectWithIssuer(redirectTo, issuer) } });
}

const json = (body: unknown, status: number): Response => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * The API handler for `/v1/instances/…` behind the provider's token check. It serves ONLY a token that carries an app grant; the PAGS API then decides what that
 * grant may reach (two task routes on one instance, the app's own header, the cap, revocation). The caller's `X-FAS-App` is forwarded untouched so the API
 * compares what the FAS proxy set against what the owner approved.
 */
export const appGrantApiHandler = {
	async fetch(request: Request, env: LoginEnv, ctx: ExecutionContext & { props?: Partial<GrantProps> }): Promise<Response> {
		const grant = ctx.props?.appGrant;
		const uid = ctx.props?.mcpSubject;
		if (!grant || !uid || !env.SESSION_SIGNING_KEY) return json({ error: "forbidden", message: "This token is not an app grant." }, 403);
		const url = new URL(request.url);
		// Only the two surfaces an app has: its instance's tasks, and the description of its own grant. Not the API's internal `/v1/app-grants/self/exchange`.
		if (!url.pathname.startsWith("/v1/instances/") && url.pathname !== "/v1/app-grants/self") return json({ error: "forbidden", message: "This token may only reach its instance's tasks and /v1/app-grants/self." }, 403);
		const token = await signAppGrantToken({ gid: grant.id, uid, instanceId: grant.instanceId, app: grant.app }, env.SESSION_SIGNING_KEY, 120);
		const headers = new Headers({ Authorization: `Bearer ${token}` });
		for (const name of [APP_HEADER, "Content-Type", "Accept", "X-Request-Id"]) {
			const value = request.headers.get(name);
			if (value) headers.set(name, value);
		}
		const upstream = await fetch(`${apiBase(env)}${url.pathname}${url.search}`, {
			method: request.method,
			headers,
			...(request.method === "GET" || request.method === "HEAD" ? {} : { body: await request.text() }),
		}).catch(() => null);
		if (!upstream) return json({ error: "upstream_unavailable", message: "ProAgentStore could not be reached." }, 502);
		const out = new Headers({ "Content-Type": upstream.headers.get("Content-Type") ?? "application/json", "Cache-Control": "no-store" });
		const retry = upstream.headers.get("Retry-After");
		if (retry) out.set("Retry-After", retry);
		return new Response(upstream.body, { status: upstream.status, headers: out });
	},
};

type FetchHandler<E> = { fetch: (request: Request<unknown, IncomingRequestCfProperties>, env: E, ctx: ExecutionContext) => Promise<Response> | Response };

/**
 * Which API handler a token reaches. `/mcp` is for MCP connections only: a token issued for an outside app's grant (`props.appGrant`) is refused there, so it
 * cannot drive any MCP tool. `/v1/instances/` and `/v1/app-grants/` are for app grants only: {@link appGrantApiHandler} refuses a token without one.
 */
export function splitByGrantKind<E extends LoginEnv>(mcp: FetchHandler<E>): FetchHandler<E> {
	return {
		fetch(request, env, ctx) {
			const path = new URL(request.url).pathname;
			if (path.startsWith("/v1/instances/") || path.startsWith("/v1/app-grants/")) return appGrantApiHandler.fetch(request, env, ctx as never);
			if ((ctx as ExecutionContext & { props?: { appGrant?: unknown } }).props?.appGrant) {
				return json({ error: "forbidden", message: "This token is for an app grant and cannot use MCP." }, 403);
			}
			return mcp.fetch(request, env, ctx);
		},
	};
}

/** Registers the FreeAppStore OAuth client from the worker secret before the provider reads clients, on the two requests that read them (`/authorize`, `/token`). */
export function withFasClient<H extends FetchHandler<never>>(handler: H): H {
	return {
		...handler,
		fetch: async (request: Request, env: { OAUTH_KV?: KVNamespace; FAS_OAUTH_CLIENT_SECRET?: string }, ctx: ExecutionContext) => {
			const path = new URL(request.url).pathname;
			if (path === "/authorize" || path === "/token") await ensureFasClient(env);
			return (handler.fetch as (r: Request, e: unknown, c: ExecutionContext) => Promise<Response> | Response)(request, env, ctx);
		},
	} as unknown as H;
}
