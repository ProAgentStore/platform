/**
 * Adjust the discovery documents `@cloudflare/workers-oauth-provider` 0.8.1
 * serves, so a client that already connects to ProAppStore can read this
 * server the same way (#1732, #1733).
 *
 * The library names the bare protected-resource document after the origin.
 * Clients compare that field with the MCP URL they were given, which is
 * `https://<host>/mcp`. Path-specific documents stay as the library built
 * them, so a pinned `/mcp/i/…` or `/mcp/t/…` resource keeps its own name.
 *
 * The same library lists client-secret token methods before `none` and does
 * not advertise RFC 9207 `iss`. MCP clients are public. `/oauth/callback`
 * adds `iss`; this wrapper is what tells the client to expect it.
 *
 * It also remembers an allowlisted client-metadata document before the
 * library looks the client up (#1734). The library's own fetch stays off.
 */

import { rememberClientMetadata } from "./oauth-cimd.js";

type FetchLike<E> = {
	fetch(request: Request, env: E, ctx: ExecutionContext): Response | Promise<Response>;
};

const AUTH_METADATA = "/.well-known/oauth-authorization-server";
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

async function rewriteJson(response: Response, mutate: (meta: Record<string, unknown>) => Record<string, unknown>): Promise<Response> {
	const copy = response.clone();
	let meta: unknown;
	try {
		meta = await response.json();
	} catch {
		return copy;
	}
	if (!isRecord(meta)) return copy;
	const headers = new Headers(response.headers);
	headers.set("Content-Type", "application/json");
	return new Response(JSON.stringify(mutate(meta)), { status: response.status, headers });
}

export function withOauthDiscovery<E>(inner: FetchLike<E>): FetchLike<E> {
	return {
		async fetch(request, env, ctx) {
			await rememberClientMetadata(request, env);
			const response = await inner.fetch(request, env, ctx);
			if (request.method !== "GET" || response.status !== 200) return response;
			const type = response.headers.get("content-type") ?? "";
			if (!type.includes("application/json")) return response;
			const path = new URL(request.url).pathname;
			if (path === AUTH_METADATA) {
				return rewriteJson(response, (meta) => ({
					...meta,
					token_endpoint_auth_methods_supported: ["none"],
					authorization_response_iss_parameter_supported: true,
					client_id_metadata_document_supported: true,
				}));
			}
			if (path === RESOURCE_METADATA) {
				const origin = new URL(request.url).origin;
				return rewriteJson(response, (meta) => ({ ...meta, resource: `${origin}/mcp` }));
			}
			return response;
		},
	};
}

/** RFC 9207. The value is the authorization server's issuer, the origin. */
export function redirectWithIssuer(redirectTo: string, issuer: string): string {
	const url = new URL(redirectTo);
	url.searchParams.set("iss", issuer);
	return url.toString();
}
