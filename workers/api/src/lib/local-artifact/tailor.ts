
import { instancePreferenceReceipt, instancePreferencesFor } from "../instance-preferences.js";
import { cloudDocumentsRunnerProblem, InvalidCloudDocuments, persistCloudDocuments } from "./cloud-documents.js";
/**
 * The Application Tailor (#956): approved lead → tailored résumé + cover letter on the owner's
 * machine → `job.application.materials_ready`, exactly once.
 *
 *   job.lead.apply_requested (#955, via the connection outbox)
 *     → startTailoring: claim the application on the event id (replay = the same record),
 *       dispatch `local_artifact.generate` to the owner's runner
 *     → syncTailorRun (on read + per-minute cron): pull the runner's events and result
 *     → settleApplication (compare-and-set out of `tailoring`, ready event written WITH it)
 *     → emitReady: the ready event into the outbox, keyed on its own id, so a repeat collapses.
 *
 * The API owns state; the runner holds nothing but the task. Not `JOB_APPLY` (a PAGS-brain
 * workflow), not `runtime: coding`: its own runtime, `local_artifact`, its own task and tables.
 */
import { HttpError } from "../auth.js";
import { tailorRunSignals } from "../applications/run-signals.js";
import { claimQueuedDispatch, instancesWithQueuedRuns, nextDueQueuedRun, noteQueued } from "../applications/work-queue-store.js";
import { QUEUE_MAX_ATTEMPTS, refusalVerdict } from "../applications/work-queue.js";
import { deliverEvent } from "../connections.js";
import { readInstanceConfigPair } from "../instance-config.js";
import { cliAtLeast } from "../runner-upgrade.js";
import type { Env } from "../../types.js";
import { callRuntime, getLiveRuntime, runtimeJson } from "../../routes/instances-runtime.js";
import {
	LOCAL_ARTIFACT_RUN_PATH,
	LOCAL_ARTIFACT_STATUS_PATH,
	LOCAL_ARTIFACT_TASK_TYPE,
	LOCAL_ARTIFACT_UPLOADED_SOURCES_MIN_CLI,
	MATERIALS_READY_EVENT,
	type LocalArtifactLead,
	type LocalArtifactTaskEnvelope,
	parseLocalArtifactEvent,
	parseLocalArtifactLead,
	parseLocalArtifactResult,
} from "./contract.js";
import {
	type ApplicationTailorSettings,
	TAILOR_SETTINGS_KEY,
	type TailorRun,
	type TraceEvent,
	activeTailorRuns,
	effectiveTailorSettings,
	getApplication,
	getTailorRun,
	isTerminalRun,
	markReadyEmitted,
	settleApplication,
	unemittedReadyApplications,
	updateTailorRun,
} from "./store.js";
import { resolveTailorSources } from "./cv-sources.js";
import { LOCAL_ARTIFACT_CAPS, type LocalArtifactOwnerAnswer, type LocalArtifactUploadedSource } from "./contract.js";
import { getProfile, profileCustomAnswers, } from "../profile.js";
import { clipMarked } from "../clip-marked.js";

/** How long past its own time limit a run may go unheard from before PAGS stops waiting. */
export const LOST_RUNNER_GRACE_MS = 10 * 60_000;

export function notTailorMessage(runtime: string | null | undefined): string {
	return `This agent is not an Application Tailor (its capabilities.runtime is ${runtime ? `"${runtime}"` : "null"}). The creator declares capabilities.runtime "local_artifact" to enable it.`;
}

/**
 * Uploaded sources carry the exact extracted text in the task envelope. Older runners ignore
 * that unknown field and read their local masters, so they must never receive such a task.
 * This deliberately does not gate the unchanged local-source contract.
 */
export function uploadedSourcesRunnerProblem(runnerVersion: string | null | undefined, node: string | null | undefined): string | null {
	if (cliAtLeast(runnerVersion, LOCAL_ARTIFACT_UPLOADED_SOURCES_MIN_CLI)) return null;
	const version = runnerVersion?.trim() || "an unreported version";
	return `The runner on ${node || "that machine"} is CLI ${version}, which cannot consume the selected uploaded résumé/profile safely (needs ${LOCAL_ARTIFACT_UPLOADED_SOURCES_MIN_CLI} or newer). No local source was used. Update that runner, restart pags up, and retry.`;
}

/** The `job.application.materials_ready` envelope — handles and hashes, never content. */
export interface MaterialsReadyEvent {
	eventType: typeof MATERIALS_READY_EVENT;
	eventId: string;
	applicationId: string;
	tailorInstanceId: string;
	sourceInstanceId: string;
	leadId: string;
	leadUrl: string;
	lifecycleVersion: number;
	leadEventId: string;
	tailoringRunId: string;
	profileVersion: string | null;
	generatedAt: string;
	artifacts: { resume: unknown; coverLetter: unknown };
	lead: LocalArtifactLead["lead"];
}

const iso = (now: number) => new Date(now).toISOString();
const str = (v: unknown) => (typeof v === "string" ? v : "");

type LiveRuntime = NonNullable<Awaited<ReturnType<typeof getLiveRuntime>>>;

/** End a run's application when its result arrives — exactly once, by compare-and-set. */
async function settleFromResult(env: Env, uid: string, run: TailorRun, rawResult: unknown, now: number, runtime: LiveRuntime): Promise<TailorRun> {
	const checked = parseLocalArtifactResult(rawResult);
	const app = await getApplication(env, run.instanceId, uid, run.applicationId);
	if ("error" in checked || checked.result.runId !== run.id) {
		const error = "error" in checked ? `The runner sent a result PAGS cannot accept: ${checked.error}` : "The runner's result names another run.";
		const failed = await updateTailorRun(env, run, { to: "failed", errorCode: "runner_result_invalid", error }, now);
		if (failed && app) await settleApplication(env, run.instanceId, uid, app.id, run.id, { to: "failed", blockReason: "runner_result_invalid", blockQuestions: [error] }, now);
		return failed ?? run;
	}
	const r = checked.result;
	// #1469: durable, metadata-only completion evidence BEFORE the Files step, not after it. A
	// producing runner that restarts right after persistCloudDocuments finishes (Files written,
	// receipts in `application_documents`) but before this function reaches its own
	// `updateTailorRun` below leaves the run `running` forever with its result known nowhere — the
	// next sync's `/local-artifact/status` 404s (the restarted runner no longer holds the run) and
	// used to declare it lost outright, despite the documents already being safely stored. Writing
	// `result` here, unconditionally and first, means the run row itself is that evidence: a later
	// 404 can re-enter this exact function from `run.result` and finish settling without needing
	// the runner's now-gone in-memory state at all.
	run = (await updateTailorRun(env, run, { result: r }, now)) ?? run;
	if (r.outcome === "completed" && run.policy.cloudDocuments) {
		try { await persistCloudDocuments(env, runtime, uid, run, r, now); }
		catch (error) {
			if (error instanceof InvalidCloudDocuments || now - (run.startedAt ?? run.createdAt) > run.policy.maxMinutes * 60_000 + LOST_RUNNER_GRACE_MS) {
				const message = "The exact prepared documents could not be stored in PAGS. Re-run tailoring; no application fill has started.";
				const failed = await updateTailorRun(env, run, { to: "failed", errorCode: "cloud_documents_unavailable", error: message }, now);
				if (failed && app) await settleApplication(env, run.instanceId, uid, app.id, run.id, { to: "blocked", blockReason: "cloud_documents_unavailable", blockQuestions: [message] }, now);
				return failed ?? run;
			}
			// Keep the run nonterminal so the next poll can finish durable storage safely.
			return (await updateTailorRun(env, run, { errorCode: "cloud_documents_pending", error: "Prepared documents are waiting for verified PAGS storage. No application fill has started." }, now)) ?? run;
		}
	}
	const to = r.outcome;
	const moved = await updateTailorRun(
		env,
		run,
		{ to, result: r, engineAuth: r.engineAuth, ...(to === "failed" ? { errorCode: "engine_failed", error: r.error ?? null } : {}), events: [{ type: "run.ended", at: iso(now), detail: { status: to, engineAuth: r.engineAuth, count: r.artifacts.length } }] },
		now,
	);
	if (!moved || !app) return moved ?? run;
	if (to === "completed") {
		const resume = r.artifacts.find((a) => a.kind === "resume");
		const coverLetter = r.artifacts.find((a) => a.kind === "cover_letter");
		const lead = app.lead as LocalArtifactLead;
		const generatedAt = r.generatedAt ?? iso(now);
		const readyEvent: MaterialsReadyEvent = {
			eventType: MATERIALS_READY_EVENT,
			eventId: `${run.instanceId}:${app.leadId}:${app.lifecycleVersion}:materials${run.policy.cloudDocuments ? `:${run.id}` : ""}`,
			applicationId: app.id,
			tailorInstanceId: run.instanceId,
			sourceInstanceId: app.sourceInstanceId,
			leadId: app.leadId,
			leadUrl: lead.leadUrl,
			lifecycleVersion: app.lifecycleVersion,
			leadEventId: app.idempotencyKey,
			tailoringRunId: run.id,
			profileVersion: r.profileVersion,
			generatedAt,
			artifacts: { resume, coverLetter },
			lead: lead.lead,
		};
		const settled = await settleApplication(
			env,
			run.instanceId,
			uid,
			app.id,
			run.id,
			{ to: "materials_ready", resumeArtifact: resume, coverLetterArtifact: coverLetter, profileVersion: r.profileVersion, generatedAt, readyEvent: readyEvent as unknown as Record<string, unknown> },
			now,
		);
		if (settled) await emitReady(env, run.instanceId, uid, app.id);
	} else {
		await settleApplication(
			env,
			run.instanceId,
			uid,
			app.id,
			run.id,
			to === "needs_human"
				? { to: "blocked", blockReason: r.blockReason ?? "missing_information", blockQuestions: r.questions ?? [] }
				: { to: "failed", blockReason: r.engineAuth === "missing_login" ? "engine_not_signed_in" : "engine_failed", blockQuestions: r.error ? [r.error] : [] },
			now,
		);
	}
	return moved;
}

/**
 * Put a ready application's event into the connection outbox. Safe to call any number of times:
 * the event and its trace id are stable, so the outbox's idempotency key collapses a repeat.
 */
export async function emitReady(env: Env, instanceId: string, uid: string, applicationId: string): Promise<void> {
	const app = await getApplication(env, instanceId, uid, applicationId);
	if (app?.status !== "materials_ready" || !app.readyEvent || app.readyEmittedAt) return;
	await deliverEvent(env, instanceId, uid, MATERIALS_READY_EVENT, [app.readyEvent], { traceId: str(app.readyEvent.eventId) });
	await markReadyEmitted(env, app.id, Date.now());
}

async function endLost(env: Env, uid: string, run: TailorRun, error: string, now: number): Promise<TailorRun> {
	const failed = await updateTailorRun(env, run, { to: "failed", errorCode: "runner_lost", error, events: [{ type: "run.ended", at: iso(now), detail: { status: "failed", reason: "runner_lost" } }] }, now);
	if (failed) await settleApplication(env, run.instanceId, uid, run.applicationId, run.id, { to: "blocked", blockReason: "runner_lost", blockQuestions: [error] }, now);
	return failed ?? run;
}

/** Bring one run up to date from its runner, then tell the owner what changed (#1107). */
export async function syncTailorRun(env: Env, uid: string, run: TailorRun, now = Date.now()): Promise<TailorRun> {
	const synced = await syncTailorRunFromRunner(env, uid, run, now);
	await tailorRunSignals(env, uid, synced, now).catch(() => undefined);
	return synced;
}

/** Bring one run up to date from its runner. A runner that no longer holds it ends it, never "running" forever. */
async function syncTailorRunFromRunner(env: Env, uid: string, run: TailorRun, now: number): Promise<TailorRun> {
	if (run.status !== "running") return run;
	const silentSince = run.lastSyncedAt ?? run.startedAt ?? run.createdAt;
	const lostByTime = now - silentSince > run.policy.maxMinutes * 60_000 + LOST_RUNNER_GRACE_MS;
	const runtime = await getLiveRuntime(env, run.instanceId, uid).catch(() => null);
	if (!runtime) return lostByTime ? endLost(env, uid, run, "The runner went offline during tailoring and did not come back within its time limit.", now) : run;
	let res: Response;
	try {
		res = await callRuntime(env, runtime, LOCAL_ARTIFACT_STATUS_PATH, { method: "POST", body: JSON.stringify({ runId: run.id, afterSeq: run.runnerSeq }) });
	} catch {
		return run;
	}
	if (res.status === 404) {
		// #1469: the runner saying it no longer holds this run proves nothing about whether its
		// result already arrived and was durably persisted (see the comment in settleFromResult) —
		// only that THIS incarnation of the runner can't be asked again. Finish from that durable
		// record instead of declaring the run lost. Whatever settleFromResult decides — settled
		// complete, refused closed on a confirmed documents mismatch, or left pending to retry
		// within its own time budget — is strictly better evidence than a runner-silence guess, so
		// it is returned as-is rather than overridden by endLost.
		if (run.result !== null && run.result !== undefined) {
			const recovered = await settleFromResult(env, uid, run, run.result, now, runtime).catch(() => null);
			if (recovered) {
				return recovered;
			}
		}
		return endLost(env, uid, run, "The runner no longer holds this run — it was restarted or updated. Retry tailoring.", now);
	}
	if (!res.ok) return lostByTime ? endLost(env, uid, run, "The runner stopped answering for this run.", now) : run;
	const body = (await runtimeJson(res)) as { state?: unknown; events?: unknown; lastSeq?: unknown; result?: unknown };
	// Keep the runner's sequence identity: the store drops an event at or below its own cursor, so
	// an overlapping poll cannot append it twice (#1525).
	const events = (Array.isArray(body.events) ? body.events : []).flatMap((raw): TraceEvent[] => {
		const parsed = parseLocalArtifactEvent(raw);
		const seq = (raw as { seq?: unknown } | null)?.seq;
		return parsed ? [typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? { ...parsed, seq } : parsed] : [];
	});
	const lastSeq = typeof body.lastSeq === "number" && body.lastSeq >= run.runnerSeq ? body.lastSeq : run.runnerSeq;
	let current = (await updateTailorRun(env, run, { events, runnerSeq: lastSeq }, now)) ?? (await getTailorRun(env, run.instanceId, uid, run.id)) ?? run;
	if (body.state === "ended" && body.result !== undefined && !isTerminalRun(current.status)) current = await settleFromResult(env, uid, current, body.result, now, runtime);
	return current;
}

/** The cron tick: pull active runs, then put any ready event still missing from the outbox into it. */
/**
 * The task the runner is sent. One builder for the first dispatch and for a re-dispatch out of the
 * queue (#974), for the reason the Runner's has one: two constructions would be two answers to what
 * this run was asked to do.
 */
export function tailorTaskEnvelope(run: TailorRun, lead: LocalArtifactTaskEnvelope["lead"], s: ApplicationTailorSettings, uploadedSources?: LocalArtifactUploadedSource[], ownerAnswers: readonly LocalArtifactOwnerAnswer[] = []): LocalArtifactTaskEnvelope {
	return {
		type: LOCAL_ARTIFACT_TASK_TYPE,
		runId: run.id,
		requestId: run.requestId,
		instanceId: run.instanceId,
		engine: s.engine,
		authMode: s.authMode,
		workspace: s.workspace,
		sources: run.policy.sources,
		...(uploadedSources ? { uploadedSources } : {}),
		...(ownerAnswers.length ? { ownerAnswers: [...ownerAnswers] } : {}),
		lead,
		policy: { retainDays: s.retainDays, maxMinutes: s.maxMinutes, maxConcurrent: 1 },
	};
}

/**
 * The owner's reusable saved answers, for every Tailor run (#1066): the Profile's custom answers as
 * {@link profileCustomAnswers} already filters them (no job-specific questions, no essays), minus the
 * app's own camelCase settings that share the custom JSON (voice keywords and the like) — saved
 * answers are snake_case keys. Bounded to the contract's caps. Best-effort: a profile that cannot be
 * read gives no answers, never a failed run.
 */
export async function ownerAnswersFor(env: Env, uid: string): Promise<LocalArtifactOwnerAnswer[]> {
	const profile = await getProfile(env, uid).catch(() => null);
	if (!profile) return [];
	const raw = Object.fromEntries(Object.entries(profile).filter(([k]) => /^[a-z0-9_]+$/.test(k)));
	return Object.entries(profileCustomAnswers(raw))
		.filter(([q, a]) => q.length <= LOCAL_ARTIFACT_CAPS.questionChars && a.trim().length <= LOCAL_ARTIFACT_CAPS.ownerAnswerChars)
		.slice(0, LOCAL_ARTIFACT_CAPS.ownerAnswers)
		.map(([question, answer]) => ({ question, answer: answer.trim() }));
}

/** Validate answers an owner gives with `retry_tailoring` (#1066). Refuses rather than trims. */
export function parseTailorAnswers(raw: unknown): Array<{ question: string; answer: string }> {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new HttpError(400, "answers must be a list of {question, answer}.");
	if (raw.length > LOCAL_ARTIFACT_CAPS.questions) throw new HttpError(400, `At most ${LOCAL_ARTIFACT_CAPS.questions} answers.`);
	const out: Array<{ question: string; answer: string }> = [];
	for (const item of raw) {
		const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
		const question = typeof r.question === "string" ? r.question.trim() : "";
		const answer = typeof r.answer === "string" ? r.answer.trim() : "";
		if (!question || question.length > LOCAL_ARTIFACT_CAPS.questionChars) throw new HttpError(400, `Each answer needs its question (1-${LOCAL_ARTIFACT_CAPS.questionChars} characters).`);
		if (!answer) continue; // an empty answer is "skip this one", as in the console
		if (answer.length > LOCAL_ARTIFACT_CAPS.ownerAnswerChars) throw new HttpError(400, `An answer may be at most ${LOCAL_ARTIFACT_CAPS.ownerAnswerChars} characters — "${clipMarked(question, 60, { within: true })}" is ${answer.length}.`);
		out.push({ question, answer });
	}
	return out;
}

/**
 * Dispatch this Tailor's next queued run when its one tailoring slot is free (#974) — the
 * counterpart of `dispatchNextQueuedFill`, with the same claim-before-asking rule and the same
 * bounded wait.
 */
export async function dispatchNextQueuedTailoring(env: Env, instanceId: string, uid: string, now = Date.now()): Promise<"dispatched" | "queued" | "idle" | "exhausted"> {
	const next = await nextDueQueuedRun(env, "local_artifact_runs", instanceId, uid, now);
	if (!next) return "idle";
	let run = await getTailorRun(env, instanceId, uid, next.id);
	const app = await getApplication(env, instanceId, uid, next.applicationId);
	if (!run || !app) return "idle";
	if (next.attempts >= QUEUE_MAX_ATTEMPTS) {
		await updateTailorRun(env, run, { to: "failed", errorCode: "runner_busy", error: `The machine never freed up for this application after ${next.attempts} attempts.`, events: [{ type: "run.ended", at: iso(now), detail: { status: "failed", reason: "runner_busy" } }] }, now);
		await settleApplication(env, instanceId, uid, next.applicationId, run.id, { to: "blocked", blockReason: "runner_busy", blockQuestions: ["Your machine stayed busy. Retry this application when a run has finished."] }, now);
		return "exhausted";
	}
	const parsed = parseLocalArtifactLead(app.lead);
	if ("error" in parsed) return "queued";
	if (!(await claimQueuedDispatch(env, "local_artifact_runs", next, now))) return "queued";
	const runtime = await getLiveRuntime(env, instanceId, uid).catch(() => null);
	if (!runtime) {
		await noteQueued(env, "local_artifact_runs", run.id, "No runner is connected — run `pags up` on the machine that holds your job materials.", now);
		return "queued";
	}
	const pair = await readInstanceConfigPair(env, instanceId, uid);
	const settings = effectiveTailorSettings((pair?.config as Record<string, unknown> | undefined)?.[TAILOR_SETTINGS_KEY]);
	if ("error" in settings) return "queued";
	if (run.policy.cloudDocuments) {
		const problem = cloudDocumentsRunnerProblem(runtime.runner_version, runtime.runner_node);
		if (problem) { await noteQueued(env, "local_artifact_runs", run.id, problem, now); return "queued"; }
	}
	let uploadedSources: LocalArtifactUploadedSource[] | undefined;
	if (run.policy.uploadedSources?.length) {
		const incompatibility = uploadedSourcesRunnerProblem(runtime.runner_version, runtime.runner_node);
		if (incompatibility) {
			await updateTailorRun(env, run, { to: "failed", errorCode: "runner_unsupported", error: incompatibility, events: [{ type: "run.ended", at: iso(now), detail: { status: "failed", reason: "runner_unsupported" } }] }, now);
			await settleApplication(env, instanceId, uid, next.applicationId, run.id, { to: "blocked", blockReason: "runner_unsupported", blockQuestions: [incompatibility] }, now);
			return "exhausted";
		}
		try { uploadedSources = await resolveTailorSources(env, { userId: uid, instanceId }, parsed.lead, run.policy.uploadedSources, now); }
		catch (err) {
			const error = `Uploaded sources are no longer ready: ${err instanceof Error ? err.message : "unknown error"}`;
			await updateTailorRun(env, run, { to: "failed", errorCode: "uploaded_source_stale", error, events: [{ type: "run.ended", at: iso(now), detail: { status: "failed", reason: "uploaded_source_stale" } }] }, now);
			await settleApplication(env, instanceId, uid, next.applicationId, run.id, { to: "blocked", blockReason: "uploaded_source_stale", blockQuestions: [error] }, now);
			return "exhausted";
		}
	}
	let instancePreferences: Awaited<ReturnType<typeof instancePreferencesFor>>;
	try { instancePreferences = await instancePreferencesFor(env, instanceId, uid, runtime.runner_version, now); }
	catch (error) { await noteQueued(env, "local_artifact_runs", run.id, error instanceof HttpError ? error.message : "Candidate preference memory could not be read; no work was dispatched.", now); return "queued"; }
	if (instancePreferences) {
		const recorded = await updateTailorRun(env, run, { events: [{ type: "source.read", at: iso(now), detail: instancePreferenceReceipt(instancePreferences) }] }, now);
		if (!recorded) return "queued";
		run = recorded;
	}
	let res: Response | null = null;
	try {
		res = await callRuntime(env, runtime, LOCAL_ARTIFACT_RUN_PATH, { method: "POST", body: JSON.stringify({ ...tailorTaskEnvelope(run, parsed.lead, settings.settings, uploadedSources, await ownerAnswersFor(env, uid)), ...(instancePreferences ? { instancePreferences } : {}) }) });
	} catch {
		await noteQueued(env, "local_artifact_runs", run.id, "The runner did not answer; waiting to try again.", now);
		return "queued";
	}
	const payload = (await runtimeJson(res)) as Record<string, unknown>;
	if (res.ok) {
		await updateTailorRun(env, run, { to: "running", runnerNode: runtime.runner_node || null, events: [{ type: "runner.dispatched", at: iso(now), detail: { status: "running", from: "queue" } }] }, now);
		return "dispatched";
	}
	const refusal = refusalVerdict({ status: res.status, error: typeof payload.error === "string" ? payload.error : undefined, code: typeof payload.code === "string" ? payload.code : undefined });
	if (refusal.defer) {
		await noteQueued(env, "local_artifact_runs", run.id, refusal.message, now);
		return "queued";
	}
	await updateTailorRun(env, run, { to: "failed", errorCode: "runner_rejected", error: `The runner refused the run: ${typeof payload.error === "string" ? payload.error.slice(0, 500) : `HTTP ${res.status}`}`, events: [{ type: "run.ended", at: iso(now), detail: { status: "failed", reason: "runner_rejected" } }] }, now);
	await settleApplication(env, instanceId, uid, next.applicationId, run.id, { to: "blocked", blockReason: "runner_rejected", blockQuestions: [typeof payload.error === "string" ? payload.error.slice(0, 300) : `HTTP ${res.status}`] }, now);
	return "exhausted";
}

export async function syncActiveTailorRuns(env: Env, limit = 25): Promise<number> {
	const now = Date.now();
	let synced = 0;
	for (const r of await activeTailorRuns(env, limit)) {
		const run = await getTailorRun(env, r.instanceId, r.userId, r.id);
		if (!run) continue;
		await syncTailorRun(env, r.userId, run, now).catch(() => undefined);
		synced++;
	}
	for (const a of await unemittedReadyApplications(env, limit)) await emitReady(env, a.instanceId, a.userId, a.id).catch(() => undefined);
	// Move the line along (#974), after the pulls: a tailoring run that just finished frees the
	// machine in this tick, so the next approved lead starts immediately.
	for (const i of await instancesWithQueuedRuns(env, "local_artifact_runs", limit)) {
		await dispatchNextQueuedTailoring(env, i.instanceId, i.userId, now).catch(() => undefined);
	}
	return synced;
}
