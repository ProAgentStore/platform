/**
 * Remember an allowlisted client-metadata document before the OAuth library
 * looks the client up (#1734).
 *
 * The library fetches a URL client id only when its own open-fetch flag is on,
 * and that flag has no host allowlist. This module fetches instead, and only
 * for the hosts ProAppStore already trusts plus Muse. A client id on any other
 * host is left for dynamic registration.
 *
 * `https://agent.meta.ai/oauth/client.json` is Muse's redirect alias. The
 * document itself lives at `https://muse.ai/oauth/client.json`, so that exact
 * alias is resolved to the Muse URL. `agent.meta.ai` is never fetched.
 */

const CIMD_HOSTS = new Set(["chatgpt.com", "claude.ai", "muse.ai"]);
const MUSE_DOCUMENT = "https://muse.ai/oauth/client.json";
const MUSE_ALIAS = "https://agent.meta.ai/oauth/client.json";
const MAX_DOCUMENT_BYTES = 5 * 1024;
const CACHE_SECONDS = 3600;

type ClientKv = {
	get(key: string): Promise<string | null>;
	put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
};

function kvFrom(env: unknown): ClientKv | null {
	if (!env || typeof env !== "object") return null;
	const kv = (env as { OAUTH_KV?: Partial<ClientKv> }).OAUTH_KV;
	if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return null;
	return kv as ClientKv;
}

/** The one URL that may be fetched for this client id, or null when it is not allowlisted. */
export function clientMetadataUrl(clientId: string): string | null {
	if (clientId === MUSE_ALIAS) return MUSE_DOCUMENT;
	let url: URL;
	try {
		url = new URL(clientId);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port) return null;
	if (url.pathname === "/" || url.pathname === "") return null;
	if (!CIMD_HOSTS.has(url.hostname)) return null;
	return clientId;
}

function validRedirectUri(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
	try {
		const url = new URL(value);
		if (url.hash || url.username || url.password) return false;
		if (url.protocol === "https:") return true;
		if (url.protocol === "http:") return url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
		return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(url.protocol) && !url.host;
	} catch {
		return false;
	}
}

async function readClientId(request: Request, url: URL): Promise<string | null> {
	const fromQuery = url.searchParams.get("client_id");
	if (fromQuery) return fromQuery;
	if (request.method !== "POST") return null;
	const body = await request.clone().text();
	if (body.length > 16_384) return null;
	const type = request.headers.get("content-type") ?? "";
	if (type.includes("application/json")) {
		try {
			const parsed: unknown = JSON.parse(body);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			const clientId = (parsed as { client_id?: unknown }).client_id;
			return typeof clientId === "string" ? clientId : null;
		} catch {
			return null;
		}
	}
	return new URLSearchParams(body).get("client_id");
}

async function remember(request: Request, env: unknown): Promise<void> {
	const kv = kvFrom(env);
	if (!kv) return;
	const url = new URL(request.url);
	if (url.pathname !== "/authorize" && url.pathname !== "/token") return;
	const clientId = await readClientId(request, url);
	if (!clientId || clientId.length > 2048) return;
	const metadataUrl = clientMetadataUrl(clientId);
	if (!metadataUrl) return;
	const key = `client:${clientId}`;
	if (await kv.get(key)) return;

	const response = await fetch(metadataUrl, {
		redirect: "manual",
		signal: AbortSignal.timeout(5_000),
		headers: { Accept: "application/json" },
	});
	if (!response.ok) return;
	const raw = await response.text();
	if (raw.length > MAX_DOCUMENT_BYTES) return;
	const data: unknown = JSON.parse(raw);
	if (!data || typeof data !== "object" || Array.isArray(data)) return;
	const document = data as Record<string, unknown>;
	if (document.client_id !== metadataUrl) return;
	if (document.token_endpoint_auth_method !== undefined && document.token_endpoint_auth_method !== "none") return;
	if (document.client_name !== undefined && (typeof document.client_name !== "string" || document.client_name.length > 120)) return;
	const redirects = document.redirect_uris;
	if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 20 || !redirects.every(validRedirectUri)) return;

	const record = {
		clientId,
		redirectUris: redirects,
		clientName: typeof document.client_name === "string" ? document.client_name : undefined,
		clientUri: typeof document.client_uri === "string" ? document.client_uri : undefined,
		logoUri: typeof document.logo_uri === "string" ? document.logo_uri : undefined,
		grantTypes: ["authorization_code", "refresh_token"],
		responseTypes: ["code"],
		tokenEndpointAuthMethod: "none",
		registrationDate: Math.floor(Date.now() / 1000),
	};
	await kv.put(key, JSON.stringify(record), { expirationTtl: CACHE_SECONDS });
}

/** Best effort. A failure leaves the library to answer an unknown client. */
export async function rememberClientMetadata(request: Request, env: unknown): Promise<void> {
	try {
		await remember(request, env);
	} catch {
		// The document was unreachable, oversized, or not the client it claims to be.
	}
}
