/**
 * The Applications control surface (#958) over the real schema: the routes the console tab AND the
 * typed MCP tools call (`workers/mcp/src/instance-tools/applications.ts` posts the same bodies to
 * them — its own test holds that), over one service. Faked:
 * the relay/runner seam, and the Scout's Durable Object — whose triage and record reads are the REAL
 * `agent-do-storage-routes` handlers over an in-memory record store.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRecord, queryRecords, triageJobLead } from "../agent-do-storage-routes.js";
import { HttpError } from "../lib/auth.js";
import { realSchemaD1, type RealSchemaD1 } from "../lib/d1-sqlite.js";
import { JOB_LEAD_APPLY_EVENT } from "../lib/job-lead-triage.js";
import { RECONCILE_LIMIT } from "../lib/applications/application-board.js";
import { markDecisionsApplied, pendingAnswersFor } from "../lib/owner-decisions.js";
import type { Env } from "../types.js";
import { patchInstanceConfig } from "../lib/instance-config.js";
import { RUNNER_DEFAULTS, RUNNER_SETTINGS_KEY, mergeRunnerSettings } from "../lib/local-apply/policy.js";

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
			return new Response(JSON.stringify(a.body), { status: a.status });
		},
	}),
};

type Rec = { id: string; collection: string; data: Record<string, unknown>; createdAt: string; updatedAt: string };
let leads: Map<string, Rec>;
const engine = {
	recordGet: async (_c: string, id: string) => leads.get(id) ?? null,
	recordUpdate: async (_c: string, id: string, patch: Record<string, unknown>) => {
		const r = leads.get(id);
		if (!r) return null;
		const next = { ...r, data: { ...r.data, ...patch }, updatedAt: new Date().toISOString() };
		leads.set(id, next);
		return next;
	},
	recordQuery: async () => ({ records: [...leads.values()], total: leads.size }),
};
/** The Scout's DO: the real storage-route handlers. Other instances' DOs answer task posts only. */
const agentDO = {
	idFromName: (n: string) => n,
	get: (id: string) => ({
		fetch: async (req: Request) => {
			const url = new URL(req.url);
			const p = url.pathname;
			if (p === "/memory") return Response.json({ memory: [] });
			if (id === "scout" && p === "/collections/job_leads/records" && req.method === "GET") return queryRecords(engine as never, "job_leads", url);
			if (id === "scout" && /^\/collections\/job_leads\/records\/[^/]+$/.test(p)) return getRecord(engine as never, "job_leads", p.split("/")[4]);
			if (id === "scout" && /^\/job-leads\/[^/]+\/triage$/.test(p)) return triageJobLead(engine as never, p.split("/")[2], req);
			return Response.json({ ok: true }, { status: 201 });
		},
	}),
};
const env = () => ({ DB: d1.DB, RELAY: relay, AGENT: agentDO }) as unknown as Env;

const SHA_R = "a".repeat(64);
const SHA_C = "b".repeat(64);
const lead = (id: string, data: Record<string, unknown> = {}): Rec => ({
	id,
	collection: "job_leads",
	data: { title: "Staff Engineer", company: "Globex", location: "Sydney", url: `https://jobs.example.com/${id}`, email: "recruiter@globex.example", notes: "private note", status: "new", ...data },
	createdAt: "2026-10-07T00:00:00Z",
	updatedAt: "2026-10-07T00:00:00Z",
});

beforeEach(() => {
	d1 = realSchemaD1();
	d1.exec(`INSERT INTO users (id, github_login) VALUES ('u1', 'u1'), ('u2', 'u2')`);
	d1.exec(`INSERT INTO agents (id, owner_id, slug, name, config) VALUES
	  ('scout-a', 'u1', 't958-scout', 'Job Search Scout', '{"capabilities":{"surfaces":[],"runtime":"local_browser"}}'),
	  ('tailor-a', 'u1', 't958-tailor', 'Application Tailor', '{"capabilities":{"surfaces":[],"runtime":"local_artifact"}}'),
	  ('runner-a', 'u1', 't958-runner', 'Job Application Runner', '{"capabilities":{"surfaces":[],"runtime":"local_apply"}}'),
	  ('chat-a', 'u1', 't958-chat', 'Plain chat', '{"capabilities":{"surfaces":[]}}')`);
	d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id, status, config) VALUES
	  ('scout', 'scout-a', 'u1', 'active', '{}'), ('t1', 'tailor-a', 'u1', 'active', '{"runnerNode":"mac"}'), ('ap', 'runner-a', 'u1', 'active', '{"runnerNode":"mac"}'),
	  ('chat', 'chat-a', 'u1', 'active', '{}'), ('other', 'tailor-a', 'u2', 'active', '{}')`);
	d1.exec(`INSERT INTO instance_runtime_nodes (instance_id, user_id, runner_node, endpoint_url, runner_version, status, last_seen_at) VALUES
	  ('t1', 'u1', 'mac', 'relay://', '0.6.0', 'online', '2026-10-07 00:00:00'), ('ap', 'u1', 'mac', 'relay://', '0.6.0', 'online', '2026-10-07 00:00:00')`);
	d1.exec(`INSERT INTO agent_connections (id, user_id, source_instance_id, event_type, target_instance_id, action, config, enabled) VALUES
	  ('c-lead', 'u1', 'scout', '${JOB_LEAD_APPLY_EVENT}', 't1', 'generate_application_materials', '{}', 1),
	  ('c-ready', 'u1', 't1', 'job.application.materials_ready', 'ap', 'start_application_fill', '{}', 1)`);
	getBoundRunnerConn.mockReset();
	getBoundRunnerConn.mockImplementation(async (_env: unknown, instanceId: string) => ({ runnerNode: "mac", instanceId, userId: "u1", relayName: `${instanceId}:node:mac`, endpointUrl: "relay://", token: "", env: {} }));
	answers = {
		"/local-artifact/run": { status: 202, body: { status: "running" } },
		"/local-apply/run": { status: 202, body: { status: "running" } },
		"/local-apply/resume": { status: 200, body: {} },
		"/local-apply/cancel": { status: 200, body: {} },
		"/local-artifact/cancel": { status: 200, body: {} },
	};
	sent = [];
	leads = new Map([["lead-new", lead("lead-new")], ["lead-skip", lead("lead-skip", { status: "skipped", lifecycle_version: 1 })]]);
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
/** One typed action, posted the way the console tab and the MCP tools post it — from any pipeline member. */
const act = (instanceId: string, body: Record<string, unknown>) => call("POST", `/${instanceId}/application-queue/actions`, body);
const dispatches = (p: string) => sent.filter((s) => s.path === p);
const audit = async (id: string) =>
	(await d1.DB.prepare("SELECT version, from_status, to_status, actor, reason FROM job_application_events WHERE application_id = ?1 ORDER BY version").bind(id).all<Record<string, unknown>>()).results;

/** An application the Tailor finished (#956), at materials_ready. */
function readyApp(id: string, over: { title?: string } = {}) {
	const l = { eventId: `scout:${id}:1`, sourceInstanceId: "scout", leadId: id, leadUrl: `https://jobs.example.com/${id}`, lifecycleVersion: 1, requestedAt: "2026-10-07T00:00:00Z", lead: { title: over.title ?? "Staff Engineer", company: "Globex", location: "Sydney" } };
	const ready = { eventType: "job.application.materials_ready", eventId: `t1:${id}:1:materials`, applicationId: id, tailorInstanceId: "t1", leadId: id };
	d1.DB.prepare(
		`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, resume_artifact, cover_letter_artifact, profile_version, generated_at, ready_event, ready_emitted_at, created_at, updated_at)
		 VALUES (?1, 't1', 'u1', 'scout', ?1, 1, ?2, 'materials_ready', ?3, ?4, ?5, '0123456789abcdef', '2026-10-07T00:05:00Z', ?6, 1, 1, 1)`,
	)
		.bind(id, l.eventId, JSON.stringify(l), JSON.stringify({ kind: "resume", path: `~/jobs/applications/${id}/r/resume.md`, sha256: SHA_R, bytes: 9 }), JSON.stringify({ kind: "cover_letter", path: `~/jobs/applications/${id}/r/cover-letter.md`, sha256: SHA_C, bytes: 9 }), JSON.stringify(ready))
		.run();
}
// biome-ignore lint/suspicious/noExplicitAny: a JSON queue item read field by field in assertions.
const item = (items: Array<{ key: string }>, key: string) => items.find((i) => i.key === key) as Record<string, any> | undefined;

describe("the queue: every state, from any member of the pipeline", () => {
	it("includes a runnerless Gmail Scout by its approved-lead handoff, then uses the normal Apply path", async () => {
		// Gmail is a server-side source: it must never be relabelled as local_browser merely to
		// appear in the application queue. Its event connection is the durable Scout role.
		d1.exec(`UPDATE agents SET config = '{"source_mode":"gmail","capabilities":{"surfaces":[],"runtime":null,"workflow":null,"tools":["gmail_search","gmail_read_message"]}}' WHERE id = 'scout-a'`);
		d1.exec(`UPDATE agent_instances SET config = '{"source_mode":"gmail"}' WHERE id = 'scout'`);

		const listed = await call("GET", "/t1/application-queue");
		expect(listed.status).toBe(200);
		expect(listed.body.pipeline).toEqual({ scouts: ["scout"], tailors: ["t1"], runners: ["ap"] });
		expect(item(listed.body.items, "lead:scout:lead-new")).toMatchObject({ kind: "lead", status: "new", leadVersion: 0, actions: expect.arrayContaining(["apply"]) });

		const applied = await act("t1", { action: "apply", scout_instance_id: "scout", record_id: "lead-new", expected_status: "new", expected_version: 0 });
		expect(applied.status).toBe(200);
		expect(leads.get("lead-new")?.data).toMatchObject({ status: "apply_requested", lifecycle_version: 1 });
		expect(dispatches("/local-artifact/run")).toHaveLength(1);
		expect(applied.body.item).toMatchObject({ kind: "application", status: "tailoring", leadId: "lead-new" });
	});

	it("joins the Scout's leads with the applications, the same from the Tailor's tab and a session on the Runner", async () => {
		readyApp("app-ready");
		d1.exec("INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, created_at, updated_at) VALUES ('app-sub', 't1', 'u1', 'scout', 'app-sub', 1, 'k-sub', 'submitted', '{\"leadUrl\":\"https://jobs.example.com/s\",\"lead\":{\"title\":\"Done\"}}', 2, 2)");
		const fromTailor = await call("GET", "/t1/application-queue");
		expect(fromTailor.status).toBe(200);
		expect(fromTailor.body.pipeline).toEqual({ scouts: ["scout"], tailors: ["t1"], runners: ["ap"] });
		expect(fromTailor.body.counts).toMatchObject({ new: 1, skipped: 1, materials_ready: 1, submitted: 1, filling: 0 });
		expect(Object.keys(fromTailor.body.counts)).toEqual(["new", "apply_requested", "tailoring", "materials_ready", "filling", "awaiting_review", "submitted", "blocked", "deferred", "skipped", "archived", "failed"]);
		expect(item(fromTailor.body.items, "lead:scout:lead-new")).toMatchObject({ kind: "lead", status: "new", leadVersion: 0, actions: ["apply", "skip", "defer", "archive", "mark_not_interested"] });
		expect(item(fromTailor.body.items, "app:app-sub")?.actions).toEqual([]);
		// The same queue read from the Runner — the instance an MCP caller may well hold.
		const fromRunner = await call("GET", "/ap/application-queue");
		expect(fromRunner.status).toBe(200);
		expect(fromRunner.body.items.map((i: { key: string }) => i.key).sort()).toEqual(fromTailor.body.items.map((i: { key: string }) => i.key).sort());
		expect(fromRunner.body.connections.map((c: { id: string }) => c.id).sort()).toEqual(["c-lead", "c-ready"]);
		// Privacy: no lead contact data or notes, anywhere.
		expect(JSON.stringify(fromTailor.body)).not.toMatch(/recruiter@globex|private note/);
		expect(JSON.stringify(fromRunner.body)).not.toMatch(/recruiter@globex|private note/);
	});

	it("refuses an instance outside any pipeline, and someone else's", async () => {
		expect((await call("GET", "/chat/application-queue")).status).toBe(409);
		expect((await call("GET", "/other/application-queue")).status).toBe(404);
	});
});

describe("the queue reports pipeline health (#1022)", () => {
	/** The browser Scout's real source: an enabled run_local_browser schedule, and a scan that completed. */
	const scheduleAndScan = () => {
		d1.exec(`INSERT INTO agent_triggers (id, user_id, agent_id, instance_id, name, type, action, enabled, schedule, config, created_at, updated_at)
			VALUES ('scan-trig', 'u1', 'scout-a', 'scout', 'Daily scan', 'cron', 'run_local_browser', 1, '0 7 * * *', '{}', datetime('now'), datetime('now'))`);
		d1.exec(`INSERT INTO local_browser_runs (id, instance_id, user_id, request_id, objective, status, policy, created_at, updated_at, ended_at)
			VALUES ('scan-1', 'scout', 'u1', 'r1', 'find jobs', 'completed', '{}', ${Date.now() - 60_000}, ${Date.now()}, ${Date.now()})`);
	};

	it("a browser Scout with no schedule and no completed scan is NOT healthy — it says both (#1022, live cb4c349c)", async () => {
		const res = await call("GET", "/t1/application-queue");
		expect(res.body.health.ok).toBe(false);
		expect(res.body.health.problems.map((p: { code: string }) => p.code)).toEqual(["source_not_scheduled", "source_never_scanned"]);
		expect(res.body.health.sources).toEqual([expect.objectContaining({ instanceId: "scout", kind: "browser", ready: false, scheduled: false, lastScanAt: null })]);
	});

	it("is ok for an intact pipeline, and names a disabled Tailor → Runner edge instead of dropping the Runner silently", async () => {
		scheduleAndScan();
		const healthy = await call("GET", "/t1/application-queue");
		expect(healthy.body.health).toMatchObject({ ok: true, problems: [] });
		expect(healthy.body.health.sources).toEqual([expect.objectContaining({ instanceId: "scout", kind: "browser", ready: true, scheduled: true, lastScanAt: expect.any(String) })]);
		d1.exec("UPDATE agent_connections SET enabled = 0 WHERE id = 'c-ready'");
		const broken = await call("GET", "/t1/application-queue");
		expect(broken.body.pipeline.runners).toEqual([]);
		expect(broken.body.health.ok).toBe(false);
		expect(broken.body.health.problems.map((p: { code: string }) => p.code)).toEqual(["edge_disabled", "no_runner"]);
		expect(broken.body.health.problems[0]).toMatchObject({ connectionId: "c-ready" });
	});
});

describe("one transition whichever member of the pipeline it is made from", () => {
	it("defer from the Tailor's tab and defer on the Runner write the same transition and audit row", async () => {
		readyApp("a1");
		readyApp("a2");
		const viaConsole = await call("POST", "/t1/application-queue/actions", { action: "defer", application_id: "a1", expected_status: "materials_ready", expected_version: 0 });
		const viaTool = await act("ap", { action: "defer", application_id: "a2", expected_status: "materials_ready", expected_version: 0 });
		expect(viaConsole.body.item).toMatchObject({ status: "deferred", stateVersion: 1, actions: ["apply", "archive", "mark_not_interested"] });
		expect(viaTool.body.item).toMatchObject({ status: "deferred", stateVersion: 1, actions: ["apply", "archive", "mark_not_interested"] });
		const strip = (rows: Record<string, unknown>[]) => rows.map(({ version, from_status, to_status, actor, reason }) => ({ version, from_status, to_status, actor, reason }));
		expect(strip(await audit("a1"))).toEqual([{ version: 1, from_status: "materials_ready", to_status: "deferred", actor: "owner", reason: "defer" }]);
		expect(strip(await audit("a2"))).toEqual(strip(await audit("a1")));
		// Nothing was sent to a runner: defer touches PAGS records only.
		expect(sent).toHaveLength(0);
	});

	it("lead triage from the surface IS the Scout's triage — the same handoff, the same Tailor run", async () => {
		const r = await call("POST", "/ap/application-queue/actions", { action: "apply", scout_instance_id: "scout", record_id: "lead-new", expected_status: "new", expected_version: 0 });
		expect(r.status).toBe(200);
		expect(leads.get("lead-new")?.data).toMatchObject({ status: "apply_requested", lifecycle_version: 1, apply_request_id: "scout:lead-new:1" });
		// The connection delivered it to the Tailor, which started tailoring; the item is now the application.
		expect(dispatches("/local-artifact/run")).toHaveLength(1);
		expect(r.body.item).toMatchObject({ kind: "application", status: "tailoring", leadId: "lead-new" });
		// The same decision repeated is refused — the lead is an application now — not a second one.
		const again = await act("t1", { action: "apply", scout_instance_id: "scout", record_id: "lead-new", expected_status: "tailoring" });
		expect(again.status).toBe(409);
		expect(dispatches("/local-artifact/run")).toHaveLength(1);
	});
});

describe("stale and invalid transitions are refused, with nothing written", () => {
	it("refuses a stale version and a stale status (console and tool), and an action the state does not allow", async () => {
		readyApp("s1");
		const staleVersion = await call("POST", "/t1/application-queue/actions", { action: "archive", application_id: "s1", expected_status: "materials_ready", expected_version: 7 });
		expect(staleVersion.status).toBe(409);
		expect(staleVersion.body.error).toMatch(/^stale/);
		const staleStatus = await act("t1", { action: "archive", application_id: "s1", expected_status: "awaiting_review" });
		expect(staleStatus.status).toBe(409);
		expect(staleStatus.body.error).toMatch(/^stale/);
		const invalid = await call("POST", "/t1/application-queue/actions", { action: "retry_fill", application_id: "s1", expected_status: "materials_ready" });
		expect(invalid.status).toBe(409);
		expect((await call("POST", "/t1/application-queue/actions", { action: "archive", application_id: "s1" })).status).toBe(400);
		expect(await audit("s1")).toEqual([]);
		// A stale lead decision is refused by the Scout's own compare-and-set.
		const staleLead = await call("POST", "/t1/application-queue/actions", { action: "apply", scout_instance_id: "scout", record_id: "lead-skip", expected_status: "skipped", expected_version: 0 });
		expect(staleLead.status).toBe(409);
		expect(leads.get("lead-skip")?.data.status).toBe("skipped");
	});
});

// ── #986: the queue response says how far the fill GOT, from the runner's facts ──────────────
//
// `awaiting_review` is the outcome the Runner reports BOTH for a finished form and for a run that
// stopped before touching one, so a surface that reads the status word alone calls both "Filled".
// Live, that put "Filled — waiting for your review before anything is sent" on an application
// whose checkpoint said `filled: 0, uploaded: 0`.
describe("how far the fill actually got, on the queue response (#986)", () => {
	/** An application with a fill run in a given state — the shapes the issue enumerates. */
	function withRun(id: string, appStatus: string, run: { status: string; pause?: unknown; result?: unknown; checkpoint?: { phase: string; filled: number; uploaded: number } }) {
		readyApp(id);
		const runId = `run-${id}`;
		d1.DB.prepare("INSERT INTO local_apply_runs (id, instance_id, user_id, application_id, request_id, status, policy, pause, result, created_at, updated_at) VALUES (?1, 'ap', 'u1', ?2, ?1, ?3, '{\"mode\":\"fill_and_review\"}', ?4, ?5, 1, 1)")
			.bind(runId, id, run.status, run.pause ? JSON.stringify(run.pause) : null, run.result ? JSON.stringify(run.result) : null)
			.run();
		if (run.checkpoint) {
			d1.DB.prepare("INSERT INTO local_apply_supervisor_checkpoints (run_id, instance_id, user_id, checkpoint_id, schema_version, facts, runner_seq, received_at) VALUES (?1, 'ap', 'u1', ?2, 1, ?3, 1, 1)")
				.bind(runId, `${id}:cp`, JSON.stringify({ ...run.checkpoint, actions: 1, blockers: [] }))
				.run();
		}
		d1.DB.prepare("UPDATE job_applications SET status = ?2, fill_run_id = ?3 WHERE id = ?1").bind(id, appStatus, runId).run();
		return runId;
	}
	const progress = async (id: string) => item((await call("GET", "/t1/application-queue")).body.items, `app:${id}`)?.fillProgress;

	it("the five states distinguish recorded actions, review and blockers", async () => {
		withRun("zero", "awaiting_review", { status: "paused", pause: { reason: "supervisor_checkpoint" }, checkpoint: { phase: "initial", filled: 0, uploaded: 0 } });
		withRun("partial", "filling", { status: "running", result: { outcome: "awaiting_review", filled: 3, uploaded: [] } });
		withRun("ready", "awaiting_review", { status: "awaiting_review", result: { outcome: "awaiting_review", filled: 9, uploaded: ["resume"] } });
		withRun("stuck", "blocked", { status: "blocked", result: { outcome: "blocked", blockReason: "login_required", filled: 1 } });
		withRun("final", "awaiting_review", { status: "paused", pause: { reason: "supervisor_checkpoint" }, checkpoint: { phase: "before_submit", filled: 8, uploaded: 1 } });

		expect(await progress("zero")).toMatchObject({ stage: "supervisor_pending", label: "Paused before form filling — supervisor decision pending. Nothing has been entered yet.", filled: 0, uploaded: 0, checkpointPhase: "initial", checkpointId: "zero:cp" });
		expect(await progress("partial")).toMatchObject({ stage: "filling", label: "Filling the application in the browser — 3 fill actions so far." });
		expect(await progress("ready")).toMatchObject({ stage: "ready_for_review", label: "Recorded 9 fill actions and 1 upload — waiting for your review before anything is sent.", filled: 9, uploaded: 1 });
		expect(await progress("stuck")).toMatchObject({ stage: "blocked", label: "Stopped — login required, after 1 fill action." });
		expect(await progress("final")).toMatchObject({ stage: "before_submit_review", label: "Model reported ready (8 fill actions and 1 upload) — waiting for the supervisor's decision before anything is sent.", checkpointPhase: "before_submit" });

		// Two applications sit at the SAME lifecycle status with opposite claims — which is the
		// distinction the status word cannot carry and the reason this projection exists.
		const q = await call("GET", "/t1/application-queue");
		expect([item(q.body.items, "app:zero")?.status, item(q.body.items, "app:ready")?.status]).toEqual(["awaiting_review", "awaiting_review"]);
		expect(q.body.items.filter((i: { fillProgress?: { stage: string } }) => i.fillProgress?.stage === "ready_for_review").map((i: { key: string }) => i.key)).toEqual(["app:ready"]);
	});

	it("the item read and the list read agree, and a lead with no run carries no progress at all", async () => {
		withRun("one", "awaiting_review", { status: "paused", pause: { reason: "supervisor_checkpoint" }, checkpoint: { phase: "initial", filled: 0, uploaded: 0 } });
		const one = (await call("GET", "/t1/application-queue/item?application_id=one")).body.item;
		expect(one.fillProgress).toEqual(await progress("one"));
		expect(item((await call("GET", "/t1/application-queue")).body.items, "lead:scout:lead-new")?.fillProgress).toBeNull();
	});

	it("an attempted submit outranks the checkpoint — nobody is told to review a form that may be gone", async () => {
		const runId = withRun("sent", "awaiting_review", { status: "paused", pause: { reason: "supervisor_checkpoint" }, checkpoint: { phase: "initial", filled: 0, uploaded: 0 } });
		d1.DB.prepare("UPDATE job_applications SET submit_attempted_at = 1 WHERE id = 'sent'").run();
		expect(runId).toBe("run-sent");
		expect(await progress("sent")).toMatchObject({ stage: "submitted", submitAttempted: true, label: "A final submit was attempted — check the employer's site before anything else is done." });
	});
});

// ── #987: the Board projects every durable application, not only the ones that moved ─────────
//
// Live: the Runner's board reported `jobCount: 1` against an authoritative queue of three —
// BusinessAI (awaiting_review), DAI (awaiting_review) and Gentrack (blocked). The two older
// applications predated #978's projection, their lifecycle was finished, and no future transition
// would ever write them a card.
describe("existing applications are reconciled onto the Board (#987)", () => {
	/** An application at a lifecycle state, with its runs, and NO card — the pre-#978 shape. */
	function legacy(id: string, status: string, over: { fill?: string; fills?: number; tailoring?: boolean; stateVersion?: number } = {}) {
		readyApp(id);
		if (over.tailoring !== false) {
			d1.DB.prepare("INSERT INTO local_artifact_runs (id, instance_id, user_id, application_id, request_id, status, policy, created_at, updated_at) VALUES (?1, 't1', 'u1', ?2, ?1, 'completed', '{}', 1, 1)").bind(`tail-${id}`, id).run();
			d1.DB.prepare("UPDATE job_applications SET tailoring_run_id = ?2 WHERE id = ?1").bind(id, `tail-${id}`).run();
		}
		for (let i = 0; i < (over.fills ?? 0); i++) {
			const runId = `fill-${id}-${i}`;
			d1.DB.prepare("INSERT INTO local_apply_runs (id, instance_id, user_id, application_id, request_id, status, policy, result, created_at, updated_at, ended_at) VALUES (?1, 'ap', 'u1', ?2, ?1, ?3, '{\"mode\":\"fill_and_review\"}', ?4, ?5, ?5, ?5)")
				.bind(runId, id, i === (over.fills ?? 0) - 1 ? (over.fill ?? "awaiting_review") : "blocked", JSON.stringify({ outcome: i === (over.fills ?? 0) - 1 ? (over.fill ?? "awaiting_review") : "blocked", filled: 4, uploaded: ["resume"] }), 100 + i)
				.run();
			d1.DB.prepare("UPDATE job_applications SET fill_run_id = ?2 WHERE id = ?1").bind(id, runId).run();
		}
		d1.DB.prepare("UPDATE job_applications SET status = ?2, state_version = ?3 WHERE id = ?1").bind(id, status, over.stateVersion ?? 1).run();
	}
	const board = async (instance: string) => (await call("GET", `/${instance}/board`)).body;
	const appCards = async (instance: string) => ((await board(instance)).items as Array<{ latestTaskId: string; application?: { applicationId: string } }>).filter((i) => i.application);
	const cardRows = async () => (await d1.DB.prepare("SELECT COUNT(*) AS n FROM instance_runtime_tasks WHERE type = 'application.run'").first<{ n: number }>())?.n;

	it("backfills every pre-existing application in one pass, in its own truthful state", async () => {
		legacy("biz", "awaiting_review", { fills: 1 });
		legacy("dai", "awaiting_review", { fills: 1 });
		legacy("gentrack", "blocked", { fills: 1, fill: "blocked" });
		legacy("ready", "materials_ready");
		legacy("filling", "filling", { fills: 1, fill: "running" });
		legacy("sent", "submitted", { fills: 1, fill: "submitted" });
		legacy("gone", "archived", { fills: 1, fill: "blocked" });
		expect(await cardRows(), "the pre-#978 state: durable applications, no cards").toBe(0);

		// ONE board read reconciles them.
		const cards = await appCards("ap");
		expect(cards.map((c) => c.application?.applicationId).sort()).toEqual(["biz", "dai", "filling", "gentrack", "gone", "ready", "sent"].sort());
		// …each carrying ITS lifecycle state, not the state of whatever ran last.
		const byId = new Map(cards.map((c) => [c.application?.applicationId, c as { application?: Record<string, unknown> }]));
		expect(byId.get("gentrack")?.application).toMatchObject({ applicationStatus: "blocked" });
		expect(byId.get("sent")?.application).toMatchObject({ applicationStatus: "submitted" });
		expect(byId.get("ready")?.application).toMatchObject({ applicationStatus: "materials_ready", kind: "tailor" });
		// And the correlated trace link for each, which is how an owner gets from a card to a run.
		for (const c of cards) expect(String((c as unknown as { application: { traceUrl: string } }).application.traceUrl)).toContain("/applications/");
	});

	it("is idempotent: reading the board again writes no second card and changes nothing", async () => {
		legacy("biz", "awaiting_review", { fills: 1 });
		legacy("dai", "awaiting_review", { fills: 1 });
		const first = await appCards("ap");
		const rows = await cardRows();
		const second = await appCards("ap");
		const third = await appCards("ap");
		expect(await cardRows(), "the card id is the application's, so a repeat cannot fork it").toBe(rows);
		expect(second.map((c) => c.application?.applicationId).sort()).toEqual(first.map((c) => c.application?.applicationId).sort());
		expect(third.length).toBe(first.length);
		expect(second.map((c) => c.latestTaskId).sort()).toEqual(["app-biz", "app-dai"]);
	});

	it("does not touch the lifecycle it projects — no transition, no audit row, no run change", async () => {
		legacy("biz", "awaiting_review", { fills: 1 });
		const before = (await call("GET", "/t1/application-queue/item?application_id=biz")).body.item;
		const auditBefore = await audit("biz");
		await appCards("ap");
		const after = (await call("GET", "/t1/application-queue/item?application_id=biz")).body.item;
		expect(after.status).toBe(before.status);
		expect(after.stateVersion).toBe(before.stateVersion);
		expect(after.fillRunId).toBe(before.fillRunId);
		expect(await audit("biz")).toEqual(auditBefore);
	});

	it("a lifecycle move AFTER the backfill lands on the same card", async () => {
		legacy("biz", "materials_ready");
		expect((await appCards("ap")).length).toBe(1);
		// The owner defers it: a real transition through the action service.
		const acted = await act("t1", { action: "defer", application_id: "biz", expected_status: "materials_ready" });
		expect(acted.status).toBe(200);
		const cards = await appCards("ap");
		expect(await cardRows(), "still one card for this application").toBe(1);
		expect(cards[0]?.application).toMatchObject({ applicationId: "biz", applicationStatus: "deferred" });
	});

	it("the Board, the Board's MCP response and the queue agree on the same applications", async () => {
		legacy("biz", "awaiting_review", { fills: 1 });
		legacy("dai", "awaiting_review", { fills: 1 });
		legacy("gentrack", "blocked", { fills: 1, fill: "blocked" });
		const b = await board("ap");
		// MCP `instance_board` IS this route (`workers/mcp/src/instance-tools/board.ts`), so the set
		// it reports is this set; the queue is the authoritative list the issue compares against.
		const cards = (b.items as Array<{ application?: { applicationId: string } }>).filter((i) => i.application).map((i) => i.application?.applicationId);
		const queue = ((await call("GET", "/t1/application-queue")).body.items as Array<{ applicationId: string | null }>).filter((i) => i.applicationId).map((i) => i.applicationId);
		expect(cards.sort()).toEqual(queue.sort());
		// `jobCount` is MCP's own field over this response (`instance-tools/shared.ts` = items.length),
		// so the count the two surfaces report is this one.
		expect((b.items as unknown[]).filter((i) => (i as { application?: unknown }).application)).toHaveLength(3);
		expect(queue).toHaveLength(3);
	});

	it("an application with FOUR historical fills is one card reporting four executions", async () => {
		legacy("biz", "awaiting_review", { fills: 4 });
		const cards = await appCards("ap");
		expect(cards).toHaveLength(1);
		const card = cards[0] as unknown as { attempts: Array<{ id: string }>; application?: { executions?: { total: number; fills: number; latest?: { runId: string; status: string } }; runId?: string } };
		expect(card.application?.executions).toMatchObject({ total: 5, fills: 4, tailorings: 1 });
		// The generic attempt counter said 1 for this shape. The attempts are the runs now.
		expect(card.attempts.map((a) => a.id)).toContain("fill-biz-3");
		expect(card.application?.executions?.latest).toMatchObject({ runId: "fill-biz-3", status: "awaiting_review" });
		// One card, keyed on the application — the product model #978 states.
		expect(await cardRows()).toBe(1);
	});

	it("reconciliation is bounded: a big backlog heals over passes instead of one huge read", async () => {
		for (let i = 0; i < RECONCILE_LIMIT + 4; i++) legacy(`app-${i}`, "awaiting_review", { fills: 1 });
		const first = await appCards("ap");
		expect(first.length, "one pass takes at most the bound").toBe(RECONCILE_LIMIT);
		const second = await appCards("ap");
		expect(second.length).toBe(RECONCILE_LIMIT + 4);
		// And a third pass has nothing left to do.
		expect((await appCards("ap")).length).toBe(RECONCILE_LIMIT + 4);
	});

	it("an instance in no apply pipeline is untouched — the generic board stays generic", async () => {
		legacy("biz", "awaiting_review", { fills: 1 });
		const chat = await call("GET", "/chat/board");
		expect(chat.status).toBe(200);
		expect((chat.body.items as Array<{ application?: unknown }>).filter((i) => i.application)).toEqual([]);
	});
});

describe("no submit path under the default fill-and-review policy", () => {
	it("offers request_review only, refuses start_fill, and request_review dispatches without a gate", async () => {
		readyApp("f1");
		const q = await call("GET", "/t1/application-queue?status=materials_ready");
		const it1 = item(q.body.items, "app:f1");
		expect(it1?.submitPolicy).toMatchObject({ allowed: false });
		expect(it1?.submitPolicy.failing).toContain("auto_submit_enabled");
		// #973 added the owner's per-application approval, which is offered here BECAUSE the standing
		// policy refuses: it is the one way this card can reach a submit. `start_fill` — the
		// standing-policy control — is still absent, which is what this test is about.
		expect(it1?.actions).toEqual(["approve_and_proceed", "request_review", "defer", "archive", "mark_not_interested"]);
		expect(it1?.actions).not.toContain("start_fill");
		const refused = await act("ap", { action: "start_fill", application_id: "f1", expected_status: "materials_ready" });
		expect(refused.status).toBe(409);
		expect(refused.body.error).toMatch(/does not allow an automatic submit/);
		expect(dispatches("/local-apply/run")).toHaveLength(0);
		const review = await act("ap", { action: "request_review", application_id: "f1", expected_status: "materials_ready" });
		expect(review.body.result).toMatchObject({ outcome: "started", mode: "fill_and_review" });
		expect((dispatches("/local-apply/run")[0].body.policy as Record<string, unknown>).submitGate).toBeUndefined();
	});

	it("offers the final-submit control only when the policy allows it — and request_review still never submits", async () => {
		// Standing auto-submit cannot be switched on through the route any more (#1771); the legacy gate still honours a stored policy.
		const merged = mergeRunnerSettings(RUNNER_DEFAULTS, { allowDomains: ["example.com"], autoSubmit: { enabled: true, roles: ["engineer"], dailyCap: 2 } });
		if ("error" in merged) throw new Error(merged.error);
		await patchInstanceConfig(env(), "ap", "u1", RUNNER_SETTINGS_KEY, { ...merged.settings, autoSubmit: { ...merged.settings.autoSubmit, acknowledgedAt: "2026-10-07T00:00:00.000Z" } });
		readyApp("f2");
		readyApp("f3");
		const q = await call("GET", "/t1/application-queue");
		expect(item(q.body.items, "app:f2")?.actions).toEqual(["approve_and_proceed", "start_fill", "request_review", "defer", "archive", "mark_not_interested"]);
		expect(q.body.limits).toEqual([{ runnerInstanceId: "ap", autoSubmitEnabled: true, dailyCap: 2, usedToday: 0, remaining: 2 }]);
		const submitted = await call("POST", "/t1/application-queue/actions", { action: "start_fill", application_id: "f3", expected_status: "materials_ready" });
		expect(submitted.body.result.mode).toBe("auto_submit");
		// One open run: the gate's concurrency check now withholds the submit control from the other.
		const after = (await call("GET", "/t1/application-queue/item?application_id=f2")).body.item;
		// An approval is still offerable while another run holds the slot — granting one is a decision,
		// and the gate's own concurrency check is what refuses the dispatch until the slot frees.
		expect(after.actions).toEqual(["approve_and_proceed", "request_review", "defer", "archive", "mark_not_interested"]);
		expect(after.submitPolicy.failing).toEqual(["concurrency"]);
		const reviewed = await call("POST", "/t1/application-queue/actions", { action: "request_review", application_id: "f2", expected_status: "materials_ready" });
		expect(reviewed.body.result.mode).toBe("fill_and_review");
		const policies = dispatches("/local-apply/run").map((d) => d.body.policy as Record<string, unknown>);
		expect(policies[0].submitGate).toBeDefined();
		expect(policies[1].submitGate).toBeUndefined();
	});
});

describe("retry, cancel and resume", () => {
	it("#1468: regenerates documents after a material preflight failure, preserving the old fill history", async () => {
		readyApp("missing-docs");
		const started = await act("ap", { action: "request_review", application_id: "missing-docs", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		answers["/local-apply/status"] = { status: 200, body: { state: "ended", lastSeq: 0, events: [], result: { runId, outcome: "blocked", mode: "fill_and_review", traceId: runId, engineAuth: "unknown", filled: 0, uploaded: [], submitAttempted: false, summary: "", blockReason: "artifact_changed", questions: ["The approved résumé could not be read. Re-run tailoring."] } } };
		await call("GET", `/ap/application-runs/${runId}`);
		const blocked = (await call("GET", "/t1/application-queue/item?application_id=missing-docs")).body.item;
		expect(blocked.actions).toContain("retry_tailoring");
		const recovered = await act("ap", { action: "retry_tailoring", application_id: "missing-docs", expected_status: "blocked", expected_version: blocked.stateVersion });
		expect(recovered.status).toBe(200);
		expect(recovered.body.item).toMatchObject({ status: "tailoring", fillRunId: null, submitAttempted: false });
		expect(await d1.DB.prepare("SELECT status FROM local_apply_runs WHERE id = ?1").bind(runId).first()).toEqual({ status: "blocked" });
		expect(await d1.DB.prepare("SELECT ready_emitted_at FROM job_applications WHERE id = 'missing-docs'").first()).toEqual({ ready_emitted_at: null });
		expect(dispatches("/local-artifact/run")).toHaveLength(1);
		expect(dispatches("/local-apply/run")).toHaveLength(1);
		expect((await audit("missing-docs")).at(-1)).toMatchObject({ from_status: "blocked", to_status: "tailoring", reason: "retry_tailoring" });
	});
	it("#1468: a preflight failure with a live submission approval cannot regenerate its approved documents", async () => {
		readyApp("approved-docs");
		const started = await act("ap", { action: "approve_and_proceed", application_id: "approved-docs", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		answers["/local-apply/status"] = { status: 200, body: { state: "ended", lastSeq: 0, events: [], result: { runId, outcome: "blocked", mode: "auto_submit", traceId: runId, engineAuth: "unknown", filled: 0, uploaded: [], submitAttempted: false, summary: "", blockReason: "artifact_changed", questions: ["Document unavailable."] } } };
		await call("GET", `/ap/application-runs/${runId}`);
		const blocked = (await call("GET", "/t1/application-queue/item?application_id=approved-docs")).body.item;
		expect(blocked.actions).not.toContain("retry_tailoring");
		expect((await act("ap", { action: "retry_tailoring", application_id: "approved-docs", expected_status: "blocked" })).status).toBe(409);
		expect(dispatches("/local-artifact/run")).toHaveLength(0);
	});

	it("retries tailoring that stopped, under a fresh key, with an audit row", async () => {
		d1.exec(
			"INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, block_reason, created_at, updated_at) VALUES ('rt', 't1', 'u1', 'scout', 'rt', 1, 'scout:rt:1', 'blocked', '{\"eventId\":\"scout:rt:1\",\"sourceInstanceId\":\"scout\",\"leadId\":\"rt\",\"leadUrl\":\"https://jobs.example.com/rt\",\"lifecycleVersion\":1,\"requestedAt\":\"2026-10-07T00:00:00Z\",\"lead\":{\"title\":\"Engineer\"}}', 'runner_lost', 1, 1)",
		);
		const r = await act("t1", { action: "retry_tailoring", application_id: "rt", expected_status: "blocked" });
		expect(r.body.item).toMatchObject({ status: "tailoring", blockReason: null });
		expect(dispatches("/local-artifact/run")[0].body.requestId).toBe("scout:rt:1:retry:1");
		expect((await audit("rt")).map((a) => `${a.from_status}→${a.to_status}`)).toEqual(["blocked→tailoring"]);
	});

	it("#1066: answers given with retry_tailoring are saved to the owner's Profile and reach this and every later Tailor run", async () => {
		const Q1 = "Your résumé and profile list different LinkedIn URLs — which one is right?";
		const Q2 = "Remote or hybrid?";
		const blocked = (id: string, questions: string[]) =>
			d1.exec(
				`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, block_reason, block_questions, created_at, updated_at) VALUES ('${id}', 't1', 'u1', 'scout', '${id}', 1, 'scout:${id}:1', 'blocked', '{"eventId":"scout:${id}:1","sourceInstanceId":"scout","leadId":"${id}","leadUrl":"https://jobs.example.com/${id}","lifecycleVersion":1,"requestedAt":"2026-10-07T00:00:00Z","lead":{"title":"Engineer"}}', 'missing_information', '${JSON.stringify(questions).replace(/'/g, "''")}', 1, 1)`,
			);
		// The Profile already holds app settings (camelCase) and a job-specific essay answer: neither is an owner answer.
		d1.exec(`INSERT INTO user_profile (user_id, custom) VALUES ('u1', '{"voiceRepeatWordsLegacy":"Repeat that","why_do_you_want_to_work_here":"Globex is great"}')`);
		blocked("rq1", [Q1, Q2]);

		const item = await call("GET", "/t1/application-queue/item?application_id=rq1");
		expect(item.body.item.questions).toEqual([Q1, Q2]);
		expect(item.body.item.actions).toContain("retry_tailoring");

		const r = await act("t1", { action: "retry_tailoring", application_id: "rq1", expected_status: "blocked", answers: [{ question: Q1, answer: "The one on my résumé" }, { question: Q2, answer: "Remote only" }] });
		expect(r.status).toBe(200);
		expect(r.body.result).toMatchObject({ savedAnswers: 2 });

		// Saved as CUSTOM answers — never into the canonical LinkedIn column a later form would type.
		const row = (await d1.DB.prepare("SELECT linkedin, custom FROM user_profile WHERE user_id = 'u1'").first<{ linkedin: string | null; custom: string }>())!;
		expect(row.linkedin).toBeNull();
		const custom = JSON.parse(row.custom);
		expect(Object.values(custom)).toEqual(expect.arrayContaining(["The one on my résumé", "Remote only"]));

		// This retry's envelope carries them, as the Tailor's citable owner_answers source.
		const first = dispatches("/local-artifact/run")[0].body.ownerAnswers as Array<{ question: string; answer: string }>;
		expect(first.map((a) => a.answer).sort()).toEqual(["Remote only", "The one on my résumé"]);
		expect(first.every((a) => !/voice|why do you want/i.test(a.question))).toBe(true);

		// A LATER, different application's run carries them too — without being told again.
		blocked("rq2", ["Something else entirely"]);
		await act("t1", { action: "retry_tailoring", application_id: "rq2", expected_status: "blocked" });
		const later = dispatches("/local-artifact/run")[1].body.ownerAnswers as Array<{ answer: string }>;
		expect(later.map((a) => a.answer).sort()).toEqual(["Remote only", "The one on my résumé"]);
	});

	it("#1066: invalid answers are refused before anything is saved or dispatched", async () => {
		d1.exec(
			`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, block_reason, created_at, updated_at) VALUES ('rq3', 't1', 'u1', 'scout', 'rq3', 1, 'scout:rq3:1', 'blocked', '{"eventId":"scout:rq3:1","sourceInstanceId":"scout","leadId":"rq3","leadUrl":"https://jobs.example.com/rq3","lifecycleVersion":1,"requestedAt":"2026-10-07T00:00:00Z","lead":{"title":"Engineer"}}', 'missing_information', 1, 1)`,
		);
		const tooLong = await act("t1", { action: "retry_tailoring", application_id: "rq3", expected_status: "blocked", answers: [{ question: "Q?", answer: "x".repeat(501) }] });
		expect(tooLong.status).toBe(400);
		expect(await d1.DB.prepare("SELECT custom FROM user_profile WHERE user_id = 'u1'").first()).toBeNull();
		expect(dispatches("/local-artifact/run")).toEqual([]);
		// An empty answer is "skip this one", as in the console — nothing saved, the retry still runs.
		const skipped = await act("t1", { action: "retry_tailoring", application_id: "rq3", expected_status: "blocked", answers: [{ question: "Q?", answer: "  " }] });
		expect(skipped.status).toBe(200);
		expect(dispatches("/local-artifact/run")[0].body.ownerAnswers).toBeUndefined();
	});

	it("retries a stopped fill — and never after a submit attempt", async () => {
		readyApp("rf");
		const started = await call("POST", "/t1/application-queue/actions", { action: "request_review", application_id: "rf", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		answers["/local-apply/status"] = { status: 200, body: { state: "ended", lastSeq: 0, events: [], result: { runId, outcome: "blocked", mode: "fill_and_review", traceId: runId, engineAuth: "machine-login", filled: 2, uploaded: [], submitAttempted: false, summary: "", blockReason: "incomplete", questions: ["Stopped."] } } };
		await call("GET", `/ap/application-runs/${runId}`);
		const blocked = await call("GET", "/t1/application-queue/item?application_id=rf");
		// #1011: an ordinary incomplete stop is retryable, but it is not evidence of the exact
		// policy refusal that permits a one-click recovery approval.  It must never grow an
		// approve-and-proceed control merely because no submit was recorded.
		expect(blocked.body.item.actions).toEqual(["resume", "retry_fill", "defer", "archive", "mark_not_interested"]);
		const retried = await call("POST", "/t1/application-queue/actions", { action: "retry_fill", application_id: "rf", expected_status: "blocked" });
		expect(retried.body.result.runId).not.toBe(runId);
		expect(dispatches("/local-apply/run")).toHaveLength(2);
		// After any submit attempt, retry is neither offered nor accepted.
		d1.exec("UPDATE job_applications SET status = 'blocked', submit_attempted_at = 5 WHERE id = 'rf'");
		const after = await call("GET", "/t1/application-queue/item?application_id=rf");
		expect(after.body.item.actions).not.toContain("retry_fill");
		expect((await call("POST", "/t1/application-queue/actions", { action: "retry_fill", application_id: "rf", expected_status: "blocked" })).status).toBe(409);
	});

	/**
	 * The live #1022 sequence: a fill ended at review, the owner's retry moved the card back to
	 * materials_ready but its dispatch was refused (no runner), and every later Request review / Approve
	 * then answered with the FIRST run — "existing" — and left the card at materials_ready.
	 */
	async function stuckAfterRefusedRetry(id: string) {
		readyApp(id);
		const first = (await act("ap", { action: "request_review", application_id: id, expected_status: "materials_ready" })).body.result.runId as string;
		answers["/local-apply/status"] = { status: 200, body: { state: "ended", lastSeq: 0, events: [], result: { runId: first, outcome: "awaiting_review", mode: "fill_and_review", traceId: first, engineAuth: "machine-login", filled: 0, uploaded: [], submitAttempted: false, summary: "" } } };
		await call("GET", `/ap/application-runs/${first}`);
		getBoundRunnerConn.mockResolvedValueOnce(null);
		const refused = await act("ap", { action: "retry_fill", application_id: id, expected_status: "awaiting_review" });
		expect(refused.status).toBe(503);
		const stuck = (await call("GET", `/t1/application-queue/item?application_id=${id}`)).body.item;
		expect(stuck).toMatchObject({ status: "materials_ready", fillRunId: first });
		return { first, version: stuck.stateVersion as number };
	}

	it("the stuck card does not present the spent run as current: no awaiting_review, no 'nothing to review' (#1022)", async () => {
		const { first } = await stuckAfterRefusedRetry("sp");
		const stuck = (await call("GET", "/t1/application-queue/item?application_id=sp")).body.item;
		// History is kept (fillRunId) but the projection is the card's own state: ready, nothing running.
		expect(stuck.fillRunId).toBe(first);
		expect(stuck.execution.currentRun?.id).not.toBe(first);
		expect(stuck.execution.currentRun?.status).not.toBe("awaiting_review");
		expect(stuck.execution.progress).toBeNull();
		expect(stuck.fillProgress).toBeNull();
		expect(stuck.execution.permittedActions).toContain("request_review");
	});

	it("an ARCHIVED card shows no current run — its spent fill run is history, not awaiting_review (#1022, live cc90cd13)", async () => {
		const { first, version } = await stuckAfterRefusedRetry("sx");
		expect((await act("ap", { action: "archive", application_id: "sx", expected_status: "materials_ready", expected_version: version })).status).toBe(200);
		const closed = (await call("GET", "/t1/application-queue/item?application_id=sx")).body.item;
		expect(closed).toMatchObject({ status: "archived", fillRunId: first });
		expect(closed.execution.currentRun).toBeNull();
		expect(closed.execution.permittedActions).toEqual([]);
	});

	it("Request review on a card a refused retry left at materials_ready starts a NEW run and moves the card (#1022)", async () => {
		const { first, version } = await stuckAfterRefusedRetry("sr");
		const review = await act("ap", { action: "request_review", application_id: "sr", expected_status: "materials_ready", expected_version: version });
		expect(review.body.result).toMatchObject({ outcome: "started", mode: "fill_and_review" });
		expect(review.body.result.runId).not.toBe(first);
		expect(review.body.item).toMatchObject({ status: "filling", fillRunId: review.body.result.runId });
		expect(dispatches("/local-apply/run")).toHaveLength(2);
		expect(dispatches("/local-apply/run")[1].body.requestId).toBe(`t1:sr:1:materials:retry:${version}`);
	});

	it("Approve & proceed on that card is spent by the run it starts — exactly one, never the stale one (#1022)", async () => {
		await call("PUT", "/ap/application-runner/settings", { allowDomains: ["example.com"] });
		const { first, version } = await stuckAfterRefusedRetry("sa");
		const approved = await act("ap", { action: "approve_and_proceed", application_id: "sa", expected_status: "materials_ready", expected_version: version });
		expect(approved.body.result).toMatchObject({ outcome: "started", mode: "auto_submit" });
		const runId = approved.body.result.runId as string;
		expect(runId).not.toBe(first);
		expect(approved.body.result.authorizationConsumedBy).toBe(runId);
		expect(dispatches("/local-apply/run")).toHaveLength(2);
		// The approval is single-use: the card now offers no second Approve, and a repeat cannot start another run.
		expect(approved.body.item.actions).not.toContain("approve_and_proceed");
		const again = await act("ap", { action: "approve_and_proceed", application_id: "sa", expected_status: "filling" });
		expect(again.status).toBe(409);
		expect(dispatches("/local-apply/run")).toHaveLength(2);
	});

	it("the first fill still dispatches under the Tailor's own event, so a redelivered event converges on it", async () => {
		readyApp("fe");
		const r = await act("ap", { action: "request_review", application_id: "fe", expected_status: "materials_ready" });
		expect(dispatches("/local-apply/run")[0].body.requestId).toBe("t1:fe:1:materials");
		const replay = await call("POST", "/ap/application-runs", { eventId: "t1:fe:1:materials", applicationId: "fe", tailorInstanceId: "t1" });
		expect(replay.body.run?.id ?? replay.body.runId).toBe(r.body.result.runId);
		expect(dispatches("/local-apply/run")).toHaveLength(1);
	});

	it("resumes only the observed external redirect on the exact application version, without changing settings", async () => {
		readyApp("redirect");
		const started = await act("t1", { action: "request_review", application_id: "redirect", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		answers["/local-apply/status"] = { status: 200, body: { state: "paused", pause: { reason: "external_redirect", domain: "jobs.smartrecruiters.com", url: "https://jobs.smartrecruiters.com/acme" }, lastSeq: 1, events: [{ seq: 1, type: "run.paused", at: "2026-10-07T00:06:00Z", pauseReason: "external_redirect" }] } };
		await call("GET", `/ap/application-runs/${runId}`);
		const paused = (await call("GET", "/t1/application-queue/item?application_id=redirect")).body.item;
		const settingsBefore = (await call("GET", "/ap/application-runner/settings")).body;
		const base = { action: "resume", application_id: "redirect", expected_status: "blocked", expected_version: paused.stateVersion };
		for (const allow_domains of [null, "jobs.smartrecruiters.com", ["https://jobs.smartrecruiters.com"], ["jobs.smartrecruiters.com/path"], ["*.smartrecruiters.com"], ["jobs.smartrecruiters.com:443"], Array(11).fill("jobs.smartrecruiters.com")]) expect((await act("t1", { ...base, allow_domains })).status).toBe(400);
		for (const allow_domains of [["smartrecruiters.com"], ["unrelated.example.com"], ["jobs.smartrecruiters.com", "unrelated.example.com"]]) expect((await act("t1", { ...base, allow_domains })).status).toBe(409);
		const allow_domains = ["jobs.smartrecruiters.com"];
		expect((await act("t1", { ...base, expected_version: undefined, allow_domains })).status).toBe(400);
		expect((await act("t1", { ...base, expected_version: paused.stateVersion - 1, allow_domains })).status).toBe(409);
		expect(dispatches("/local-apply/resume")).toEqual([]);
		for (const version of ["0.4.207", ""]) {
			await d1.DB.prepare("UPDATE instance_runtime_nodes SET runner_version = ?1 WHERE instance_id = 'ap'").bind(version).run();
			const refused = await act("t1", { ...base, allow_domains, answers: [{ question: "Permission note?", answer: "Do not save on refusal" }] });
			expect(refused.status).toBe(409);
			expect(refused.body.error).toMatch(/0\.4\.208.*mutation-domain/);
			expect(dispatches("/local-apply/resume")).toEqual([]);
			expect((await d1.DB.prepare("SELECT COUNT(*) AS n FROM owner_decisions WHERE subject_id = 'redirect'").first<{ n: number }>())?.n).toBe(0);
		}
		d1.exec("UPDATE instance_runtime_nodes SET runner_version = '0.4.208' WHERE instance_id = 'ap'");
		answers["/local-apply/status"] = { status: 200, body: { state: "running", lastSeq: 2, events: [{ seq: 2, type: "run.resumed", at: "2026-10-07T00:07:00Z" }] } };
		const resumed = await act("t1", { ...base, allow_domains: ["JOBS.SMARTRECRUITERS.COM"] });
		expect(resumed.status).toBe(200);
		expect(dispatches("/local-apply/resume")).toEqual([{ path: "/local-apply/resume", body: { runId, answers: [], allowDomains: allow_domains } }]);
		expect((await call("GET", "/ap/application-runner/settings")).body).toEqual(settingsBefore);
		expect(resumed.body.item.fillRunId).toBe(runId);
	});

	it("an ended full-mode blocked fill saves exact answers without retrying or submitting (#1540)", async () => {
		readyApp("ended-question");
		const started = await act("t1", { action: "request_review", application_id: "ended-question", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		await d1.DB.prepare(`UPDATE local_apply_runs SET status = 'blocked', policy = json_set(policy, '$.toolAccess', 'full'), result = ?2 WHERE id = ?1`).bind(runId, JSON.stringify({ runId, outcome: "blocked", blockReason: "incomplete", questions: ["Portfolio URL?"], submitAttempted: false })).run();
		d1.exec(`UPDATE job_applications SET status = 'blocked', block_reason = 'incomplete', block_questions = '["Portfolio URL?"]' WHERE id = 'ended-question'`);
		const current = (await call("GET", "/t1/application-queue/item?application_id=ended-question")).body.item;
		expect(current.actions).toContain("resume");
		expect(current.fillRun).toBeNull();
		sent.length = 0;
		const input = { action: "resume", application_id: "ended-question", expected_status: "blocked", expected_version: current.stateVersion, answers: [{ question: "Portfolio URL?", answer: "https://example.com/old" }], surface: "mcp" };
		const saved = await act("t1", input);
			expect(saved.status, JSON.stringify(saved.body)).toBe(200);
		expect(saved.body.result).toMatchObject({ outcome: "answers_saved", savedAnswers: 1, resumed: false, runId, runStatus: "blocked" });
		expect(saved.body.item).toMatchObject({ status: "blocked", fillRunId: runId, stateVersion: current.stateVersion + 1 });
		expect(sent).toEqual([]);
		const pending = () => pendingAnswersFor(env(), { instanceId: "ap", userId: "u1", kind: "apply_run", scope: "ended-question" });
		expect(await pending()).toMatchObject([{ answer: "https://example.com/old", answeredVia: "mcp", subjectId: "ended-question", taskId: runId }]);
		// #1577: remembered on the owner's Profile for later applications.
		expect(await d1.DB.prepare("SELECT custom FROM user_profile WHERE user_id = 'u1'").first<{ custom: string }>()).toMatchObject({ custom: expect.stringContaining('"portfolio_url":"https://example.com/old"') });
		// A correction supersedes the earlier answer. Once the next run consumes it, no old value resurfaces.
		const corrected = await act("ap", { ...input, expected_version: saved.body.item.stateVersion, answers: [{ question: "Portfolio URL?", answer: "https://example.com/current" }] });
		expect(corrected.status).toBe(200);
		const nextAnswers = await pending();
		expect(nextAnswers.map((a) => a.answer)).toEqual(["https://example.com/current"]);
		await markDecisionsApplied(env(), nextAnswers.map((a) => a.id), "separately-authorized-next-run");
		expect(await pending()).toEqual([]);
		expect(sent).toEqual([]);
		expect((await audit("ended-question")).at(-1)).toMatchObject({ actor: "owner", from_status: "blocked", to_status: "blocked", reason: "answers_saved_for_next_run" });
	});

	it("ended answer saving refuses stale versions, other owners, unknown questions and domain grants without writes", async () => {
		readyApp("ended-refused");
		const started = await act("t1", { action: "request_review", application_id: "ended-refused", expected_status: "materials_ready" });
		await d1.DB.prepare("UPDATE local_apply_runs SET status = 'blocked' WHERE id = ?1").bind(started.body.result.runId).run();
		d1.exec(`UPDATE job_applications SET status = 'blocked', block_questions = '["Notice period?"]' WHERE id = 'ended-refused'`);
		const current = (await call("GET", "/t1/application-queue/item?application_id=ended-refused")).body.item;
		const input = { action: "resume", application_id: "ended-refused", expected_status: "blocked", expected_version: current.stateVersion, answers: [{ question: "Notice period?", answer: "four weeks" }] };
		sent.length = 0;
		for (const patch of [{ expected_version: current.stateVersion + 1 }, { expected_version: undefined }, { answers: [] }, { answers: [{ question: "Unasked?", answer: "invented" }] }, { answers: [null] }, { allow_domains: ["jobs.example.com"] }]) expect((await act("t1", { ...input, ...patch })).status).toBeGreaterThanOrEqual(400);
		const batch = d1.DB.batch.bind(d1.DB);
		const raced = vi.spyOn(d1.DB, "batch").mockImplementationOnce(async (statements) => {
			d1.exec("UPDATE job_applications SET state_version = state_version + 1 WHERE id = 'ended-refused'");
			return batch(statements);
		});
		expect((await act("t1", input)).status).toBe(409);
		raced.mockRestore();
		d1.exec("UPDATE job_applications SET user_id = 'u2' WHERE id = 'ended-refused'");
		expect((await act("t1", input)).status).toBe(404);
		expect(await d1.DB.prepare("SELECT COUNT(*) AS n FROM owner_decisions WHERE subject_id = 'ended-refused'").first()).toEqual({ n: 0 });
		expect(sent).toEqual([]);
	});

	it("a paused fill offers resume with the owner's answer, and cancel", async () => {
		readyApp("pz");
		const started = await call("POST", "/t1/application-queue/actions", { action: "request_review", application_id: "pz", expected_status: "materials_ready" });
		const runId = started.body.result.runId;
		answers["/local-apply/status"] = { status: 200, body: { state: "paused", pause: { reason: "missing_answer", question: "Notice period?" }, lastSeq: 1, events: [{ seq: 1, type: "run.paused", at: "2026-10-07T00:06:00Z", pauseReason: "missing_answer" }] } };
		await call("GET", `/ap/application-runs/${runId}`);
		const paused = (await call("GET", "/t1/application-queue/item?application_id=pz")).body.item;
		expect(paused).toMatchObject({ status: "blocked", blockReason: "missing_answer", questions: ["Notice period?"], actions: ["resume", "cancel"], fillRun: { status: "paused", pause: { reason: "missing_answer" } } });
		answers["/local-apply/status"] = { status: 200, body: { state: "running", lastSeq: 2, events: [{ seq: 2, type: "run.resumed", at: "2026-10-07T00:07:00Z" }] } };
		const resumed = await act("t1", { action: "resume", application_id: "pz", expected_status: "blocked", answers: [{ question: "Notice period?", answer: "four weeks" }] });
		expect(resumed.body.result.outcome).toBe("resume_requested");
		expect(resumed.body.item.status).toBe("filling");
		expect(dispatches("/local-apply/resume")[0].body.answers).toEqual([{ question: "Notice period?", answer: "four weeks" }]);
		const cancelled = await call("POST", "/t1/application-queue/actions", { action: "cancel", application_id: "pz", expected_status: "filling" });
		expect(cancelled.body.item).toMatchObject({ status: "blocked", blockReason: "cancelled_by_owner" });
		expect(dispatches("/local-apply/cancel")).toHaveLength(1);
	});
});

describe("the trace: Scout lead → triage → Tailor run → Runner run → final record", () => {
	it("correlates every stage on one timeline, without content", async () => {
		await call("POST", "/t1/application-queue/actions", { action: "apply", scout_instance_id: "scout", record_id: "lead-new", expected_status: "new", expected_version: 0 });
		const appId = (await call("GET", "/t1/application-queue?status=tailoring")).body.items[0].applicationId as string;
		const tailorRun = dispatches("/local-artifact/run")[0].body.runId as string;
		// Pre-cloud stored run: this fixture exercises lifecycle/approval rather than byte transport.
		d1.DB.prepare("UPDATE local_artifact_runs SET policy = json_remove(policy, '$.cloudDocuments') WHERE id = ?1").bind(tailorRun).run();
		answers["/local-artifact/status"] = {
			status: 200,
			body: {
				state: "ended",
				lastSeq: 0,
				events: [],
				result: {
					runId: tailorRun,
					outcome: "completed",
					traceId: tailorRun,
					engineAuth: "machine-login",
					profileVersion: "0123456789abcdef",
					generatedAt: "2026-10-07T00:05:00.000Z",
					artifacts: [
						{ kind: "resume", path: `~/jobs/applications/lead-new/${tailorRun}/resume.md`, sha256: SHA_R, bytes: 9 },
						{ kind: "cover_letter", path: `~/jobs/applications/lead-new/${tailorRun}/cover-letter.md`, sha256: SHA_C, bytes: 9 },
					],
					sourceHashes: [],
				},
			},
		};
		// Reading it settles the tailoring, emits materials_ready, and the connection starts the Runner.
		await call("GET", `/t1/applications/${appId}`);
		const fillRun = dispatches("/local-apply/run")[0].body.runId as string;
		answers["/local-apply/status"] = { status: 200, body: { state: "ended", lastSeq: 0, events: [], result: { runId: fillRun, outcome: "awaiting_review", mode: "fill_and_review", traceId: fillRun, engineAuth: "machine-login", filled: 5, uploaded: ["resume"], submitAttempted: false, summary: "Filled." } } };
		await call("GET", `/ap/application-runs/${fillRun}`);
		// Older stored traces can still carry URL secrets: the shared projection must strip them,
		// while retaining the page destination and an observed action target for the console/MCP.
		for (const event of [
			{ type: "browser.navigated", at: "2026-10-07T00:05:01.000Z", url: "https://user:SECRET@au.seek.com/job/123?token=SECRET#SECRET" },
			{ type: "policy.decision", at: "2026-10-07T00:05:02.000Z", detail: { tool: "browser_click", class: "action", decision: "completed", target: "Apply" } },
		]) await d1.DB.prepare("UPDATE local_apply_runs SET trace = json_insert(trace, '$[#]', json(?1)) WHERE id = ?2").bind(JSON.stringify(event), fillRun).run();

		const viaTool = await call("GET", `/ap/application-queue/${appId}/trace`);
		const viaConsole = await call("GET", `/t1/application-queue/${appId}/trace`);
		expect(viaTool.body.correlation).toEqual(viaConsole.body.correlation);
		expect(viaConsole.body.correlation).toMatchObject({ scoutInstanceId: "scout", leadId: "lead-new", leadEventId: "scout:lead-new:1", tailorInstanceId: "t1", tailoringRunIds: [tailorRun], materialsReadyEventId: "t1:lead-new:1:materials", fillRunIds: [fillRun], status: "awaiting_review" });
		const sources = new Set(viaConsole.body.entries.map((e: { source: string }) => e.source));
		expect([...sources].sort()).toEqual(["delivery", "lead", "lifecycle", "runner", "tailor"]);
		expect(viaConsole.body.entries.filter((e: { source: string }) => e.source === "lifecycle").map((e: { type: string }) => e.type)).toEqual(["apply_requested→tailoring", "tailoring→materials_ready", "materials_ready→filling", "filling→awaiting_review"]);
		expect(viaConsole.body.entries.find((e: { source: string }) => e.source === "lead")).toMatchObject({ type: "triage.apply", detail: { from: "new", to: "apply_requested" } });
		expect(JSON.stringify(viaConsole.body)).not.toMatch(/recruiter@globex|private note/);
		expect(viaConsole.body.entries.find((e: { type: string }) => e.type === "browser.navigated")).toMatchObject({ detail: { url: "https://au.seek.com/job/123" } });
		expect(viaConsole.body.entries.find((e: { detail: { target?: string } }) => e.detail.target === "Apply")).toMatchObject({ detail: { tool: "browser_click", decision: "completed", target: "Apply" } });
		expect(JSON.stringify(viaConsole.body)).not.toContain("SECRET");
	});
});
