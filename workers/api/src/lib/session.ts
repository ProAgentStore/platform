import type { SessionPayload } from "../types.js";

const THIRTY_DAYS = 30 * 24 * 60 * 60;

async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

function b64url(buf: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(buf)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function unb64url(s: string): Uint8Array {
	const padding = "=".repeat((4 - (s.length % 4)) % 4);
	const padded =
		s.replace(/-/g, "+").replace(/_/g, "/") + padding;
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export async function signSession(
	uid: string,
	signingKey: string,
	opts?: { roles?: string[]; ttl?: number; did?: string; scope?: "runner" },
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const payload: SessionPayload = {
		uid,
		roles: opts?.roles ?? ["user"],
		iat: now,
		exp: now + (opts?.ttl ?? THIRTY_DAYS),
		...(opts?.did ? { did: opts.did } : {}),
		...(opts?.scope === "runner" ? { scope: "runner" as const } : {}),
	};
	const data = b64url(
		new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer,
	);
	const key = await hmacKey(signingKey);
	const sig = b64url(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)),
	);
	return `${data}.${sig}`;
}

/**
 * A short-lived, instance-scoped token for the WebSocket relay handshake. Unlike
 * the account session JWT (30-day, full API authority), this grants ONLY the
 * ability to connect the relay for one instance and expires in minutes — so a
 * leaked relay URL (edge logs, support bundle) can't be replayed into account
 * takeover or machine control.
 */
export interface RelayToken {
	typ: "relay";
	instanceId: string;
	uid: string;
	exp: number;
}

const RELAY_TTL = 10 * 60; // only needs to be valid at the WS handshake

export async function signRelayToken(
	instanceId: string,
	uid: string,
	signingKey: string,
): Promise<{ token: string; exp: number }> {
	const exp = Math.floor(Date.now() / 1000) + RELAY_TTL;
	const token = await signPayload<RelayToken>({ typ: "relay", instanceId, uid, exp }, signingKey);
	return { token, exp };
}

export async function verifyRelayToken(token: string, signingKey: string): Promise<RelayToken | null> {
	const p = await verifyPayload<RelayToken>(token, signingKey);
	if (p?.typ !== "relay" || typeof p.exp !== "number" || !p.instanceId || !p.uid) return null;
	if (p.exp < Math.floor(Date.now() / 1000)) return null;
	return p;
}

/**
 * A short-lived, agent-scoped token for the CHAT WebSocket handshake — the same
 * argument as {@link RelayToken}, applied to the other WS door (#317).
 *
 * The browser `WebSocket` constructor takes no headers, so something must ride in
 * the URL; a URL is the least private part of a request (history, `Referer`, proxy
 * and CDN access logs, error reporters, anything that screenshots a link). What
 * rides there should therefore be the SMALLEST credential that can do the job: one
 * agent's chat socket for minutes, rather than the 30-day account session that
 * opens every route on the account.
 */
export interface ChatToken {
	typ: "chat";
	/** The RESOLVED agent id (`:id` may be a slug) this socket may be opened for. */
	agentId: string;
	uid: string;
	exp: number;
}

const CHAT_TTL = 5 * 60; // only needs to survive the handshake; minted per (re)connect

export async function signChatToken(
	agentId: string,
	uid: string,
	signingKey: string,
): Promise<{ token: string; exp: number }> {
	const exp = Math.floor(Date.now() / 1000) + CHAT_TTL;
	const token = await signPayload<ChatToken>({ typ: "chat", agentId, uid, exp }, signingKey);
	return { token, exp };
}

export async function verifyChatToken(token: string, signingKey: string): Promise<ChatToken | null> {
	const p = await verifyPayload<ChatToken>(token, signingKey);
	if (p?.typ !== "chat" || typeof p.exp !== "number" || !p.agentId || !p.uid) return null;
	if (p.exp < Math.floor(Date.now() / 1000)) return null;
	return p;
}

/**
 * The credential a job-lead decision push carries for its Apply / Skip buttons (#1602). The service
 * worker holds no session (the API takes a Bearer header only), so each button gets its own token:
 * bound to (user, instance, lead, lifecycle version, action) and good for hours, not days. It is
 * single-use because the decision it makes bumps the lead's `lifecycle_version`, and the triage it
 * calls is compare-and-set on that version — a replay, or the other button after one was pressed, is
 * refused as stale. It names ids only, never anything about the job.
 */
export interface LeadActionToken {
	typ: "lead-action";
	uid: string;
	instanceId: string;
	leadId: string;
	version: number;
	action: "apply" | "skip";
	exp: number;
}

const LEAD_ACTION_TTL = 6 * 60 * 60;

export async function signLeadActionToken(claims: Omit<LeadActionToken, "typ" | "exp">, signingKey: string): Promise<string> {
	return signPayload<LeadActionToken>({ typ: "lead-action", ...claims, exp: Math.floor(Date.now() / 1000) + LEAD_ACTION_TTL }, signingKey);
}

export async function verifyLeadActionToken(token: string, signingKey: string): Promise<LeadActionToken | null> {
	const p = await verifyPayload<LeadActionToken>(token, signingKey);
	if (p?.typ !== "lead-action" || typeof p.exp !== "number" || p.exp < Math.floor(Date.now() / 1000)) return null;
	if (!p.uid || !p.instanceId || !p.leadId || !Number.isInteger(p.version) || (p.action !== "apply" && p.action !== "skip")) return null;
	return p;
}

/**
 * The credential an outside app's OAuth grant carries (#1752). NOT a session: it has a `typ`, so `verifySession` refuses it everywhere, and the only code that
 * accepts it is `app-grant-gate.ts`, which lets it reach two routes on one instance. The MCP worker signs it (same key) into the grant it issues and re-signs
 * it, short-lived, on every access token; the platform still checks the grant row (revoked? cap?) on every call.
 */
export interface AppGrantToken {
	typ: "app-grant";
	/** `instance_app_grants.id`. */
	gid: string;
	uid: string;
	instanceId: string;
	/** `fas:<appId>`. */
	app: string;
	exp: number;
}

export async function signAppGrantToken(claims: Omit<AppGrantToken, "typ" | "exp">, signingKey: string, ttlSeconds: number): Promise<string> {
	return signPayload<AppGrantToken>({ typ: "app-grant", ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds }, signingKey);
}

/** The claims of a validly signed app-grant token, expired or not: the gate answers an expired one 401 and a forged or other one not at all. */
export async function readAppGrantToken(token: string, signingKey: string): Promise<AppGrantToken | null> {
	const p = await verifyPayload<AppGrantToken>(token, signingKey);
	if (p?.typ !== "app-grant" || typeof p.exp !== "number") return null;
	if (!p.gid || !p.uid || !p.instanceId || !p.app) return null;
	return p;
}

/** Sign an arbitrary JSON payload (e.g. OAuth `state`) with the same HMAC. */
export async function signPayload<T>(payload: T, signingKey: string): Promise<string> {
	const data = b64url(
		new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer,
	);
	const key = await hmacKey(signingKey);
	const sig = b64url(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)),
	);
	return `${data}.${sig}`;
}

/** Verify + decode a payload produced by signPayload. Null if tampered/garbage. */
export async function verifyPayload<T>(
	token: string,
	signingKey: string,
): Promise<T | null> {
	const [data, sig] = token.split(".");
	if (!data || !sig) return null;
	try {
		const key = await hmacKey(signingKey);
		const valid = await crypto.subtle.verify(
			"HMAC",
			key,
			unb64url(sig),
			new TextEncoder().encode(data),
		);
		if (!valid) return null;
		return JSON.parse(new TextDecoder().decode(unb64url(data))) as T;
	} catch {
		return null;
	}
}

export async function verifySession(
	token: string,
	signingKey: string,
): Promise<SessionPayload | null> {
	const [data, sig] = token.split(".");
	if (!data || !sig) return null;
	try {
		const key = await hmacKey(signingKey);
		const valid = await crypto.subtle.verify(
			"HMAC",
			key,
			unb64url(sig),
			new TextEncoder().encode(data),
		);
		if (!valid) return null;
		const payload = JSON.parse(
			new TextDecoder().decode(unb64url(data)),
		) as SessionPayload & { typ?: unknown };
		// Type-pin: other tokens are signed with the SAME key and carry uid+exp — the two WS
		// handshake tokens (relay + chat, both deliberately placed in a WS URL query → edge
		// logs) and a connector-OAuth `state` ({uid,exp} → via Google + browser history). Without
		// this check verifySession would accept them as a full account session (takeover via a
		// leaked URL). A real session ALWAYS has a roles[] and NEVER a `typ`; nothing else does.
		if (payload.typ !== undefined || !Array.isArray(payload.roles)) return null;
		if (payload.exp < Math.floor(Date.now() / 1000)) return null;
		return payload;
	} catch {
		return null;
	}
}
