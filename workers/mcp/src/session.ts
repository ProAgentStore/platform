export interface McpSessionPayload {
	uid: string;
	roles: string[];
	iat: number;
	exp: number;
	/** The device the API bound the session to, when it did (`signSession`'s `did`). Carried unchanged when a session is re-minted (#1749). */
	did?: string;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
}

function unb64url(s: string): Uint8Array {
	const padded =
		s.replace(/-/g, "+").replace(/_/g, "/") +
		"==".slice(0, (4 - (s.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export async function verifyMcpSession(
	token: string,
	signingKey: string,
): Promise<McpSessionPayload | null> {
	const [data, sig] = token.split(".");
	if (!data || !sig) return null;
	const key = await hmacKey(signingKey);
	const valid = await crypto.subtle.verify(
		"HMAC",
		key,
		unb64url(sig),
		new TextEncoder().encode(data),
	);
	if (!valid) return null;
	let payload: McpSessionPayload;
	try {
		payload = JSON.parse(new TextDecoder().decode(unb64url(data)));
	} catch {
		return null;
	}
	if (payload.exp < Math.floor(Date.now() / 1000)) return null;
	return payload;
}

/**
 * The claims of a session this worker's signing key signed — EVEN IF it has expired (#1749). The one place that reads an expired session on purpose:
 * a refresh needs the owner's identity and roles to mint the next short session, and the signature is what proves they are ours. Never a way to
 * ACCEPT an expired session: callers that authenticate use {@link verifyMcpSession}, which still refuses it.
 */
export async function readMcpSessionClaims(token: string, signingKey: string): Promise<McpSessionPayload | null> {
	const [data, sig] = token.split(".");
	if (!data || !sig) return null;
	let valid = false;
	try {
		valid = await crypto.subtle.verify("HMAC", await hmacKey(signingKey), unb64url(sig), new TextEncoder().encode(data));
	} catch {
		return null;
	}
	if (!valid) return null;
	try {
		const payload = JSON.parse(new TextDecoder().decode(unb64url(data))) as McpSessionPayload;
		return typeof payload.uid === "string" && payload.uid && Array.isArray(payload.roles) ? payload : null;
	} catch {
		return null;
	}
}

function b64url(bytes: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Mint a session in the API's own format (`{uid, roles, iat, exp[, did]}` as `base64url(json).base64url(HMAC-SHA256)`), valid for `ttlSeconds`.
 * Used to give each OAuth access token its own SHORT embedded session (#1749); the claims come from a session this key already signed.
 */
export async function signMcpSession(claims: Pick<McpSessionPayload, "uid" | "roles" | "did">, signingKey: string, ttlSeconds: number): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const payload: McpSessionPayload = { uid: claims.uid, roles: claims.roles, iat: now, exp: now + ttlSeconds, ...(claims.did ? { did: claims.did } : {}) };
	const data = b64url(new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer);
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return `${data}.${b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))}`;
}

/**
 * The token an outside app's grant presents to the PAGS API (#1752). Same format as the API's `signAppGrantToken` (a copy: this worker cannot import the API):
 * a `typ`-pinned payload, so it is never a session, accepted only by the API's app-grant gate. The grant row, not this token, decides whether it still works.
 */
export interface AppGrantTokenClaims {
	gid: string;
	uid: string;
	instanceId: string;
	/** `fas:<appId>`. */
	app: string;
}

export async function signAppGrantToken(claims: AppGrantTokenClaims, signingKey: string, ttlSeconds: number): Promise<string> {
	const payload = { typ: "app-grant", ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
	const data = b64url(new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer);
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return `${data}.${b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))}`;
}
