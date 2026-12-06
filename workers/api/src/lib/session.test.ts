import { describe, expect, it } from "vitest";
import { signSession, verifySession, signRelayToken, verifyRelayToken, signChatToken, verifyChatToken, signPayload } from "./session.js";

const SECRET = "test-secret-key-for-hmac-signing";

describe("relay token", () => {
	it("signs + verifies an instance-scoped relay token", async () => {
		const { token } = await signRelayToken("inst-1", "user-1", SECRET);
		const p = await verifyRelayToken(token, SECRET);
		expect(p?.instanceId).toBe("inst-1");
		expect(p?.uid).toBe("user-1");
		expect(p?.typ).toBe("relay");
	});

	it("rejects a full account session JWT (no relay typ)", async () => {
		const account = await signSession("user-1", SECRET);
		expect(await verifyRelayToken(account, SECRET)).toBeNull();
	});

	it("rejects an expired relay token", async () => {
		const expired = await signPayload({ typ: "relay", instanceId: "i", uid: "u", exp: 1 }, SECRET);
		expect(await verifyRelayToken(expired, SECRET)).toBeNull();
	});

	it("rejects a wrong signing key", async () => {
		const { token } = await signRelayToken("inst-1", "user-1", SECRET);
		expect(await verifyRelayToken(token, "other-key")).toBeNull();
	});
});

describe("chat token", () => {
	it("signs + verifies an agent-scoped chat token", async () => {
		const { token } = await signChatToken("agent-1", "user-1", SECRET);
		const p = await verifyChatToken(token, SECRET);
		expect(p?.agentId).toBe("agent-1");
		expect(p?.uid).toBe("user-1");
		expect(p?.typ).toBe("chat");
	});

	// THE point of #317: the thing that used to open this socket must no longer open it.
	it("rejects a full account session JWT", async () => {
		const account = await signSession("user-1", SECRET);
		expect(await verifyChatToken(account, SECRET)).toBeNull();
	});

	it("rejects a relay token (right shape, wrong door)", async () => {
		const { token } = await signRelayToken("inst-1", "user-1", SECRET);
		expect(await verifyChatToken(token, SECRET)).toBeNull();
	});

	it("rejects an expired chat token", async () => {
		const expired = await signPayload({ typ: "chat", agentId: "a", uid: "u", exp: 1 }, SECRET);
		expect(await verifyChatToken(expired, SECRET)).toBeNull();
	});

	it("rejects a wrong signing key", async () => {
		const { token } = await signChatToken("agent-1", "user-1", SECRET);
		expect(await verifyChatToken(token, "other-key")).toBeNull();
	});

	it("expires in minutes, not the account session's 30 days", async () => {
		const { exp } = await signChatToken("agent-1", "user-1", SECRET);
		const ttl = exp - Math.floor(Date.now() / 1000);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(10 * 60);
	});
});

describe("session", () => {
	it("signs and verifies a session", async () => {
		const token = await signSession("user-123", SECRET);
		const payload = await verifySession(token, SECRET);
		expect(payload).not.toBeNull();
		expect(payload?.uid).toBe("user-123");
		expect(payload?.roles).toEqual(["user"]);
	});

	it("includes custom roles", async () => {
		const token = await signSession("creator-1", SECRET, {
			roles: ["user", "creator"],
		});
		const payload = await verifySession(token, SECRET);
		expect(payload?.roles).toEqual(["user", "creator"]);
	});

	it("rejects tampered token", async () => {
		const token = await signSession("user-123", SECRET);
		const [data, sig] = token.split(".");
		const tampered = `${data}a.${sig}`;
		const payload = await verifySession(tampered, SECRET);
		expect(payload).toBeNull();
	});

	it("rejects malformed tokens without throwing", async () => {
		await expect(verifySession("not-base64.not-base64", SECRET)).resolves.toBeNull();
	});

	it("rejects wrong signing key", async () => {
		const token = await signSession("user-123", SECRET);
		const payload = await verifySession(token, "wrong-key");
		expect(payload).toBeNull();
	});

	it("rejects expired token", async () => {
		const token = await signSession("user-123", SECRET, { ttl: -1 });
		const payload = await verifySession(token, SECRET);
		expect(payload).toBeNull();
	});

	// Security: other tokens are signed with the SAME key and carry uid+exp. verifySession
	// must NOT accept them as a full account session (a leaked relay URL / OAuth state → takeover).
	it("rejects a relay token (same key, but typ:relay + no roles[])", async () => {
		const { token } = await signRelayToken("inst-1", "victim", SECRET);
		expect(await verifySession(token, SECRET)).toBeNull();
	});

	it("rejects a chat token (same key, lives in a WS URL → edge logs)", async () => {
		const { token } = await signChatToken("agent-1", "victim", SECRET);
		expect(await verifySession(token, SECRET)).toBeNull();
	});

	it("rejects a connector-OAuth state payload (uid+exp, no roles[])", async () => {
		const state = await signPayload({ uid: "victim", exp: Math.floor(Date.now() / 1000) + 600 }, SECRET);
		expect(await verifySession(state, SECRET)).toBeNull();
	});

	it("rejects any token bearing a typ marker even if it has roles[]", async () => {
		const weird = await signPayload({ typ: "relay", uid: "victim", roles: ["user"], exp: Math.floor(Date.now() / 1000) + 600 }, SECRET);
		expect(await verifySession(weird, SECRET)).toBeNull();
	});

	it("respects custom TTL", async () => {
		const token = await signSession("user-123", SECRET, { ttl: 3600 });
		const payload = await verifySession(token, SECRET);
		expect(payload).not.toBeNull();
		if (!payload) throw new Error("verifySession returned null for a token it just signed");
		expect(payload.exp - payload.iat).toBe(3600);
	});
});

/**
 * #1749: the MCP worker re-mints the PAGS session embedded in every OAuth token (`workers/mcp/src/session.ts` `signMcpSession`), because it cannot import this
 * module. These tests build a token the way that copy does — `base64url(JSON{uid, roles, iat, exp[, did]}).base64url(HMAC-SHA256)` — and hold THIS verifier to
 * accepting it, so the two copies cannot drift apart unnoticed. If `verifySession`'s rules change, the MCP copy has to change with it.
 */
describe("a session minted by the MCP worker's copy of the signer", () => {
	const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	async function mint(claims: Record<string, unknown>, key = SECRET): Promise<string> {
		const data = b64url(new TextEncoder().encode(JSON.stringify(claims)).buffer as ArrayBuffer);
		const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		return `${data}.${b64url(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(data)))}`;
	}
	const now = () => Math.floor(Date.now() / 1000);

	it("is accepted, with the owner's identity, roles and device binding intact", async () => {
		const p = await verifySession(await mint({ uid: "google:synthetic-1", roles: ["user", "admin"], iat: now(), exp: now() + 3900, did: "device-1" }), SECRET);
		expect(p).toMatchObject({ uid: "google:synthetic-1", roles: ["user", "admin"], did: "device-1" });
	});
	it("is refused once its short lifetime ends, with a wrong key, or without roles", async () => {
		expect(await verifySession(await mint({ uid: "u", roles: ["user"], iat: now() - 7200, exp: now() - 1 }), SECRET)).toBeNull();
		expect(await verifySession(await mint({ uid: "u", roles: ["user"], iat: now(), exp: now() + 3600 }, "another-key"), SECRET)).toBeNull();
		expect(await verifySession(await mint({ uid: "u", iat: now(), exp: now() + 3600 }), SECRET)).toBeNull();
	});
	it("a token typed as something else (relay, chat, connector state) is still not a session", async () => {
		expect(await verifySession(await mint({ typ: "relay", uid: "u", roles: ["user"], exp: now() + 3600 }), SECRET)).toBeNull();
	});
});
