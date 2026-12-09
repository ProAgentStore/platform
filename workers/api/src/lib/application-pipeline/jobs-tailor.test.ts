/** #1770: the Tailor takes work from the Jobs queue under a lease, writes documents to CV, and keeps no PAGS application state. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../d1-sqlite.js";
import { generateMaterials, jobsPipelineProblems, syncJobsTailorRuns, tailorFromJobsQueue } from "./jobs-tailor.js";
import { pipelineHealthFrom } from "../applications/pipeline-health.js";
import { shapedOutcome } from "../__tests__/jobs-contract.js";
import type { Env } from "../../types.js";

type Out = { ok: true; data?: unknown } | { ok: false; reason: "failed" | "no_grant" | "not_connected"; detail: string };
const calls: Array<{ app: "jobs" | "cv"; tool: string; args: Record<string, unknown> }> = [];
let answer: (tool: string, args: Record<string, unknown>) => Out;
let granted: boolean;
let runtime: unknown;
const runtimeCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
let runtimeAnswer: (path: string) => Response;
let materialize: () => Promise<unknown>;

vi.mock("../jobs-app.js", async (orig) => ({
	...(await orig<typeof import("../jobs-app.js")>()),
	appAccountProblem: async () => null,
	callAppTool: async (_env: unknown, _who: unknown, url: string, tool: string, args: Record<string, unknown>) => {
		calls.push({ app: url.endsWith("/cv") ? "cv" : "jobs", tool, args });
		const app = url.endsWith("/cv") ? "cv" : "jobs";
		return shapedOutcome(app, tool, args, answer(tool, args));
	},
}));
vi.mock("../mcp-consent.js", async (orig) => ({ ...(await orig<typeof import("../mcp-consent.js")>()), hasMcpConsent: async () => granted }));
vi.mock("../agent-capabilities.js", () => ({ capabilitiesForInstance: async () => ({ runtime: "local_artifact" }) }));
vi.mock("../instance-preferences.js", () => ({ instancePreferencesFor: async () => undefined }));
vi.mock("../runner-admission-gate.js", () => ({ overloadRefusal: async () => null }));
vi.mock("../local-artifact/cv-sources.js", async (orig) => ({ ...(await orig<typeof import("../local-artifact/cv-sources.js")>()), materializeCvTailorSources: () => materialize() }));
vi.mock("../local-artifact/tailor.js", async (orig) => ({ ...(await orig<typeof import("../local-artifact/tailor.js")>()), ownerAnswersFor: async () => [] }));
vi.mock("../../routes/instances-runtime.js", () => ({
	getLiveRuntime: async () => runtime,
	callRuntime: async (_env: unknown, _rt: unknown, path: string, init: { body: string }) => {
		runtimeCalls.push({ path, body: JSON.parse(init.body) as Record<string, unknown> });
		return runtimeAnswer(path);
	},
	runtimeJson: async (r: Response) => r.json(),
}));

let d1: RealSchemaD1;
let env: Env;
let fileWrites: number;
const target = { instance_id: "tailor", user_id: "u1" };
const APP = { id: "app-1", external_id: "lead-1", title: "Platform Engineer", company_name: "Acme", location: "Melbourne, VIC", source: "seek.com.au", source_url: "https://seek.com.au/job/1", original_url: "https://careers.acme.example/1", status: "tailoring", version: 3, lease_id: "lease-1" };
const sourcesFromCv = [{ role: "resume", fileId: "cv-career-book", version: "book-r7.pm.AU-VIC", originalSha256: "a".repeat(64), extractedTextSha256: "a".repeat(64), extractedAt: "2026-12-09T00:00:00Z", text: "book" }, { role: "profile", fileId: "cv-profile-playbook", version: "book-r7.pm.AU-VIC", originalSha256: "b".repeat(64), extractedTextSha256: "b".repeat(64), extractedAt: "2026-12-09T00:00:00Z", text: "profile" }];
const tools = () => calls.map((c) => c.tool);
const sha = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (text: string) => btoa(text);

beforeEach(() => {
	calls.length = 0;
	runtimeCalls.length = 0;
	fileWrites = 0;
	granted = true;
	runtime = { runner_version: "9.9.9", runner_node: "laptop" };
	materialize = async () => sourcesFromCv;
	runtimeAnswer = () => Response.json({ ok: true });
	answer = (tool) => (tool === "claim_next_application" || tool === "get_my_application" ? { ok: true, data: [APP] } : { ok: true, data: [{ id: "app-1" }] });
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["tailor"] });
	env = { DB: d1.DB, AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { fileWrites++; return Response.json({}); } }) } } as unknown as Env;
});
afterEach(() => d1.close());

const count = (table: string) => (d1.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const run = () => d1.sqlite.prepare("SELECT * FROM jobs_tailor_runs").get() as Record<string, unknown>;

describe("Tailor tick: taking work from the Jobs queue", () => {
	it("claims the next apply_requested application with a lease and label, then dispatches it to the runner; no PAGS application state", async () => {
		const out = await tailorFromJobsQueue(env, target);
		expect(out).toMatchObject({ outcome: "started", applicationId: "app-1", link: "https://jobs.proappstore.online/#/applications/app-1", summary: expect.stringContaining("app-1") });
		expect(calls[0]).toMatchObject({ app: "jobs", tool: "claim_next_application", args: { status: "apply_requested", agent_label: "pags-tailor", lease_seconds: 900 } });
		const dispatched = runtimeCalls.find((c) => c.path === "/local-artifact/run");
		expect(dispatched?.body).toMatchObject({ lead: { leadId: "app-1", lead: { title: "Platform Engineer", company: "Acme" } }, uploadedSources: [{ role: "resume" }, { role: "profile" }] });
		expect(run()).toMatchObject({ jobs_application_id: "app-1", lease_id: "lease-1", status: "running", provenance: JSON.stringify({ book_revision: 7, playbook_kind: "pm", region: "AU-VIC" }) });
		expect(count("job_applications")).toBe(0);
		expect(count("application_documents")).toBe(0);
		expect(fileWrites).toBe(0);
	});

	it("claims nothing while this Tailor already has a run going: two ticks never tailor the same application", async () => {
		await tailorFromJobsQueue(env, target);
		calls.length = 0;
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "busy" });
		expect(calls.filter((c) => c.tool === "claim_next_application")).toEqual([]);
	});

	it("an empty queue is idle and clears an earlier problem", async () => {
		answer = () => ({ ok: true, data: "No results found." });
		d1.exec("INSERT INTO jobs_pipeline_state (instance_id, user_id, problem, detail, checked_at) VALUES ('tailor', 'u1', 'settings_invalid', 'x', 1)");
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "idle" });
		expect(count("jobs_pipeline_state")).toBe(0);
	});

	it("a missing grant pauses with a named health problem and touches nothing", async () => {
		granted = false;
		const out = await tailorFromJobsQueue(env, target);
		expect(out).toMatchObject({ outcome: "paused", problem: "missing_grant" });
		expect(calls).toEqual([]);
		expect(runtimeCalls).toEqual([]);
		const problems = await jobsPipelineProblems(env, "u1");
		expect(problems).toEqual([expect.objectContaining({ instanceId: "tailor", problem: "missing_grant" })]);
		const health = pipelineHealthFrom({ pipeline: { scouts: [], tailors: ["tailor"], runners: [] }, edges: [], sources: [], now: 0, jobsPipeline: problems });
		expect(health.problems).toContainEqual(expect.objectContaining({ code: "jobs_pipeline_paused", instanceId: "tailor" }));
		expect(count("job_applications")).toBe(0);
	});

	it("a Jobs outage pauses the pipeline and the next tick backs off instead of claiming again", async () => {
		answer = () => ({ ok: false, reason: "failed", detail: "HTTP 503" });
		expect(await tailorFromJobsQueue(env, target, 1_000)).toMatchObject({ outcome: "paused", problem: "jobs_unavailable" });
		calls.length = 0;
		expect(await tailorFromJobsQueue(env, target, 2_000)).toMatchObject({ outcome: "paused", problem: "jobs_unavailable" });
		expect(calls).toEqual([]);
		expect(count("job_applications")).toBe(0);
	});

	it("a CV outage hands the claimed application back to the queue and pauses; nothing falls back to PAGS state", async () => {
		materialize = async () => { throw new Error("the CV app's get_career_book is unavailable (failed: HTTP 503)"); };
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "paused", problem: "cv_unavailable" });
		expect(calls.at(-1)).toMatchObject({ tool: "release_application", args: { application_id: "app-1", lease_id: "lease-1", outcome: "requeue" } });
		expect(count("jobs_tailor_runs")).toBe(0);
		expect(count("job_applications")).toBe(0);
	});

	it("a CV outage whose release is refused names both in the pipeline problem (#1775)", async () => {
		materialize = async () => { throw new Error("the CV app's get_career_book is unavailable (credential_expired)"); };
		answer = (tool) => (tool === "release_application" ? { ok: false, reason: "failed", detail: "Tool release_application not found" } : { ok: true, data: [APP] });
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "paused", problem: "cv_unavailable", detail: expect.stringContaining("The lease could not be returned (jobs: Tool release_application not found)") });
		expect(await jobsPipelineProblems(env, "u1")).toEqual([{ instanceId: "tailor", problem: "cv_unavailable", detail: expect.stringContaining("credential_expired") }]);
	});

	it("a refused release is a visible pipeline problem with Jobs' detail, not a dropped result (#1775)", async () => {
		runtimeAnswer = () => Response.json({ error: "already tailoring 1 application(s) for this agent (limit 1)" }, { status: 409 });
		answer = (tool) => (tool === "release_application" ? { ok: false, reason: "failed", detail: "Tool release_application not found" } : { ok: true, data: [APP] });
		await tailorFromJobsQueue(env, target);
		const [problem] = await jobsPipelineProblems(env, "u1");
		expect(problem).toMatchObject({ instanceId: "tailor", problem: "jobs_unavailable" });
		expect(problem.detail).toContain("release_application (requeue) was refused");
		expect(problem.detail).toContain("app-1");
		expect(problem.detail).toContain("Tool release_application not found");
	});

	it("a busy runner puts the application back in the queue", async () => {
		runtimeAnswer = () => Response.json({ error: "already tailoring 1 application(s) for this agent (limit 1)" }, { status: 409 });
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "refused" });
		expect(calls.at(-1)).toMatchObject({ tool: "release_application", args: { outcome: "requeue", lease_id: "lease-1" } });
		expect(run()).toMatchObject({ status: "released" });
	});

	it("a throw between the claim and the run row hands the application back instead of stranding it (#1776)", async () => {
		d1.exec("CREATE TRIGGER no_runs BEFORE INSERT ON jobs_tailor_runs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "paused", problem: "jobs_unavailable" });
		expect(calls.at(-1)).toMatchObject({ tool: "release_application", args: { application_id: "app-1", lease_id: "lease-1", outcome: "requeue" } });
	});

	it("a malformed posting whose block Jobs never took returns the lease to the queue (#1776)", async () => {
		answer = (tool) => (tool === "claim_next_application" ? { ok: true, data: [{ ...APP, title: "" }] } : tool === "upsert_application" ? { ok: false, reason: "failed", detail: "HTTP 503" } : { ok: true, data: [{ id: "app-1" }] });
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "refused" });
		expect(tools()).toEqual(["claim_next_application", "upsert_application", "release_application"]);
		expect(calls.at(-1)?.args).toMatchObject({ outcome: "requeue", lease_id: "lease-1" });
	});

	it("a release that answers no row while the lease is still held is a visible problem (#1776)", async () => {
		runtimeAnswer = () => Response.json({ error: "already tailoring 1 application(s) for this agent (limit 1)" }, { status: 409 });
		answer = (tool) => (tool === "release_application" ? { ok: true, data: "No results found." } : { ok: true, data: [APP] });
		await tailorFromJobsQueue(env, target);
		const [problem] = await jobsPipelineProblems(env, "u1");
		expect(problem.detail).toContain("returned no row");
		expect(problem.detail).toContain("app-1");
	});

	it("no runner connected claims nothing", async () => {
		runtime = null;
		expect(await tailorFromJobsQueue(env, target)).toMatchObject({ outcome: "no_runner" });
		expect(calls).toEqual([]);
	});
});

describe("generate_application_materials", () => {
	const event = { eventType: "job.lead.apply_requested", eventId: "e1" };
	it("once this Tailor has a schedule, the Scout's apply event starts no PAGS application", async () => {
		d1.exec("INSERT INTO agent_triggers (id, user_id, agent_id, instance_id, name, type, action, schedule) VALUES ('t-jobs', 'u1', 'agent-1', 'tailor', 'jobs queue', 'cron', 'generate_application_materials', 'every 5 minutes')");
		expect(await generateMaterials(env, target, event)).toMatchObject({ outcome: "moved_to_jobs" });
		expect(count("job_applications")).toBe(0);
		expect(calls).toEqual([]);
	});

	it("a cron payload ticks the Jobs queue", async () => {
		expect(await generateMaterials(env, target, { schedule: "every 5 minutes" })).toMatchObject({ outcome: "started", applicationId: "app-1" });
	});

});

describe("Tailor sync: lease, documents, outcome", () => {
	const RESUME = "# Resume\nBuilt things.";
	const COVER = "Dear Acme,\nHire me.";
	let resumeSha = "";
	let coverSha = "";
	let state: "running" | "ended";
	let result: Record<string, unknown>;
	beforeEach(async () => {
		resumeSha = await sha(RESUME);
		coverSha = await sha(COVER);
		const profile = "profile text";
		const documents = [
			{ role: "resume", name: "resume.md", mimeType: "text/markdown", sha256: resumeSha, bytes: RESUME.length, contentBase64: b64(RESUME) },
			{ role: "cover_letter", name: "cover-letter.md", mimeType: "text/markdown", sha256: coverSha, bytes: COVER.length, contentBase64: b64(COVER) },
			{ role: "profile", name: "profile.md", mimeType: "text/markdown", sha256: await sha(profile), bytes: profile.length, contentBase64: b64(profile) },
		];
		state = "ended";
		await tailorFromJobsQueue(env, target, 1_000);
		const id = String(run().id);
		result = { runId: id, outcome: "completed", artifacts: [{ kind: "resume", path: "~/jobs/r.md", sha256: resumeSha, bytes: RESUME.length }, { kind: "cover_letter", path: "~/jobs/c.md", sha256: coverSha, bytes: COVER.length }], sourceHashes: [], profileVersion: "p1", engineAuth: "machine-login", traceId: "t1" };
		runtimeAnswer = (path) => (path === "/local-artifact/documents" ? Response.json({ runId: id, instanceId: "tailor", documents }) : Response.json({ runId: id, state, events: [], lastSeq: 4, result }));
		calls.length = 0;
		runtimeCalls.length = 0;
	});

	it("writes both documents to CV keyed by the Jobs application id, then materials_ready with their hashes under the lease; keeps no Files", async () => {
		expect(await syncJobsTailorRuns(env, 25, 2_000)).toBe(1);
		const saves = calls.filter((c) => c.tool === "save_document");
		expect(saves.map((c) => c.args)).toEqual([
			expect.objectContaining({ external_id: "app-1", kind: "resume", content_md: RESUME, company: "Acme", position: "Platform Engineer", book_revision: 7, playbook_kind: "pm", region: "AU-VIC", generated_by: "pags-tailor" }),
			expect.objectContaining({ external_id: "app-1", kind: "cover_letter", content_md: COVER }),
		]);
		expect(saves.every((c) => c.app === "cv")).toBe(true);
		const ready = calls.find((c) => c.tool === "upsert_application");
		expect(ready?.args).toMatchObject({ application_id: "app-1", status: "materials_ready", resume_sha256: resumeSha, cover_letter_sha256: coverSha, lease_id: "lease-1", agent_label: "pags-tailor" });
		expect(tools().indexOf("upsert_application")).toBeGreaterThan(tools().lastIndexOf("save_document"));
		expect(calls.find((c) => c.tool === "record_application_event")?.args).toMatchObject({ kind: "document", agent_label: "pags-tailor" });
		expect(run()).toMatchObject({ status: "completed", ended_at: 2_000 });
		expect(fileWrites).toBe(0);
		expect(count("application_documents")).toBe(0);
		expect(count("job_applications")).toBe(0);
	});

	it("renews the lease while the run is going", async () => {
		state = "running";
		await syncJobsTailorRuns(env, 25, 1_000 + 5 * 60_000);
		expect(calls[0]).toMatchObject({ tool: "renew_lease", args: { application_id: "app-1", lease_id: "lease-1" } });
		expect(run()).toMatchObject({ status: "running", runner_seq: 4, lease_renewed_at: 1_000 + 5 * 60_000 });
	});

	it("stops and writes nothing when the lease is no longer ours", async () => {
		state = "running";
		answer = (tool) => (tool === "renew_lease" ? { ok: true, data: "No results found." } : { ok: true, data: [{ id: "app-1" }] });
		await syncJobsTailorRuns(env, 25, 1_000 + 5 * 60_000);
		expect(run()).toMatchObject({ status: "failed" });
		expect(runtimeCalls.map((c) => c.path)).toContain("/local-artifact/cancel");
		expect(tools()).toEqual(["renew_lease"]);
	});

	it("a CV outage while saving leaves the run to retry, with no result written to Jobs", async () => {
		answer = (tool) => (tool === "save_document" ? { ok: false, reason: "failed", detail: "HTTP 503" } : tool === "get_my_application" ? { ok: true, data: [APP] } : { ok: true, data: [{ id: "app-1" }] });
		await syncJobsTailorRuns(env, 25, 2_000);
		expect(run()).toMatchObject({ status: "running" });
		expect(tools()).not.toContain("upsert_application");
		expect(await jobsPipelineProblems(env, "u1")).toEqual([expect.objectContaining({ problem: "cv_unavailable" })]);
	});

	it("does not save twice when Jobs already recorded this run's result (crash between the writes)", async () => {
		answer = (tool) => (tool === "get_my_application" ? { ok: true, data: [{ ...APP, status: "materials_ready", resume_sha256: resumeSha }] } : { ok: true, data: [{ id: "app-1" }] });
		await syncJobsTailorRuns(env, 25, 2_000);
		expect(tools()).not.toContain("save_document");
		expect(run()).toMatchObject({ status: "completed" });
	});

	it("needs_human blocks the Jobs application with the runner's questions", async () => {
		result = { ...result, outcome: "needs_human", artifacts: [], blockReason: "missing_information", questions: ["Which visa?"] };
		await syncJobsTailorRuns(env, 25, 2_000);
		expect(calls.find((c) => c.tool === "upsert_application")?.args).toMatchObject({ application_id: "app-1", status: "blocked", block_reason: "missing_information", questions: JSON.stringify(["Which visa?"]), lease_id: "lease-1" });
		expect(run()).toMatchObject({ status: "blocked" });
	});

	it("a failed run fails the application in Jobs with the reason", async () => {
		result = { ...result, outcome: "failed", artifacts: [], error: "engine crashed" };
		await syncJobsTailorRuns(env, 25, 2_000);
		expect(calls.find((c) => c.tool === "release_application")?.args).toMatchObject({ outcome: "failed", note: "engine crashed", lease_id: "lease-1" });
		expect(run()).toMatchObject({ status: "failed" });
	});

	it("a runner that lost the run returns the application to the queue", async () => {
		runtimeAnswer = () => new Response("{}", { status: 404 });
		await syncJobsTailorRuns(env, 25, 2_000);
		expect(calls.find((c) => c.tool === "release_application")?.args).toMatchObject({ outcome: "requeue", lease_id: "lease-1" });
		expect(run()).toMatchObject({ status: "released" });
	});
});
