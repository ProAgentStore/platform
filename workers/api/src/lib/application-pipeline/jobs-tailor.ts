/**
 * The Application Tailor working the Jobs app's queue (#1770, epic #1768).
 *
 * The record of an application is the Jobs app's (proappstore-online/jobs#48); the documents are the CV
 * app's, keyed by the Jobs application id. PAGS holds the agent, the run and a lease. Any AI may work the
 * same queue (Grok, ChatGPT, Claude), so work is TAKEN, never assumed:
 *
 *   schedule tick (action generate_application_materials on a cron trigger)
 *     -> claim_next_application(apply_requested, agent_label, lease)   Jobs moves it to `tailoring`
 *     -> the career book + playbook from CV become the run's sources, the owner's runner writes the documents
 *     -> per-minute sync: renew_lease while it runs, then
 *        save_document(external_id = the Jobs application id) x resume, cover letter  (CV)
 *        upsert_application(materials_ready, resume_sha256, cover_letter_sha256, lease_id)  (Jobs; releases the lease)
 *
 * Nothing here writes a `job_applications` row, an `application_documents` row or an Instance File: the
 * documents pass through memory between the runner and CV. A missing grant or an unreachable app PAUSES the
 * pipeline with a named problem (`jobs_tailor_state`, read by pipeline health); it never falls back to PAGS state.
 * Nothing in the sync throws: a Jobs problem must not fail the Worker's sweep.
 */
import type { Env } from "../../types.js";
import { appAccountProblem, appRows, callAppTool, CV_MCP_URL, JOBS_MCP_URL, jobsApplicationUrl, type JobsCallResult } from "../jobs-app.js";
import { hasMcpConsent, normalizeMcpEndpoint } from "../mcp-consent.js";
import { capabilitiesForInstance } from "../agent-capabilities.js";
import { readInstanceConfigPair } from "../instance-config.js";
import { instancePreferencesFor } from "../instance-preferences.js";
import { overloadRefusal } from "../runner-admission-gate.js";
import { refusalVerdict } from "../applications/work-queue.js";
import { callRuntime, getLiveRuntime, runtimeJson } from "../../routes/instances-runtime.js";
import { clipMarked } from "../clip-marked.js";
import { cloudDocumentsRunnerProblem, InvalidCloudDocuments, validatedDocuments } from "../local-artifact/cloud-documents.js";
import { cvProvenance, materializeCvTailorSources } from "../local-artifact/cv-sources.js";
import { LOCAL_ARTIFACT_DOCUMENTS_PATH } from "../local-artifact/document-contract.js";
import { LOCAL_ARTIFACT_CANCEL_PATH, LOCAL_ARTIFACT_RUN_PATH, LOCAL_ARTIFACT_STATUS_PATH, LOCAL_ARTIFACT_TASK_TYPE, parseLocalArtifactLead, parseLocalArtifactResult, type LocalArtifactLead, type LocalArtifactResultEnvelope, type LocalArtifactTaskEnvelope } from "../local-artifact/contract.js";
import { effectiveTailorSettings, sourcesOf, TAILOR_SETTINGS_KEY } from "../local-artifact/store.js";
import { ownerAnswersFor, uploadedSourcesRunnerProblem, LOST_RUNNER_GRACE_MS } from "../local-artifact/tailor.js";

export const TAILOR_AGENT_LABEL = "pags-tailor";
export const LEASE_SECONDS = 900;
/** Renewed well inside the lease, so a missed sweep or two never lets it lapse. */
export const RENEW_EVERY_MS = 4 * 60_000;
/** After the Jobs or CV app failed, the next tick waits this long instead of claiming and releasing again. */
export const OUTAGE_BACKOFF_MS = 10 * 60_000;

export type Who = { userId: string; instanceId: string };
export type Rec = Record<string, unknown>;
export const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
/** The rows of a Jobs or CV query or batch answer (see appRows). */
export const rowsOf = (data: unknown): Rec[] => appRows(data);
export const callRows = (r: JobsCallResult): Rec[] => (r.ok ? rowsOf(r.data) : []);

/** The tools the Tailor's pipeline needs, and the endpoint each is granted on. */
const NEEDED_GRANTS: ReadonlyArray<readonly [string, string]> = [
	[JOBS_MCP_URL, "claim_next_application"], [JOBS_MCP_URL, "renew_lease"], [JOBS_MCP_URL, "release_application"], [JOBS_MCP_URL, "upsert_application"], [JOBS_MCP_URL, "record_application_event"], [JOBS_MCP_URL, "get_my_application"],
	[CV_MCP_URL, "get_career_book"], [CV_MCP_URL, "get_playbook"], [CV_MCP_URL, "save_document"],
];

export type PipelineProblemKind = "missing_grant" | "not_connected" | "jobs_unavailable" | "cv_unavailable" | "runner_incompatible" | "settings_invalid";
export interface PipelinePause { problem: PipelineProblemKind; detail: string }

export async function setProblem(env: Env, who: Who, p: PipelinePause, now: number): Promise<PipelinePause> {
	await env.DB.prepare("INSERT INTO jobs_pipeline_state (instance_id, user_id, problem, detail, checked_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(instance_id) DO UPDATE SET problem = excluded.problem, detail = excluded.detail, checked_at = excluded.checked_at")
		.bind(who.instanceId, who.userId, p.problem, clipMarked(p.detail, 500, { within: true }), now).run().catch(() => undefined);
	return p;
}
export const clearProblem = (env: Env, who: Who) => env.DB.prepare("DELETE FROM jobs_pipeline_state WHERE instance_id = ?1 AND user_id = ?2").bind(who.instanceId, who.userId).run().catch(() => undefined);

/** The pipeline problems recorded for this owner's Tailors (pipeline health reads these). */
export async function jobsPipelineProblems(env: Env, userId: string): Promise<Array<PipelinePause & { instanceId: string }>> {
	const { results } = await env.DB.prepare("SELECT instance_id, problem, detail FROM jobs_pipeline_state WHERE user_id = ?1").bind(userId).all<{ instance_id: string; problem: PipelineProblemKind; detail: string }>().catch(() => ({ results: [] as never[] }));
	return (results ?? []).map((r) => ({ instanceId: r.instance_id, problem: r.problem, detail: r.detail }));
}

/** Does this Tailor hold every grant the pipeline needs, and can its owner's account reach the apps? Null when it can. */
export async function pipelineGrantProblem(env: Env, who: Who): Promise<PipelinePause | null> {
	const missing: string[] = [];
	for (const [url, tool] of NEEDED_GRANTS) if (!(await hasMcpConsent(env, who.instanceId, normalizeMcpEndpoint(url), tool))) missing.push(`${url.split("/").pop()}.${tool}`);
	if (missing.length) return { problem: "missing_grant", detail: `This Tailor has no MCP grant for: ${missing.join(", ")}. Grant them in Permissions & Connections -> MCP connections.` };
	for (const [url, tool] of [[JOBS_MCP_URL, "claim_next_application"], [CV_MCP_URL, "save_document"]] as const) {
		const account = await appAccountProblem(env, who, url, tool);
		if (account) return { problem: "not_connected", detail: account.detail };
	}
	return null;
}

export const failedWith = (r: Extract<JobsCallResult, { ok: false }>, app: "jobs" | "cv"): PipelinePause => ({ problem: r.reason === "failed" ? (app === "jobs" ? "jobs_unavailable" : "cv_unavailable") : "missing_grant", detail: `${app}: ${r.detail}` });

type Tick =
	| { outcome: "paused"; problem: PipelineProblemKind; detail: string }
	| { outcome: "idle" | "busy" | "no_runner" | "refused"; detail?: string }
	| { outcome: "started"; applicationId: string; runId: string; link: string };
/** `summary` is the one line the trigger's event log shows. */
export type JobsTailorTick = Tick & { summary: string };

/**
 * Hand a leased application back to Jobs (shared with the Runner, which labels its own writes). A refused
 * release leaves the lease held until Jobs' reclaim schedule returns it, so it is recorded as a pipeline
 * problem with Jobs' own words instead of being dropped (#1775).
 */
export async function releaseLeasedApplication(env: Env, who: Who, label: string, applicationId: string, leaseId: string, outcome: "done" | "requeue" | "failed", note?: string): Promise<JobsCallResult> {
	const r = await callAppTool(env, who, JOBS_MCP_URL, "release_application", { application_id: applicationId, lease_id: leaseId, outcome, agent_label: label, ...(note ? { note: clipMarked(note, 2000, { within: true }) } : {}) });
	if (!r.ok) {
		const f = failedWith(r, "jobs");
		await setProblem(env, who, { problem: f.problem, detail: `release_application (${outcome}) was refused, so the lease on ${applicationId} stays held until Jobs reclaims it. ${f.detail}` }, Date.now());
	} else if (!rowsOf(r.data).some((x) => text(x.id) === applicationId)) {
		// No row: the lease was already returned (a status write releases it), or Jobs refused (a submission claim still open). Only the second leaves it held.
		const now = callRows(await callAppTool(env, who, JOBS_MCP_URL, "get_my_application", { application_id: applicationId }))[0];
		if (now && text(now.lease_id) === leaseId) await setProblem(env, who, { problem: "jobs_unavailable", detail: `release_application (${outcome}) returned no row and the lease on ${applicationId} is still held; Jobs refuses a release while a submission claim is open. It is reclaimed when the lease expires.` }, Date.now());
	}
	return r;
}
const releaseApp = (env: Env, who: Who, applicationId: string, leaseId: string, outcome: "done" | "requeue" | "failed", note?: string) => releaseLeasedApplication(env, who, TAILOR_AGENT_LABEL, applicationId, leaseId, outcome, note);

/** The posting Jobs holds, as the runner's lead. Never throws; `error` names why the posting cannot be tailored. */
function leadFor(app: Rec, now: number): { lead: LocalArtifactLead } | { error: string } {
	const url = text(app.original_url) || text(app.source_url);
	return parseLocalArtifactLead({
		eventId: `jobs:${text(app.id)}:v${Number(app.version) || 1}`,
		sourceInstanceId: "jobs",
		leadId: text(app.id).replace(/[^A-Za-z0-9_-]/g, "-"),
		leadUrl: url,
		lifecycleVersion: Math.max(1, Number(app.version) || 1),
		requestedAt: new Date(now).toISOString(),
		lead: { title: text(app.title), company: text(app.company_name), location: text(app.location), url, source: text(app.source) },
	});
}

/**
 * One schedule tick: take the next `apply_requested` application from Jobs under a lease and start tailoring
 * it. At most one run per Tailor at a time (the machine's one tailoring slot). Never throws; a pause is a
 * returned, recorded verdict.
 */
export async function tailorFromJobsQueue(env: Env, target: { instance_id: string; user_id: string }, now = Date.now()): Promise<JobsTailorTick> {
	const out = await tick(env, target, now);
	const summary = out.outcome === "started" ? `Jobs application ${out.applicationId} claimed for tailoring (${out.link})` : out.outcome === "paused" ? `Jobs queue paused (${out.problem}): ${out.detail}` : `Jobs queue ${out.outcome}${out.detail ? `: ${out.detail}` : ""}`;
	return { ...out, summary: clipMarked(summary, 300, { within: true }) };
}

/**
 * The `generate_application_materials` action. A cron trigger ticks the Jobs queue. The Scout's `job.lead.apply_requested`
 * event (a connection delivery) starts nothing any more (#1772): the owner's triage is a Jobs status, and the Tailor takes the
 * application from the Jobs queue on its next tick.
 */
export async function generateMaterials(env: Env, target: { instance_id: string; user_id: string }, payload: unknown): Promise<Rec> {
	if (rec(payload).eventType === "job.lead.apply_requested") return { outcome: "moved_to_jobs", summary: "tailoring takes its work from the Jobs queue; the event started nothing. Mark the application apply_requested in Jobs." };
	return { ...(await tailorFromJobsQueue(env, target)) };
}

async function tick(env: Env, target: { instance_id: string; user_id: string }, now: number): Promise<Tick> {
	const who: Who = { userId: target.user_id, instanceId: target.instance_id };
	// The lease taken by this tick until a run row owns it: a throw in between must hand the application back, never strand it.
	let held: { applicationId: string; leaseId: string } | null = null;
	try {
		const caps = await capabilitiesForInstance(env, who.instanceId, who.userId);
		if (caps?.runtime !== "local_artifact") return { outcome: "refused", detail: "This agent is not an Application Tailor." };
		const grant = await pipelineGrantProblem(env, who);
		if (grant) return { outcome: "paused", ...(await setProblem(env, who, grant, now)) };
		const prior = await env.DB.prepare("SELECT problem, detail, checked_at FROM jobs_pipeline_state WHERE instance_id = ?1").bind(who.instanceId).first<{ problem: PipelineProblemKind; detail: string; checked_at: number }>();
		if (prior && (prior.problem === "jobs_unavailable" || prior.problem === "cv_unavailable") && now - prior.checked_at < OUTAGE_BACKOFF_MS) return { outcome: "paused", problem: prior.problem, detail: prior.detail };
		const active = await env.DB.prepare("SELECT 1 AS n FROM jobs_tailor_runs WHERE instance_id = ?1 AND status = 'running' LIMIT 1").bind(who.instanceId).first();
		if (active) return { outcome: "busy" };
		const pair = await readInstanceConfigPair(env, who.instanceId, who.userId);
		const settings = effectiveTailorSettings((pair?.config as Rec | undefined)?.[TAILOR_SETTINGS_KEY]);
		if ("error" in settings) return { outcome: "paused", ...(await setProblem(env, who, { problem: "settings_invalid", detail: `The Application Tailor settings are invalid: ${settings.error}.` }, now)) };
		const runtime = await getLiveRuntime(env, who.instanceId, who.userId);
		if (!runtime) return { outcome: "no_runner", detail: "No runner is connected; nothing was claimed. Run `pags up` on the machine that holds your job materials." };
		const incompatible = cloudDocumentsRunnerProblem(runtime.runner_version, runtime.runner_node) ?? uploadedSourcesRunnerProblem(runtime.runner_version, runtime.runner_node);
		if (incompatible) return { outcome: "paused", ...(await setProblem(env, who, { problem: "runner_incompatible", detail: incompatible }, now)) };
		const overloaded = await overloadRefusal(env, who.instanceId, who.userId, runtime.runner_node, "tailoring runs", true);
		if (overloaded) return { outcome: "refused", detail: overloaded };

		const claimed = await callAppTool(env, who, JOBS_MCP_URL, "claim_next_application", { status: "apply_requested", agent_label: TAILOR_AGENT_LABEL, lease_seconds: LEASE_SECONDS });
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
		const parsed = leadFor(app, now);
		if ("error" in parsed) {
			// A posting that cannot be tailored is the owner's to fix in Jobs: blocked with the reason, never guessed around.
			const blocked = await callAppTool(env, who, JOBS_MCP_URL, "upsert_application", { application_id: applicationId, status: "blocked", block_reason: "malformed_lead", questions: JSON.stringify([`The posting could not be read: ${parsed.error}.`]), agent_label: TAILOR_AGENT_LABEL, lease_id: leaseId });
			// A write Jobs never took (an outage) must not leave the lease held: the application goes back to the queue.
			if (!blocked.ok) await releaseApp(env, who, applicationId, leaseId, "requeue", `The posting could not be read: ${parsed.error}.`);
			held = null;
			return { outcome: "refused", detail: parsed.error };
		}
		let sources: Awaited<ReturnType<typeof materializeCvTailorSources>>;
		try { sources = await materializeCvTailorSources(env, who, parsed.lead, now); }
		catch (err) {
			const released = await releaseApp(env, who, applicationId, leaseId, "requeue", "The CV app's career book or playbook was unavailable.");
			const cause = err instanceof Error ? err.message : String(err);
			return { outcome: "paused", ...(await setProblem(env, who, { problem: "cv_unavailable", detail: released.ok ? cause : `${cause} The lease could not be returned (jobs: ${released.detail})` }, now)) };
		}
		const s = settings.settings;
		const runId = crypto.randomUUID();
		const prov = cvProvenance(sources);
		await env.DB.prepare("INSERT INTO jobs_tailor_runs (id, instance_id, user_id, jobs_application_id, lease_id, status, max_minutes, provenance, lease_renewed_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6, ?7, ?8, ?8, ?8)")
			.bind(runId, who.instanceId, who.userId, applicationId, leaseId, s.maxMinutes, prov ? JSON.stringify({ book_revision: prov.bookRevision, playbook_kind: prov.playbookKind, region: prov.region }) : null, now).run();
		held = null; // the run row owns the lease: the sweep renews it and releases it on every exit
		const instancePreferences = await instancePreferencesFor(env, who.instanceId, who.userId, runtime.runner_version, now);
		const ownerAnswers = await ownerAnswersFor(env, who.userId);
		const envelope: LocalArtifactTaskEnvelope = {
			type: LOCAL_ARTIFACT_TASK_TYPE,
			runId,
			requestId: `jobs:${applicationId}:${leaseId}`,
			instanceId: who.instanceId,
			engine: s.engine,
			authMode: s.authMode,
			workspace: s.workspace,
			sources: sourcesOf(s),
			uploadedSources: sources,
			...(ownerAnswers.length ? { ownerAnswers } : {}),
			...(instancePreferences ? { instancePreferences } : {}),
			lead: parsed.lead,
			policy: { retainDays: s.retainDays, maxMinutes: s.maxMinutes, maxConcurrent: 1 },
		};
		const end = async (status: "failed" | "released", error: string, outcome: "requeue" | "failed") => {
			await env.DB.prepare("UPDATE jobs_tailor_runs SET status = ?2, error = ?3, ended_at = ?4, updated_at = ?4 WHERE id = ?1").bind(runId, status, clipMarked(error, 500, { within: true }), now).run();
			await releaseApp(env, who, applicationId, leaseId, outcome, error);
		};
		let res: Response;
		try { res = await callRuntime(env, runtime, LOCAL_ARTIFACT_RUN_PATH, { method: "POST", body: JSON.stringify(envelope) }); }
		catch (err) {
			await end("released", `The runner did not answer: ${err instanceof Error ? err.message : "unknown error"}`, "requeue");
			return { outcome: "refused", detail: "The runner did not answer; the application is back in the queue." };
		}
		if (!res.ok) {
			const payload = rec(await runtimeJson(res));
			const verdict = refusalVerdict({ status: res.status, error: text(payload.error) || undefined, code: text(payload.code) || undefined });
			const why = `The runner refused the run: ${text(payload.error) || `HTTP ${res.status}`}`;
			// Busy or too old to run this is the machine's state, not the application's: it goes back in the queue.
			const transient = verdict.defer || res.status === 404 || res.status === 503;
			await end(transient ? "released" : "failed", why, transient ? "requeue" : "failed");
			return { outcome: "refused", detail: why };
		}
		await clearProblem(env, who);
		return { outcome: "started", applicationId, runId, link };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		if (held) await releaseApp(env, who, held.applicationId, held.leaseId, "requeue", `The Tailor stopped before starting: ${detail}`);
		return { outcome: "paused", ...(await setProblem(env, who, { problem: "jobs_unavailable", detail }, now)) };
	}
}

interface RunRow { id: string; instance_id: string; user_id: string; jobs_application_id: string; lease_id: string; max_minutes: number; provenance: string | null; runner_seq: number; last_synced_at: number | null; lease_renewed_at: number; created_at: number }

const finish = (env: Env, run: RunRow, status: "completed" | "blocked" | "failed" | "released", error: string | null, now: number) =>
	env.DB.prepare("UPDATE jobs_tailor_runs SET status = ?2, error = ?3, ended_at = ?4, updated_at = ?4 WHERE id = ?1 AND status = 'running'").bind(run.id, status, error ? clipMarked(error, 500, { within: true }) : null, now).run();

const decodeText = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

/** Has Jobs already recorded this run's outcome (a crash between its write and ours)? */
async function alreadyReady(env: Env, who: Who, run: RunRow, resumeSha: string): Promise<boolean> {
	const got = await callAppTool(env, who, JOBS_MCP_URL, "get_my_application", { application_id: run.jobs_application_id });
	const row = callRows(got)[0];
	return !!row && text(row.status) === "materials_ready" && text(row.resume_sha256) === resumeSha;
}

/** The run's documents: the exact bytes the runner prepared, checked against the hashes it reported. In memory only. */
async function exportedDocuments(env: Env, runtime: NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>, run: RunRow, result: LocalArtifactResultEnvelope) {
	const response = await callRuntime(env, runtime, LOCAL_ARTIFACT_DOCUMENTS_PATH, { method: "POST", body: JSON.stringify({ runId: run.id }) });
	if (!response.ok) throw response.status >= 400 && response.status < 500 ? new InvalidCloudDocuments("The runner cannot export the exact prepared documents. Tailoring must run again.") : new Error("The runner's prepared documents are not available yet.");
	const body = rec(await runtimeJson(response));
	if (body.runId !== run.id) throw new InvalidCloudDocuments("Prepared documents belong to another run.");
	const docs = await validatedDocuments(body.documents);
	for (const a of result.artifacts) {
		const d = docs.find((x) => x.role === a.kind);
		if (!d || d.sha256 !== a.sha256 || d.bytes !== a.bytes) throw new InvalidCloudDocuments("Prepared documents do not match the hashes the run reported.");
	}
	return docs;
}

/** The run ended with a result: write the documents to CV, then the outcome to Jobs. True once the run is settled. */
async function settle(env: Env, run: RunRow, rawResult: unknown, now: number): Promise<boolean> {
	const who: Who = { userId: run.user_id, instanceId: run.instance_id };
	const id = run.jobs_application_id;
	const checked = parseLocalArtifactResult(rawResult);
	if ("error" in checked || checked.result.runId !== run.id) {
		const why = "error" in checked ? `The runner sent a result PAGS cannot accept: ${checked.error}` : "The runner's result names another run.";
		await releaseApp(env, who, id, run.lease_id, "failed", why);
		await finish(env, run, "failed", why, now);
		return true;
	}
	const r = checked.result;
	if (r.outcome === "failed") {
		const why = r.engineAuth === "missing_login" ? "The engine on the runner is not signed in." : (r.error ?? "The tailoring engine failed.");
		await releaseApp(env, who, id, run.lease_id, "failed", why);
		await finish(env, run, "failed", why, now);
		return true;
	}
	if (r.outcome === "needs_human") {
		const out = await callAppTool(env, who, JOBS_MCP_URL, "upsert_application", { application_id: id, status: "blocked", block_reason: r.blockReason ?? "missing_information", questions: JSON.stringify(r.questions ?? []), agent_label: TAILOR_AGENT_LABEL, lease_id: run.lease_id });
		if (!out.ok) return false;
		await finish(env, run, "blocked", r.blockReason ?? "missing_information", now);
		return true;
	}
	const resumeFile = r.artifacts.find((a) => a.kind === "resume");
	const coverFile = r.artifacts.find((a) => a.kind === "cover_letter");
	if (!resumeFile || !coverFile) {
		const why = "The run completed without both a resume and a cover letter.";
		await releaseApp(env, who, id, run.lease_id, "failed", why);
		await finish(env, run, "failed", why, now);
		return true;
	}
	if (await alreadyReady(env, who, run, resumeFile.sha256)) {
		await finish(env, run, "completed", null, now);
		return true;
	}
	const runtime = await getLiveRuntime(env, run.instance_id, run.user_id).catch(() => null);
	if (!runtime) return false; // the machine is offline: retried by the next sweep, bounded by the run's time limit
	let docs: Awaited<ReturnType<typeof exportedDocuments>>;
	try { docs = await exportedDocuments(env, runtime, run, r); }
	catch (err) {
		if (!(err instanceof InvalidCloudDocuments)) return false;
		await releaseApp(env, who, id, run.lease_id, "failed", err.message);
		await finish(env, run, "failed", err.message, now);
		return true;
	}
	const app = callRows(await callAppTool(env, who, JOBS_MCP_URL, "get_my_application", { application_id: id }))[0] ?? {};
	if (!text(app.company_name) || !text(app.title)) return false; // CV names a document by its posting: retried when Jobs answers
	const prov = rec(run.provenance ? JSON.parse(run.provenance) : null);
	const common = {
		external_id: id,
		company: text(app.company_name),
		position: text(app.title),
		...(/^https?:\/\//.test(text(app.original_url) || text(app.source_url)) ? { job_url: text(app.original_url) || text(app.source_url) } : {}),
		generated_by: TAILOR_AGENT_LABEL,
		...(typeof prov.book_revision === "number" ? { book_revision: prov.book_revision } : {}),
		...(text(prov.playbook_kind) ? { playbook_kind: text(prov.playbook_kind) } : {}),
		...(text(prov.region) ? { region: text(prov.region) } : {}),
	};
	for (const kind of ["resume", "cover_letter"] as const) {
		const doc = docs.find((d) => d.role === kind);
		if (!doc) return false;
		const saved = await callAppTool(env, who, CV_MCP_URL, "save_document", { ...common, kind, content_md: decodeText(doc.contentBase64), file_name: doc.name });
		if (!saved.ok) {
			if (saved.reason === "failed") await setProblem(env, who, { problem: "cv_unavailable", detail: saved.detail }, now);
			return false;
		}
	}
	const ready = await callAppTool(env, who, JOBS_MCP_URL, "upsert_application", { application_id: id, status: "materials_ready", resume_sha256: resumeFile.sha256, cover_letter_sha256: coverFile.sha256, block_reason: "", agent_label: TAILOR_AGENT_LABEL, lease_id: run.lease_id });
	if (!ready.ok) return false;
	if (!rowsOf(ready.data).some((x) => text(x.id) === id)) {
		// Refused: the lease is no longer ours (the platform returned it to the queue, or another worker holds it).
		await finish(env, run, "failed", "Jobs refused the result: this run no longer holds the application's lease.", now);
		return true;
	}
	await callAppTool(env, who, JOBS_MCP_URL, "record_application_event", { application_id: id, kind: "document", summary: "Tailored resume and cover letter saved to CV", detail: JSON.stringify({ resume_sha256: resumeFile.sha256, cover_letter_sha256: coverFile.sha256, book_revision: prov.book_revision ?? null }), agent_label: TAILOR_AGENT_LABEL });
	await finish(env, run, "completed", null, now);
	return true;
}

/** End a run whose runner is gone: the application goes back to the queue for the next tick. */
async function endLost(env: Env, run: RunRow, why: string, now: number): Promise<void> {
	await releaseApp(env, { userId: run.user_id, instanceId: run.instance_id }, run.jobs_application_id, run.lease_id, "requeue", why);
	await finish(env, run, "released", why, now);
}

/** Bring one running run up to date: keep its lease, pull the runner's status, settle a result. */
async function syncRun(env: Env, run: RunRow, now: number): Promise<void> {
	const who: Who = { userId: run.user_id, instanceId: run.instance_id };
	const runtime = await getLiveRuntime(env, run.instance_id, run.user_id).catch(() => null);
	if (now - run.lease_renewed_at >= RENEW_EVERY_MS) {
		const renewed = await callAppTool(env, who, JOBS_MCP_URL, "renew_lease", { application_id: run.jobs_application_id, lease_id: run.lease_id, lease_seconds: LEASE_SECONDS });
		if (renewed.ok && !rowsOf(renewed.data).some((x) => text(x.id) === run.jobs_application_id)) {
			// The lease is not ours any more: stop, so a stale worker never writes over the next one.
			if (runtime) await callRuntime(env, runtime, LOCAL_ARTIFACT_CANCEL_PATH, { method: "POST", body: JSON.stringify({ runId: run.id }) }).catch(() => null);
			return void (await finish(env, run, "failed", "The Jobs lease was lost; the run was stopped.", now));
		}
		if (renewed.ok) await env.DB.prepare("UPDATE jobs_tailor_runs SET lease_renewed_at = ?2 WHERE id = ?1").bind(run.id, now).run();
		else if (renewed.reason !== "failed") await setProblem(env, who, failedWith(renewed, "jobs"), now);
	}
	const lostByTime = now - (run.last_synced_at ?? run.created_at) > run.max_minutes * 60_000 + LOST_RUNNER_GRACE_MS;
	if (!runtime) return lostByTime ? endLost(env, run, "The runner went offline during tailoring and did not come back within its time limit.", now) : undefined;
	let res: Response;
	try { res = await callRuntime(env, runtime, LOCAL_ARTIFACT_STATUS_PATH, { method: "POST", body: JSON.stringify({ runId: run.id, afterSeq: run.runner_seq }) }); }
	catch { return; }
	if (res.status === 404) return endLost(env, run, "The runner no longer holds this run (it was restarted or updated).", now);
	if (!res.ok) return lostByTime ? endLost(env, run, "The runner stopped answering for this run.", now) : undefined;
	const body = rec(await runtimeJson(res));
	const lastSeq = typeof body.lastSeq === "number" && body.lastSeq >= run.runner_seq ? body.lastSeq : run.runner_seq;
	await env.DB.prepare("UPDATE jobs_tailor_runs SET runner_seq = ?2, last_synced_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'running'").bind(run.id, lastSeq, now).run();
	if (body.state === "ended" && body.result !== undefined) {
		const settled = await settle(env, { ...run, runner_seq: lastSeq }, body.result, now);
		if (!settled && lostByTime) await endLost(env, run, "The result could not be delivered to Jobs and CV within the run's time limit.", now);
	} else if (lostByTime) await endLost(env, run, "The run did not finish within its time limit.", now);
}

/** Per-minute sweep over the running Jobs-queue runs. Never throws. */
export async function syncJobsTailorRuns(env: Env, limit = 25, now = Date.now()): Promise<number> {
	const { results } = await env.DB.prepare("SELECT id, instance_id, user_id, jobs_application_id, lease_id, max_minutes, provenance, runner_seq, last_synced_at, lease_renewed_at, created_at FROM jobs_tailor_runs WHERE status = 'running' ORDER BY created_at LIMIT ?1")
		.bind(limit).all<RunRow>().catch(() => ({ results: [] as RunRow[] }));
	for (const run of results ?? []) await syncRun(env, run, now).catch(() => undefined);
	return results?.length ?? 0;
}
