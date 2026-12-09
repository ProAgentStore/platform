/** #1772: the Jobs-queue runs of an instance and the owner-triggered legacy move, over the real schema. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../lib/auth.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import type { Env } from "../types.js";

vi.mock("../lib/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../lib/auth.js")>("../lib/auth.js");
	return { ...actual, requireUser: async () => ({ uid: "u1", roles: [] }) };
});
const migrate = vi.hoisted(() => vi.fn(async (_env: unknown, who: { instanceId: string }, opts: { dryRun: boolean }) => ({ dryRun: opts.dryRun, instanceId: who.instanceId, found: 0, missingGrants: [], applications: [], migrated: 0, kept: 0, failed: 0, board: "b" })));
vi.mock("../lib/application-pipeline/legacy-migration.js", async (orig) => ({ ...(await orig<typeof import("../lib/application-pipeline/legacy-migration.js")>()), migrateLegacyApplications: migrate }));

const { instanceRoutes } = await import("./instances.js");

let d1: RealSchemaD1;
const call = async (method: string, path: string, body?: unknown) => {
	const app = new Hono<{ Bindings: Env }>();
	app.route("/v1/instances", instanceRoutes);
	app.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 400) : c.json({ error: String(e) }, 500)));
	const res = await app.request(`/v1/instances${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, { DB: d1.DB } as unknown as Env);
	// biome-ignore lint/suspicious/noExplicitAny: a JSON response read field by field in assertions.
	return { status: res.status, body: (await res.json()) as Record<string, any> };
};

beforeEach(() => {
	migrate.mockClear();
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["tailor"] });
	d1.exec(`INSERT INTO users (id, github_login) VALUES ('u2', 'u2')`);
	d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id) VALUES ('theirs', 'agent-1', 'u2')`);
});
afterEach(() => d1.close());

describe("GET /:instanceId/jobs-pipeline", () => {
	it("lists this instance's runs with their Jobs links, newest first, and counts the legacy applications", async () => {
		d1.exec(`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, lead, created_at, updated_at) VALUES ('old', 'tailor', 'u1', 's', 'l', 1, 'k', '{}', 1, 1)`);
		const out = await call("GET", "/tailor/jobs-pipeline");
		expect(out.status).toBe(200);
		expect(out.body).toMatchObject({ board: "https://jobs.proappstore.online/#/applications", runs: [], legacyApplications: 1 });
	});

	it("is the owner's: another owner's instance is a 404", async () => {
		expect((await call("GET", "/theirs/jobs-pipeline")).status).toBe(404);
	});
});

describe("POST /:instanceId/jobs-pipeline/migrate-legacy", () => {
	it("is a dry run unless told otherwise", async () => {
		const out = await call("POST", "/tailor/jobs-pipeline/migrate-legacy", {});
		expect(out.status).toBe(200);
		expect(migrate).toHaveBeenCalledWith(expect.anything(), { userId: "u1", instanceId: "tailor" }, { dryRun: true });
		await call("POST", "/tailor/jobs-pipeline/migrate-legacy");
		expect(migrate).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { dryRun: true });
	});

	it("a real run without the exact confirmation is refused and moves nothing", async () => {
		for (const body of [{ dry_run: false }, { dry_run: false, confirm: "yes" }]) {
			const out = await call("POST", "/tailor/jobs-pipeline/migrate-legacy", body);
			expect(out.status).toBe(400);
			expect(out.body.error).toMatch(/migrate_legacy_applications/);
		}
		expect(migrate).not.toHaveBeenCalled();
	});

	it("a real run with the confirmation moves, as that instance", async () => {
		const out = await call("POST", "/tailor/jobs-pipeline/migrate-legacy", { dry_run: false, confirm: "migrate_legacy_applications" });
		expect(out.status).toBe(200);
		expect(migrate).toHaveBeenCalledWith(expect.anything(), { userId: "u1", instanceId: "tailor" }, { dryRun: false });
	});

	it("another owner's instance is a 404 and moves nothing", async () => {
		expect((await call("POST", "/theirs/jobs-pipeline/migrate-legacy", { dry_run: false, confirm: "migrate_legacy_applications" })).status).toBe(404);
		expect(migrate).not.toHaveBeenCalled();
	});
});
