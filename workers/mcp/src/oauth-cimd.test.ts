import { afterEach, describe, expect, it, vi } from "vitest";
import { clientMetadataUrl, rememberClientMetadata } from "./oauth-cimd.js";

const MUSE = "https://muse.ai/oauth/client.json";
const ALIAS = "https://agent.meta.ai/oauth/client.json";

function kv() {
	const store = new Map<string, string>();
	return {
		store,
		get: vi.fn(async (key: string) => store.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			store.set(key, value);
		}),
	};
}

const museDocument = {
	client_id: MUSE,
	client_name: "Muse",
	redirect_uris: ["https://muse.ai/api/hatch/oauth/callback"],
	token_endpoint_auth_method: "none",
};

describe("client metadata allowlist (#1734)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("fetches only the trusted document URL", () => {
		expect(clientMetadataUrl(MUSE)).toBe(MUSE);
		expect(clientMetadataUrl("https://claude.ai/oauth/client.json")).toBe("https://claude.ai/oauth/client.json");
		expect(clientMetadataUrl(ALIAS)).toBe(MUSE);
		expect(clientMetadataUrl("https://agent.meta.ai/oauth/other.json")).toBeNull();
		expect(clientMetadataUrl("https://muse.ai.evil.example/oauth/client.json")).toBeNull();
		expect(clientMetadataUrl("https://evil.example/oauth/client.json")).toBeNull();
		expect(clientMetadataUrl("https://user:pass@muse.ai/oauth/client.json")).toBeNull();
		expect(clientMetadataUrl("http://muse.ai/oauth/client.json")).toBeNull();
	});

	it("stores Muse's document for the library to find, including the agent.meta.ai alias", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(museDocument));
		const store = kv();
		const request = new Request(`https://mcp.proagentstore.online/authorize?client_id=${encodeURIComponent(ALIAS)}`);
		await rememberClientMetadata(request, { OAUTH_KV: store });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0]?.[0]).toBe(MUSE);
		expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
		const saved = JSON.parse(store.store.get(`client:${ALIAS}`) ?? "{}") as { clientId: string; tokenEndpointAuthMethod: string; redirectUris: string[] };
		expect(saved.clientId).toBe(ALIAS);
		expect(saved.tokenEndpointAuthMethod).toBe("none");
		expect(saved.redirectUris).toEqual(["https://muse.ai/api/hatch/oauth/callback"]);
	});

	it("does not fetch a client id on any other host", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		const store = kv();
		const request = new Request("https://mcp.proagentstore.online/authorize?client_id=https%3A%2F%2Fevil.example%2Foauth%2Fclient.json");
		await rememberClientMetadata(request, { OAUTH_KV: store });
		expect(fetch).not.toHaveBeenCalled();
		expect(store.put).not.toHaveBeenCalled();
	});

	it("does not follow a redirect or keep a document that names a different client", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302, headers: { Location: "https://evil.example/client.json" } }));
		const store = kv();
		await rememberClientMetadata(new Request(`https://mcp.proagentstore.online/authorize?client_id=${encodeURIComponent(MUSE)}`), { OAUTH_KV: store });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(store.put).not.toHaveBeenCalled();

		fetch.mockResolvedValue(Response.json({ ...museDocument, client_id: "https://evil.example/oauth/client.json" }));
		await rememberClientMetadata(new Request(`https://mcp.proagentstore.online/authorize?client_id=${encodeURIComponent(MUSE)}`), { OAUTH_KV: store });
		expect(store.put).not.toHaveBeenCalled();
	});

	it("reuses a stored client instead of fetching again", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		const store = kv();
		store.store.set(`client:${MUSE}`, "{\"clientId\":\"cached\"}");
		await rememberClientMetadata(new Request(`https://mcp.proagentstore.online/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: MUSE, grant_type: "authorization_code" }),
		}), { OAUTH_KV: store });
		expect(fetch).not.toHaveBeenCalled();
	});
});
