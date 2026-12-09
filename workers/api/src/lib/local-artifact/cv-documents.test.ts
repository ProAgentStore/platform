/** #1624: tailored documents are mirrored to the CV app by the platform, a CV failure never blocks anything, and the Jobs app receives no application data (#1769). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, type RealSchemaD1 } from "../d1-sqlite.js";
import { sha256Hex } from "../../agent-storage-utils.js";
import { materializeApplicationDocument } from "../../agent-document-routes.js";
import type { Env } from "../../types.js";
import type { LocalArtifactResultEnvelope } from "./contract.js";
import type { PortableDocument } from "./document-contract.js";
import type { TailorRun } from "./store.js";
import { pipelineHealth } from "../applications/pipeline-health.js";

const { exportCall } = vi.hoisted(() => ({ exportCall: vi.fn() }));
vi.mock("../../routes/instances-runtime.js", () => ({ callRuntime: exportCall, runtimeJson: (r: Response) => r.json() }));
/** Every call to a Jobs tool. The Jobs app receives no application data (#1769), so this stays empty. */
const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
const cvCalls: Array<{ tool: string; args: Record<string, unknown>; instanceId: string; url: string }> = [];
let cvOutcome: { ok: true } | { ok: false; reason: "failed" | "no_grant"; detail: string } = { ok: true };
/**
 * SYNTHETIC stores that follow the published tool contracts (list_app_tools for the jobs and cv apps), so a write can be
 * read back through the app's own read tool. They validate required params the way the real tools declare them. They are
 * NOT the live apps: they prove what PAGS sends and records, not how jobs.proappstore.online or cv.proappstore.online behave.
 * Off by default (`fake = false`), so the canned `cvOutcome` tests above are untouched.
 */
let fake = false;
type Row = Record<string, unknown>;
const cvStore = new Map<string, Row>(); // key: external_id|kind
const missing = (args: Record<string, unknown>, required: string[]) => required.filter((k) => typeof args[k] !== "string" || !(args[k] as string).trim());
const bad = (detail: string) => ({ ok: false as const, reason: "failed" as const, detail });
function fakeCv(tool: string, args: Record<string, unknown>) {
	if (tool === "save_document") {
		const m = missing(args, ["external_id", "kind", "company", "position", "content_md"]);
		if (m.length) return bad(`missing required param: ${m.join(", ")}`);
		if (!["resume", "cover_letter", "answers"].includes(String(args.kind))) return bad(`bad kind ${String(args.kind)}`);
		const key = `${String(args.external_id)}|${String(args.kind)}`;
		cvStore.set(key, { ...args, status: cvStore.get(key)?.status ?? "tailored" });
		return { ok: true as const };
	}
	if (tool === "set_document_status") {
		const rows = [...cvStore.values()].filter((r) => r.external_id === args.external_id && (!args.kind || r.kind === args.kind));
		if (!rows.length) return bad("no documents for that application");
		for (const r of rows) Object.assign(r, { status: args.status, ...(args.note ? { status_note: args.note } : {}), ...(args.submitted_at ? { submitted_at: args.submitted_at } : {}) });
		return { ok: true as const };
	}
	if (tool === "get_document") {
		const rows = [...cvStore.values()].filter((r) => r.external_id === args.external_id && (!args.kind || r.kind === args.kind));
		return { ok: true as const, data: rows.length ? rows : "No results found." };
	}
	return bad(`unexpected cv tool ${tool}`);
}
vi.mock("../jobs-app.js", async (importOriginal) => ({
	appRows: (await importOriginal<typeof import("../jobs-app.js")>()).appRows,
	JOBS_MCP_URL: "https://mcp.proappstore.online/mcp/apps/jobs",
	CV_MCP_URL: "https://mcp.proappstore.online/mcp/apps/cv",
	callJobsTool: async (_env: unknown, _who: unknown, tool: string, args: Record<string, unknown>) => {
		calls.push({ tool, args });
		return { ok: true };
	},
	callAppTool: async (_env: unknown, who: { instanceId: string }, url: string, tool: string, args: Record<string, unknown>) => {
		cvCalls.push({ tool, args, instanceId: who.instanceId, url });
		if (fake) return fakeCv(tool, args);
		return cvOutcome;
	},
	jobsAccountProblem: async () => null,
}));
const { persistCloudDocuments } = await import("./cloud-documents.js");
const { moveApplication } = await import("../local-apply/store.js");
const { settleApplication, setApplicationMirror } = await import("./store.js");
const { syncApplicationToCv, syncPendingToCv, CV_SYNC_RETRY_MS } = await import("../cv-documents.js");
const { callAppTool, CV_MCP_URL } = await import("../jobs-app.js");
// What index.ts does at startup.
setApplicationMirror(async (e, u, id) => {
	await syncApplicationToCv(e, u, id);
});

let d1: RealSchemaD1;
let files: Map<string, { meta: Record<string, unknown>; bytes: Uint8Array }>;
let uploads = 0;
const run = { id: "tailor-run", instanceId: "tailor", applicationId: "application" } as TailorRun;
const env = () => ({ DB: d1.DB, AGENT: {
	idFromName: (id: string) => id,
	get: (instance: string) => ({ fetch: async (req: Request) => {
		const url = new URL(req.url);
		if (url.pathname === "/files") {
			uploads++;
			const body = await req.json<{ name: string; contentBase64: string; mime_type: string; user_id: string }>();
			const bytes = Uint8Array.from(atob(body.contentBase64), (c) => c.charCodeAt(0));
			const meta = { id: `file-${uploads}`, name: body.name, userId: body.user_id, mimeType: body.mime_type, r2Version: `v-${uploads}`, originalSha256: await sha256Hex(bytes), size: bytes.length };
			files.set(`${instance}/${meta.id}`, { meta, bytes });
			return Response.json(meta, { status: 201 });
		}
		if (url.pathname.startsWith("/job-leads/")) return Response.json({});
		const id = url.pathname.split("/")[2];
		return materializeApplicationDocument({ fileGet: async () => {
			const file = files.get(`${instance}/${id}`);
			return file ? { meta: file.meta, body: new Response(file.bytes).body } : null;
		} } as never, id, req);
	} }),
} }) as unknown as Env;

/** An application settled `materials_ready` with its exact documents stored, through the real settle path. */
async function readyApplication() {
	const docs: PortableDocument[] = await Promise.all((["resume", "cover_letter", "profile"] as const).map(async (role) => {
		const bytes = new TextEncoder().encode(`Synthetic ${role} text\n`);
		return { role, name: `${role}.md`, mimeType: "text/markdown" as const, bytes: bytes.length, sha256: await sha256Hex(bytes), contentBase64: btoa(String.fromCharCode(...bytes)) };
	}));
	const result: LocalArtifactResultEnvelope = { runId: run.id, outcome: "completed", traceId: run.id, engineAuth: "machine-login", profileVersion: "v", artifacts: docs.slice(0, 2).map((d) => ({ kind: d.role as "resume" | "cover_letter", path: `~/jobs/${d.name}`, sha256: d.sha256, bytes: d.bytes })), sourceHashes: [{ role: "profile", path: "~/profile.md", sha256: docs[2].sha256, bytes: docs[2].bytes }] };
	exportCall.mockImplementation(async () => Response.json({ runId: run.id, instanceId: run.instanceId, documents: docs }));
	await persistCloudDocuments(env(), {} as never, "owner", run, result, 1);
	await settleApplication(env(), "tailor", "owner", "application", run.id, { to: "materials_ready", resumeArtifact: result.artifacts[0], coverLetterArtifact: result.artifacts[1], profileVersion: "v", generatedAt: "2026-11-07T00:00:00Z" }, 2000);
}

beforeEach(() => {
	fake = false;
	cvStore.clear();
	calls.length = 0;
	cvCalls.length = 0;
	cvOutcome = { ok: true };
	files = new Map();
	uploads = 0;
	d1 = realSchemaD1();
	d1.exec(`INSERT INTO users(id, github_login) VALUES ('owner', 'owner');
	INSERT INTO agents(id, owner_id, slug, name, config) VALUES ('tailor-agent','owner','tailor','Tailor','{"capabilities":{"runtime":"local_artifact","surfaces":[]}}');
	INSERT INTO agent_instances(id, agent_id, user_id, status, config) VALUES ('tailor','tailor-agent','owner','active','{}'), ('apply','tailor-agent','owner','active','{}');
	INSERT INTO job_applications(id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, tailoring_run_id, created_at, updated_at)
	VALUES ('application','tailor','owner','scout','lead',1,'request','tailoring','{"leadUrl":"https://jobs.example.com/job","lead":{"title":"Engineer","company":"Acme","location":"Melbourne"}}','tailor-run',1000,1000);
	INSERT INTO local_artifact_runs(id, instance_id, user_id, application_id, request_id, status, policy, created_at, updated_at, started_at)
	VALUES ('tailor-run','tailor','owner','application','request','running','{"cloudDocuments":true,"maxMinutes":10,"engine":"codex","authMode":"machine","workspace":"~/jobs","sources":[],"retainDays":0}',1000,1000,1000);
	INSERT INTO owner_decisions(id, instance_id, user_id, subject_kind, subject_id, scope, question, answer, answered_via, asked_at, answered_at, history)
	VALUES ('d1','apply','owner','apply_run','run','application','Work rights?','Citizen','console',1,2,'[]');`);
});
afterEach(() => d1.close());

describe("#1624: tailoring completion and Runner outcomes -> CV save_document / set_document_status", () => {
	const cvRow = () => d1.sqlite.prepare("SELECT cv_synced_key AS k, cv_sync_error AS e FROM job_applications WHERE id='application'").get() as { k: string | null; e: string | null };

	it("materials_ready saves the resume, cover letter and answers once each, as the Tailor, on the CV endpoint", async () => {
		await readyApplication();
		await syncApplicationToCv(env(), "owner", "application"); // a repeat changes nothing
		expect(cvCalls.map((c) => [c.tool, c.args.kind])).toEqual([["save_document", "resume"], ["save_document", "cover_letter"], ["save_document", "answers"]]);
		for (const c of cvCalls) expect(c).toMatchObject({ instanceId: "tailor", url: "https://mcp.proappstore.online/mcp/apps/cv" });
		expect(cvCalls[0].args).toEqual({ external_id: "application", kind: "resume", company: "Acme", position: "Engineer", job_url: "https://jobs.example.com/job", content_md: "Synthetic resume text\n", file_name: expect.stringMatching(/resume/) });
		expect(cvCalls[2].args.content_md).toBe("**Work rights?**\n\nCitizen");
		expect(cvRow()).toEqual({ k: "tailor-run|materials_ready", e: null });
	});

	it("a run built from the CV book records its revision, playbook and region on every document", async () => {
		d1.exec(`UPDATE local_artifact_runs SET policy = json_set(policy, '$.uploadedSources', json('[{"role":"resume","fileId":"cv-career-book","version":"book-r42.pm.AU-VIC"},{"role":"profile","fileId":"cv-profile-playbook","version":"book-r42.pm.AU-VIC"}]')) WHERE id = 'tailor-run'`);
		await readyApplication();
		for (const c of cvCalls) expect(c.args).toMatchObject({ book_revision: 42, playbook_kind: "pm", region: "AU-VIC" });
	});

	it("a confirmed submit sets status submitted with submitted_at", async () => {
		await readyApplication();
		cvCalls.length = 0;
		const get = async () => (await d1.DB.prepare("SELECT id, status, state_version AS stateVersion FROM job_applications WHERE id='application'").first()) as never;
		await moveApplication(env(), await get(), "owner", { to: "filling", actor: "runner", actorInstanceId: "apply", runId: "fill", bindRun: "fill" }, 3000);
		await moveApplication(env(), await get(), "owner", { to: "submitted", actor: "runner", actorInstanceId: "apply", runId: "fill", expectRun: "fill", submitted: { at: "2026-11-07T01:02:03.000Z", url: "https://jobs.example.com/done" } }, 4000);
		const status = cvCalls.filter((c) => c.tool === "set_document_status");
		expect(status).toHaveLength(1);
		expect(status[0].args).toEqual({ external_id: "application", status: "submitted", submitted_at: Date.parse("2026-11-07T01:02:03.000Z") });
	});

	it("a CV failure never blocks tailoring, is shown in health, and is retried by its own sweep", async () => {
		cvOutcome = { ok: false, reason: "failed", detail: "CV is down" };
		await readyApplication();
		expect(cvRow()).toMatchObject({ k: null });
		expect(cvRow().e).toContain("CV is down");
		const health = await pipelineHealth(env(), "owner", { scouts: [], tailors: ["tailor"], runners: [] }, [], Date.now());
		expect(health.problems.map((p) => p.code)).toContain("cv_sync_failing");
		d1.exec(`UPDATE job_applications SET updated_at = ${Date.now()}`);
		cvOutcome = { ok: true };
		expect(await syncPendingToCv(env(), Date.now() + 1000)).toBe(0); // backed off
		expect(await syncPendingToCv(env(), Date.now() + CV_SYNC_RETRY_MS + 1000)).toBe(1);
		expect(cvRow()).toMatchObject({ k: "tailor-run|materials_ready", e: null });
	});

	it("an instance with no CV grant is quiet", async () => {
		cvOutcome = { ok: false, reason: "no_grant", detail: "no grant" };
		await readyApplication();
		const health = await pipelineHealth(env(), "owner", { scouts: [], tailors: ["tailor"], runners: [] }, [], Date.now());
		expect(health.problems.map((p) => p.code)).not.toContain("cv_sync_failing");
	});
});

describe("#1769: the Jobs app receives no application data", () => {
	it("makes no Jobs tool call across tailoring and an archive, even for a lead with no URL", async () => {
		d1.exec(`UPDATE job_applications SET lead = '{"lead":{"title":"Engineer","company":"Acme"}}' WHERE id='application'`);
		await readyApplication();
		const get = async () => (await d1.DB.prepare("SELECT id, status, state_version AS stateVersion FROM job_applications WHERE id='application'").first()) as never;
		await moveApplication(env(), await get(), "owner", { to: "archived", actor: "owner", actorInstanceId: "tailor", reason: "not_interested" }, 3000);
		expect(cvCalls.map((c) => c.tool)).toContain("save_document"); // CV takes job_url as optional, so the documents still copy
		expect(calls).toEqual([]);
	});
});

describe("synthetic: write, then read back through the app's own read tool", () => {
	const who = { userId: "owner", instanceId: "tailor" };
	const submit = async () => {
		const get = async () => (await d1.DB.prepare("SELECT id, status, state_version AS stateVersion FROM job_applications WHERE id='application'").first()) as never;
		await moveApplication(env(), await get(), "owner", { to: "filling", actor: "runner", actorInstanceId: "apply", runId: "fill", bindRun: "fill" }, 3000);
		await moveApplication(env(), await get(), "owner", { to: "submitted", actor: "runner", actorInstanceId: "apply", runId: "fill", expectRun: "fill", submitted: { at: "2026-11-07T01:02:03.000Z", url: "https://jobs.example.com/done" } }, 4000);
	};

	it("synthetic: CV save_document + set_document_status, then get_document returns each document that was written", async () => {
		fake = true;
		await readyApplication();
		await submit();

		// Three documents when the materials are ready, the same three re-saved on submit (keyed by external_id + kind, so
		// they replace rather than duplicate), then one status call.
		expect(cvCalls.filter((c) => c.tool === "save_document").map((c) => c.args.kind)).toEqual(["resume", "cover_letter", "answers", "resume", "cover_letter", "answers"]);
		expect(cvCalls.filter((c) => c.tool === "set_document_status")).toHaveLength(1);

		const read = await callAppTool(env(), who, CV_MCP_URL, "get_document", { external_id: "application" });
		expect(read.ok).toBe(true);
		const docs = (read as { data: Row[] }).data;
		expect(docs.map((d) => d.kind).sort()).toEqual(["answers", "cover_letter", "resume"]);
		for (const d of docs) expect(d).toMatchObject({ external_id: "application", company: "Acme", position: "Engineer", status: "submitted", submitted_at: Date.parse("2026-11-07T01:02:03.000Z") });
		expect(docs.find((d) => d.kind === "resume")?.content_md).toBe("Synthetic resume text\n");
		expect(docs.find((d) => d.kind === "answers")?.content_md).toBe("**Work rights?**\n\nCitizen");
		// One kind, as the tool's `kind` param narrows it.
		const one = await callAppTool(env(), who, CV_MCP_URL, "get_document", { external_id: "application", kind: "cover_letter" });
		expect((one as { data: Row[] }).data).toHaveLength(1);
	});

	it("the fakes enforce the published required params, so a write PAGS got wrong would fail here", async () => {
		fake = true;
		expect(await callAppTool(env(), who, CV_MCP_URL, "save_document", { external_id: "x", kind: "resume", company: "c", position: "p" })).toMatchObject({ ok: false, detail: expect.stringContaining("content_md") });
	});
});

describe("PAGS keeps the references to what it sent", () => {
	it("after a sync the application row holds the CV key and times, and the exact stored documents' receipts", async () => {
		fake = true;
		await readyApplication();
		const r = () => d1.sqlite.prepare("SELECT cv_synced_key AS ck, cv_sync_at AS cat, cv_sync_error AS ce, tailoring_run_id AS run FROM job_applications WHERE id='application'").get() as Record<string, unknown>;
		expect(r()).toMatchObject({ ck: "tailor-run|materials_ready", ce: null, run: "tailor-run" });
		expect(typeof r().cat).toBe("number");

		// The sha-pinned receipts the Runner verifies are untouched by the mirrors: one per role, with a hash and a size.
		const receipts = d1.sqlite.prepare("SELECT role, sha256, bytes FROM application_documents WHERE application_id='application' AND tailoring_run_id='tailor-run' ORDER BY role").all() as Array<{ role: string; sha256: string; bytes: number }>;
		expect(receipts.map((x) => x.role)).toEqual(["cover_letter", "profile", "resume"]);
		for (const x of receipts) {
			expect(x.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(x.bytes).toBeGreaterThan(0);
		}

		// A later state moves the keys forward and keeps the run reference.
		const get = async () => (await d1.DB.prepare("SELECT id, status, state_version AS stateVersion FROM job_applications WHERE id='application'").first()) as never;
		await moveApplication(env(), await get(), "owner", { to: "archived", actor: "owner", actorInstanceId: "tailor", reason: "not_interested" }, 3000);
		expect(r()).toMatchObject({ ck: "tailor-run|archived", run: "tailor-run" });
	});
});
