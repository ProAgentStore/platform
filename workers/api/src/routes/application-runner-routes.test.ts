/**
 * The Application Runner's settings route (#957, #1771, #1772). What a Runner does with applications is the Jobs app's: this file
 * only holds the settings the PAGS Runner keeps, and that standing auto-submit is not one of them.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../lib/auth.js";
import { realSchemaD1, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import { patchInstanceConfig } from "../lib/instance-config.js";
import { RUNNER_DEFAULTS, RUNNER_SETTINGS_KEY, mergeRunnerSettings } from "../lib/local-apply/policy.js";
import type { Env } from "../types.js";

vi.mock("../lib/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../lib/auth.js")>("../lib/auth.js");
	return { ...actual, requireUser: async () => ({ uid: "u1", roles: [] }) };
});

const { instanceRoutes } = await import("./instances.js");

let d1: RealSchemaD1;
const env = () => ({ DB: d1.DB }) as unknown as Env;

beforeEach(() => {
	d1 = realSchemaD1();
	d1.exec(`INSERT INTO users (id, github_login) VALUES ('u1', 'u1'), ('u2', 'u2')`);
	d1.exec(`INSERT INTO agents (id, owner_id, slug, name, config) VALUES ('runner-a', 'u1', 't957-runner', 'Job Application Runner', '{"capabilities":{"surfaces":[],"runtime":"local_apply"}}')`);
	d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id, status, config) VALUES ('ap', 'runner-a', 'u1', 'active', '{"runnerNode":"mac"}')`);
});
afterEach(() => d1.close());

async function call(method: string, path: string, body?: unknown) {
	const app = new Hono<{ Bindings: Env }>();
	app.route("/v1/instances", instanceRoutes);
	app.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 400) : c.json({ error: String(e) }, 500)));
	const res = await app.request(`/v1/instances${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env());
	// biome-ignore lint/suspicious/noExplicitAny: a JSON response read field by field in assertions.
	return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** A stored legacy policy, written where the old route did: the Runner must neutralise it. */
const storeLegacyAutoSubmit = async () => {
	const merged = mergeRunnerSettings(RUNNER_DEFAULTS, { allowDomains: ["example.com"] });
	if ("error" in merged) throw new Error(merged.error);
	const settings = { ...merged.settings, autoSubmit: { enabled: true, roles: ["engineer"], locations: [], exclude: [], minSalary: null, dailyCap: 1, acknowledgedAt: "2026-10-07T00:00:00.000Z" } };
	await patchInstanceConfig(env(), "ap", "u1", RUNNER_SETTINGS_KEY, settings);
};

describe("settings, access and cancel", () => {
	it("defaults to fill-and-review with auto-submit off, and refuses an API-key mode", async () => {
		const s = (await call("GET", "/ap/application-runner/settings")).body.settings;
		expect(s).toMatchObject({ engine: "claude", authMode: "machine", browserProfile: "isolated", workspace: "~/jobs", sources: { profile: "profile.md" }, autoSubmit: { enabled: false, dailyCap: 0 } });
		const bad = await call("PUT", "/ap/application-runner/settings", { authMode: "api-key" });
		expect(bad.status).toBe(400);
		expect(bad.body.error).toMatch(/never a provider API key/);
		expect((await call("PUT", "/ap/application-runner/settings", { allowDomains: ["https://x.com/path"] })).status).toBe(400);
	});
});

describe("standing auto-submit is not a Runner setting (#1771)", () => {
	const policy = { allowDomains: ["example.com"], autoSubmit: { enabled: true, roles: ["engineer"], dailyCap: 1 } };

	it("enabling is refused whatever is sent with it, and nothing is saved", async () => {
		for (const body of [policy, { ...policy, acknowledgeRealSubmissions: true }, { autoSubmit: { enabled: true }, acknowledgeRealSubmissions: true }]) {
			const res = await call("PUT", "/ap/application-runner/settings", body);
			expect(res).toMatchObject({ status: 400, body: { error: expect.stringMatching(/Jobs app/) } });
		}
		expect((await call("GET", "/ap/application-runner/settings")).body.settings.autoSubmit).toMatchObject({ enabled: false, acknowledgedAt: null });
	});

	it("a stored legacy policy can still be switched off, which clears its acknowledgement", async () => {
		await storeLegacyAutoSubmit();
		const off = await call("PUT", "/ap/application-runner/settings", { autoSubmit: { enabled: false } });
		expect(off).toMatchObject({ status: 200, body: { settings: { autoSubmit: { enabled: false, acknowledgedAt: null } } } });
	});
});
