/**
 * #953 end to end, deterministically: Job Search Scout → Connection → Application Tailor →
 * Application Runner → status written back to the lead. Over the real schema and the real code
 * at every step — the finding save (`reviewFinding`), the Scout's triage and record handlers, the
 * connection outbox with its dead letters and replay, the Tailor, the Runner, the submit gate and
 * the lead writeback. Faked: the relay to the owner's machine (no CLI, no browser, no model key,
 * no real job site — the runner's answers are scripted), and the Scout's Durable Object storage,
 * an in-memory map behind the REAL `agent-do-storage-routes` handlers.
 */
import { Hono } from "hono";
import { completeRunnerBatch } from "../lib/local-apply/__fixtures__/status.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRecord, insertRecord, queryRecords, triageJobLead, writeJobLeadApplication } from "../agent-do-storage-routes.js";
import type { CollectionRecord } from "../agent-storage-types.js";
import { HttpError } from "../lib/auth.js";
import { realSchemaD1, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import { JOB_LEAD_APPLY_EVENT } from "../lib/job-lead-triage.js";
import type { Env } from "../types.js";

vi.mock("../lib/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../lib/auth.js")>("../lib/auth.js");
	return { ...actual, requireUser: async () => ({ uid: "u1", roles: [] }) };
});
const { getBoundRunnerConn } = vi.hoisted(() => ({ getBoundRunnerConn: vi.fn() }));
vi.mock("../lib/runner-client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/runner-client.js")>()), getBoundRunnerConn }));

const { instanceRoutes } = await import("./instances.js");

let d1: RealSchemaD1;
let sent: Array<{ path: string; body: Record<string, unknown> }>;
let answers: Record<string, { status: number; body: unknown }>;
const relay = {
	idFromName: (n: string) => n,
	get: () => ({
		fetch: async (req: Request) => {
			const cmd = (await req.json()) as { path: string; body: string | Record<string, unknown> };
			const body = typeof cmd.body === "string" ? JSON.parse(cmd.body) : (cmd.body ?? {});
			sent.push({ path: cmd.path, body });
			const a = answers[cmd.path] ?? { status: 404, body: { error: "unknown path" } };
			return new Response(JSON.stringify(cmd.path === "/local-apply/status" && a.status === 200 ? completeRunnerBatch(a.body, body.afterSeq) : a.body), { status: a.status });
		},
	}),
};

/** The Scout's `job_leads`, behind the real storage-route handlers. */
let leads: Map<string, CollectionRecord>;
let nextId = 0;
const engine = {
	recordInsert: async (_c: string, data: Record<string, unknown>) => {
		const rec = { id: `lead-${++nextId}`, collection: "job_leads", data, createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-07T00:00:00Z" } as CollectionRecord;
		leads.set(rec.id, rec);
		return rec;
	},
	recordGet: async (_c: string, id: string) => leads.get(id) ?? null,
	recordUpdate: async (_c: string, id: string, patch: Record<string, unknown>) => {
		const r = leads.get(id);
		if (!r) return null;
		const next = { ...r, data: { ...r.data, ...patch }, updatedAt: new Date().toISOString() };
		leads.set(id, next);
		return next;
	},
	recordQuery: async (_c: string, o: { where?: Record<string, unknown>; limit?: number; offset?: number } = {}) => {
		const all = [...leads.values()].filter((r) => !o.where || Object.entries(o.where).every(([k, v]) => r.data[k] === v));
		const offset = o.offset ?? 0;
		return { records: all.slice(offset, offset + (o.limit ?? 50)), total: all.length };
	},
};
const agentDO = {
	idFromName: (n: string) => n,
	get: (id: string) => ({
		fetch: async (req: Request) => {
			const url = new URL(req.url);
			const p = url.pathname;
			if (p === "/memory") return Response.json({ memory: [] });
			if (id === "scout") {
				if (p === "/collections/job_leads/records" && req.method === "GET") return queryRecords(engine as never, "job_leads", url);
				if (p === "/collections/job_leads/records" && req.method === "POST") return insertRecord(engine as never, "job_leads", req);
				if (/^\/collections\/job_leads\/records\/[^/]+$/.test(p)) return getRecord(engine as never, "job_leads", p.split("/")[4]);
				if (/^\/job-leads\/[^/]+\/triage$/.test(p)) return triageJobLead(engine as never, p.split("/")[2], req);
				if (/^\/job-leads\/[^/]+\/application$/.test(p)) return writeJobLeadApplication(engine as never, p.split("/")[2], req);
			}
			return Response.json({ ok: true }, { status: 201 });
		},
	}),
};
const env = () => ({ DB: d1.DB, RELAY: relay, AGENT: agentDO }) as unknown as Env;

async function call(method: string, path: string, body?: unknown) {
	const app = new Hono<{ Bindings: Env }>();
	app.route("/v1/instances", instanceRoutes);
	app.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 400) : c.json({ error: String(e) }, 500)));
	const res = await app.request(`/v1/instances${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env());
	// biome-ignore lint/suspicious/noExplicitAny: a JSON response read field by field in assertions.
	return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const FINDINGS = [
	{ title: "Staff Engineer", url: "https://jobs.example.com/staff-engineer", evidence: "Staff Engineer — Globex, Sydney", fields: { company: "Globex", location: "Sydney", source: "example-board" } },
	// The SAME posting found again through a tracking link — saved as its own record, but one job.
	{ title: "Staff Engineer", url: "https://jobs.example.com/staff-engineer/?utm_source=newsletter", evidence: "Staff Engineer — Globex", fields: { company: "Globex", location: "Sydney", source: "newsletter" } },
];

beforeEach(() => {
	d1 = realSchemaD1();
	leads = new Map();
	nextId = 0;
	d1.exec(`INSERT INTO users (id, github_login) VALUES ('u1', 'u1')`);
	d1.exec(`INSERT INTO agents (id, owner_id, slug, name, config) VALUES
	  ('scout-a', 'u1', 't953-scout', 'Job Search Scout', '{"capabilities":{"surfaces":[],"runtime":"local_browser"}}'),
	  ('tailor-a', 'u1', 't953-tailor', 'Application Tailor', '{"capabilities":{"surfaces":[],"runtime":"local_artifact"}}'),
	  ('runner-a', 'u1', 't953-runner', 'Job Application Runner', '{"capabilities":{"surfaces":[],"runtime":"local_apply"}}')`);
	d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id, status, config) VALUES
	  ('scout', 'scout-a', 'u1', 'active', '{}'), ('t1', 'tailor-a', 'u1', 'active', '{"runnerNode":"mac"}'), ('ap', 'runner-a', 'u1', 'active', '{"runnerNode":"mac"}')`);
	d1.exec(`INSERT INTO instance_runtime_nodes (instance_id, user_id, runner_node, endpoint_url, runner_version, status, last_seen_at) VALUES
	  ('t1', 'u1', 'mac', 'relay://', '0.6.0', 'online', '2026-10-07 00:00:00'), ('ap', 'u1', 'mac', 'relay://', '0.6.0', 'online', '2026-10-07 00:00:00')`);
	d1.exec(`INSERT INTO agent_connections (id, user_id, source_instance_id, event_type, target_instance_id, action, config, enabled) VALUES
	  ('c-lead', 'u1', 'scout', '${JOB_LEAD_APPLY_EVENT}', 't1', 'generate_application_materials', '{}', 1),
	  ('c-ready', 'u1', 't1', 'job.application.materials_ready', 'ap', 'start_application_fill', '{}', 1)`);
	// A finished Scout research run with two findings, waiting for the owner's review.
	d1.DB.prepare(
		`INSERT INTO local_browser_runs (id, instance_id, user_id, request_id, objective, status, policy, result, created_at, updated_at)
		 VALUES ('run-1', 'scout', 'u1', 'req-1', 'Staff roles in Sydney', 'completed', ?1, ?2, 1, 1)`,
	)
		.bind(
			JSON.stringify({ collection: { name: "job_leads", keyField: "url" }, limits: { maxMinutes: 15, maxPages: 30, maxActions: 200, maxConcurrent: 1 } }),
			JSON.stringify({ runId: "run-1", outcome: "completed", findings: FINDINGS, sourceFailures: [], summary: "2 found", traceId: "run-1", engineAuth: "machine-login" }),
		)
		.run();
	getBoundRunnerConn.mockReset();
	getBoundRunnerConn.mockImplementation(async (_env: unknown, instanceId: string) => ({ runnerNode: "mac", instanceId, userId: "u1", relayName: `${instanceId}:node:mac`, endpointUrl: "relay://", token: "", env: {} }));
	answers = { "/local-artifact/run": { status: 202, body: { status: "running" } }, "/local-apply/run": { status: 202, body: { status: "running" } } };
	sent = [];
});
afterEach(() => d1.close());

describe("#953: Scout → Connection → Application Runner → status writeback", () => {
	it("a late or repeated status writeback never overwrites a newer one on the lead", async () => {
		await call("POST", "/scout/local-browser/runs/run-1/findings/0/save");
		const post = (version: number, status: string) =>
			agentDO.get("scout").fetch(new Request("https://agent/job-leads/lead-1/application", { method: "POST", body: JSON.stringify({ application_id: "app-1", lead_version: 1, status, version }) }));
		await post(3, "filling");
		await post(2, "materials_ready");
		await post(3, "materials_ready");
		expect(leads.get("lead-1")?.data).toMatchObject({ application_status: "filling", application_version: 3 });
		expect(leads.get("lead-1")?.data.status).toBeUndefined();
	});
});

describe("#953: the submission policy", () => {
	it("auto-submit cannot be enabled on the Runner: it is the Jobs app's rule (#1771)", async () => {
		const bare = await call("PUT", "/ap/application-runner/settings", { autoSubmit: { enabled: true } });
		expect(bare.status).toBe(400);
		expect(bare.body.error).toMatch(/Jobs app/);
		const full = await call("PUT", "/ap/application-runner/settings", { allowDomains: ["example.com"], autoSubmit: { enabled: true, roles: ["engineer"], dailyCap: 1 }, acknowledgeRealSubmissions: true });
		expect(full.status).toBe(400);
		expect((await call("GET", "/ap/application-runner/settings")).body.settings.autoSubmit.enabled).toBe(false);
	});
});
