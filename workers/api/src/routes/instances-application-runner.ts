/**
 * Application Runner (#957) — settings, and the fill runs it performs.
 *
 * A run normally starts from a connection: the Tailor's `job.application.materials_ready` (#956)
 * routed to this instance with the `start_application_fill` action. `POST …/application-runs` is
 * the same start path for an owner holding the event; replaying either returns the existing run.
 * Reading a run pulls it from the runner first (the runner cannot reach the API).
 *
 * Owner-scoped throughout. Responses carry classes, decisions and artifact handles — never a value
 * typed into a form.
 */
import { acknowledgeFullBrowserTools, TOOL_ACCESS_DISCLOSURE } from "../lib/local-apply/tool-access.js";
import { logEvent } from "../lib/events.js";
import { isMcpRequest } from "../lib/coding-api-policy.js";
import type { ApplicationHandoffResponse, ApplicationReconciliationHandoffResponse, ApplicationReconciliationResponse } from "../agent-types.js";
import type { Context, Hono } from "hono";
import { HttpError, requireUser } from "../lib/auth.js";
import { patchInstanceConfig, readInstanceConfigPair } from "../lib/instance-config.js";
import { cancelApplyRun, resumeApplyRun, startApplicationFill, syncApplyRun } from "../lib/local-apply/apply.js";
import { HANDOFF_TTL_MS, ensureFillHandoff, relayFillHandoff } from "../lib/local-apply/fill-handoff.js";
import { LOCAL_APPLY_RECONCILIATION_HANDOFF_PATH, LOCAL_APPLY_RECONCILIATION_HANDOFF_STATUS_PATH, LOCAL_APPLY_RECONCILIATION_HANDOFF_FRAME_PATH, LOCAL_APPLY_RECONCILIATION_HANDOFF_INPUT_PATH, LOCAL_APPLY_RECONCILIATION_HANDOFF_RESUME_PATH, LOCAL_APPLY_RECONCILIATION_HANDOFF_END_PATH, LOCAL_APPLY_RECONCILIATION_RUN_PATH, LOCAL_APPLY_RECONCILIATION_STATUS_PATH, type LocalApplyReconciliationEnvelope, type LocalApplyReconciliationStatus } from "../lib/local-apply/handoff-contract.js";
import { RUNNER_DEFAULTS, RUNNER_SETTINGS_KEY, acknowledgeAutoSubmit, effectiveRunnerSettings, mergeRunnerSettings } from "../lib/local-apply/policy.js";
import { applicationAudit, getApplyRun, getHandoffById, getLocalApplyHandoffForRun, markLocalApplyHandoff, listApplyRuns } from "../lib/local-apply/store.js";
import { createLocalApplyReconciliationHandoff, getLocalApplyReconciliation, getLocalApplyReconciliationHandoff, getLocalApplyReconciliationHandoffById, markLocalApplyReconciliationHandoff, proveNoSubmissionFromRunLog, recordLocalApplyReconciliationProof, requestLocalApplyReconciliation } from "../lib/local-apply/reconciliation-store.js";
import { SUPERVISOR_SCHEMA_VERSION, isSupervisorDirective, issueSupervisorDirective, listSupervisorCheckpoints } from "../lib/local-apply/supervision.js";
import { getOwnedApplication } from "../lib/local-artifact/store.js";
import { applicationHandoffLink, applicationReconciliationHandoffLink } from "../lib/console-links.js";
import type { Env } from "../types.js";
import { auxiliaryWebsiteAccess, auxiliaryRuntimeFailure } from "../lib/website-access-auxiliary.js";
import { clipMarked } from "../lib/clip-marked.js";
import { callRuntime, getLiveRuntime, requireOwnedInstance, runtimeJson } from "./instances-runtime.js";

type C = Context<{ Bindings: Env }>;

async function owned(c: C): Promise<{ uid: string; instanceId: string }> {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId") ?? "";
	await requireOwnedInstance(c.env, instanceId, session.uid);
	return { uid: session.uid, instanceId };
}

async function storedSettings(c: C, instanceId: string, uid: string): Promise<unknown> {
	const pair = await readInstanceConfigPair(c.env, instanceId, uid);
	return (pair?.config as Record<string, unknown> | undefined)?.[RUNNER_SETTINGS_KEY];
}

async function ownedRun(c: C) {
	const { uid, instanceId } = await owned(c);
	const run = await getApplyRun(c.env, instanceId, uid, c.req.param("runId") ?? "");
	if (!run) throw new HttpError(404, "Application run not found");
	return { uid, instanceId, run };
}

const runnerReconciliationHandoffPath = (suffix: "frame" | "input" | "resume" | "end") => ({ frame: LOCAL_APPLY_RECONCILIATION_HANDOFF_FRAME_PATH, input: LOCAL_APPLY_RECONCILIATION_HANDOFF_INPUT_PATH, resume: LOCAL_APPLY_RECONCILIATION_HANDOFF_RESUME_PATH, end: LOCAL_APPLY_RECONCILIATION_HANDOFF_END_PATH })[suffix];

/** A Console/MCP-safe projection: opaque identity and lifecycle only, never site/browser state. */
function handoffView(handoff: {
	continuityId: string;
	runId: string;
	applicationId: string;
	state: "requested" | "ready" | "closed";
	expiresAt: number;
	terminalReason: string | null;
}, now = Date.now()) {
	return {
		id: handoff.continuityId,
		runId: handoff.runId,
		applicationId: handoff.applicationId,
		// `active` is intentionally a projection, not a durable success state.  A closed
		// view says nothing about whether an employer submission happened.
		state: (handoff.state === "requested" || handoff.state === "ready") && handoff.expiresAt > now ? ("active" as const) : ("closed" as const),
		expiresAt: new Date(handoff.expiresAt).toISOString(),
		reason: handoff.terminalReason,
	};
}


function reconciliationHandoffRequest(handoff: { continuityId: string; reconciliationId: string; runId: string; applicationId: string; browserProfile: string }) {
	return { handoffId: handoff.continuityId, reconciliationId: handoff.reconciliationId, runId: handoff.runId, applicationId: handoff.applicationId, browserProfile: handoff.browserProfile };
}

function reconciliationEnvelope(reconciliation: { id: string; runId: string; applicationId: string; instanceId: string; jobIdentity: string; materialFingerprint: LocalApplyReconciliationEnvelope["materialFingerprint"] }, run: { policy: { browserProfile: string; allowDomains: string[] } }, app: { lead: unknown }): LocalApplyReconciliationEnvelope | null {
	const lead = (app.lead ?? {}) as { leadUrl?: unknown };
	const applicationUrl = typeof lead.leadUrl === "string" ? lead.leadUrl : "";
	if (!/^https?:\/\/[^\s/]+/i.test(applicationUrl) || (run.policy.browserProfile !== "default" && run.policy.browserProfile !== "isolated")) return null;
	return {
		type: "local_browser.apply.reconciliation",
		reconciliationId: reconciliation.id,
		runId: reconciliation.runId,
		instanceId: reconciliation.instanceId,
		applicationId: reconciliation.applicationId,
		browserProfile: run.policy.browserProfile,
		applicationUrl,
		allowDomains: run.policy.allowDomains,
		jobIdentity: reconciliation.jobIdentity,
		materialFingerprint: reconciliation.materialFingerprint,
	};
}

export function registerApplicationRunnerRoutes(router: Hono<{ Bindings: Env }>): void {
	router.get("/:instanceId/application-runner/settings", async (c) => {
		const { uid, instanceId } = await owned(c);
		const effective = effectiveRunnerSettings(await storedSettings(c, instanceId, uid));
		return c.json({ ...("error" in effective ? { settings: RUNNER_DEFAULTS, error: effective.error } : { settings: effective.settings }), toolAccessDisclosure: TOOL_ACCESS_DISCLOSURE });
	});

	/**
	 * Patch semantics: only the fields sent change. Auto-submit cannot be enabled here (#1771): the
	 * owner's rules live in the Jobs app and are checked by its submit claim.
	 */
	router.put("/:instanceId/application-runner/settings", async (c) => {
		const { uid, instanceId } = await owned(c);
		const stored = effectiveRunnerSettings(await storedSettings(c, instanceId, uid));
		const current = "error" in stored ? RUNNER_DEFAULTS : stored.settings;
		const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
		const { acknowledgeRealSubmissions, acknowledgeFullBrowserTools: fullAcknowledgement, ...patch } = body && typeof body === "object" && !Array.isArray(body) ? body : ({} as Record<string, unknown>);
		if (patch.toolAccess === "full" && fullAcknowledgement !== TOOL_ACCESS_DISCLOSURE.revision) return c.json({ error: `Explicit full access requires acknowledgeFullBrowserTools: ${TOOL_ACCESS_DISCLOSURE.revision}`, acknowledgementRequired: true, toolAccessDisclosure: TOOL_ACCESS_DISCLOSURE }, 400);
		if ("toolAccessAcceptance" in patch) return c.json({ error: "toolAccessAcceptance is server-owned; use acknowledgeFullBrowserTools to accept the current disclosure" }, 400);
		// #1771: standing auto-submit is the Jobs app's rule (Profile -> Auto-submit applications), checked by its submit claim. Nothing
		// here can switch it on; the fields that remain are the legacy PAGS pipeline's until it is retired (#1772).
		if (acknowledgeRealSubmissions !== undefined || (patch.autoSubmit && typeof patch.autoSubmit === "object" && (patch.autoSubmit as Record<string, unknown>).enabled === true)) return c.json({ error: "Auto-submit cannot be enabled on the Runner any more: it is the Jobs app's owner-only rule (Profile -> Auto-submit applications), claimed there once per submission." }, 400);
		const merged = mergeRunnerSettings(current, body === null ? null : patch);
		if ("error" in merged) return c.json({ error: merged.error }, 400);
		const acknowledged = acknowledgeAutoSubmit(current, merged.settings, false, new Date().toISOString());
		if ("error" in acknowledged) return c.json({ error: acknowledged.error, acknowledgementRequired: true }, 400);
		const full = acknowledgeFullBrowserTools(current, acknowledged.settings, fullAcknowledgement, { uid, instanceId }, new Date().toISOString());
		if ("error" in full) return c.json({ error: full.error, acknowledgementRequired: true, toolAccessDisclosure: TOOL_ACCESS_DISCLOSURE }, 400);
		await patchInstanceConfig(c.env, instanceId, uid, RUNNER_SETTINGS_KEY, full.settings);
		if (patch.toolAccess !== undefined || fullAcknowledgement !== undefined) await logEvent(c.env, { source: "apply", event: "apply.tool_access.changed", userId: uid, instanceId, context: { toolAccess: full.settings.toolAccess, acceptance: full.settings.toolAccessAcceptance, previousToolAccess: current.toolAccess } });
		return c.json({ settings: full.settings, toolAccessDisclosure: TOOL_ACCESS_DISCLOSURE });
	});

	router.get("/:instanceId/application-runs", async (c) => {
		const { uid, instanceId } = await owned(c);
		const limit = Math.min(Math.max(Number(c.req.query("limit")) || 50, 1), 200);
		const runs = await listApplyRuns(c.env, instanceId, uid, limit);
		return c.json({ runs, limit, ...(runs.length === limit ? { note: `Showing the newest ${limit}; pass ?limit= (max 200) to see more.` } : {}) });
	});

	/** Start filling from a materials_ready event — `{ event }`, or the event itself as the body. */
	router.post("/:instanceId/application-runs", async (c) => {
		const { uid, instanceId } = await owned(c);
		const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
		const event = body && typeof body.event === "object" ? body.event : body;
		const out = await startApplicationFill(c.env, instanceId, uid, event, "owner");
		return c.json({ outcome: out.kind, application: out.application, run: out.run }, out.kind === "existing" ? 200 : 201);
	});

	/** The run (pulled from the runner first), its application and the application's lifecycle audit. */
	router.get("/:instanceId/application-runs/:runId", async (c) => {
		const { uid, run: stored } = await ownedRun(c);
		const run = await syncApplyRun(c.env, uid, stored);
		const application = await getOwnedApplication(c.env, uid, run.applicationId);
		return c.json({ run, application, audit: application ? await applicationAudit(c.env, application.id, uid) : [] });
	});

	/** Release a pause — optionally with the owner's answers (`answers: [{question, answer}]`) or a newly allowed site. */
	router.post("/:instanceId/application-runs/:runId/resume", async (c) => {
		const { uid, run } = await ownedRun(c);
		return c.json({ run: await resumeApplyRun(c.env, uid, run, await c.req.json().catch(() => ({})), Date.now(), isMcpRequest(c.req.header("X-PAGS-Client")) ? "mcp" : "console") });
	});

	/**
	 * Create (or read back) the one short-lived remote-control handoff for this still-live apply
	 * run.  The id returned is opaque; the page, browser profile and any login material never leave
	 * the runner. Only a live login/CAPTCHA pause can open one — a terminal uncertain attempt must instead use
	 * the separate, read-only reconciliation record below.
	 */
	router.post("/:instanceId/application-runs/:runId/handoff", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const body = await c.req.json().catch(() => ({})) as { pause?: unknown };
		if (body.pause !== undefined && typeof body.pause !== "boolean") throw new HttpError(400, "pause must be a boolean");
		const { handoff, ready } = await ensureFillHandoff(c.env, uid, instanceId, run, body.pause === true);
		const now = Date.now();
		if (!ready) return c.json({ handoff: handoffView(handoff, now) } satisfies ApplicationHandoffResponse, 409);
		return c.json({ handoff: handoffView(handoff, now), consoleLink: applicationHandoffLink(instanceId, handoff.continuityId) } satisfies ApplicationHandoffResponse, 201);
	});

	/** Resolve only the opaque canonical Console link, still scoped to its owner and Runner. */
	router.get("/:instanceId/application-handoffs/:handoffId", async (c) => {
		const { uid, instanceId } = await owned(c);
		const handoff = await getHandoffById(c.env, instanceId, uid, c.req.param("handoffId") ?? "");
		if (!handoff) throw new HttpError(404, "Application handoff not found");
		const now = Date.now();
		if ((handoff.state === "requested" || handoff.state === "ready") && handoff.expiresAt <= now) {
			const closed = await markLocalApplyHandoff(c.env, { continuityId: handoff.continuityId, instanceId, userId: uid, state: "closed", terminalReason: "expired" }, now);
			return c.json(closed ? handoffView(closed, now) : handoffView(handoff, now));
		}
		return c.json(handoffView(handoff, now));
	});

	/** Read-only state for the exact current run; no browser frame or URL is returned here. */
	router.get("/:instanceId/application-runs/:runId/handoff", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const handoff = await getLocalApplyHandoffForRun(c.env, run.id, instanceId, uid);
		if (!handoff) throw new HttpError(404, "Application handoff not found");
		if (c.req.query("handoff_id") !== handoff.continuityId) throw new HttpError(404, "Application handoff not found");
		return c.json({ handoff: handoffView(handoff) });
	});

	/** Relay a scoped live-view operation after re-checking owner, run and opaque continuity id. */
	const relayHandoff = (suffix: "frame" | "input" | "resume" | "end") => async (c: C) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const continuityId = c.req.query("handoff_id") ?? "";
		const handoff = await getLocalApplyHandoffForRun(c.env, run.id, instanceId, uid);
		if (!handoff || handoff.continuityId !== continuityId) throw new HttpError(404, "Application handoff not found");
		const request = suffix === "input" ? await c.req.json().catch(() => null) : {};
		if (suffix === "input" && (!request || typeof request !== "object" || Array.isArray(request))) throw new HttpError(400, "A browser input event is required.");
		return c.json(await relayFillHandoff(c.env, uid, instanceId, run, handoff, suffix, request) as object);
	};
	router.get("/:instanceId/application-runs/:runId/handoff/frame", relayHandoff("frame"));
	router.post("/:instanceId/application-runs/:runId/handoff/input", relayHandoff("input"));
	router.post("/:instanceId/application-runs/:runId/handoff/resume", relayHandoff("resume"));
	router.post("/:instanceId/application-runs/:runId/handoff/end", relayHandoff("end"));

	/** A request only: results can be recorded solely by a runner-authoritative reconciliation path. */
	router.get("/:instanceId/application-runs/:runId/reconciliation", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		return c.json({ reconciliation: await getLocalApplyReconciliation(c.env, run.id, instanceId, uid) });
	});
	router.post("/:instanceId/application-runs/:runId/reconciliation", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const app = await getOwnedApplication(c.env, uid, run.applicationId);
		if (!app) throw new HttpError(404, "Application not found");
		// #1579: a complete, safe retained call log of this exact run settles it without any browser.
		const logged = await proveNoSubmissionFromRunLog(c.env, uid, app, run);
		if (logged?.state === "no_submission_proven" && logged.proofKind === "run_native_call_log_no_submission") return c.json({ reconciliation: logged, runner: { state: "ended" as const } } satisfies ApplicationReconciliationResponse, 201);
		const reconciliation = await requestLocalApplyReconciliation(c.env, { app, run, userId: uid }, Date.now());
		if (!reconciliation) throw new HttpError(409, "Read-only reconciliation is available only for this exact ended uncertain attempt, including Full browser runs with unverified external effects.");
		const envelope = reconciliationEnvelope(reconciliation, run, app);
		if (!envelope) throw new HttpError(409, "The exact application URL/profile binding is unavailable for read-only reconciliation.");
		const runtime = await getLiveRuntime(c.env, instanceId, uid).catch(() => null);
		// The durable request is intentional when the owner's machine is disconnected. It is not a
		// result, and a later explicit request remains idempotent with the same exact binding.
		if (!runtime) return c.json({ reconciliation, runner: { state: "waiting_for_runtime" } } satisfies ApplicationReconciliationResponse, 202);
		const res = await callRuntime(c.env, runtime, LOCAL_APPLY_RECONCILIATION_RUN_PATH, { method: "POST", body: JSON.stringify(envelope) }).catch(auxiliaryRuntimeFailure);
		if (!res) return c.json({ reconciliation, runner: { state: "waiting_for_runtime" } } satisfies ApplicationReconciliationResponse, 202);
		const status = (await runtimeJson(res)) as LocalApplyReconciliationStatus & { error?: string };
		if (status.reconciliationId !== reconciliation.id || status.runId !== run.id || status.applicationId !== app.id) {
			// The Runner's own refusal (HTTP status + its message) is the only way to tell an invalid
			// envelope (e.g. empty allowDomains) from an old CLI without this route (#1579).
			throw new HttpError(409, `The Runner rejected this exact read-only reconciliation binding (HTTP ${res.status}${typeof status.error === "string" && status.error ? `: ${clipMarked(status.error, 200)}` : ""}).`);
		}
		const website = await auxiliaryWebsiteAccess(c.env, uid, instanceId, "reconciliation", reconciliation.id, status);
		if (website) return c.json({ reconciliation, runner: { state: "ended" as const }, ...website }, 409);
		if (!res.ok) throw new HttpError(409, "The Runner rejected this exact read-only reconciliation binding.");
		if (status.state !== "ended" || !status.result) return c.json({ reconciliation, runner: { state: status.state, pauseReason: status.pauseReason } } satisfies ApplicationReconciliationResponse, 202);
		const recorded = await recordLocalApplyReconciliationProof(c.env, {
			reconciliation,
			app,
			run,
			userId: uid,
			state: status.result.state,
			proofKind: status.result.proofKind,
			actor: "runner",
		}, Date.now());
		return c.json({ reconciliation: recorded ?? reconciliation, runner: { state: status.state } } satisfies ApplicationReconciliationResponse, recorded ? 201 : 200);
	});

	/** Open only the separately-authorized, read-only browser when reconciliation paused for login/CAPTCHA. */
	router.post("/:instanceId/application-runs/:runId/reconciliation/handoff", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const app = await getOwnedApplication(c.env, uid, run.applicationId);
		const reconciliation = await getLocalApplyReconciliation(c.env, run.id, instanceId, uid);
		if (!app || !reconciliation || reconciliation.state !== "requested") throw new HttpError(409, "No pending exact-attempt reconciliation can open a browser handoff.");
		const now = Date.now();
		let handoff = await createLocalApplyReconciliationHandoff(c.env, { reconciliation, run, app, userId: uid, browserProfile: run.policy.browserProfile, expiresAt: now + HANDOFF_TTL_MS }, now);
		if (!handoff) throw new HttpError(409, "The reconciliation handoff could not be bound to this exact attempt.");
		const runtime = await getLiveRuntime(c.env, instanceId, uid).catch(() => null);
		if (!runtime) throw new HttpError(409, "The Runner is disconnected; the pending reconciliation remains unresolved.");
		const path = handoff.state === "requested" ? LOCAL_APPLY_RECONCILIATION_HANDOFF_PATH : LOCAL_APPLY_RECONCILIATION_HANDOFF_STATUS_PATH;
		const res = await callRuntime(c.env, runtime, path, { method: "POST", body: JSON.stringify(reconciliationHandoffRequest(handoff)) }).catch(auxiliaryRuntimeFailure);
		const status = res ? (await runtimeJson(res)) as LocalApplyReconciliationStatus : null;
		const website = status ? await auxiliaryWebsiteAccess(c.env, uid, instanceId, "reconciliation", reconciliation.id, status) : null;
		if (website) return c.json({ ...website, handoff: handoffView(handoff, now) }, 409);
		if (!res?.ok || status?.state !== "paused") {
			handoff = (await markLocalApplyReconciliationHandoff(c.env, { continuityId: handoff.continuityId, reconciliationId: reconciliation.id, instanceId, userId: uid, state: "closed", terminalReason: "page_lost" }, now)) ?? handoff;
			return c.json({ handoff: handoffView(handoff, now) } satisfies ApplicationReconciliationHandoffResponse, 409);
		}
		handoff = (await markLocalApplyReconciliationHandoff(c.env, { continuityId: handoff.continuityId, reconciliationId: reconciliation.id, instanceId, userId: uid, state: "ready" }, now)) ?? handoff;
		return c.json({ handoff: handoffView(handoff, now), consoleLink: applicationReconciliationHandoffLink(instanceId, handoff.continuityId) } satisfies ApplicationReconciliationHandoffResponse, 201);
	});

	router.get("/:instanceId/application-runs/:runId/reconciliation/handoff", async (c) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const reconciliation = await getLocalApplyReconciliation(c.env, run.id, instanceId, uid);
		const handoff = reconciliation ? await getLocalApplyReconciliationHandoff(c.env, reconciliation.id, instanceId, uid) : null;
		if (!handoff || c.req.query("handoff_id") !== handoff.continuityId) throw new HttpError(404, "Reconciliation handoff not found");
		return c.json({ handoff: handoffView(handoff) });
	});

	/** Canonical opaque Console resolver for a reconciliation-only browser handoff. */
	router.get("/:instanceId/application-reconciliation-handoffs/:handoffId", async (c) => {
		const { uid, instanceId } = await owned(c);
		const handoff = await getLocalApplyReconciliationHandoffById(c.env, instanceId, uid, c.req.param("handoffId") ?? "");
		if (!handoff) throw new HttpError(404, "Reconciliation handoff not found");
		return c.json(handoffView(handoff));
	});

	const relayReconciliationHandoff = (suffix: "frame" | "input" | "resume" | "end") => async (c: C) => {
		const { uid, instanceId, run } = await ownedRun(c);
		const reconciliation = await getLocalApplyReconciliation(c.env, run.id, instanceId, uid);
		const handoff = reconciliation ? await getLocalApplyReconciliationHandoff(c.env, reconciliation.id, instanceId, uid) : null;
		if (!reconciliation || !handoff || handoff.continuityId !== (c.req.query("handoff_id") ?? "") || handoff.state !== "ready") throw new HttpError(409, "This reconciliation handoff is closed.");
		const runtime = await getLiveRuntime(c.env, instanceId, uid).catch(() => null);
		const persistTerminal = async (payload: LocalApplyReconciliationStatus, actor: "runner" | "system" = "runner") => {
			if (payload.reconciliationId !== reconciliation.id || payload.runId !== run.id || payload.applicationId !== run.applicationId || payload.state !== "ended" || !payload.result) return null;
			const website = await auxiliaryWebsiteAccess(c.env, uid, instanceId, "reconciliation", reconciliation.id, payload);
			if (website) throw new HttpError(409, website.error);
			const app = await getOwnedApplication(c.env, uid, run.applicationId);
			if (!app) throw new HttpError(404, "Application not found");
			const recorded = await recordLocalApplyReconciliationProof(c.env, { reconciliation, app, run, userId: uid, state: payload.result.state, proofKind: payload.result.proofKind, actor }, Date.now());
			await markLocalApplyReconciliationHandoff(c.env, { continuityId: handoff.continuityId, reconciliationId: reconciliation.id, instanceId, userId: uid, state: "closed", terminalReason: "unavailable" }, Date.now());
			return recorded;
		};
		if (handoff.expiresAt <= Date.now()) {
			await markLocalApplyReconciliationHandoff(c.env, { continuityId: handoff.continuityId, reconciliationId: reconciliation.id, instanceId, userId: uid, state: "closed", terminalReason: "expired" }, Date.now());
			// Close the actual owned page, not merely the cloud row.  A live Runner owns its deadline,
			// but this explicit expiry signal closes promptly if the API saw expiry first.
			let terminal: LocalApplyReconciliationStatus | null = null;
			if (runtime) {
				const ended = await callRuntime(c.env, runtime, LOCAL_APPLY_RECONCILIATION_HANDOFF_END_PATH, { method: "POST", body: JSON.stringify(reconciliationHandoffRequest(handoff)) }).catch(auxiliaryRuntimeFailure);
				if (ended?.ok) terminal = await runtimeJson(ended) as LocalApplyReconciliationStatus;
				else {
					const status = await callRuntime(c.env, runtime, LOCAL_APPLY_RECONCILIATION_STATUS_PATH, { method: "POST", body: JSON.stringify({ reconciliationId: reconciliation.id }) }).catch(auxiliaryRuntimeFailure);
					if (status?.ok) terminal = await runtimeJson(status) as LocalApplyReconciliationStatus;
				}
			}
			if (terminal) await persistTerminal(terminal);
			else if (!runtime) {
				// A disconnected Runner cannot retain a controllable handoff through this API. This is
				// unavailable, not proof of either submission outcome; the attempt facts stay immutable.
				await persistTerminal({ reconciliationId: reconciliation.id, runId: run.id, applicationId: run.applicationId, browserProfile: handoff.browserProfile as "default" | "isolated", context: "separate_read_only_context", state: "ended", result: { state: "unavailable", proofKind: "authorized_profile_unavailable" } }, "system");
			}
			throw new HttpError(409, "This reconciliation handoff is closed.");
		}
		if (!runtime) throw new HttpError(409, "The Runner is disconnected; the reconciliation remains unresolved.");
		const input = suffix === "input" ? await c.req.json().catch(() => null) : undefined;
		if (suffix === "input" && (!input || typeof input !== "object" || Array.isArray(input))) throw new HttpError(400, "A browser input event is required.");
		const res = await callRuntime(c.env, runtime, runnerReconciliationHandoffPath(suffix), { method: "POST", body: JSON.stringify({ ...reconciliationHandoffRequest(handoff), ...(input ? { input } : {}) }) }).catch(auxiliaryRuntimeFailure);
		const website = res ? await auxiliaryWebsiteAccess(c.env, uid, instanceId, "reconciliation", reconciliation.id, await runtimeJson(res.clone())) : null;
		if (website) return c.json(website, 409);
		if (!res?.ok) {
			await markLocalApplyReconciliationHandoff(c.env, { continuityId: handoff.continuityId, reconciliationId: reconciliation.id, instanceId, userId: uid, state: "closed", terminalReason: "page_lost" }, Date.now());
			// A frame/input transport error can be a genuine lost page.  Ask the same exact Runner
			// session for its terminal result before recording anything; a transient relay error is
			// never turned into an invented application conclusion.
			const terminal = await callRuntime(c.env, runtime, LOCAL_APPLY_RECONCILIATION_STATUS_PATH, { method: "POST", body: JSON.stringify({ reconciliationId: reconciliation.id }) }).catch(auxiliaryRuntimeFailure);
			if (terminal?.ok) await persistTerminal(await runtimeJson(terminal) as LocalApplyReconciliationStatus);
			throw new HttpError(409, "The read-only reconciliation browser is no longer available.");
		}
		const payload = await runtimeJson(res) as LocalApplyReconciliationStatus;
		if (payload.state === "ended" && payload.result) await persistTerminal(payload);
		return c.json(payload);
	};
	router.get("/:instanceId/application-runs/:runId/reconciliation/handoff/frame", relayReconciliationHandoff("frame"));
	router.post("/:instanceId/application-runs/:runId/reconciliation/handoff/input", relayReconciliationHandoff("input"));
	router.post("/:instanceId/application-runs/:runId/reconciliation/handoff/resume", relayReconciliationHandoff("resume"));
	router.post("/:instanceId/application-runs/:runId/reconciliation/handoff/end", relayReconciliationHandoff("end"));

	router.post("/:instanceId/application-runs/:runId/cancel", async (c) => {
		const { uid, run } = await ownedRun(c);
		return c.json({ run: await cancelApplyRun(c.env, uid, run) });
	});

	/**
	 * Durable cloud-supervisor state. Reading first pulls the runner, so a just-emitted checkpoint
	 * is visible here without trusting a client to repeat it.
	 */
	router.get("/:instanceId/application-runs/:runId/supervision", async (c) => {
		const { uid, run: stored } = await ownedRun(c);
		const run = await syncApplyRun(c.env, uid, stored);
		return c.json({ schemaVersion: SUPERVISOR_SCHEMA_VERSION, run, checkpoints: await listSupervisorCheckpoints(c.env, run) });
	});

	/** Record one immutable directive for a runner-reported checkpoint, then ask the relay to deliver it. */
	router.post("/:instanceId/application-runs/:runId/supervision/checkpoints/:checkpointId/directives", async (c) => {
		const { uid, run: stored } = await ownedRun(c);
		const run = await syncApplyRun(c.env, uid, stored);
		const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
		const checkpointId = c.req.param("checkpointId") ?? "";
		if (!body || body.schemaVersion !== SUPERVISOR_SCHEMA_VERSION || typeof body.idempotencyKey !== "string" || !isSupervisorDirective(body.directive)) {
			throw new HttpError(400, `body must be { schemaVersion: ${SUPERVISOR_SCHEMA_VERSION}, idempotencyKey, directive: "continue" | "request_review" | "stop" }`);
		}
		const outcome = await issueSupervisorDirective(c.env, run, uid, {
			checkpointId,
			schemaVersion: body.schemaVersion,
			idempotencyKey: body.idempotencyKey,
			directive: body.directive,
		}, Date.now());
		if (outcome.kind === "missing_checkpoint") throw new HttpError(404, "Supervisor checkpoint not found for this run");
		if (outcome.kind === "idempotency_conflict") throw new HttpError(409, "That idempotency key was already used for another supervisor directive");
		if (outcome.kind === "checkpoint_already_directed") throw new HttpError(409, "This supervisor checkpoint already has a directive");
		// Imported lazily to keep this route's durable-record decision visibly before the machine call.
		const { deliverSupervisorDirective } = await import("../lib/local-apply/apply.js");
		const directive = await deliverSupervisorDirective(c.env, uid, run, outcome.directive);
		return c.json({ schemaVersion: SUPERVISOR_SCHEMA_VERSION, outcome: outcome.kind, directive }, outcome.kind === "issued" ? 201 : 200);
	});
}
