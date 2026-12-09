/**
 * Application Tailor settings (#956) over the real schema. The tailoring runs themselves are the Jobs queue's (#1770, #1772).
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../lib/auth.js";
import { realSchemaD1, type RealSchemaD1 } from "../lib/d1-sqlite.js";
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
	d1.exec(`INSERT INTO agents (id, owner_id, slug, name, config) VALUES ('tailor-a', 'u1', 't956-tailor', 'Application Tailor', '{"capabilities":{"surfaces":[],"runtime":"local_artifact"}}')`);
	d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id, status, config) VALUES ('t1', 'tailor-a', 'u1', 'active', '{"runnerNode":"mac"}'), ('other', 'tailor-a', 'u2', 'active', '{}')`);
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

describe("settings and access", () => {
	it("defaults to ~/jobs with machine sign-in, and patches", async () => {
		expect((await call("GET", "/t1/application-tailor/settings")).body.settings).toEqual({ engine: "claude", authMode: "machine", workspace: "~/jobs", sources: { resume: "resume.md", profile: "profile.md" }, retainDays: 0, maxMinutes: 10, stallMinutes: null });
		const put = await call("PUT", "/t1/application-tailor/settings", { engine: "codex", sources: { answers: "answers/screening.md" }, retainDays: 30 });
		expect(put.body.settings).toMatchObject({ engine: "codex", sources: { resume: "resume.md", profile: "profile.md", answers: "answers/screening.md" }, retainDays: 30 });
		const row = await d1.DB.prepare("SELECT config FROM agent_instances WHERE id = 't1'").first<{ config: string }>();
		expect(JSON.parse(row!.config)).toMatchObject({ runnerNode: "mac", applicationTailor: { engine: "codex" } });
	});

	it("a removed source stays removed on the next read, and other sources keep their value (#1567)", async () => {
		const put = await call("PUT", "/t1/application-tailor/settings", { sources: { profile: null, answers: "answers/screening.md" } });
		expect(put.body.settings.sources).toEqual({ resume: "resume.md", answers: "answers/screening.md" });
		expect((await call("GET", "/t1/application-tailor/settings")).body.settings.sources).toEqual({ resume: "resume.md", answers: "answers/screening.md" });
		// A later unrelated patch must not bring it back either.
		expect((await call("PUT", "/t1/application-tailor/settings", { retainDays: 5 })).body.settings.sources).toEqual({ resume: "resume.md", answers: "answers/screening.md" });
		// Removing every source also sticks.
		await call("PUT", "/t1/application-tailor/settings", { sources: { resume: "", answers: null } });
		expect((await call("GET", "/t1/application-tailor/settings")).body.settings.sources).toEqual({});
	});

	it.each([
		[{ authMode: "api-key" }, /never on a provider API key/],
		[{ workspace: "/etc" }, /under the home folder/],
		[{ workspace: "~/../etc" }, /under the home folder/],
		[{ sources: { resume: "../.ssh/id_rsa" } }, /inside the workspace/],
		[{ sources: { resume: "applications/x/resume.md" } }, /generated material/],
		[{ retainDays: -1 }, /retainDays/],
	])("refuses %j", async (patch, msg) => {
		const r = await call("PUT", "/t1/application-tailor/settings", patch);
		expect(r.status).toBe(400);
		expect(r.body.error).toMatch(msg);
	});
});
