/**
 * #1771: the Runner takes work from the Jobs queue under a lease, pins its documents, asks the owner through Jobs decisions, and
 * submits only after Jobs grants the single-use claim. Jobs is faked as a small state machine so the claim's own rules
 * (version and hash equality, once only) are in the loop; the runner relay is faked at its HTTP seam.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../d1-sqlite.js";
import { jobsPipelineProblems } from "./jobs-tailor.js";
import { fillFromJobsQueue, pinDocuments, startFillTrigger, syncJobsRunnerRuns } from "./jobs-runner.js";
import { shapedOutcome } from "../__tests__/jobs-contract.js";
import type { Env } from "../../types.js";

type Out = { ok: true; data?: unknown } | { ok: false; reason: "failed" | "no_grant" | "not_connected"; detail: string };
const calls: Array<{ app: "jobs" | "cv"; tool: string; args: Record<string, unknown> }> = [];
let jobs: (tool: string, args: Record<string, unknown>) => Out;
let cvAnswer: (tool: string) => Out;
let granted: boolean;
let runtime: unknown;
const runtimeCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
let runtimeAnswer: (path: string, body: Record<string, unknown>) => Response;

vi.mock("../jobs-app.js", async (orig) => ({
	...(await orig<typeof import("../jobs-app.js")>()),
	appAccountProblem: async () => null,
	callAppTool: async (_env: unknown, _who: unknown, url: string, tool: string, args: Record<string, unknown>) => {
		const app = url.endsWith("/cv") ? "cv" : "jobs";
		calls.push({ app, tool, args });
		return shapedOutcome(app, tool, args, app === "cv" ? cvAnswer(tool) : jobs(tool, args));
	},
}));
vi.mock("../mcp-consent.js", async (orig) => ({ ...(await orig<typeof import("../mcp-consent.js")>()), hasMcpConsent: async () => granted }));
vi.mock("../agent-capabilities.js", () => ({ capabilitiesForInstance: async () => ({ runtime: "local_apply" }) }));
vi.mock("../instance-preferences.js", () => ({ instancePreferencesFor: async () => undefined }));
vi.mock("../runner-admission-gate.js", () => ({ overloadRefusal: async () => null }));
vi.mock("../browser-screenshots.js", async (orig) => ({ ...(await orig<typeof import("../browser-screenshots.js")>()), browserScreenshotSettings: async () => ({ enabled: true, blurFormFields: true }) }));
vi.mock("../browser-settings-dispatch.js", () => ({ websiteAccessForInstance: async () => undefined }));
vi.mock("../local-apply/owner-facts.js", () => ({ readOwnerFactValues: async () => undefined, ownerFactsSnapshot: async () => undefined }));
let signInSettings: { signInEmail: string | null; accountCreation?: boolean };
vi.mock("../local-apply/runner-settings.js", async (importOrig) => { const orig = await importOrig<typeof import("../local-apply/runner-settings.js")>(); return { ...orig, runnerSettingsFor: async (...a: Parameters<typeof orig.runnerSettingsFor>) => ({ ...(await orig.runnerSettingsFor(...a)), ...signInSettings }) }; });
vi.mock("../connectors/gmail.js", async (orig) => ({ ...(await orig<typeof import("../connectors/gmail.js")>()), emailPermitted: async () => true }));
vi.mock("../local-apply/apply.js", () => ({ runnerContractProblem: () => null }));
vi.mock("../../routes/instances-runtime.js", () => ({
	getLiveRuntime: async () => runtime,
	callRuntime: async (_env: unknown, _rt: unknown, path: string, init: { body: string }) => {
		const body = JSON.parse(init.body) as Record<string, unknown>;
		runtimeCalls.push({ path, body });
		return runtimeAnswer(path, body);
	},
	runtimeJson: async (r: Response) => r.json(),
}));

const RESUME = "# Resume\nBuilt things.";
const COVER = "Dear Acme,\nHire me.";
const sha = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
let RESUME_SHA = "";
let COVER_SHA = "";

let d1: RealSchemaD1;
let env: Env;
const target = { instance_id: "runner", user_id: "u1" };
const tools = () => calls.map((c) => c.tool);
const of = (tool: string) => calls.filter((c) => c.tool === tool);
const sent = (path: string) => runtimeCalls.filter((c) => c.path === path);
const count = (table: string) => (d1.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const run = () => d1.sqlite.prepare("SELECT * FROM jobs_apply_runs").get() as Record<string, unknown>;

/** Jobs as a state machine: the claim is the real rule (equal version and hashes, once, an approval or a policy). */
const world = { app: {} as Record<string, unknown>, approval: null as null | { hashResume: string; hashCover: string; version: number; status: "open" | "claimed" }, auto: false, decisions: [] as Array<Record<string, unknown>>, authSeq: 0, results: [] as string[] };
const APP = () => ({ id: "app-1", external_id: "lead-1", title: "Platform Engineer", company_name: "Acme", location: "Melbourne, VIC", source: "seek.com.au", source_url: "https://seek.com.au/job/1", original_url: "https://careers.acme.example/1", status: "filling", version: 3, lease_id: "lease-1", lease_until: Date.now() + 600_000, resume_sha256: RESUME_SHA, cover_letter_sha256: COVER_SHA });
const rows = (data: unknown): Out => ({ ok: true, data });
const none: Out = { ok: true, data: "No results found." };

function jobsBackend(tool: string, a: Record<string, unknown>): Out {
	switch (tool) {
		case "claim_next_application": {
			if (a.status !== "materials_ready" || world.app.status !== "materials_ready") return none;
			world.app = { ...world.app, status: "filling", lease_id: "lease-1" };
			return rows([world.app]);
		}
		case "get_my_application": return rows([world.app]);
		case "renew_lease": return rows([{ id: "app-1" }]);
		case "release_application": case "record_application_event": case "resolve_decision": return rows([{ id: "app-1" }]);
		case "upsert_application": { world.app = { ...world.app, ...(a.status ? { status: a.status } : {}) }; return rows([{ id: "app-1", status: world.app.status }]); }
		case "list_decisions": return rows(world.decisions.filter((d) => (!a.status || d.status === a.status || (a.status === "open" && d.status === "open")) && (!a.kind || d.kind === a.kind) && (!a.application_id || d.application_id === a.application_id)).map((d) => ({ application_status: world.app.status, ...d })));
		case "raise_decision": {
			const id = `dec-${world.decisions.length + 1}`;
			world.decisions.push({ decision_id: id, application_id: a.application_id, kind: a.kind, title: a.title, status: "open", dedupe_key: a.dedupe_key });
			// Raising a decision moves the application and releases its lease, as Jobs does.
			Object.assign(world.app, { status: a.kind === "question" ? "blocked" : "awaiting_review", lease_id: null, lease_until: 0 });
			return rows([{ decision_id: id, status: "open", version: 1, created: 1 }]);
		}
		case "claim_submit_authorization": {
			const ok = (world.approval?.status === "open" && world.approval.version === a.expected_version && world.approval.hashResume === a.resume_sha256 && world.approval.hashCover === a.cover_letter_sha256 && world.app.version === a.expected_version) || (world.auto && !world.approval);
			if (!ok) return none;
			if (world.approval) world.approval.status = "claimed";
			world.auto = false;
			return rows([{ authorization_id: `auth-${++world.authSeq}`, kind: "owner" }]);
		}
		case "record_submission_result": world.results.push(String(a.result)); return rows([{ authorization_id: a.authorization_id, result: a.result }]);
		default: return none;
	}
}

beforeEach(async () => {
	RESUME_SHA = await sha(RESUME);
	COVER_SHA = await sha(COVER);
	calls.length = 0;
	runtimeCalls.length = 0;
	granted = true;
	runtime = { runner_version: "9.9.9", runner_node: "laptop" };
	Object.assign(world, { app: { ...APP(), status: "materials_ready", lease_id: null }, approval: null, auto: false, decisions: [], authSeq: 0, results: [] });
	jobs = jobsBackend;
	cvAnswer = (tool) => (tool === "get_document" ? rows([{ kind: "resume", content_md: RESUME }, { kind: "cover_letter", content_md: COVER }]) : tool === "get_facts" ? rows([{ key: "first_name", value: "Sam" }, { key: "work_rights_au", value: "citizen" }]) : none);
	runtimeAnswer = () => Response.json({ ok: true });
	signInSettings = { signInEmail: null };
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["runner"] });
	env = { DB: d1.DB, AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({}) }) } } as unknown as Env;
});
afterEach(() => d1.close());

const BEFORE_SUBMIT = { schemaVersion: 1, checkpointId: "cp-submit", facts: { phase: "before_submit", actions: 9, filled: 6, uploaded: 2, blockers: [] } };
const paused = (pause: Record<string, unknown>) => (path: string) => (path === "/local-apply/status" ? Response.json({ state: "paused", pause, events: [], lastSeq: 3 }) : Response.json({ ok: true }));
const submitCheckpoint = () => ({ reason: "supervisor_checkpoint", checkpoint: BEFORE_SUBMIT });
const RESULT = (over: Record<string, unknown>) => ({ runId: String(run().id), outcome: "awaiting_review", mode: "auto_submit", traceId: "t1", engineAuth: "machine-login", filled: 6, uploaded: ["resume", "cover_letter"], submitAttempted: false, summary: "ok", ...over });
const ended = (result: Record<string, unknown>) => (path: string) => (path === "/local-apply/status" ? Response.json({ state: "ended", events: [], lastSeq: 9, result }) : Response.json({ ok: true }));
const directives = () => sent("/local-apply/directive").map((c) => c.body);

describe("Runner tick: taking work from the Jobs queue", () => {
	it("claims the next materials_ready application under a lease and label, pins the CV documents and dispatches them; no PAGS application state", async () => {
		const out = await fillFromJobsQueue(env, target);
		expect(out).toMatchObject({ outcome: "started", applicationId: "app-1", link: "https://jobs.proappstore.online/#/applications/app-1" });
		expect(calls.find((c) => c.tool === "claim_next_application")).toMatchObject({ app: "jobs", args: { status: "materials_ready", agent_label: "pags-runner", lease_seconds: 900 } });
		expect(calls.find((c) => c.tool === "get_document")).toMatchObject({ app: "cv", args: { external_id: "app-1" } });
		const envelope = sent("/local-apply/run")[0].body as { cloudDocuments: Array<{ role: string; sha256: string }>; artifacts: Array<{ kind: string; sha256: string }>; policy: Record<string, unknown>; applicationId: string };
		expect(envelope.applicationId).toBe("app-1");
		expect(envelope.cloudDocuments.map((d) => [d.role, d.sha256])).toEqual([["resume", RESUME_SHA], ["cover_letter", COVER_SHA], ["profile", expect.any(String)]]);
		expect(envelope.artifacts.map((a) => [a.kind, a.sha256])).toEqual([["resume", RESUME_SHA], ["cover_letter", COVER_SHA]]);
		// The runner may press submit only for a `continue` at a before_submit checkpoint; the gate id is its capability, not a grant.
		expect(envelope.policy).toMatchObject({ mode: "auto_submit", submitGate: { gateId: String(run().id) } });
		expect(run()).toMatchObject({ jobs_application_id: "app-1", lease_id: "lease-1", status: "running", application_version: 3, resume_sha256: RESUME_SHA, cover_letter_sha256: COVER_SHA });
		for (const table of ["job_applications", "local_apply_runs", "job_application_submit_authorizations", "application_documents"]) expect(count(table)).toBe(0);
	});

	it("a Runner with the old PAGS autoSubmit setting stored never reads it: the tick never consults PAGS auto-submit", async () => {
		await fillFromJobsQueue(env, target);
		expect(tools()).not.toContain("get_application_policy");
		expect(count("job_application_submit_authorizations")).toBe(0);
	});

	it("claims nothing while this Runner already has a run going", async () => {
		await fillFromJobsQueue(env, target);
		calls.length = 0;
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "busy" });
		expect(of("claim_next_application")).toEqual([]);
	});

	it("an empty queue is idle", async () => {
		world.app.status = "new";
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "idle" });
	});

	it("a missing grant pauses with a named problem and touches nothing", async () => {
		granted = false;
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "paused", problem: "missing_grant" });
		expect(calls).toEqual([]);
		expect(runtimeCalls).toEqual([]);
	});

	it("documents whose hash is not the one Jobs recorded are refused: the application is blocked and nothing is filled", async () => {
		cvAnswer = (tool) => (tool === "get_document" ? rows([{ kind: "resume", content_md: `${RESUME} (edited)` }, { kind: "cover_letter", content_md: COVER }]) : none);
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "refused" });
		expect(of("upsert_application")[0].args).toMatchObject({ application_id: "app-1", status: "blocked", block_reason: "documents_changed", lease_id: "lease-1", agent_label: "pags-runner" });
		expect(runtimeCalls).toEqual([]);
		expect(count("jobs_apply_runs")).toBe(0);
		expect(await pinDocuments(env, { userId: "u1", instanceId: "runner" }, APP())).toMatchObject({ ok: false, reason: "documents_changed" });
	});

	it("a CV outage hands the application back and pauses; nothing is filled", async () => {
		cvAnswer = () => ({ ok: false, reason: "failed", detail: "HTTP 503" });
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "paused", problem: "cv_unavailable" });
		expect(of("release_application")[0].args).toMatchObject({ outcome: "requeue", lease_id: "lease-1" });
		expect(runtimeCalls).toEqual([]);
	});

	it("a refused release is a visible pipeline problem with Jobs' detail (#1775)", async () => {
		runtimeAnswer = () => Response.json({ error: "already filling 1 application(s)" }, { status: 409 });
		jobs = (tool, a) => (tool === "release_application" ? { ok: false, reason: "failed", detail: "Tool release_application not found" } : jobsBackend(tool, a));
		await fillFromJobsQueue(env, target);
		const [problem] = await jobsPipelineProblems(env, "u1");
		expect(problem).toMatchObject({ instanceId: "runner", problem: "jobs_unavailable" });
		expect(problem.detail).toContain("release_application (requeue) was refused");
		expect(problem.detail).toContain("Tool release_application not found");
	});

	it("a busy runner puts the application back in the queue", async () => {
		runtimeAnswer = () => Response.json({ error: "already filling 1 application(s)" }, { status: 409 });
		expect(await fillFromJobsQueue(env, target)).toMatchObject({ outcome: "refused" });
		expect(of("release_application")[0].args).toMatchObject({ outcome: "requeue" });
		expect(run()).toMatchObject({ status: "released", resume_sha256: null, cover_letter_sha256: null });
	});

	it("the owner's decided answers travel with the run and are resolved once it has them", async () => {
		world.decisions.push({ decision_id: "q1", application_id: "app-1", kind: "question", status: "decided", title: "Do you hold a security clearance?", decision: "Baseline, valid to 2028." });
		await fillFromJobsQueue(env, target);
		expect((sent("/local-apply/run")[0].body as { ownerAnswers: unknown }).ownerAnswers).toEqual([{ question: "Do you hold a security clearance?", answer: "Baseline, valid to 2028." }]);
		expect(of("resolve_decision")[0].args).toMatchObject({ decision_id: "q1", agent_label: "pags-runner" });
	});
});

describe("the submit claim", () => {
	beforeEach(async () => {
		await fillFromJobsQueue(env, target, 1_000);
		calls.length = 0;
		runtimeCalls.length = 0;
	});

	it("is made at the before_submit checkpoint with the version, the pinned hashes and the run ref; granted, the runner is told to continue", async () => {
		world.approval = { hashResume: RESUME_SHA, hashCover: COVER_SHA, version: 3, status: "open" };
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(of("claim_submit_authorization")[0].args).toEqual({ application_id: "app-1", expected_version: 3, resume_sha256: RESUME_SHA, cover_letter_sha256: COVER_SHA, run_ref: String(run().id), lease_id: "lease-1" });
		expect(directives()).toEqual([{ runId: run().id, checkpointId: "cp-submit", schemaVersion: 1, directive: "continue" }]);
		expect(run()).toMatchObject({ authorization_id: "auth-1", continue_delivered: 1 });
		// Asked again (a replayed status): same decision, no second claim.
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(of("claim_submit_authorization")).toHaveLength(1);
	});

	it("a refused claim never submits: the runner is told to stop at the review, and an approve_submission decision is raised", async () => {
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(of("claim_submit_authorization")).toHaveLength(1);
		expect(directives().map((d) => d.directive)).toEqual(["request_review"]);
		expect(directives().some((d) => d.directive === "continue")).toBe(false);
		expect(of("raise_decision")[0].args).toMatchObject({ application_id: "app-1", kind: "approve_submission", agent_label: "pags-runner" });
		expect(run()).toMatchObject({ authorization_id: null, continue_delivered: 0, lease_id: null });
		// The runner then ends awaiting_review: the run is settled without any submission record.
		runtimeAnswer = ended(RESULT({ outcome: "awaiting_review" }));
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(run()).toMatchObject({ status: "awaiting_review", resume_sha256: null, cover_letter_sha256: null });
		expect(of("record_submission_result")).toEqual([]);
		expect(of("raise_decision")).toHaveLength(1);
	});

	it("an approval for other documents is refused: the claim carries what was pinned, not what the owner saw", async () => {
		world.approval = { hashResume: "f".repeat(64), hashCover: COVER_SHA, version: 3, status: "open" };
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(directives().map((d) => d.directive)).toEqual(["request_review"]);
		expect(world.approval.status).toBe("open");
	});

	it("an outage of Jobs is neither a grant nor a refusal: nothing is sent to the runner, and the next sweep asks again", async () => {
		jobs = (tool, a) => (tool === "claim_submit_authorization" ? { ok: false, reason: "failed", detail: "HTTP 503" } : jobsBackend(tool, a));
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(directives()).toEqual([]);
		expect(of("raise_decision")).toEqual([]);
		jobs = jobsBackend;
		world.approval = { hashResume: RESUME_SHA, hashCover: COVER_SHA, version: 3, status: "open" };
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(directives().map((d) => d.directive)).toEqual(["continue"]);
	});

	it("a submit the runner confirms is recorded with the claim, then the lease is released", async () => {
		world.approval = { hashResume: RESUME_SHA, hashCover: COVER_SHA, version: 3, status: "open" };
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		calls.length = 0;
		runtimeAnswer = ended(RESULT({ outcome: "submitted", submitAttempted: true, submitted: { url: "https://careers.acme.example/thanks", at: "2026-12-09T03:00:00Z", gateId: String(run().id) } }));
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(of("record_submission_result")[0].args).toMatchObject({ application_id: "app-1", authorization_id: "auth-1", result: "submitted", submitted_url: "https://careers.acme.example/thanks" });
		expect(of("record_application_event")[0].args).toMatchObject({ kind: "submitted", agent_label: "pags-runner" });
		expect(of("release_application")[0].args).toMatchObject({ outcome: "done", lease_id: "lease-1" });
		expect(run()).toMatchObject({ status: "completed" });
	});

	it("a submit nobody confirmed is closed unconfirmed and the application stays blocked: nothing requeues it", async () => {
		world.approval = { hashResume: RESUME_SHA, hashCover: COVER_SHA, version: 3, status: "open" };
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		calls.length = 0;
		runtimeAnswer = ended(RESULT({ outcome: "blocked", blockReason: "submit_unconfirmed", submitAttempted: true, questions: ["The page did not confirm."] }));
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(of("record_submission_result")[0].args).toMatchObject({ authorization_id: "auth-1", result: "unconfirmed" });
		expect(run()).toMatchObject({ status: "blocked", error: "submit_unconfirmed" });
		expect(of("upsert_application")).toEqual([]);
		expect(of("release_application")).toEqual([]);
		// Jobs raised "Was this sent?" (kind other) and blocked it. The next tick does not touch it, however the owner answers.
		world.app.status = "blocked";
		world.decisions.push({ decision_id: "sent?", application_id: "app-1", kind: "other", status: "decided", decision: "not_sent" });
		calls.length = 0;
		await fillFromJobsQueue(env, target, 4_000);
		expect(of("upsert_application")).toEqual([]);
		expect(world.app.status).toBe("blocked");
	});

	it("a submit reported without a claim is never recorded as submitted", async () => {
		runtimeAnswer = ended(RESULT({ outcome: "submitted", submitAttempted: true, submitted: { url: "https://careers.acme.example/thanks", at: "2026-12-09T03:00:00Z", gateId: String(run().id) } }));
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(of("record_submission_result")).toEqual([]);
		expect(of("upsert_application")[0].args).toMatchObject({ status: "blocked", block_reason: "submit_state_unknown" });
		expect(run()).toMatchObject({ status: "blocked" });
	});

	it("a run that disappears after the continue was delivered closes its claim unconfirmed; before it, not_submitted", async () => {
		world.approval = { hashResume: RESUME_SHA, hashCover: COVER_SHA, version: 3, status: "open" };
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		runtimeAnswer = () => Response.json({ error: "gone" }, { status: 404 });
		calls.length = 0;
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(of("record_submission_result")[0].args).toMatchObject({ result: "unconfirmed" });
		expect(run()).toMatchObject({ status: "blocked" });
		expect(of("release_application")).toEqual([]);
	});

	it("the lease is renewed while it fills, and a lost lease with no claim open stops the run", async () => {
		runtimeAnswer = (path) => (path === "/local-apply/status" ? Response.json({ state: "running", events: [], lastSeq: 1 }) : Response.json({ ok: true }));
		await syncJobsRunnerRuns(env, 25, 1_000 + 5 * 60_000);
		expect(of("renew_lease")[0].args).toMatchObject({ application_id: "app-1", lease_id: "lease-1" });
		jobs = (tool, a) => (tool === "renew_lease" ? none : jobsBackend(tool, a));
		await syncJobsRunnerRuns(env, 25, 1_000 + 10 * 60_000);
		expect(sent("/local-apply/cancel")).toHaveLength(1);
		expect(run()).toMatchObject({ status: "failed" });
	});
});

describe("questions only the owner can answer", () => {
	beforeEach(async () => {
		await fillFromJobsQueue(env, target, 1_000);
		calls.length = 0;
		runtimeCalls.length = 0;
	});

	it("a parked run raises one decision per question, the application waits in Jobs, and the decided answer restarts it with that answer", async () => {
		runtimeAnswer = ended(RESULT({ outcome: "blocked", blockReason: "missing_answer", questions: ["Do you hold a security clearance?"] }));
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(of("raise_decision")[0].args).toMatchObject({ application_id: "app-1", kind: "question", title: "Do you hold a security clearance?", agent_label: "pags-runner" });
		expect(world.app.status).toBe("blocked");
		expect(run()).toMatchObject({ status: "blocked", lease_id: null });
		// Unanswered: nothing is requeued.
		calls.length = 0;
		await fillFromJobsQueue(env, target, 3_000);
		expect(of("upsert_application")).toEqual([]);
		// The owner answers in Jobs (owner-only there); the next tick puts it back in the queue and runs it with the answer.
		Object.assign(world.decisions[0], { status: "decided", decision: "Baseline, valid to 2028." });
		runtimeCalls.length = 0;
		runtimeAnswer = () => Response.json({ ok: true });
		const out = await fillFromJobsQueue(env, target, 4_000);
		expect(of("upsert_application")[0].args).toMatchObject({ application_id: "app-1", status: "materials_ready", agent_label: "pags-runner" });
		expect(out).toMatchObject({ outcome: "started", applicationId: "app-1" });
		expect((sent("/local-apply/run")[0].body as { ownerAnswers: unknown }).ownerAnswers).toEqual([{ question: "Do you hold a security clearance?", answer: "Baseline, valid to 2028." }]);
		expect(of("resolve_decision").map((c) => c.args.decision_id)).toContain("dec-1");
	});

	it("a live final-review question is raised in Jobs and the same run resumes on the decided answer, then resolves it", async () => {
		const pause = { reason: "missing_answer", handoffRequestId: "pk1", answerWait: { kind: "final_review", expiresAt: Date.now() + 600_000, budgetMs: 600_000, questions: ["Notice period?"] } };
		runtimeAnswer = paused(pause);
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(of("raise_decision")[0].args).toMatchObject({ kind: "question", title: "Notice period?" });
		expect(run()).toMatchObject({ status: "waiting_answer", pause_key: "pk1", lease_id: null });
		// Undecided: it keeps waiting and sends nothing.
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(sent("/local-apply/resume")).toEqual([]);
		Object.assign(world.decisions[0], { status: "decided", decision: "Four weeks." });
		await syncJobsRunnerRuns(env, 25, 4_000);
		expect(sent("/local-apply/resume")[0].body).toMatchObject({ runId: run().id, answers: [{ question: "Notice period?", answer: "Four weeks." }], expectedAnswerPauseKey: "pk1" });
		expect(of("upsert_application").at(-1)?.args).toMatchObject({ status: "filling" });
		expect(of("resolve_decision")[0].args).toMatchObject({ decision_id: "dec-1" });
		expect(run()).toMatchObject({ status: "running" });
	});

	it("a sign-in or CAPTCHA wall releases the browser and blocks the application with the reason", async () => {
		runtimeAnswer = paused({ reason: "login_required" });
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(sent("/local-apply/cancel")).toHaveLength(1);
		expect(of("upsert_application")[0].args).toMatchObject({ status: "blocked", block_reason: "login_required", lease_id: "lease-1" });
		expect(run()).toMatchObject({ status: "blocked" });
	});

	describe("the agent sign-in on a login_required wall (#1779)", () => {
		const wall = { reason: "login_required", domain: "au.seek.com", url: "https://au.seek.com/oauth/login" };
		const SIGNING_IN = { state: "signing_in", origin: "au.seek.com", secrets: ["PAGS_LOGIN_USERNAME"], codeRequested: false, newPasswordRequested: false, linkRequested: false };
		const withSecrets = (status: (path: string) => Response, secrets: Response = Response.json({ ok: true, signIn: SIGNING_IN })) => (path: string) => (path === "/local-apply/sign-in-secrets" ? secrets : status(path));
		const signIn = () => d1.sqlite.prepare("SELECT state, failure, host FROM local_apply_agent_sign_ins").all() as Array<Record<string, unknown>>;

		it("with a sign-in email set, the secrets are provisioned and the run goes on: no cancel, no block, the lease is kept", async () => {
			signInSettings = { signInEmail: "me@example.com" };
			runtimeAnswer = withSecrets(paused(wall));
			await syncJobsRunnerRuns(env, 25, 2_000);
			expect(sent("/local-apply/sign-in-secrets")[0].body).toEqual({ runId: run().id, secrets: { PAGS_LOGIN_USERNAME: "me@example.com" } });
			expect(sent("/local-apply/cancel")).toEqual([]);
			expect(of("upsert_application")).toEqual([]);
			expect(run()).toMatchObject({ status: "running", lease_id: "lease-1" });
			expect(signIn()).toEqual([{ state: "signing_in", failure: null, host: "au.seek.com" }]);
			// The runner is signing in: the lease keeps renewing and the run stays open; its own verdict settles the sign-in.
			runtimeAnswer = (path) => (path === "/local-apply/status" ? Response.json({ state: "running", signIn: SIGNING_IN, events: [{ seq: 4, type: "policy.decision", at: new Date().toISOString(), detail: { tool: "agent_sign_in", decision: "signed_in" } }], lastSeq: 4 }) : Response.json({ ok: true }));
			calls.length = 0;
			await syncJobsRunnerRuns(env, 25, 2_000 + 10 * 60_000);
			expect(of("renew_lease")).toHaveLength(1);
			expect(signIn()[0].state).toBe("signed_in");
			expect(run()).toMatchObject({ status: "running" });
		});

		it("with nothing to sign in with, the application is blocked and the note says why", async () => {
			runtimeAnswer = paused(wall);
			await syncJobsRunnerRuns(env, 25, 2_000);
			expect(sent("/local-apply/sign-in-secrets")).toEqual([]);
			expect(sent("/local-apply/cancel")).toHaveLength(1);
			expect(of("upsert_application")[0].args).toMatchObject({ status: "blocked", block_reason: "login_required" });
			expect(String(of("upsert_application")[0].args.questions)).toContain("No saved login for au.seek.com and no sign-in email");
			expect(run()).toMatchObject({ status: "blocked" });
		});

		it("a sign-in the runner would not take, or that did not get through, blocks with the recorded reason", async () => {
			signInSettings = { signInEmail: "me@example.com" };
			runtimeAnswer = withSecrets(paused(wall), new Response("{}", { status: 404 }));
			await syncJobsRunnerRuns(env, 25, 2_000);
			expect(signIn()).toMatchObject([{ state: "failed", failure: "runner_outdated" }]);
			expect(sent("/local-apply/cancel")).toHaveLength(1);
			expect(of("upsert_application")[0].args).toMatchObject({ status: "blocked", block_reason: "login_required" });
			expect(String(of("upsert_application")[0].args.questions)).toContain("older than the agent-driven sign-in");
			expect(run()).toMatchObject({ status: "blocked" });
		});

		it("a wall that is still there after the grace period means the login did not work: blocked", async () => {
			signInSettings = { signInEmail: "me@example.com" };
			runtimeAnswer = withSecrets(paused(wall));
			await syncJobsRunnerRuns(env, 25, 2_000);
			expect(run()).toMatchObject({ status: "running" });
			await syncJobsRunnerRuns(env, 25, 2_000 + 60_000);
			expect(signIn()).toMatchObject([{ state: "failed", failure: "not_signed_in" }]);
			expect(String(of("upsert_application").at(-1)?.args.questions)).toContain("did not get past au.seek.com's sign-in");
			expect(run()).toMatchObject({ status: "blocked" });
		});
	});
});

describe("an owner's approval puts the application back in the queue", () => {
	it("a decided approval of an application waiting in review requeues it; a refusal or a spent approval is only resolved", async () => {
		world.app = { ...APP(), status: "awaiting_review", lease_id: null, lease_until: 0 };
		world.decisions.push(
			{ decision_id: "ok", application_id: "app-1", kind: "approve_submission", status: "decided", decision: "approve", authorization_status: "open", application_status: "awaiting_review" },
			{ decision_id: "no", application_id: "app-2", kind: "approve_submission", status: "decided", decision: "reject", application_status: "awaiting_review" },
			{ decision_id: "spent", application_id: "app-3", kind: "approve_submission", status: "decided", decision: "approve", authorization_status: "closed", application_status: "submitted" },
		);
		await fillFromJobsQueue(env, target, 1_000);
		expect(of("upsert_application")[0].args).toMatchObject({ application_id: "app-1", status: "materials_ready" });
		expect(of("resolve_decision").map((c) => c.args.decision_id).sort()).toEqual(["no", "spent"]);
	});

	it("never takes an application another worker holds a live lease on", async () => {
		world.app = { ...APP(), status: "awaiting_review", lease_id: "theirs", lease_until: Date.now() + 600_000 };
		world.decisions.push({ decision_id: "ok", application_id: "app-1", kind: "approve_submission", status: "decided", decision: "approve", authorization_status: "open", application_status: "awaiting_review" });
		await fillFromJobsQueue(env, target, 1_000);
		expect(of("upsert_application")).toEqual([]);
	});
});

describe("start_application_fill", () => {
	const event = { eventType: "job.application.materials_ready", eventId: "e1" };
	it("a cron payload ticks the Jobs queue", async () => {
		expect(await startFillTrigger(env, target, { schedule: "every 5 minutes" })).toMatchObject({ outcome: "started", applicationId: "app-1" });
	});
	it("a tailor's materials_ready event starts nothing: the queue is the Jobs app's", async () => {
		expect(await startFillTrigger(env, target, event)).toMatchObject({ outcome: "moved_to_jobs" });
		expect(calls).toEqual([]);
	});
});

describe("the lease on every exit path (#1776)", () => {
	it("a throw between the claim and the run row hands the application back instead of stranding it", async () => {
		jobs = (tool, a) => { if (tool === "list_decisions" && a.kind === "question") throw new Error("boom"); return jobsBackend(tool, a); };
		expect(await fillFromJobsQueue(env, target, 1_000)).toMatchObject({ outcome: "paused", problem: "jobs_unavailable" });
		expect(of("release_application")[0].args).toMatchObject({ application_id: "app-1", lease_id: "lease-1", outcome: "requeue" });
		expect(count("jobs_apply_runs")).toBe(0);
	});

	it("a block Jobs never took (an outage) returns the lease to the queue", async () => {
		cvAnswer = (tool) => (tool === "get_document" ? rows([{ kind: "resume", content_md: `${RESUME} (edited)` }, { kind: "cover_letter", content_md: COVER }]) : none);
		jobs = (tool, a) => (tool === "upsert_application" ? { ok: false, reason: "failed", detail: "HTTP 503" } : jobsBackend(tool, a));
		await fillFromJobsQueue(env, target, 1_000);
		expect(of("release_application")[0].args).toMatchObject({ lease_id: "lease-1", outcome: "requeue" });
	});

	it("a release that answers no row while the lease is still held is a visible problem", async () => {
		runtimeAnswer = () => Response.json({ error: "already filling 1 application(s)" }, { status: 409 });
		jobs = (tool, a) => (tool === "release_application" ? none : jobsBackend(tool, a));
		world.app.lease_id = "lease-1";
		await fillFromJobsQueue(env, target, 1_000);
		const [problem] = await jobsPipelineProblems(env, "u1");
		expect(problem.detail).toContain("returned no row");
		expect(problem.detail).toContain("app-1");
	});

	it("a result Jobs could not take is retried by the next sweep: the run stays open and nothing is lost", async () => {
		await fillFromJobsQueue(env, target, 1_000);
		runtimeAnswer = ended(RESULT({ outcome: "blocked", blockReason: "incomplete" }));
		jobs = (tool, a) => (tool === "upsert_application" ? { ok: false, reason: "failed", detail: "HTTP 503" } : jobsBackend(tool, a));
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(run()).toMatchObject({ status: "running" });
		jobs = jobsBackend;
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(run()).toMatchObject({ status: "blocked", error: "incomplete" });
	});

	it("a refused claim whose approval Jobs did not take is raised again when the run settles", async () => {
		await fillFromJobsQueue(env, target, 1_000);
		let down = true;
		jobs = (tool, a) => (tool === "raise_decision" && down ? { ok: false, reason: "failed", detail: "HTTP 503" } : jobsBackend(tool, a));
		runtimeAnswer = paused(submitCheckpoint());
		await syncJobsRunnerRuns(env, 25, 2_000);
		expect(directives().map((d) => d.directive)).toEqual(["request_review"]);
		down = false;
		runtimeAnswer = ended(RESULT({ outcome: "awaiting_review" }));
		await syncJobsRunnerRuns(env, 25, 3_000);
		expect(world.decisions).toHaveLength(1);
		expect(run()).toMatchObject({ status: "awaiting_review" });
	});

	it("a run that waited for an answer holds no lease, so ending it writes the status itself: failed, or back in the queue", async () => {
		await fillFromJobsQueue(env, target, 1_000);
		const pause = { reason: "missing_answer", handoffRequestId: "pk1", answerWait: { kind: "final_review", expiresAt: Date.now() + 600_000, budgetMs: 600_000, questions: ["Notice period?"] } };
		runtimeAnswer = paused(pause);
		await syncJobsRunnerRuns(env, 25, 2_000);
		Object.assign(world.decisions[0], { status: "decided", decision: "Four weeks." });
		await syncJobsRunnerRuns(env, 25, 4_000);
		expect(world.app).toMatchObject({ status: "filling", lease_id: null });
		calls.length = 0;
		runtimeAnswer = ended(RESULT({ outcome: "failed", error: "The form crashed." }));
		await syncJobsRunnerRuns(env, 25, 5_000);
		expect(of("release_application")).toEqual([]);
		expect(of("upsert_application")[0].args).toMatchObject({ application_id: "app-1", status: "failed", block_reason: "The form crashed." });
		expect(run()).toMatchObject({ status: "failed" });
	});

	it("a run that was lost after its wait is requeued, but never an application that is not in filling any more", async () => {
		await fillFromJobsQueue(env, target, 1_000);
		runtimeAnswer = paused({ reason: "missing_answer", handoffRequestId: "pk1", answerWait: { kind: "final_review", expiresAt: Date.now() + 600_000, budgetMs: 600_000, questions: ["Notice period?"] } });
		await syncJobsRunnerRuns(env, 25, 2_000);
		Object.assign(world.decisions[0], { status: "decided", decision: "Four weeks." });
		await syncJobsRunnerRuns(env, 25, 4_000);
		runtimeAnswer = () => Response.json({ error: "gone" }, { status: 404 });
		calls.length = 0;
		await syncJobsRunnerRuns(env, 25, 5_000);
		expect(of("upsert_application")[0].args).toMatchObject({ application_id: "app-1", status: "materials_ready" });
		expect(run()).toMatchObject({ status: "released" });
	});
});
