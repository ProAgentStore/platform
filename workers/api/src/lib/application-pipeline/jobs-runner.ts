/**
 * The Application Runner working the Jobs app's queue (#1771, epic #1768).
 *
 * The record of an application, the owner's decisions, the single-use submit claim and the auto-submit policy
 * are the Jobs app's (proappstore-online/jobs#48-#51); the documents are the CV app's, keyed by the Jobs
 * application id. PAGS holds the agent, the browser run and a lease. Any AI may work the same queue, so work is
 * TAKEN under a lease and every write carries this Runner's label:
 *
 *   schedule tick (action start_application_fill on a cron trigger)
 *     -> answered / approved decisions put their application back in the queue (materials_ready)
 *     -> claim_next_application(materials_ready, agent_label, lease)         Jobs moves it to `filling`
 *     -> CV get_document (resume, cover letter) are hashed and PINNED for the run; a hash that differs from the
 *        one Jobs recorded refuses the run (the documents are not what the owner approved)
 *     -> the owner's browser fills the form; the lease is renewed while it runs
 *   per-minute sync
 *     -> a question only the owner can answer: raise_decision(question), the run waits for / is restarted with the
 *        decided answer, then resolve_decision
 *     -> the runner reaches the final submit and asks for a decision at a `before_submit` checkpoint. IMMEDIATELY
 *        BEFORE that is answered `continue`, claim_submit_authorization(version, pinned hashes, run ref). Refused
 *        means NO submit: the runner is told to stop, and an approve_submission decision is raised for the owner.
 *     -> after the attempt, record_submission_result (+ record_application_event) and the lease is released.
 *        An unconfirmed submission leaves the application blocked (Jobs raises "Was this sent?" itself).
 *
 * Whether a submit is allowed is Jobs' to say (the owner's approval, or the auto-submit policy its claim checks);
 * PAGS keeps no auto-submit setting and writes no submit-authorization row for this work. The documents pass through
 * memory between CV and the runner: no `job_applications` row, `application_documents` row or Instance File is written.
 * Nothing in the sync throws: a Jobs problem must not fail the Worker's sweep.
 */
import type { Env } from "../../types.js";
import { sha256Hex } from "../../agent-storage-utils.js";
import { appAccountProblem, appRows, callAppTool, CV_MCP_URL, JOBS_MCP_URL, jobsApplicationUrl } from "../jobs-app.js";
import { hasMcpConsent, normalizeMcpEndpoint } from "../mcp-consent.js";
import { capabilitiesForInstance } from "../agent-capabilities.js";
import { instancePreferencesFor } from "../instance-preferences.js";
import { overloadRefusal } from "../runner-admission-gate.js";
import { refusalVerdict } from "../applications/work-queue.js";
import { callRuntime, getLiveRuntime, runtimeJson } from "../../routes/instances-runtime.js";
import { clipMarked } from "../clip-marked.js";
import { cliAtLeast } from "../runner-upgrade.js";
import { PORTABLE_DOCUMENT_BYTES, type PortableDocument } from "../local-artifact/document-contract.js";
import { cloudDocumentsRunnerProblem } from "../local-artifact/cloud-documents.js";
import { MATERIALS_READY_EVENT } from "../local-artifact/contract.js";
import { runnerSettingsFor } from "../local-apply/runner-settings.js";
import { advanceAgentSignIn, agentSignInBlockNote, agentSignInWillTry, parseRunnerSignIn, signedInEventIn, type AgentSignInSync } from "../local-apply/agent-sign-in.js";
import { parseApplyRunnerBatch } from "../local-apply/trace-integrity.js";
import type { ApplyRun, ApplyRunPolicy } from "../local-apply/store.js";
import { hostOfUrl, type ApplicationRunnerSettings } from "../local-apply/policy.js";
import { ownerFactsSnapshot, readOwnerFactValues } from "../local-apply/owner-facts.js";
import { decideCheckpoint } from "../local-apply/brain.js";
import { sanitizeSupervisorFacts, type SupervisorCheckpoint, type SupervisorDirectiveKind } from "../local-apply/supervision.js";
import { toolAccessRunnerProblem } from "../local-apply/tool-access.js";
import { pdfDocumentRunnerProblem } from "../local-apply/pdf-document-runner.js";
import { browserCommandTimeoutRunnerProblem } from "../local-apply/command-timeout.js";
import { escalationRunnerProblem } from "../local-apply/escalation-config.js";
import { browserModelRunnerProblem } from "../local-apply/model-config.js";
import { runnerContractProblem } from "../local-apply/apply.js";
import { browserScreenshotSettings, screenshotBlurRunnerProblem } from "../browser-screenshots.js";
import { websiteAccessForInstance } from "../browser-settings-dispatch.js";
import { websiteAccessRunnerProblem } from "../browser-website-policy.js";
import {
	LOCAL_APPLY_CANCEL_PATH,
	LOCAL_APPLY_DIRECTIVE_PATH,
	LOCAL_APPLY_PAUSE_REASONS,
	LOCAL_APPLY_RESUME_PATH,
	LOCAL_APPLY_RUN_PATH,
	LOCAL_APPLY_STATUS_PATH,
	LOCAL_APPLY_TASK_TYPE,
	parseLocalApplyResult,
	type LocalApplyResultEnvelope,
	type LocalApplyReviewAuthorization,
	type LocalApplyTaskEnvelope,
} from "../local-apply/contract.js";
import {
	LEASE_SECONDS,
	OUTAGE_BACKOFF_MS,
	RENEW_EVERY_MS,
	callRows,
	clearProblem,
	failedWith,
	releaseLeasedApplication,
	rec,
	rowsOf,
	setProblem,
	text,
	type PipelineProblemKind,
	type Who,
} from "./jobs-tailor.js";

export const RUNNER_AGENT_LABEL = "pags-runner";
/** The live-review continuation (a scoped submit authorization on the paused checkpoint) needs this runner. */
const LIVE_REVIEW_MIN_CLI = "0.4.231";
const LOST_RUNNER_GRACE_MS = 10 * 60_000;
/** The runner's own cap on one status page; a page this full may have more behind it. */
const RUNNER_STATUS_PAGE = 500;

/** The tools the Runner's pipeline needs, and the endpoint each is granted on. */
const NEEDED_GRANTS: ReadonlyArray<readonly [string, string]> = [
	...["claim_next_application", "renew_lease", "release_application", "upsert_application", "record_application_event", "get_my_application", "raise_decision", "list_decisions", "resolve_decision", "claim_submit_authorization", "record_submission_result"].map((t) => [JOBS_MCP_URL, t] as const),
	[CV_MCP_URL, "get_document"], [CV_MCP_URL, "get_facts"],
];

const jobs = (env: Env, who: Who, tool: string, args: Record<string, unknown>) => callAppTool(env, who, JOBS_MCP_URL, tool, args);
const cv = (env: Env, who: Who, tool: string, args: Record<string, unknown>) => callAppTool(env, who, CV_MCP_URL, tool, args);

/** The rows of a Jobs answer that carry `key` (a batch tool answers {results: [{rows, meta}, ...]}; see appRows). */
const rowsWith = (data: unknown, key: string): Rec[] => appRows(data).filter((r) => text(r[key]));
type Rec = Record<string, unknown>;

/** Does this Runner hold every grant the pipeline needs, and can its owner's account reach the apps? Null when it can. */
export async function runnerGrantProblem(env: Env, who: Who): Promise<{ problem: PipelineProblemKind; detail: string } | null> {
	const missing: string[] = [];
	for (const [url, tool] of NEEDED_GRANTS) if (!(await hasMcpConsent(env, who.instanceId, normalizeMcpEndpoint(url), tool))) missing.push(`${url.split("/").pop()}.${tool}`);
	if (missing.length) return { problem: "missing_grant", detail: `This Runner has no MCP grant for: ${missing.join(", ")}. Grant them in Permissions & Connections -> MCP connections.` };
	for (const [url, tool] of [[JOBS_MCP_URL, "claim_next_application"], [CV_MCP_URL, "get_document"]] as const) {
		const account = await appAccountProblem(env, who, url, tool);
		if (account) return { problem: "not_connected", detail: account.detail };
	}
	return null;
}

export type JobsRunnerTick =
	| { outcome: "paused"; problem: PipelineProblemKind; detail: string; summary: string }
	| { outcome: "idle" | "busy" | "no_runner" | "refused"; detail?: string; summary: string }
	| { outcome: "started"; applicationId: string; runId: string; link: string; summary: string };

/** The documents of one application, hashed exactly as CV returned them. Pinned for the run, never stored. */
type Pinned = { docs: PortableDocument[]; resume: string; cover: string };
type DocsVerdict = { ok: true; pinned: Pinned } | { ok: false; kind: "unavailable"; detail: string } | { ok: false; kind: "refused"; reason: string; detail: string };

const utf8 = new TextEncoder();
const b64 = (bytes: Uint8Array) => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
};
async function portable(role: PortableDocument["role"], name: string, content: string): Promise<PortableDocument> {
	const bytes = utf8.encode(content);
	return { role, name, mimeType: "text/markdown", sha256: await sha256Hex(bytes), bytes: bytes.byteLength, contentBase64: b64(bytes) };
}

/**
 * Fetch the application's documents from CV and pin their hashes. The hashes Jobs recorded (what the owner is
 * shown and approves) must equal what CV holds NOW: a mismatch means the documents changed after the Tailor saved
 * them, so nothing is filled or submitted from them.
 */
export async function pinDocuments(env: Env, who: Who, app: Rec): Promise<DocsVerdict> {
	const got = await cv(env, who, "get_document", { external_id: text(app.id) });
	if (!got.ok) return { ok: false, kind: "unavailable", detail: got.detail };
	const rows = rowsOf(got.data);
	const resume = rows.find((r) => text(r.kind) === "resume" && typeof r.content_md === "string");
	const cover = rows.find((r) => text(r.kind) === "cover_letter" && typeof r.content_md === "string");
	if (!text(app.resume_sha256) || !text(app.cover_letter_sha256) || !resume || !cover) return { ok: false, kind: "refused", reason: "documents_incomplete", detail: "The application has no complete resume and cover letter in CV, so it cannot be filled." };
	const resumeDoc = await portable("resume", "resume.md", String(resume.content_md));
	const coverDoc = await portable("cover_letter", "cover-letter.md", String(cover.content_md));
	if (resumeDoc.bytes > PORTABLE_DOCUMENT_BYTES || coverDoc.bytes > PORTABLE_DOCUMENT_BYTES || !resumeDoc.bytes || !coverDoc.bytes) return { ok: false, kind: "refused", reason: "documents_incomplete", detail: "A document is empty or larger than the runner accepts." };
	if (resumeDoc.sha256 !== text(app.resume_sha256) || coverDoc.sha256 !== text(app.cover_letter_sha256)) return { ok: false, kind: "refused", reason: "documents_changed", detail: "The documents in CV no longer match the hashes Jobs recorded for this application. Nothing was filled or sent; tailor the application again." };
	// The runner's grounding source: the owner's non-private facts from CV, as the Tailor's profile source is.
	const facts = await cv(env, who, "get_facts", {});
	if (!facts.ok) return { ok: false, kind: "unavailable", detail: facts.detail };
	const lines = rowsOf(facts.data).filter((f) => text(f.key) && text(f.value)).map((f) => `- ${text(f.key).replace(/_/g, " ")}: ${text(f.value)}`);
	const profile = await portable("profile", "profile.md", ["# Candidate profile (from the owner's CV app)", "", ...(lines.length ? lines : ["(no facts on file)"])].join("\n"));
	return { ok: true, pinned: { docs: [resumeDoc, coverDoc, profile], resume: resumeDoc.sha256, cover: coverDoc.sha256 } };
}

interface RunRow {
	id: string; instance_id: string; user_id: string; jobs_application_id: string; lease_id: string | null; status: string;
	application_version: number; resume_sha256: string | null; cover_letter_sha256: string | null; policy: string; gate_id: string;
	authorization_id: string | null; continue_delivered: number; directives: string; pause_key: string | null; waiting_decisions: string | null;
	max_minutes: number; runner_seq: number; last_synced_at: number | null; lease_renewed_at: number; created_at: number;
}
type Directives = Record<string, { directive: SupervisorDirectiveKind; delivered: boolean; refused?: boolean; raised?: boolean }>;
const RUN_COLUMNS = "id, instance_id, user_id, jobs_application_id, lease_id, status, application_version, resume_sha256, cover_letter_sha256, policy, gate_id, authorization_id, continue_delivered, directives, pause_key, waiting_decisions, max_minutes, runner_seq, last_synced_at, lease_renewed_at, created_at";
const whoOf = (run: RunRow): Who => ({ userId: run.user_id, instanceId: run.instance_id });
const parse = <T,>(s: string | null, fallback: T): T => { try { return s ? (JSON.parse(s) as T) : fallback; } catch { return fallback; } };

/**
 * Give an application back at the end of a run. A run that waited on the owner's answer holds no lease (Jobs released it when the
 * question was raised) but put the application back in `filling`, which nothing would ever return to the queue: so a failed or
 * requeued run writes the status itself, and only while the application is still ours (`filling`, no one else's live lease).
 */
async function release(env: Env, who: Who, run: Pick<RunRow, "jobs_application_id" | "lease_id">, outcome: "done" | "requeue" | "failed", note?: string) {
	if (run.lease_id) return releaseLeasedApplication(env, who, RUNNER_AGENT_LABEL, run.jobs_application_id, run.lease_id, outcome, note);
	if (outcome === "done") return null;
	const now = callRows(await jobs(env, who, "get_my_application", { application_id: run.jobs_application_id }))[0];
	if (!now || text(now.status) !== "filling" || (text(now.lease_id) && Number(now.lease_until) > Date.now())) return null;
	const out = await jobs(env, who, "upsert_application", { application_id: run.jobs_application_id, status: outcome === "failed" ? "failed" : "materials_ready", block_reason: outcome === "failed" ? clipMarked(note ?? "The run failed.", 2000, { within: true }) : "", agent_label: RUNNER_AGENT_LABEL });
	if (!out.ok) await setProblem(env, who, { problem: failedWith(out, "jobs").problem, detail: `The run ended (${outcome}) but Jobs refused the status write, so ${run.jobs_application_id} stays in filling. ${out.detail}` }, Date.now());
	return out;
}
const note = (env: Env, who: Who, applicationId: string, kind: string, summary: string, detail?: Rec) =>
	jobs(env, who, "record_application_event", { application_id: applicationId, kind, summary: clipMarked(summary, 300, { within: true }), ...(detail ? { detail: JSON.stringify(detail) } : {}), agent_label: RUNNER_AGENT_LABEL });

/** End the run row. The pins are deleted with it: they are run-local and nothing reads them afterwards. */
const finish = (env: Env, run: Pick<RunRow, "id">, status: "completed" | "awaiting_review" | "blocked" | "failed" | "released", error: string | null, now: number) =>
	env.DB.prepare("UPDATE jobs_apply_runs SET status = ?2, error = ?3, resume_sha256 = NULL, cover_letter_sha256 = NULL, lease_id = NULL, ended_at = ?4, updated_at = ?4 WHERE id = ?1 AND status IN ('running', 'waiting_answer')")
		.bind(run.id, status, error ? clipMarked(error, 500, { within: true }) : null, now).run();

/** Jobs gave up the lease (a raised decision, a status change): stop renewing it. */
const dropLease = (env: Env, run: Pick<RunRow, "id">) => env.DB.prepare("UPDATE jobs_apply_runs SET lease_id = NULL WHERE id = ?1").bind(run.id).run();

// ---- raising decisions ---------------------------------------------------------------------------------------

async function raiseApproval(env: Env, run: RunRow, why: string): Promise<boolean> {
	const out = await jobs(env, whoOf(run), "raise_decision", {
		application_id: run.jobs_application_id, kind: "approve_submission", title: "Approve submitting this application?",
		context: clipMarked(`${why}\n\nThe Runner filled the form and stopped before the final submit. Nothing has been sent. Approving lets the Runner submit once, with exactly the documents shown on the application.`, 2000, { within: true }),
		dedupe_key: `approve_submission:${run.jobs_application_id}:${run.id}`, agent_label: RUNNER_AGENT_LABEL,
	});
	// Jobs answers the decision's row; none means it refused (the application is gone or not the caller's), so no lease was released.
	const raised = out.ok && rowsWith(out.data, "decision_id").length > 0;
	if (raised) await dropLease(env, run);
	return raised;
}

async function raiseQuestions(env: Env, run: RunRow, questions: string[]): Promise<Array<{ decision_id: string; question: string }>> {
	const raised: Array<{ decision_id: string; question: string }> = [];
	for (const question of questions.map((q) => q.trim()).filter((q, i) => q && i < 20)) {
		const out = await jobs(env, whoOf(run), "raise_decision", {
			application_id: run.jobs_application_id, kind: "question", title: clipMarked(question, 300, { within: true }),
			context: "The Runner met this question on the employer's form and has no saved answer for it. Answer it here; the run continues with your answer.",
			dedupe_key: `question:${run.jobs_application_id}:${(await sha256Hex(question)).slice(0, 16)}`, agent_label: RUNNER_AGENT_LABEL,
		});
		const id = text(rowsWith(out.ok ? out.data : undefined, "decision_id")[0]?.decision_id);
		if (id) raised.push({ decision_id: id, question });
	}
	if (raised.length) await dropLease(env, run);
	return raised;
}

// ---- the submit claim ----------------------------------------------------------------------------------------

async function sendDirective(env: Env, run: RunRow, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, checkpointId: string, directive: SupervisorDirectiveKind, authorization?: LocalApplyReviewAuthorization): Promise<boolean> {
	try {
		const res = await callRuntime(env, runtime, LOCAL_APPLY_DIRECTIVE_PATH, { method: "POST", body: JSON.stringify({ runId: run.id, checkpointId, schemaVersion: 1, directive, ...(authorization ? { submitAuthorization: authorization } : {}) }) });
		return res.ok;
	} catch { return false; }
}

const reviewAuthorization = (run: RunRow, authorizationId: string): LocalApplyReviewAuthorization => ({
	id: authorizationId, gateId: authorizationId, instanceId: run.instance_id, applicationId: run.jobs_application_id,
	artifacts: [{ kind: "resume", sha256: run.resume_sha256 ?? "" }, { kind: "cover_letter", sha256: run.cover_letter_sha256 ?? "" }],
});

/**
 * The runner stands at the final submit and asks what to do. This is the ONLY place a `continue` for a
 * before_submit checkpoint is sent, and it is sent only after Jobs granted the claim. No claim, no submit.
 */
async function decideBeforeSubmit(env: Env, run: RunRow, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, checkpointId: string, liveReview: boolean, now: number): Promise<void> {
	const who = whoOf(run);
	const directives = parse<Directives>(run.directives, {});
	const known = directives[checkpointId];
	const setDirective = (d: Directives[string]) => env.DB.prepare("UPDATE jobs_apply_runs SET directives = json_set(directives, '$.' || ?2, json(?3)), updated_at = ?4 WHERE id = ?1").bind(run.id, `"${checkpointId}"`, JSON.stringify(d), now).run();
	if (known) {
		// Decided earlier; only the relay may have failed. Same decision, same authorization.
		if (!known.delivered) {
			const ok = await sendDirective(env, run, runtime, checkpointId, known.directive, known.directive === "continue" && liveReview && run.authorization_id ? reviewAuthorization(run, run.authorization_id) : undefined);
			if (ok) {
				await setDirective({ ...known, delivered: true });
				if (known.directive === "continue") await env.DB.prepare("UPDATE jobs_apply_runs SET continue_delivered = 1 WHERE id = ?1").bind(run.id).run();
			}
		}
		return;
	}
	if (run.authorization_id || !run.resume_sha256) return refuseSubmit(env, run, runtime, checkpointId, liveReview, "This run already used its one submit claim, or has no pinned documents.", now, setDirective);
	const claim = await jobs(env, who, "claim_submit_authorization", {
		application_id: run.jobs_application_id, expected_version: run.application_version, resume_sha256: run.resume_sha256,
		...(run.cover_letter_sha256 ? { cover_letter_sha256: run.cover_letter_sha256 } : {}), run_ref: run.id, ...(run.lease_id ? { lease_id: run.lease_id } : {}),
	});
	// An outage is neither a grant nor a refusal: the runner keeps waiting at its checkpoint and the next sync asks again.
	if (!claim.ok) {
		if (claim.reason !== "failed") await setProblem(env, who, failedWith(claim, "jobs"), now);
		return;
	}
	const authorizationId = text(rowsWith(claim.data, "authorization_id")[0]?.authorization_id);
	if (!authorizationId) return refuseSubmit(env, run, runtime, checkpointId, liveReview, "Jobs refused the submit claim: there is no owner approval and the auto-submit policy does not allow this application, or the documents or posting are not the approved ones.", now, setDirective);
	// Durable before delivery: a crash after this point still knows a claim is open and closes it.
	const saved = await env.DB.prepare("UPDATE jobs_apply_runs SET authorization_id = ?2, updated_at = ?3 WHERE id = ?1 AND authorization_id IS NULL").bind(run.id, authorizationId, now).run();
	if ((saved.meta?.changes ?? 0) === 0) return;
	await setDirective({ directive: "continue", delivered: false });
	const sent = await sendDirective(env, run, runtime, checkpointId, "continue", liveReview ? reviewAuthorization(run, authorizationId) : undefined);
	if (sent) {
		await setDirective({ directive: "continue", delivered: true });
		await env.DB.prepare("UPDATE jobs_apply_runs SET continue_delivered = 1 WHERE id = ?1").bind(run.id).run();
		await note(env, who, run.jobs_application_id, "note", "Submit claim granted; the Runner may press submit once", { authorization_id: authorizationId, run_id: run.id });
	}
}

async function refuseSubmit(env: Env, run: RunRow, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, checkpointId: string, liveReview: boolean, why: string, now: number, setDirective: (d: Directives[string]) => Promise<unknown>): Promise<void> {
	// A live review lease refuses `request_review` (it is already waiting for an owner), so it is stopped instead.
	const directive: SupervisorDirectiveKind = liveReview ? "stop" : "request_review";
	await setDirective({ directive, delivered: false, refused: true });
	const raised = await raiseApproval(env, run, why);
	const delivered = await sendDirective(env, run, runtime, checkpointId, directive);
	// An approval Jobs did not take is raised again when the run settles; the owner must always end up with one.
	if (delivered || raised) await setDirective({ directive, delivered, refused: true, raised });
	await env.DB.prepare("UPDATE jobs_apply_runs SET updated_at = ?2 WHERE id = ?1").bind(run.id, now).run();
}

/** Every other checkpoint is the platform's routine policy; only the final submit asks Jobs. */
function routineDirective(run: RunRow, checkpoint: SupervisorCheckpoint): SupervisorDirectiveKind {
	const p = parse<{ toolAccess?: "guarded" | "full"; escalationLevel?: "conservative" | "balanced" | "autonomous" }>(run.policy, {});
	const shim = { policy: { mode: "auto_submit", gate: { allowed: false, gateId: null, checks: [] }, toolAccess: p.toolAccess, escalationLevel: p.escalationLevel } } as unknown as Parameters<typeof decideCheckpoint>[0];
	return decideCheckpoint(shim, checkpoint, null).directive;
}

// ---- tick ----------------------------------------------------------------------------------------------------

/**
 * Decided questions and approvals put their application back in the queue. The owner's answer is read here, so a
 * question the run could not wait for is not lost: the next claim of the application carries it. A decision whose
 * work is done (or was refused by the owner) is resolved with what happened.
 */
async function wakeDecided(env: Env, who: Who): Promise<void> {
	const listed = await jobs(env, who, "list_decisions", { status: "decided", limit: 100 });
	if (!listed.ok) return;
	const decided = rowsOf(listed.data);
	const live = new Set(((await env.DB.prepare("SELECT jobs_application_id FROM jobs_apply_runs WHERE user_id = ?1 AND status IN ('running', 'waiting_answer')").bind(who.userId).all<{ jobs_application_id: string }>()).results ?? []).map((r) => r.jobs_application_id));
	const requeued = new Set<string>();
	const requeue = async (applicationId: string) => {
		if (requeued.has(applicationId) || live.has(applicationId)) return;
		requeued.add(applicationId);
		const row = callRows(await jobs(env, who, "get_my_application", { application_id: applicationId }))[0];
		// Another AI may hold this application: never take it from a live lease.
		if (!row || (text(row.lease_id) && Number(row.lease_until) > Date.now())) return;
		await jobs(env, who, "upsert_application", { application_id: applicationId, status: "materials_ready", block_reason: "", agent_label: RUNNER_AGENT_LABEL });
	};
	for (const d of decided) {
		const applicationId = text(d.application_id);
		const decisionId = text(d.decision_id);
		if (!applicationId || !decisionId || live.has(applicationId)) continue;
		if (text(d.kind) === "approve_submission") {
			if (text(d.decision) !== "approve") await jobs(env, who, "resolve_decision", { decision_id: decisionId, resolution: "The owner chose not to submit. Nothing was sent.", agent_label: RUNNER_AGENT_LABEL });
			else if (["claimed", "closed", "void"].includes(text(d.authorization_status)) || text(d.application_status) === "submitted") await jobs(env, who, "resolve_decision", { decision_id: decisionId, resolution: `The approval is spent (authorization ${text(d.authorization_status) || "closed"}${text(d.submission_result) ? `, result ${text(d.submission_result)}` : ""}).`, agent_label: RUNNER_AGENT_LABEL });
			else if (text(d.application_status) === "awaiting_review") await requeue(applicationId);
		} else if (text(d.kind) === "question" && text(d.application_status) === "blocked") {
			// The owner's answer travels with the next run; resolve_decision follows once that run has taken it.
			const open = await jobs(env, who, "list_decisions", { status: "open", application_id: applicationId, limit: 1 });
			if (open.ok && !rowsOf(open.data).length) await requeue(applicationId);
		}
	}
}

/** The reasons a machine cannot fill yet (its CLI, settings, tool access), shared with the Tailor's pause vocabulary. */
function runnerProblem(settings: ApplicationRunnerSettings, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, who: Who, screenshotsOn: boolean, blur: boolean, websiteAccess: Awaited<ReturnType<typeof websiteAccessForInstance>>): string | null {
	return screenshotBlurRunnerProblem(screenshotsOn ? blur : true, runtime.runner_version, runtime.runner_node)
		?? toolAccessRunnerProblem(settings, runtime.runner_version, { uid: who.userId, instanceId: who.instanceId })
		?? escalationRunnerProblem(settings, runtime.runner_version) ?? browserModelRunnerProblem(settings, runtime.runner_version)
		?? websiteAccessRunnerProblem(websiteAccess, runtime.runner_version, runtime.runner_node) ?? runnerContractProblem(runtime.runner_version, runtime.runner_node)
		?? browserCommandTimeoutRunnerProblem(settings, runtime.runner_version) ?? pdfDocumentRunnerProblem(runtime.runner_version)
		?? cloudDocumentsRunnerProblem(runtime.runner_version, runtime.runner_node)
		?? (settings.toolAccess === "full" && !cliAtLeast(runtime.runner_version, LIVE_REVIEW_MIN_CLI) ? `Full browser tools need CLI ${LIVE_REVIEW_MIN_CLI} or newer to keep the form open for the submit claim.` : null);
}

/** One schedule tick: take the next `materials_ready` application from Jobs under a lease and start filling it. Never throws. */
export async function fillFromJobsQueue(env: Env, target: { instance_id: string; user_id: string }, now = Date.now()): Promise<JobsRunnerTick> {
	const out = await tick(env, target, now);
	const summary = out.outcome === "started" ? `Jobs application ${out.applicationId} claimed for filling (${out.link})` : out.outcome === "paused" ? `Jobs queue paused (${out.problem}): ${out.detail}` : `Jobs queue ${out.outcome}${out.detail ? `: ${out.detail}` : ""}`;
	return { ...out, summary: clipMarked(summary, 300, { within: true }) } as JobsRunnerTick;
}

type Tick = Omit<Extract<JobsRunnerTick, { outcome: "paused" }>, "summary"> | { outcome: "idle" | "busy" | "no_runner" | "refused"; detail?: string } | { outcome: "started"; applicationId: string; runId: string; link: string };

async function tick(env: Env, target: { instance_id: string; user_id: string }, now: number): Promise<Tick> {
	const who: Who = { userId: target.user_id, instanceId: target.instance_id };
	// The lease taken by this tick until a run row owns it: a throw in between must hand the application back, never strand it.
	let held: { applicationId: string; leaseId: string } | null = null;
	try {
		const caps = await capabilitiesForInstance(env, who.instanceId, who.userId);
		if (caps?.runtime !== "local_apply") return { outcome: "refused", detail: "This agent is not an Application Runner." };
		const grant = await runnerGrantProblem(env, who);
		if (grant) return { outcome: "paused", ...(await setProblem(env, who, grant, now)) };
		const prior = await env.DB.prepare("SELECT problem, detail, checked_at FROM jobs_pipeline_state WHERE instance_id = ?1").bind(who.instanceId).first<{ problem: PipelineProblemKind; detail: string; checked_at: number }>();
		if (prior && (prior.problem === "jobs_unavailable" || prior.problem === "cv_unavailable") && now - prior.checked_at < OUTAGE_BACKOFF_MS) return { outcome: "paused", problem: prior.problem, detail: prior.detail };
		await wakeDecided(env, who);
		const active = await env.DB.prepare("SELECT 1 AS n FROM jobs_apply_runs WHERE instance_id = ?1 AND status IN ('running', 'waiting_answer') LIMIT 1").bind(who.instanceId).first();
		if (active) return { outcome: "busy" };
		let settings: ApplicationRunnerSettings;
		try { settings = await runnerSettingsFor(env, who.instanceId, who.userId); }
		catch (err) { return { outcome: "paused", ...(await setProblem(env, who, { problem: "settings_invalid", detail: err instanceof Error ? err.message : String(err) }, now)) }; }
		const runtime = await getLiveRuntime(env, who.instanceId, who.userId);
		if (!runtime) return { outcome: "no_runner", detail: "No runner is connected; nothing was claimed. Run `pags up` on the machine that fills your applications." };
		const { enabled: screenshotsOn, blurFormFields } = await browserScreenshotSettings(env, who.instanceId, who.userId);
		const websiteAccess = await websiteAccessForInstance(env, who.userId, who.instanceId);
		const incompatible = runnerProblem(settings, runtime, who, screenshotsOn, blurFormFields, websiteAccess);
		if (incompatible) return { outcome: "paused", ...(await setProblem(env, who, { problem: "runner_incompatible", detail: incompatible }, now)) };
		const overloaded = await overloadRefusal(env, who.instanceId, who.userId, runtime.runner_node, "application runs", true);
		if (overloaded) return { outcome: "refused", detail: overloaded };

		let ownerFactValues: Awaited<ReturnType<typeof readOwnerFactValues>>;
		try { ownerFactValues = await readOwnerFactValues(env, who.userId, runtime.runner_version); }
		catch (err) { return { outcome: "paused", ...(await setProblem(env, who, { problem: "runner_incompatible", detail: err instanceof Error ? err.message : String(err) }, now)) }; }
		const claimed = await jobs(env, who, "claim_next_application", { status: "materials_ready", agent_label: RUNNER_AGENT_LABEL, lease_seconds: LEASE_SECONDS });
		if (!claimed.ok) return { outcome: "paused", ...(await setProblem(env, who, failedWith(claimed, "jobs"), now)) };
		const app = rowsOf(claimed.data).find((r) => text(r.id) && text(r.lease_id));
		if (!app) {
			await clearProblem(env, who);
			return { outcome: "idle" };
		}
		const applicationId = text(app.id);
		const leaseId = text(app.lease_id);
		held = { applicationId, leaseId };
		const link = jobsApplicationUrl(applicationId);
		// A write Jobs never took (an outage) must not leave the lease held: the application goes back to the queue.
		const block = async (reason: string, question: string) => {
			const out = await jobs(env, who, "upsert_application", { application_id: applicationId, status: "blocked", block_reason: reason, questions: JSON.stringify([question]), agent_label: RUNNER_AGENT_LABEL, lease_id: leaseId });
			if (!out.ok) await release(env, who, { jobs_application_id: applicationId, lease_id: leaseId }, "requeue", question);
		};
		const url = text(app.original_url) || text(app.source_url);
		const host = hostOfUrl(url);
		if (!host || !text(app.title)) {
			await block("malformed_lead", "The posting has no http(s) address to apply at.");
			return { outcome: "refused", detail: "The application has no usable posting URL." };
		}
		const docs = await pinDocuments(env, who, app);
		if (!docs.ok && docs.kind === "unavailable") {
			await release(env, who, { jobs_application_id: applicationId, lease_id: leaseId }, "requeue", "The CV app's documents were unavailable.");
			return { outcome: "paused", ...(await setProblem(env, who, { problem: "cv_unavailable", detail: docs.detail }, now)) };
		}
		if (!docs.ok) {
			await block(docs.reason, docs.detail);
			return { outcome: "refused", detail: docs.detail };
		}
		const pinned = docs.pinned;
		const decidedAnswers = await jobs(env, who, "list_decisions", { status: "decided", kind: "question", application_id: applicationId, limit: 20 });
		const answers = (decidedAnswers.ok ? rowsOf(decidedAnswers.data) : [])
			.filter((d) => text(d.title) && text(d.decision)).map((d) => ({ decision_id: text(d.decision_id), question: text(d.title), answer: text(d.decision) }));
		const runId = crypto.randomUUID();
		const version = Number(app.version) || 1;
		const ownerFacts = await ownerFactsSnapshot(ownerFactValues, { instanceId: who.instanceId, applicationId, runId }, now);
		const instancePreferences = await instancePreferencesFor(env, who.instanceId, who.userId, runtime.runner_version, now);
		const full = settings.toolAccess === "full";
		const envelope: LocalApplyTaskEnvelope = {
			type: LOCAL_APPLY_TASK_TYPE, runId, requestId: `jobs:${applicationId}:${leaseId}`, instanceId: who.instanceId, applicationId,
			engine: settings.engine, model: settings.model ?? null, reasoningEffort: settings.reasoningEffort ?? null, authMode: settings.authMode, browserProfile: settings.browserProfile,
			applicationUrl: url,
			job: { title: text(app.title), ...(text(app.company_name) ? { company: text(app.company_name) } : {}), ...(text(app.location) ? { location: text(app.location) } : {}) },
			workspace: settings.workspace,
			sources: (["profile", "answers"] as const).filter((r) => settings.sources[r]).map((role) => ({ role, path: settings.sources[role] as string })),
			// The documents arrive as cloudDocuments; these handles only name them, and the runner refuses any whose hash differs.
			artifacts: [{ kind: "resume", path: `~/applications/${runId}/resume.md`, sha256: pinned.resume }, { kind: "cover_letter", path: `~/applications/${runId}/cover-letter.md`, sha256: pinned.cover }],
			cloudDocuments: pinned.docs,
			...(ownerFacts ? { ownerFacts } : {}), ...(instancePreferences ? { instancePreferences } : {}),
			policy: {
				// Guarded: the runner presses submit only for a `continue` at a before_submit checkpoint, which this module sends
				// only after Jobs granted the claim. Full tools keep the form open and are authorized on that same checkpoint.
				mode: full ? "fill_and_review" : "auto_submit",
				browserCommandTimeoutSeconds: settings.browserCommandTimeoutSeconds,
				...(full ? { toolAccess: "full" as const, toolAccessAcceptance: settings.toolAccessAcceptance } : {}),
				...(full && settings.accountCreation ? { accountOperations: true as const } : {}),
				escalationLevel: settings.escalationLevel,
				allowDomains: [...new Set([host, ...settings.allowDomains])],
				...(websiteAccess ? { browserWebsiteAccess: websiteAccess } : {}),
				...(full ? {} : { submitGate: { gateId: runId } }),
				...(screenshotsOn ? {} : { screenshots: false as const }),
				blurFormFields: screenshotsOn ? blurFormFields : true,
			},
			limits: { maxMinutes: settings.maxMinutes, maxPages: settings.maxPages, maxActions: settings.maxActions },
			...(answers.length ? { ownerAnswers: answers.map(({ question, answer }) => ({ question, answer })) } : {}),
		};
		await env.DB.prepare("INSERT INTO jobs_apply_runs (id, instance_id, user_id, jobs_application_id, lease_id, status, application_version, resume_sha256, cover_letter_sha256, policy, gate_id, max_minutes, lease_renewed_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6, ?7, ?8, ?9, ?1, ?10, ?11, ?11, ?11)")
			.bind(runId, who.instanceId, who.userId, applicationId, leaseId, version, pinned.resume, pinned.cover, JSON.stringify({ toolAccess: settings.toolAccess, escalationLevel: settings.escalationLevel, ...(settings.toolAccess === "full" && settings.accountCreation ? { accountOperations: true } : {}) }), settings.maxMinutes, now).run();
		held = null; // the run row owns the lease: the sweep renews it and releases it on every exit
const end = async (status: "failed" | "released", error: string, outcome: "requeue" | "failed") => {
			await finish(env, { id: runId }, status, error, now);
			await release(env, who, { jobs_application_id: applicationId, lease_id: leaseId }, outcome, error);
		};
		let res: Response;
		try { res = await callRuntime(env, runtime, LOCAL_APPLY_RUN_PATH, { method: "POST", body: JSON.stringify(envelope) }); }
		catch (err) {
			await end("released", `The runner did not answer: ${err instanceof Error ? err.message : "unknown error"}`, "requeue");
			return { outcome: "refused", detail: "The runner did not answer; the application is back in the queue." };
		}
		if (!res.ok) {
			const payload = rec(await runtimeJson(res));
			const verdict = refusalVerdict({ status: res.status, error: text(payload.error) || undefined, code: text(payload.code) || undefined });
			const why = `The runner refused the run: ${text(payload.error) || `HTTP ${res.status}`}`;
			const transient = verdict.defer || res.status === 404 || res.status === 503;
			await end(transient ? "released" : "failed", why, transient ? "requeue" : "failed");
			return { outcome: "refused", detail: why };
		}
		// The run has the owner's answers now: tell Jobs what was done with each.
		for (const a of answers) await jobs(env, who, "resolve_decision", { decision_id: a.decision_id, resolution: `Given to the Runner as a saved answer for run ${runId}.`, agent_label: RUNNER_AGENT_LABEL });
		await clearProblem(env, who);
		return { outcome: "started", applicationId, runId, link };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		if (held) await release(env, who, { jobs_application_id: held.applicationId, lease_id: held.leaseId }, "requeue", `The Runner stopped before starting: ${detail}`);
		return { outcome: "paused", ...(await setProblem(env, who, { problem: "jobs_unavailable", detail }, now)) };
	}
}

/**
 * The `start_application_fill` action. A cron trigger ticks the Jobs queue. A tailor's `materials_ready` event (a connection
 * delivery) starts nothing any more (#1772): filling is a Jobs status, and the Runner takes the application from the Jobs
 * queue on its next tick.
 */
export async function startFillTrigger(env: Env, target: { instance_id: string; user_id: string }, payload: unknown): Promise<Rec> {
	if (rec(payload).eventType === MATERIALS_READY_EVENT) return { outcome: "moved_to_jobs", summary: "filling takes its work from the Jobs queue; the event started nothing." };
	return { ...(await fillFromJobsQueue(env, target)) };
}

// ---- the per-minute sync -------------------------------------------------------------------------------------

/**
 * A status write under this run's lease (Jobs releases the lease with it). False only when Jobs could not take it (an outage): the caller
 * retries on the next sweep. A write Jobs answered with no row means the lease is no longer ours, so there is nothing left to write.
 */
const writeApplication = async (env: Env, run: Pick<RunRow, "user_id" | "instance_id" | "jobs_application_id" | "lease_id">, fields: Rec): Promise<boolean> =>
	(await jobs(env, whoOf(run as RunRow), "upsert_application", { application_id: run.jobs_application_id, ...fields, agent_label: RUNNER_AGENT_LABEL, ...(run.lease_id ? { lease_id: run.lease_id } : {}) })).ok;
const blockApplication = (env: Env, run: Pick<RunRow, "user_id" | "instance_id" | "jobs_application_id" | "lease_id">, reason: string, questions: string[]) =>
	writeApplication(env, run, { status: "blocked", block_reason: reason, questions: JSON.stringify(questions) });

/** Close an open claim: a submit that may have happened is `unconfirmed`, one that cannot have is `not_submitted`. */
async function closeClaim(env: Env, run: RunRow, result: "submitted" | "not_submitted" | "unconfirmed", submittedUrl?: string, why?: string): Promise<boolean> {
	if (!run.authorization_id) return true;
	const out = await jobs(env, whoOf(run), "record_submission_result", { application_id: run.jobs_application_id, authorization_id: run.authorization_id, result, ...(submittedUrl ? { submitted_url: submittedUrl } : {}), ...(why ? { note: clipMarked(why, 2000, { within: true }) } : {}) });
	return out.ok;
}

/** End a run whose runner is gone. A claim was open: it may have been used, so it is closed `unconfirmed` unless no `continue` ever reached the runner. */
async function endLost(env: Env, run: RunRow, why: string, now: number): Promise<void> {
	const who = whoOf(run);
	const sent = run.continue_delivered === 1;
	if (run.authorization_id && !(await closeClaim(env, run, sent ? "unconfirmed" : "not_submitted", undefined, why))) return; // retried by the next sweep
	// An unconfirmed claim blocks the application in Jobs, which asks the owner; it is not requeued or failed here.
	if (sent && run.authorization_id) return void (await finish(env, run, "blocked", why, now));
	await release(env, who, run, "requeue", why);
	await finish(env, run, "released", why, now);
}

/** Project a typed runner result onto Jobs, exactly once. True once the run is settled. */
async function settle(env: Env, run: RunRow, rawResult: unknown, now: number): Promise<boolean> {
	const who = whoOf(run);
	const id = run.jobs_application_id;
	const checked = parseLocalApplyResult(rawResult);
	const directives = parse<Directives>(run.directives, {});
	const refused = Object.values(directives).some((d) => d.refused);
	if ("error" in checked || checked.result.runId !== run.id) {
		const why = "error" in checked ? `The runner sent a result PAGS cannot accept: ${checked.error}` : "The runner's result names another run.";
		if (run.authorization_id && !(await closeClaim(env, run, run.continue_delivered ? "unconfirmed" : "not_submitted", undefined, why))) return false;
		await release(env, who, run, "failed", why);
		await finish(env, run, "failed", why, now);
		return true;
	}
	const r: LocalApplyResultEnvelope = checked.result;
	const claimed = !!run.authorization_id;
	if (r.outcome === "submitted" && r.submitted) {
		// Recorded only for a submit PAGS gated: a claim this run holds, whose gate the runner reported.
		const gated = claimed && [run.gate_id, run.authorization_id].includes(r.submitted.gateId) && r.submissionVerification !== "unverified";
		if (!(await closeClaim(env, run, gated ? "submitted" : "unconfirmed", gated ? r.submitted.url : undefined, gated ? undefined : "The runner reported a submission that could not be verified."))) return false;
		if (!claimed) { if (!(await blockApplication(env, run, "submit_state_unknown", ["The runner reported a submission this run had no claim for. Check the employer's site before anything else is done."]))) return false; }
else if (gated) {
			await note(env, who, id, "submitted", "Submitted by the Runner", { url: r.submitted.url, at: r.submitted.at, run_id: run.id, authorization_id: run.authorization_id });
			await release(env, who, run, "done");
		}
		await finish(env, run, gated ? "completed" : "blocked", gated ? null : "The submission was not verified.", now);
		return true;
	}
	if (r.outcome === "blocked" && r.blockReason === "submit_unconfirmed") {
		// The click happened, the page did not confirm it. Jobs blocks the application and raises "Was this sent?".
		if (!claimed) { if (!(await blockApplication(env, run, "submit_state_unknown", r.questions?.length ? r.questions : ["A submit may have been sent without a claim. Check the employer's site."]))) return false; }
else if (!(await closeClaim(env, run, "unconfirmed", undefined, r.summary))) return false;
		await finish(env, run, "blocked", "submit_unconfirmed", now);
		return true;
	}
	// Nothing was submitted on any path below: an open claim that was never used is closed as such.
	if (claimed && !r.submitAttempted && !(await closeClaim(env, run, "not_submitted", undefined, r.summary || "The runner ended without pressing submit."))) return false;
	if (claimed && r.submitAttempted) {
		if (!(await closeClaim(env, run, "unconfirmed", undefined, "The runner attempted a submit that did not complete."))) return false;
		await finish(env, run, "blocked", "submit_unconfirmed", now);
		return true;
	}
	if (r.outcome === "failed") {
		const why = r.engineAuth === "missing_login" ? "The engine on the runner is not signed in." : (r.error ?? "The application runner failed.");
		await release(env, who, run, "failed", why);
		await finish(env, run, "failed", why, now);
		return true;
	}
	if (r.outcome === "awaiting_review" || refused) {
		// Jobs already shows an approval (raised at the refused claim); a review that ended on its own gets one now.
		const unraised = refused && Object.values(directives).some((d) => d.refused && !d.raised);
		if ((!refused || unraised) && !(await raiseApproval(env, run, refused ? "Jobs refused the submit claim for this application." : "The form was filled and checked, and is waiting for your go-ahead."))) return false;
		await finish(env, run, "awaiting_review", null, now);
		return true;
	}
	if (r.blockReason === "missing_answer" || r.blockReason === "screening_ambiguity" || (r.blockReason === "incomplete" && r.questions?.length)) {
		// A question only the owner can answer: it is raised in Jobs and the application waits there; the answer restarts the run.
		const raised = await raiseQuestions(env, run, r.questions ?? []);
		if (!raised.length && !(await blockApplication(env, run, r.blockReason ?? "missing_answer", r.questions ?? []))) return false;
		await finish(env, run, "blocked", r.blockReason ?? "missing_answer", now);
		return true;
	}
	if (r.blockReason === "job_unavailable") {
		if (!(await writeApplication(env, run, { status: "archived", block_reason: "job_unavailable" }))) return false;
await finish(env, run, "completed", "job_unavailable", now);
		return true;
	}
	if (!(await blockApplication(env, run, r.blockReason ?? "incomplete", r.questions ?? []))) return false;
await finish(env, run, "blocked", r.blockReason ?? "incomplete", now);
	return true;
}

/** A run waiting on the owner's answers resumes once every question it raised is decided. */
async function resumeIfAnswered(env: Env, run: RunRow, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, now: number): Promise<void> {
	const who = whoOf(run);
	const waiting = parse<Array<{ decision_id: string; question: string }>>(run.waiting_decisions, []);
	if (!waiting.length) return;
	const listed = await jobs(env, who, "list_decisions", { status: "decided", kind: "question", application_id: run.jobs_application_id, limit: 50 });
	if (!listed.ok) return;
	const decided = rowsOf(listed.data);
	const answers = waiting.map((w) => ({ w, d: decided.find((d) => text(d.decision_id) === w.decision_id) }));
	if (answers.some((a) => !a.d || !text(a.d.decision))) return;
	// The application was blocked by the question; it is being filled again.
	await jobs(env, who, "upsert_application", { application_id: run.jobs_application_id, status: "filling", block_reason: "", agent_label: RUNNER_AGENT_LABEL });
	const res = await callRuntime(env, runtime, LOCAL_APPLY_RESUME_PATH, { method: "POST", body: JSON.stringify({ runId: run.id, answers: answers.map((a) => ({ question: a.w.question, answer: text(a.d!.decision) })), allowDomains: [], ...(run.pause_key ? { expectedAnswerPauseKey: run.pause_key } : {}) }) }).catch(() => null);
	if (!res?.ok) return; // the runner did not take them; asked again next sweep
	await env.DB.prepare("UPDATE jobs_apply_runs SET status = 'running', waiting_decisions = NULL, pause_key = NULL, updated_at = ?2 WHERE id = ?1 AND status = 'waiting_answer'").bind(run.id, now).run();
	for (const a of answers) await jobs(env, who, "resolve_decision", { decision_id: a.w.decision_id, resolution: `Given to the running Runner (run ${run.id}).`, agent_label: RUNNER_AGENT_LABEL });
}

/** The slice of an ApplyRun the agent sign-in reads, built from this run: its id, instance, pause and the owner's frozen account authorization. */
const signInRunOf = (run: RunRow, status: "running" | "paused", pause: Rec): ApplyRun => ({
	id: run.id, instanceId: run.instance_id, applicationId: run.jobs_application_id, status,
	policy: parse<ApplyRunPolicy>(run.policy, {} as ApplyRunPolicy),
	pause: status === "paused" ? { reason: "login_required", ...(text(pause.domain) && text(pause.domain).length <= 253 ? { domain: text(pause.domain) } : {}) } : null,
	trace: [], runnerSeq: run.runner_seq, lastSyncedAt: run.last_synced_at, createdAt: run.created_at,
} as unknown as ApplyRun);

/**
 * #1779: a sign-in wall the agent can clear (#1412) is not the owner's. Returns true when the run carries on (the sign-in was
 * provisioned or is still in progress), false when the agent will not or could not sign in and the owner must be told.
 */
async function signInPause(env: Env, run: RunRow, sync: AgentSignInSync, pause: Rec, now: number): Promise<{ carryOn: boolean; note: string }> {
	const settings = await runnerSettingsFor(env, run.instance_id, run.user_id).catch(() => null);
	const ar = signInRunOf(run, "paused", pause);
	if (!settings || !(await agentSignInWillTry(env, run.user_id, ar, settings).catch(() => false))) return { carryOn: false, note: settings ? await agentSignInBlockNote(env, ar, settings) : "The run stopped at a sign-in page." };
	const out = await advanceAgentSignIn(env, run.user_id, ar, settings, sync, now);
	if (out.outcome === "provisioned" || out.outcome === "waiting" || out.outcome === "signed_in") return { carryOn: true, note: "" };
	return { carryOn: false, note: await agentSignInBlockNote(env, ar, settings) };
}

/** Bring one active run up to date: keep its lease, pull the runner's status, answer its checkpoints, settle a result. */
async function syncRun(env: Env, run: RunRow, now: number): Promise<void> {
	const who = whoOf(run);
	const runtime = await getLiveRuntime(env, run.instance_id, run.user_id).catch(() => null);
	const lostByTime = now - (run.last_synced_at ?? run.created_at) > run.max_minutes * 60_000 + LOST_RUNNER_GRACE_MS;
	if (run.lease_id && now - run.lease_renewed_at >= RENEW_EVERY_MS) {
		const renewed = await jobs(env, who, "renew_lease", { application_id: run.jobs_application_id, lease_id: run.lease_id, lease_seconds: LEASE_SECONDS });
		if (renewed.ok && !rowsOf(renewed.data).some((x) => text(x.id) === run.jobs_application_id)) {
			// The lease is not ours any more. With no claim open the run stops, so a stale worker never writes over the next one.
			if (!run.authorization_id) {
				if (runtime) await callRuntime(env, runtime, LOCAL_APPLY_CANCEL_PATH, { method: "POST", body: JSON.stringify({ runId: run.id }) }).catch(() => null);
				return void (await finish(env, run, "failed", "The Jobs lease was lost; the run was stopped.", now));
			}
		} else if (renewed.ok) await env.DB.prepare("UPDATE jobs_apply_runs SET lease_renewed_at = ?2 WHERE id = ?1").bind(run.id, now).run();
		else if (renewed.reason !== "failed") await setProblem(env, who, failedWith(renewed, "jobs"), now);
	}
	if (!runtime) return lostByTime ? endLost(env, run, "The runner went offline during the application and did not come back within its time limit.", now) : undefined;
	let res: Response;
	try { res = await callRuntime(env, runtime, LOCAL_APPLY_STATUS_PATH, { method: "POST", body: JSON.stringify({ runId: run.id, afterSeq: run.runner_seq }) }); }
	catch { return lostByTime ? endLost(env, run, "The runner stopped answering for this run.", now) : undefined; }
	if (res.status === 404) return endLost(env, run, "The runner no longer holds this run (it was restarted or updated).", now);
	if (!res.ok) return lostByTime ? endLost(env, run, "The runner stopped answering for this run.", now) : undefined;
	const body = rec(await runtimeJson(res));
	const lastSeq = typeof body.lastSeq === "number" && body.lastSeq >= run.runner_seq ? body.lastSeq : run.runner_seq;
	await env.DB.prepare("UPDATE jobs_apply_runs SET runner_seq = ?2, last_synced_at = ?3, updated_at = ?3 WHERE id = ?1 AND status IN ('running', 'waiting_answer')").bind(run.id, lastSeq, now).run();
	const current: RunRow = { ...run, runner_seq: lastSeq };
	const batch = parseApplyRunnerBatch(body.events, body.lastSeq, run.runner_seq);
	const signInSync: AgentSignInSync = { signIn: body.state === "running" ? parseRunnerSignIn(body.signIn) : null, events: batch?.events ?? [] };
	if (body.state === "ended" && body.result !== undefined) {
		// A full status page may have more events behind it, but the result is complete with the first page.
		if (Array.isArray(body.events) && body.events.length >= RUNNER_STATUS_PAGE) { /* the next sweep reads the rest; the result is already final */ }
		const settled = await settle(env, current, body.result, now);
		if (!settled && lostByTime) await endLost(env, current, "The result could not be delivered to Jobs within the run's time limit.", now);
		return;
	}
	if (body.state === "paused") {
		const pause = rec(body.pause);
		const reason = text(pause.reason);
		const checkpoint = rec(pause.checkpoint);
		const facts = checkpoint.schemaVersion === 1 && typeof checkpoint.checkpointId === "string" ? sanitizeSupervisorFacts(checkpoint.facts) : null;
		if (reason === "supervisor_checkpoint" && facts) {
			const checkpointId = String(checkpoint.checkpointId);
			if (facts.phase === "before_submit") await decideBeforeSubmit(env, current, runtime, checkpointId, !!facts.reviewWait, now);
			else {
				const known = parse<Directives>(current.directives, {})[checkpointId];
				if (!known?.delivered) {
					const directive = routineDirective(current, { runId: run.id, instanceId: run.instance_id, checkpointId, schemaVersion: 1, facts, runnerSeq: lastSeq, receivedAt: now, directive: null });
					await env.DB.prepare("UPDATE jobs_apply_runs SET directives = json_set(directives, '$.' || ?2, json(?3)) WHERE id = ?1").bind(run.id, `"${checkpointId}"`, JSON.stringify({ directive, delivered: false })).run();
					if (await sendDirective(env, current, runtime, checkpointId, directive)) await env.DB.prepare("UPDATE jobs_apply_runs SET directives = json_set(directives, '$.' || ?2, json(?3)) WHERE id = ?1").bind(run.id, `"${checkpointId}"`, JSON.stringify({ directive, delivered: true })).run();
				}
			}
		} else if (current.status === "waiting_answer") await resumeIfAnswered(env, current, runtime, now);
		else if ((reason === "missing_answer" || reason === "screening_ambiguity") && rec(pause.answerWait).kind === "final_review") {
			// The runner keeps this exact form open for the owner's answers. They are asked in Jobs; the run waits and resumes on them.
			const questions = Array.isArray(rec(pause.answerWait).questions) ? (rec(pause.answerWait).questions as unknown[]).filter((q): q is string => typeof q === "string") : [];
			const raised = await raiseQuestions(env, current, questions);
			if (raised.length) await env.DB.prepare("UPDATE jobs_apply_runs SET status = 'waiting_answer', waiting_decisions = ?2, pause_key = ?3, updated_at = ?4 WHERE id = ?1 AND status = 'running'").bind(run.id, JSON.stringify(raised), text(pause.handoffRequestId) || null, now).run();
		} else if (LOCAL_APPLY_PAUSE_REASONS.includes(reason as never)) {
			// #1779: a sign-in the agent can clear (#1412) keeps the run going; the lease is renewed above on every sweep meanwhile.
			let signInNote = "";
			if (reason === "login_required") {
				const agent = await signInPause(env, current, signInSync, pause, now);
				if (agent.carryOn) return;
				signInNote = agent.note;
			}
			// A sign-in, CAPTCHA or consent wall is the owner's. The browser is released and the application waits in Jobs.
			await callRuntime(env, runtime, LOCAL_APPLY_CANCEL_PATH, { method: "POST", body: JSON.stringify({ runId: run.id }) }).catch(() => null);
			const why = `The run stopped at a ${reason.replace(/_/g, " ")} that only you can handle.${signInNote ? ` ${signInNote}` : ""} Nothing was sent.`;
			if (current.authorization_id && !(await closeClaim(env, current, current.continue_delivered ? "unconfirmed" : "not_submitted", undefined, why))) return;
			if (!(await blockApplication(env, current, reason, [why]))) return;
await finish(env, current, "blocked", reason, now);
		}
		return;
	}
	// #1779: the agent is signing in: read the emailed code it asked for, or record that it got in.
	if (body.state === "running" && (signInSync.signIn || signedInEventIn(signInSync.events))) await advanceAgentSignIn(env, current.user_id, signInRunOf(current, "running", {}), (await runnerSettingsFor(env, run.instance_id, run.user_id).catch(() => null)) ?? { signInEmail: null }, signInSync, now);
	if (lostByTime) await endLost(env, current, "The run did not finish within its time limit.", now);
}

/** Per-minute sweep over the active Jobs-queue Runner runs. Never throws. */
export async function syncJobsRunnerRuns(env: Env, limit = 25, now = Date.now()): Promise<number> {
	const { results } = await env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM jobs_apply_runs WHERE status IN ('running', 'waiting_answer') ORDER BY created_at LIMIT ?1`).bind(limit).all<RunRow>().catch(() => ({ results: [] as RunRow[] }));
	for (const run of results ?? []) await syncRun(env, run, now).catch(() => undefined);
	return results?.length ?? 0;
}
