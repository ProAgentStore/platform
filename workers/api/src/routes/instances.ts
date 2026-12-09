import { registerWebExtractDiagnosticRoutes } from "./instances-web-extract-diagnostics.js";
import { ownerRuntimeNodes } from "../lib/owner-runtime-nodes.js";
import { registerBrowserSettingsRoutes } from "./instances-browser-settings.js";
import { registerWebsiteAccessRoutes } from "./instances-website-access.js";
import { registerBrowserModeRoutes } from "./instances-browser-mode.js";
import { retirementView } from "../lib/agent-retirement.js";
import { registerOperatorManualRoutes } from "./instances-operator-manual.js";
import { Hono } from "hono";
import { HttpError, requireUser } from "../lib/auth.js";
import { agentCapabilities } from "../lib/agent-capabilities.js";
import { GMAIL_SCOUT_SOURCE_MODE, gmailScoutSourceMode } from "../lib/gmail-scout/config.js";
import { finderInstanceIds } from "../lib/original-finder/health.js";
import { staleRegistration } from "../lib/runner-attach-report.js";
import { composeInstanceActivity } from "../lib/instance-activity.js";
import { readLatestAdmissionFailures, readLatestRuns, readQueueDepths } from "../lib/instance-activity-read.js";
import { applySettingsPatch, settingsPatchRefusal, resolveSettingsValues } from "../lib/instance-settings.js";
import { overrideVoiceBase, parseAccountPreferences, resolveVoice, sanitizeVoiceSettings, unknownVoiceField, type VoiceSettings } from "../lib/preferences.js";
import { deriveVoiceVocabulary } from "../lib/voice-vocabulary.js";
import { resumeSessionsForNode, suspendSessionsFromOtherNodes } from "../lib/coding-store.js";
import { wakeRunnerParkedRuns } from "../lib/runner-park.js";
import { notifyUser } from "./push.js";
import { deepLinkFor } from "../lib/console-links.js";
import { validatePipeline } from "../lib/pipeline.js";
import { readInstanceConfig, registerApplyRoutes } from "./instances-apply.js";
import { registerBehaviourRoutes } from "./instances-behaviour.js";
import { registerInstanceNotificationRoutes } from "./instances-notifications.js";
import { registerBrowseRoutes } from "./instances-browse.js";
import { registerChatRoutes } from "./instances-chat.js";
import { registerGuideRoutes } from "./instances-guide.js";
import { registerConsoleLinkRoutes } from "./instances-console-link.js";
import { registerPermissionRequestRoutes } from "./instances-permission-requests.js";
import { registerBrowserTakeoverRoutes } from "./instances-browser-takeovers.js";
import { registerBrowserEvidenceRoutes } from "./instances-browser-evidence.js";
import { registerBrowserArtifactRoutes } from "./instances-browser-artifacts.js";
import { registerBrowserVerificationRoutes } from "./instances-browser-verification.js";
import { registerLocalBrowserRoutes } from "./instances-local-browser.js";
import { registerGmailScoutRoutes } from "./instances-gmail-scout.js";
import { registerCoderBrainRoutes } from "./instances-coder-brain.js";
import { registerInstanceDescriptionRoutes } from "./instances-description.js";
import { registerRunnerAttachRoutes, registerRunnerPinRoutes } from "./instances-runner-attach.js";
import { registerRunnerSetupRoutes } from "./instances-runner-setup.js";
import { registerNativeRoutes } from "./instances-native.js";
import { registerTraceRoutes } from "./instances-trace.js";
import { registerBrowserScreenshotsRoutes } from "./instances-browser-screenshots.js";
import { registerInstanceLifecycleRoutes } from "./instances-lifecycle.js";
import { registerBoardOrderRoutes } from "./board-order-routes.js";
import { registerBoardProjectionRoutes } from "./board-projection-routes.js";
import { registerKnowledgeRoutes } from "./instances-knowledge.js";
import { registerTaskRoutes } from "./instances-tasks.js";
import { registerTaskActionRoutes } from "./instances-task-actions.js";
import { registerRuntimeBuilderRoutes } from "./instances-site-builder.js";
import { registerTranslationRoutes } from "./instances-translation.js";
import { registerFileUploadRoutes } from "./instances-files.js";
import { registerConnectorBindingRoutes } from "./instances-terminal.js";
import { registerTerminalHistoryRoutes } from "./instances-terminal-history.js";
import { registerJobEventRoutes } from "./instances-job-events.js";
import { lastTerminalTargetOf, rememberTerminalTarget } from "../lib/terminal-record.js";
import { registerDeployStatusRoutes } from "./instances-deploy.js";
import { registerIdentityResyncRoutes } from "./instances-identity.js";
import { registerJobLeadRoutes } from "./instances-job-leads.js";
import { registerApplicationTailorRoutes } from "./instances-application-tailor.js";
import { registerOriginalFinderRoutes } from "./instances-original-finder.js";
import { registerApplicationRunnerRoutes } from "./instances-application-runner.js";
import { registerJobsPipelineRoutes } from "./instances-jobs-pipeline.js";
import { registerFleetRoutes } from "./instances-fleet.js";
import { registerFleetHistoryRoutes } from "./instances-fleet-history.js";
import { registerDisabledInstancesRoutes } from "./instances-disabled.js";
import { instanceCapFor, isEntitled, isPaywallEnforced, requirePro } from "../lib/billing.js";
import { retireSubscriptionSql } from "../lib/subscription-standing.js";
import { liveAliasForPin, liveNodeIgnoringPin, relayConnected, verifyRunnerResponsive } from "../lib/runner-client.js";
import { instanceSocketsUnder } from "../lib/machine-sockets.js";
import type { Env, SessionPayload } from "../types.js";
import {
	callRuntime,
	RUNTIME_PROBE_TIMEOUT_MS,
	claimMachineNames,
	encodeRuntimeToken,
	expireOrphanedRuntimeTasks,
	getRuntime,
	listRuntimeNodes,
	isRecord,
	normalizeRunnerNode,
	requireOwnedInstance,
	requireRuntime,
	getLiveRuntime,
	d1Timestamp,
	holdsDefaultRow,
	runtimeNodesResponse,
	runtimeResponse,
	safeCapabilities,
	updateRuntimeStatus,
	UPSERT_INSTANCE_RUNTIME_NODE_SQL,
	UPSERT_INSTANCE_RUNTIME_SQL,
	validateRuntimeEndpointUrl,
	type InstanceRow,
	type RuntimeRegistrationBody,
} from "./instances-runtime.js";

export {
	cloudflareAiSetupTask,
	cloudflareAiSetupTaskId,
	runtimeSetupTask,
	runtimeSetupTaskId,
	isCloudflareAiCredentialsError,
	normalizeRunnerTaskBody,
	normalizeRunnerNode,
	runtimeEventsFromPayload,
	runtimeTasksFromPayload,
	UPSERT_INSTANCE_RUNTIME_NODE_SQL,
	UPSERT_INSTANCE_RUNTIME_SQL,
	validateRuntimeEndpointUrl,
} from "./instances-runtime.js";
import { adoptableIdByName, freshestVersion, namesOfMachine, normalizeMachineId, pinCandidates, sanitizeMachineNames } from "../lib/machine-identity.js";
import { failoverField } from "../lib/runner-failover.js";
import { resolveRunnerPin, resolveRunnerPins } from "../lib/runtime-nodes.js";
import { environmentFields, environmentsForNodes } from "../lib/runner-resources.js";
import { machineDisplayNames } from "../lib/machine-names.js";
import { wakeRunsParkedOnMachine } from "../lib/coding-park.js";
import { diagnoseAttachment, heartbeatFresh } from "../lib/runtime-attachment.js";
import { healthOfError, healthOfResponse, runnerStatusView } from "../lib/runner-health.js";
import { recordHeartbeatReceipt } from "../lib/runner-heartbeat-history.js";
import { saveResourceSample } from "../lib/runner-resources.js";
import { storedCapabilityHash, upsertMachineCapabilities } from "../lib/machine-capabilities.js";
import { describeRejection, rejectionFor, updateGateState } from "../lib/runner-admission-gate.js";
import { instanceListName, instanceListView, patchInstanceConfig, removeInstanceConfigKey } from "../lib/instance-config.js";
import { runnerVersionView } from "../lib/runner-features.js";
import { cleanupAnswer, fleetUpdatingFor, getMachinePolicy, reportMachineCleanup, reportMachinePolicyStatus } from "../lib/machine-policy.js";
import { reconcileScheduledUpdateOp, reconcileUnreachableUpdateOp } from "../lib/runner-update-ops.js";

export const instanceRoutes = new Hono<{ Bindings: Env }>();

/**
 * The pipelines an agent DECLARES as defaults (agents.config.pipelines), for copying into a
 * new subscriber's instance config. Each definition is validated with the same
 * `validatePipeline` the runner uses, so a template with a broken def hands its subscribers
 * the working ones rather than a config the runner will reject later. Exported for tests.
 */
export function defaultPipelinesFor(agentConfig: string | null): Record<string, unknown> {
	if (!agentConfig) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(agentConfig);
	} catch {
		return {};
	}
	const declared = isRecord(parsed) && isRecord(parsed.pipelines) ? parsed.pipelines : null;
	if (!declared) return {};
	const out: Record<string, unknown> = {};
	for (const [name, def] of Object.entries(declared)) {
		if (validatePipeline(def) === null) out[name] = def;
	}
	return out;
}

/**
 * A per-instance display name as it is stored — trimmed, capped at 60. ONE expression, shared by
 * subscribe and `PUT /:instanceId/name`: both now write that key for the same reason, and a second
 * copy of "what a name is" would drift.
 */
function displayNameFrom(raw: unknown): string {
	return typeof raw === "string" ? raw.trim().slice(0, 60) : "";
}

/** Subscribe to an agent — creates a personal instance with its own DO.
 *
 * Public templates are subscribable by everyone. A creator may also subscribe to their own
 * draft/unlisted template: creation otherwise leaves a local-runtime agent in a dead end where
 * it must be published to the whole catalogue before its creator can run it privately.
 *  Optional `displayName`: the name the subscriber CHOSE for this one (#450).
 *  Optional `idempotencyKey`: a caller-supplied key (max 128 chars). A retry
 *  with the same key returns the existing instance instead of creating a duplicate (#716).
 *
 * One function, two callers: `POST /:agentId/subscribe` and the app-grant consent that provisions the
 * Web Lookup agent (#1762), so an instance made either way is the same instance. */
export async function subscribeToAgent(
	env: Env,
	session: SessionPayload,
	agentId: string,
	opts: { displayName?: unknown; idempotencyKey?: unknown } = {},
): Promise<{ instanceId: string; agentId: string; status: string; idempotent?: true }> {
	const chosenName = displayNameFrom(opts.displayName);
	const idempotencyKey =
		typeof opts.idempotencyKey === "string" && opts.idempotencyKey.trim()
			? opts.idempotencyKey.trim().slice(0, 128)
			: null;

	// A catalogue subscriber gets published templates only. The template owner is the one
	// exception: private drafts are how an owner composes and runs a personal pipeline before
	// deciding whether it belongs in the public catalogue.
	const agent = await env.DB.prepare(
		`SELECT id, name, model, visibility, config FROM agents
		 WHERE (id = ?1 OR slug = ?1) AND (visibility = 'published' OR owner_id = ?2)`,
	)
		.bind(agentId, session.uid)
		.first<{ id: string; name: string; model: string; config: string | null }>();
	if (!agent) throw new HttpError(404, "Agent not found, not published, or not yours");

	// Idempotency guard (#716): if the caller supplied a key, check whether they already have an
	// instance with that key. A retry after a lost-response error returns the same instance instead
	// of creating a duplicate. The check is a plain SELECT; the UNIQUE index on (user_id,
	// idempotency_key) backs it up if two concurrent requests with the same key race past here —
	// exactly one INSERT wins, the other fails the constraint, and the route re-reads the winner.
	if (idempotencyKey) {
		const existing = await env.DB.prepare(
			"SELECT id, agent_id, status FROM agent_instances WHERE user_id = ?1 AND idempotency_key = ?2",
		)
			.bind(session.uid, idempotencyKey)
			.first<{ id: string; agent_id: string; status: string }>();
		if (existing) {
			return { instanceId: existing.id, agentId: existing.agent_id, status: existing.status, idempotent: true };
		}
	}

	// Multiple instances of the same agent are allowed (e.g. two Doc Chat libraries
	// with different documents). Later ones fall back to a numbered display name so they're
	// distinguishable on the dashboard; rename via PUT /:instanceId/name.
	const sameAgent = await env.DB.prepare(
		"SELECT COUNT(*) AS n FROM agent_instances WHERE agent_id = ?1 AND user_id = ?2",
	)
		.bind(agent.id, session.uid)
		.first<{ n: number }>();
	const nth = (sameAgent?.n ?? 0) + 1;

	// Cap total instances per user: paid platform users are effectively unlimited for now.
	const count = await env.DB.prepare(
		"SELECT COUNT(*) AS n FROM agent_instances WHERE user_id = ?1",
	)
		.bind(session.uid)
		.first<{ n: number }>();
	const enforced = isPaywallEnforced(env);
	const entitled = enforced ? await isEntitled(env, session) : true;
	const cap = instanceCapFor(entitled, enforced);
	if ((count?.n ?? 0) >= cap)
		throw new HttpError(
			cap === 0 ? 402 : 429,
			cap === 0
				? "ProAgentStore billing is not enabled yet."
				: "Subscription limit reached. Cancel one to add another.",
		);

	const instanceId = crypto.randomUUID();

	// Create instance row. A name the subscriber CHOSE wins; second+ instances of the same agent
	// otherwise fall back to a numbered display name (config.displayName; user-renameable).
	//
	// `<Agent> 2` is a uniqueness suffix, not a name anybody would say out loud, and that is a
	// functional defect rather than an aesthetic one (#450): a transcriber writes "repo coder
	// two", the roster says "Repo Coder 2", and nothing bridges them — `normalizeSpeech` does not
	// convert number words and deliberately must not, since that table is per-language and shared
	// with every voice command in the SDK. So a spoken transfer to an auto-numbered agent resolves
	// to nothing. The console now ASKS for a name when you subscribe to an agent you already have;
	// the fallback stays for API/MCP callers, which have nobody to ask, and `resolveSubordinate`'s
	// refusal names what it produced so the dead end points at the fix.
	//
	// An agent may also DECLARE default pipelines (agents.config.pipelines). For an agent
	// whose whole behaviour IS its pipelines, those have to arrive with the subscription —
	// loadPipeline reads the INSTANCE config, so without this a fresh subscriber gets an
	// agent that can do nothing until they attach each pipeline by hand. Copied (not
	// referenced) so the subscriber owns their copy and can edit it, which is the same
	// template→instance rule the KB and identity already follow. Invalid defs are dropped
	// rather than poisoning the instance config.
	const displayName = chosenName || (nth > 1 ? `${agent.name} ${nth}` : "");
	const initial: Record<string, unknown> = displayName ? { displayName } : {};
	// Source mode is part of an instance's authority as well as its catalog template. Copy the
	// Gmail Scout declaration on subscribe so its mailbox routes can reject every other instance.
	try {
		if ((JSON.parse(agent.config || "{}") as { source_mode?: unknown }).source_mode === GMAIL_SCOUT_SOURCE_MODE) initial.source_mode = GMAIL_SCOUT_SOURCE_MODE;
	} catch {
		// A malformed template config has no source mode; the normal capability parser handles it.
	}
	const declaredPipelines = defaultPipelinesFor(agent.config);
	if (Object.keys(declaredPipelines).length) initial.pipelines = declaredPipelines;
	const initialConfig = JSON.stringify(initial);
	// The idempotency key is stored on the row so retries can look it up. NULL when omitted —
	// the UNIQUE index on (user_id, idempotency_key) excludes NULLs, so omitting it always
	// allows a new instance regardless of how many the user already has.
	await env.DB.prepare(
		`INSERT INTO agent_instances (id, agent_id, user_id, status, config, idempotency_key, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'active', ?4, ?5, datetime('now'), datetime('now'))`,
	)
		.bind(instanceId, agent.id, session.uid, initialConfig, idempotencyKey)
		.run();

	// Upsert the subscription relationship row — it's UNIQUE(agent_id, user_id) and
	// per-(user, agent), not per-instance: a second instance of the same agent
	// reuses (and reactivates) it. The old one-instance-per-agent 409 masked this.
	await env.DB.prepare(
		`INSERT INTO subscriptions (id, user_id, agent_id, status, started_at)
     VALUES (?1, ?2, ?3, 'active', datetime('now'))
     ON CONFLICT(agent_id, user_id) DO UPDATE SET status = 'active', canceled_at = NULL`,
	)
		.bind(crypto.randomUUID(), session.uid, agent.id)
		.run();

	// Initialize the instance's DO — copy template state from the agent's DO
	const templateDoId = env.AGENT.idFromName(agent.id);
	const templateStub = env.AGENT.get(templateDoId);
	const stateRes = await templateStub.fetch(new Request("https://agent/state"));
	const templateState = (await stateRes.json()) as Record<string, unknown>;

	// First-party agents seeded straight into the catalog have no initialized
	// template DO, so their identity (personality/goal/guardrails) lives in the
	// agents.config.identity blob. Use it as the fallback when the template DO is
	// uninitialized; a real creator's template DO state always wins.
	const templateInited = Boolean(templateState.name) && !templateState.error;
	let identity: Record<string, unknown> = {};
	if (!templateInited && agent.config) {
		try {
			identity = ((JSON.parse(agent.config) as Record<string, unknown>).identity as Record<string, unknown>) || {};
		} catch {
			identity = {};
		}
	}

	// Initialize instance DO with template config
	const instanceDoId = env.AGENT.idFromName(instanceId);
	const instanceStub = env.AGENT.get(instanceDoId);
	await instanceStub.fetch(
		new Request("https://agent/init", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				agentId: instanceId,
				name: templateState.name || agent.name,
				personality: templateState.personality || identity.personality || "",
				goal: templateState.goal || identity.goal || "",
				model: templateState.model || agent.model,
				guardrails: templateState.guardrails || identity.guardrails || {},
				welcomeMessage: templateState.welcomeMessage || identity.welcomeMessage || "",
			}),
		}),
	);

	// Copy knowledge base from template to instance
	const kbRes = await templateStub.fetch(new Request("https://agent/knowledge"));
	const kbData = (await kbRes.json()) as {
		documents?: Array<{
			title: string;
			content: string;
			source: string;
			sourceUrl?: string;
		}>;
	};
	if (kbData.documents?.length) {
		for (const doc of kbData.documents) {
			await instanceStub.fetch(
				new Request("https://agent/knowledge", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(doc),
				}),
			);
		}
	}

	// Track subscription event for analytics
	await env.DB.prepare(
		`INSERT INTO usage (id, agent_id, user_id, event, metadata, created_at)
     VALUES (?1, ?2, ?3, 'subscribe', '{}', datetime('now'))`,
	).bind(crypto.randomUUID(), agent.id, session.uid).run();

	// Notify the agent creator
	const creator = await env.DB.prepare(
		"SELECT owner_id FROM agents WHERE id = ?1",
	).bind(agent.id).first<{ owner_id: string }>();
	if (creator && creator.owner_id !== session.uid) {
		const subscriber = await env.DB.prepare(
			"SELECT github_login FROM users WHERE id = ?1",
		).bind(session.uid).first<{ github_login: string }>();
		await notifyUser(
			env, creator.owner_id, "subscribe",
			`New subscriber: ${subscriber?.github_login || "someone"}`,
			`${subscriber?.github_login || "A user"} subscribed to ${agent.name}.`,
			deepLinkFor({ kind: "agent", agentId: agent.id }),
		);
	}

	return { instanceId, agentId: agent.id, status: "active" };
}

instanceRoutes.post("/:agentId/subscribe", async (c) => {
	const session = await requireUser(c);
	const body = (await c.req.json().catch(() => ({}))) as { displayName?: unknown; idempotencyKey?: unknown };
	const result = await subscribeToAgent(c.env, session, c.req.param("agentId"), body);
	return c.json(result, result.idempotent ? 200 : 201);
});

/**
 * List my subscribed instances.
 *
 * Canceled instances are excluded by default (#67). `POST /:id/cancel` was the only
 * non-destructive way to retire a duplicate, but this list returned canceled rows
 * anyway — so a canceled instance kept showing in the console nav, kept being offered
 * to MCP's `findInstanceForAgent`, and kept being registered by `pags up`. Cancelling
 * therefore cancelled nothing the user could see, which is why dogfood duplicates
 * accumulated. `?includeCanceled=1` still returns them, so nothing is stranded.
 *
 * Paused instances are also hidden by default (#826). They remain owned and can be resumed, so
 * a caller resolving a specific instance must request `?includePaused=1`; otherwise its detail
 * page could look missing and strand its Resume control.
 *
 * `?disabled_only=1` (#1383) lists ONLY the disabled (= paused) instances, each carrying `disabled: { at, by, reason }`.
 */
instanceRoutes.get("/my/instances", async (c) => {
	const session = await requireUser(c);
	const flag = (name: string) => ["1", "true", "yes"].includes((c.req.query(name) ?? "").toLowerCase());
	const includeCanceled = flag("includeCanceled");
	// `disabled_only` (#1383): ONLY the disabled (= paused) instances, which implies including them. It overrides `includeCanceled` for the
	// status test: a disabled-only list never holds a canceled instance.
	const disabledOnly = flag("disabled_only");
	const includePaused = flag("includePaused") || disabledOnly;
	const statusWhere = disabledOnly ? " AND i.status = 'paused'" : `${includeCanceled ? "" : " AND i.status != 'canceled'"}${includePaused ? "" : " AND i.status != 'paused'"}`;
	const { results } = await c.env.DB.prepare(
		`SELECT i.id, i.agent_id, i.status, i.created_at, i.last_activity_at, i.disabled_at, i.disabled_by, i.disabled_reason, i.config AS instance_config,
            a.name, a.slug, a.description, a.category, a.icon, a.icon_bg, a.config
     FROM agent_instances i
     JOIN agents a ON a.id = i.agent_id
     WHERE i.user_id = ?1${statusWhere}
     ORDER BY COALESCE(i.last_activity_at, i.updated_at) DESC`,
	)
		.bind(session.uid)
		.all<Record<string, unknown>>();
	// Attach a LIGHTWEIGHT capability descriptor — surfaces, runtime, workflow are
	// all a list consumer needs to route/display. The heavy per-agent blobs
	// (boardColumns: up to 10 objects, settingsSchema: up to 12 fields with option
	// arrays) are omitted here and remain fetchable per-instance via
	// GET /v1/agents/:id/settings-schema and GET /v1/instances/:id/settings.
	//
	// `config` (which may hold secrets/internal settings) is dropped from the response — all of
	// it except the two keys `instanceListView` whitelists: the display name (how two instances
	// of one agent stay distinguishable) and the runner-node PIN, which `pags up` filters its
	// membership on and could not see while the whole blob was dropped (#500).
	// Resolved ONCE for the whole list, because the retirement block below needs every instance's
	// runtime to find the owner's replacement pipeline — the Scout, Tailor and Runner are rows in
	// this very result set, so a retired agent's way out costs no extra query (#979).
	const resolved = (results ?? []).map((r) => ({ row: r, caps: agentCapabilities({ slug: r.slug as string, category: r.category as string, config: r.config as string }, c.env) }));
	const finders = await finderInstanceIds(c.env, session.uid); // #1616: one query for the list
	const roster = resolved.map((e) => ({ id: e.row.id as string, name: (instanceListView(e.row.instance_config as string | null).displayName || e.row.name) as string, runtime: e.caps.runtime }));
	// The CLI reads `config.runnerNode` and compares it with its own hostnames (`membership.ts`), so a
	// machine pin (#1250) travels as the hostname that machine answers to NOW — a CLI from before #1250
	// keeps working — with `runnerMachineId` beside it for the CLIs that compare ids.
	const pins = await resolveRunnerPins(c.env, session.uid, resolved.map((e) => ({ id: e.row.id as string, config: e.row.instance_config as string | null })));
	const environments = await environmentsForNodes(c.env, session.uid, [...pins.values()].map((p) => p.node)).catch(() => new Map()); // #405: one query for the list
	const instances = resolved.map(({ row: r, caps: fullCaps }) => {
		const { config, instance_config, last_activity_at, disabled_at, disabled_by, disabled_reason, ...rest } = r;
		const view = instanceListView(instance_config as string | null);
		// Full capabilities (with boardColumns + settingsSchema) cost ~83 KB for 28
		// instances. The list only needs the routing fields; heavy config lives on the
		// per-instance/per-agent detail routes.
		const { boardColumns: _bc, settingsSchema: _ss, ...lightCaps } = fullCaps;
		return {
			...rest,
			...(view.displayName ? { name: view.displayName, agentName: r.name } : {}),
			// Present ONLY when pinned, so an unpinned instance answers with no `config` key at
			// all and the shipped runner's `inst.config?.runnerNode` reads undefined as before.
			...(() => {
				const pin = pins.get(r.id as string);
				return pin?.node ? { config: { runnerNode: pin.node, ...(pin.machineId ? { runnerMachineId: pin.machineId } : {}) } } : {};
			})(),
			...environmentFields(pins.get(r.id as string)?.node, environments),
			...(view.tags.length ? { tags: view.tags } : {}),
			lastActivityAt: last_activity_at ?? null,
			// The record of a disable (#1383), present only on a paused instance: when, by whom (a verified uid) and why. All three read
			// null for an instance paused by plain `pause_instance`, which asked for no record — it is shown as paused, never invented.
			...(r.status === "paused" ? { disabled: { at: disabled_at ?? null, by: disabled_by ?? null, reason: disabled_reason ?? null } } : {}),
			// A RETIRED workflow, with the owner's own replacement instances attached (#979). Present
			// only for a retired agent, so every other card is byte-identical to before — and it is on
			// THIS response because it is the one the console renders instances from and the one MCP's
			// `my_instances` passes through, which is what makes the two unable to disagree.
			...(fullCaps.retired ? { retirement: retirementView(fullCaps.retired, roster) } : {}),
			// The Gmail Job Search Scout, by the SAME rule its mailbox routes gate on (#1115,
			// `requireGmailScoutInstance`): the instance's or its agent's `source_mode`, never its tools —
			// the Application Runner declares the same two Gmail reads. Present only for a Scout.
			...(gmailScoutSourceMode(instance_config as string | null) || gmailScoutSourceMode(config as string | null) ? { sourceMode: GMAIL_SCOUT_SOURCE_MODE } : {}),
			// Present only for an Original Finder (#1616): the target of a Scout's `job.lead.original_missing` connection.
			...(finders.has(r.id as string) ? { originalFinder: true } : {}),
			// env carries the fail-closed custom-surface gate (#186) — this is the one response the
			// console renders tabs from, so it is the path that must consult it.
			capabilities: lightCaps,
		};
	});
	return c.json({ instances });
});

/**
 * How far back a CLOSED run may be and still be worth reporting on the dashboard (#815).
 *
 * Thirty days, and it bounds only the closed half — an open run is matched by `status` regardless
 * of age. A card saying "last run: failed" about something from six weeks ago is noise on a screen
 * whose job is "what is happening now"; the run itself stays readable through `/loop`.
 */
const ACTIVITY_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * What every one of my instances is DOING, in one call (#815 slice 1).
 *
 * Registered here, directly after `/my/instances` and before the first `/:instanceId/...`, for the
 * reason `/loop/queue` had to be (#788): Hono matches in order, and a literal that arrives after a
 * parameter is read as a value for it.
 *
 * THREE flat queries, whatever the instance count — runs, queue depths, and names (#923). The console previously had to call
 * `GET /v1/instances/:id/loop` per card to learn this, which is why `recent_instances` is capped at
 * a handful — at 43 instances a per-card fan-out is not a slow feature, it is a reason not to ship
 * one. The composition is pure in `lib/instance-activity.ts`; this handler only fetches.
 *
 * An instance with NO run and NO queued objective is absent from the response rather than listed
 * as idle — absence means idle, and the response stays the size of what is happening, however many
 * instances were never used.
 */
instanceRoutes.get("/my/activity", async (c) => {
	const session = await requireUser(c);
	const now = Date.now();
	// #1383: only ACTIVE instances by default. A paused (= disabled) one is not "doing" anything and has no business in a what-is-running view;
	// `?include_paused=1` brings it back. A canceled one never shows.
	const includePaused = ["1", "true", "yes"].includes((c.req.query("include_paused") ?? "").toLowerCase());

	const since = now - ACTIVITY_LOOKBACK_MS;
	const [runs, queueDepths, admissionFailures, nameRows] = await Promise.all([
		readLatestRuns(c.env, session.uid, since),
		readQueueDepths(c.env, session.uid),
		readLatestAdmissionFailures(c.env, session.uid, since),
		// Name and slug (#923): a bare id is unreadable on a roster of dozens, and `recent_instances`
		// already names each entry. One flat query over the caller's instances, whatever has activity.
		c.env.DB.prepare(
			`SELECT i.id, i.status, i.config, a.name, a.slug FROM agent_instances i JOIN agents a ON a.id = i.agent_id WHERE i.user_id = ?1`,
		)
			.bind(session.uid)
			.all<{ id: string; status: string | null; config: string | null; name: string | null; slug: string | null }>(),
	]);
	const shown = new Set((nameRows.results ?? []).filter((r) => r.status === "active" || (includePaused && r.status === "paused")).map((r) => r.id));
	const hiddenIds = new Set([...runs.map((r) => r.instanceId), ...queueDepths.keys(), ...admissionFailures.keys()].filter((id) => !shown.has(id)));
	const visibleRuns = runs.filter((r) => shown.has(r.instanceId));
	const visibleDepths = new Map([...queueDepths].filter(([id]) => shown.has(id)));
	const visibleAdmissionFailures = new Map([...admissionFailures].filter(([id]) => shown.has(id)));
	const names = new Map((nameRows.results ?? []).map((r) => [r.id, { name: instanceListName(r.config, r.name), slug: r.slug ?? null }] as const));

	// `asOf` is not decoration: every value here is time-relative, so a poll that failed and left
	// the last response on screen is indistinguishable from a fresh one without it (#291).
	const instances = composeInstanceActivity(visibleRuns, visibleDepths, now, visibleAdmissionFailures).map(({ instanceId, ...rest }) => ({
		instanceId,
		name: names.get(instanceId)?.name ?? null,
		slug: names.get(instanceId)?.slug ?? null,
		...rest,
	}));
	// `hiddenInactive`: instances with a run or queued work that were left out because they are paused or canceled — absence is explained, not silent.
	return c.json({ asOf: now, ...(hiddenIds.size ? { hiddenInactive: hiddenIds.size } : {}), instances });
});
registerDisabledInstancesRoutes(instanceRoutes); // the Disabled list (#1383) — `/my/disabled-instances`, before `/:instanceId/…`
registerFleetHistoryRoutes(instanceRoutes); // the owner-wide coding history (#1335) — `/my/coding-history`, also before `/:instanceId/…`
registerFleetRoutes(instanceRoutes); // tags + the fleet snapshot (#961) — `/my/snapshot` must precede `/:instanceId/…`

/** Register or update the local/managed runtime for my instance. */
instanceRoutes.post("/:instanceId/runtime", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	// The local runner (`pags up`) is a Pro feature — fail loudly at registration.
	await requirePro(c.env, session);

	const body = await c.req.json<RuntimeRegistrationBody & { force?: boolean }>();
	const endpointUrl = validateRuntimeEndpointUrl(body.endpointUrl);
	const tokenParts = await encodeRuntimeToken(c.env, body.token);
	const capabilities = JSON.stringify(safeCapabilities(body.capabilities));
	const placement = body.placement === "managed" ? "managed" : "local";
	const runnerVersion = String(body.runnerVersion || "").slice(0, 80);
	const runnerNode = normalizeRunnerNode(body.runnerNode);
	// Stable machine identity (#379), additive to the hostname — see lib/machine-identity.ts for
	// why the hostname could not simply be replaced. Empty for every older CLI, which then behaves
	// exactly as it does today: no id, no alias, no change.
	const machineId = normalizeMachineId(body.machineId);
	const machineNames = sanitizeMachineNames(body.machineNames);
	const bodyFields = body as unknown as Record<string, unknown>;
	await reportMachinePolicyStatus(c.env, session.uid, machineId, typeof body.autoUpdateStatus === "object" && body.autoUpdateStatus !== null
			? body.autoUpdateStatus
			: { status: body.autoUpdateStatus, latestVersion: bodyFields.latestVersion, lastAttemptAt: bodyFields.lastAttemptAt });

	// Multi-machine Coder: each machine registers as an addressable node. The legacy
	// instance_runtimes row is still updated as the default runtime for browser/apply
	// features and older clients, but Coder sessions route by their stored runner_node.
	const prevRuntime = await getRuntime(c.env, instanceId, session.uid);
	if (runnerNode) {
		// `--force` takeover: this machine claims the instance. Park sessions still marked active
		// on OTHER machines (the previous one, disconnected without ever clearing its status) so
		// they don't (a) block this machine's sessions via the one-active-per-repo index or (b)
		// leave the Coding tab dead-ending on an offline node. History is preserved (suspended,
		// not ended); the old machine's sessions resume if it reconnects. This wires up the
		// documented takeover contract — the suspend half was previously never called.
		if (body.force) {
			const suspended = await suspendSessionsFromOtherNodes(c.env, instanceId, session.uid, runnerNode).catch(() => 0);
			if (suspended) console.log(`Suspended ${suspended} session(s) from other machines (force takeover of ${runnerNode})`);
		}
		const resumed = await resumeSessionsForNode(c.env, instanceId, session.uid, runnerNode).catch(() => 0);
		if (resumed) console.log(`Resumed ${resumed} suspended session(s) on ${runnerNode}`);
		// A run parked on its machine continues now, not at its next own look (#1160) — and an answered run
		// parked on a question waits for THIS machine (#1242), so its coming back is what resumes it.
		await wakeRunnerParkedRuns(c.env, instanceId, session.uid);
		if (machineId) await wakeRunsParkedOnMachine(c.env, session.uid, machineId);
	}

	if (runnerNode) {
		await c.env.DB.prepare(UPSERT_INSTANCE_RUNTIME_NODE_SQL)
			.bind(
				instanceId,
				session.uid,
				runnerNode,
				placement,
				endpointUrl,
				tokenParts.ciphertext,
				tokenParts.dekWrapped,
				tokenParts.iv,
				tokenParts.plaintext,
				capabilities,
				runnerVersion,
				machineId || null,
			)
			.run();
		// Adopt the rows this machine left under the hostnames it used to wear, so a pin already
		// stranded on a dead name resolves again. Best-effort: a failed backfill must not fail the
		// registration — the runner would then be unreachable for a bookkeeping write.
		if (machineId && machineNames.length) {
			await claimMachineNames(c.env, session.uid, machineId, machineNames).catch(() => 0);
		}
		// A registration is exactly the signal an `unreachable` update operation (#1432) waits for:
		// the machine came back on its own and is now reporting a version. Passive and best-effort —
		// it only ever upgrades a row already terminal, and a failure here must not fail registration.
		if (runnerVersion) {
			await reconcileUnreachableUpdateOp(c.env, session.uid, runnerNode, machineId || null, runnerVersion).catch(() => false);
			// Same idea for a `scheduled` deferred update (#1456): a registration within its lease
			// window is the machine confirming it actually restarted, before the lease sweep ever runs.
			await reconcileScheduledUpdateOp(c.env, session.uid, runnerNode, machineId || null, runnerVersion).catch(() => false);
		}
	}

	// Sticky placement (#1173): another machine already serves this agent and is still connected — it keeps the default row.
	const holderNode = normalizeRunnerNode(prevRuntime?.runner_node);
	const stickyHolder = !!runnerNode && !!holderNode && holderNode !== runnerNode && !body.force && (await relayConnected(c.env, instanceId, holderNode).catch(() => false));
	if (!holdsDefaultRow(prevRuntime, runnerNode, body.force === true, stickyHolder)) {
		await c.env.DB.prepare(UPSERT_INSTANCE_RUNTIME_SQL)
			.bind(
				instanceId,
				session.uid,
				placement,
				endpointUrl,
				tokenParts.ciphertext,
				tokenParts.dekWrapped,
				tokenParts.iv,
				tokenParts.plaintext,
				capabilities,
				runnerVersion,
				runnerNode,
			)
			.run();
	}

	// A replacement default runner can't own tasks paused on the previous default,
	// but adding another Coder node should not expire work on other machines.
	if (!runnerNode || !prevRuntime?.runner_node || prevRuntime.runner_node === runnerNode) {
		await expireOrphanedRuntimeTasks(c.env, instanceId, session.uid).catch(() => undefined);
	}

	// Read back to confirm (or just return success if readback fails)
	const runtime = await getRuntime(c.env, instanceId, session.uid);
	const nodes = runnerNode ? await listRuntimeNodes(c.env, instanceId, session.uid).catch(() => []) : [];
		// #1141: with the policy, how many of this owner's other machines are mid-update — the runner waits while any are.
		// #1265: the cleanup settings ride beside it, not inside it — the update channel reads `autoUpdatePolicy` and
		// must not receive (or be confused by) the runner's cleanup report.
		const { cleanup: _cleanup, ...updatePolicy } = await getMachinePolicy(c.env, session.uid, machineId);
		const autoUpdatePolicy = { ...updatePolicy, fleetUpdating: await fleetUpdatingFor(c.env, session.uid, machineId) };
		return c.json({
			runtime: runtime ? runtimeResponse(runtime) : { instanceId, endpointUrl, placement, status: "registered" },
			nodes: runtimeNodesResponse(nodes),
			autoUpdatePolicy,
			...cleanupAnswer(await getMachinePolicy(c.env, session.uid, machineId)),
		}, 201);
});

/** Read my registered runtime without exposing its token. */
instanceRoutes.get("/:instanceId/runtime", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const runtime = await getRuntime(c.env, instanceId, session.uid);
	const nodes = await listRuntimeNodes(c.env, instanceId, session.uid).catch(() => []);
	return c.json({ runtime: runtime ? runtimeResponse(runtime) : null, nodes: runtimeNodesResponse(nodes) });
});

/**
 * Node binding: which machine this instance runs on. A platform primitive — ANY
 * agent (not just Coder) can be pinned to a specific connected node, and its runner
 * calls (chat tools, apply, coding defaults) route there. GET returns the current
 * pin + the nodes currently available to pin to.
 */
instanceRoutes.get("/:instanceId/runner-node", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const cfgRow = await c.env.DB.prepare("SELECT config FROM agent_instances WHERE id = ?1 AND user_id = ?2")
		.bind(instanceId, session.uid)
		.first<{ config: string | null }>();
	// The pin is a machine id (#1250); `runnerNode` is the hostname that machine answers to now.
	const pin = await resolveRunnerPin(c.env, session.uid, cfgRow?.config);
	const runnerNode = pin.node;
	const [nodes, displayNames] = await Promise.all([listRuntimeNodes(c.env, instanceId, session.uid).catch(() => []), machineDisplayNames(c.env, session.uid)]);
	// Machine-level liveness: which of the user's machines are running a runner AT ALL
	// (any of their instances holds a live relay socket) — the same node-level truth the
	// Terminals page shows. This lets the picker distinguish "machine offline" from
	// "machine online but THIS agent isn't attached to it" (its `pags up` was started
	// before this agent, so it never opened this instance's socket).
	const userRows = (await ownerRuntimeNodes(c.env, session.uid)).reverse();

	// Distinct MACHINES (rows sharing a `machine_id` are one, #379): this agent's own first, then the
	// owner's others, since a pin finds a carrier owner-wide (#1037). See `pinCandidates`.
	const reg = (node: string, machineId: string | null | undefined, lastSeenAt: string | null) => ({ node: normalizeRunnerNode(node), machineId: machineId ?? null, lastSeenAt });
	const machines = pinCandidates(nodes.map((n) => reg(n.runner_node, n.machine_id, n.last_seen_at)), [...userRows].reverse().map((r) => reg(r.runner_node, r.machine_id, r.last_seen_at)));
	const available = [...new Set(machines.map((n) => n.node).filter(Boolean))];
	const idsByNode = new Map<string, string[]>();
	for (const r of userRows) {
		const nn = normalizeRunnerNode(r.runner_node);
		if (!nn) continue;
		(idsByNode.get(nn) ?? idsByNode.set(nn, []).get(nn)!).push(r.instance_id);
	}
	// Every name the machine is provably known by (#949): sockets sit under the name the runner
	// CONNECTED with, which after a rename is not the one this agent registered under.
	const registrations = userRows.map((r) => ({ node: r.runner_node, machineId: r.machine_id, instanceId: r.instance_id, lastSeenAt: r.last_seen_at, version: r.runner_version }));
	const namesOf = (node: string) => namesOfMachine(node, registrations);
	const idByName = adoptableIdByName(registrations);
	// Up for ANY agent: any of its instances holds a socket under any of its names — list_runner_nodes' rule (#1055);
	// probing only the 25 oldest (instance, name) pairs read machines with later-registered agents as down.
	const machineOnline = async (names: readonly string[]): Promise<boolean> =>
		(await instanceSocketsUnder(c.env, [...new Set(names.flatMap((name) => idsByNode.get(name) ?? []))], names)).some(Boolean);

	// Report both flags per node: `connected` = THIS agent's own socket; `nodeOnline` =
	// the machine is up for any agent — each under ANY of the machine's names. Include the pinned
	// node even if this agent never registered on it, so the picker can label it correctly.
	const detailNodes = [...new Set([...available, ...(runnerNode ? [runnerNode] : [])])];
	/** The exact name THIS agent's socket was found under, per node — the pin resolution below reads it. */
	const socketName = new Map<string, string>();
	const nodesDetail = await Promise.all(
		detailNodes.slice(0, 25).map(async (node) => {
			const names = namesOf(node);
			let connected = false;
			for (const name of names) {
				if (await relayConnected(c.env, instanceId, name).catch(() => false)) {
					connected = true;
					socketName.set(node, name);
					break;
				}
			}
			const stale = staleRegistration(registrations, names);
			const machineId = idByName.get(node) ?? null;
			return {
				// The owner's name for the machine first (#1250); `node` is its current hostname, `aka` the others.
				displayName: (machineId && displayNames.get(machineId)) || null,
				machineId,
				node,
				...(names.length > 1 ? { aka: names.slice(1) } : {}),
				connected,
				// #1401: `connected` is optimistic — the LAST known pong, possibly from before a
				// freeze (see relay-do.ts's non-verified `/status`). `responsive` is a VERIFIED,
				// waited-for probe, only when there is a socket of THIS agent's to verify (`null`
				// otherwise — nothing of ours to ask). Deliberately NOT folded into `nodeOnline`,
				// which stays the any-agent signal `runner-failover.ts` reads for failover
				// candidates; this is the distinct "is it actually there right now" the issue asks
				// for — a machine can read `nodeOnline: true` while THIS agent's own socket is dead.
				responsive: connected ? await verifyRunnerResponsive(c.env, instanceId, socketName.get(node)).catch(() => false) : null,
				nodeOnline: connected ? true : await machineOnline(names),
				...runnerVersionView(freshestVersion(names, registrations)),
				// Old registration (#1114): flagged for the owner, never pruned — forget_runner_node removes one.
				...(stale ? { stale } : {}),
			};
		}),
	);
	// Where the pin ACTUALLY resolves right now (#379). A pin names a hostname, and a hostname
	// moves under the machine — so a pin can name the right MACHINE and a dead NAME at once. The
	// console has to be told, or it prints "⚠ pinned machine offline" over an agent that is
	// working. Null when the pin resolves to itself, or to nothing.
	const pinnedDetail = nodesDetail.find((d) => d.node === runnerNode);
	// Still "the pinned NAME holds no socket of this agent's", not "the machine is offline": the
	// machine reading connected under an alias (#949) is exactly the case this exists to name.
	const resolvedNode = runnerNode && pinnedDetail && socketName.get(runnerNode) !== runnerNode
		? await liveAliasForPin(c.env, instanceId, session.uid, runnerNode).catch(() => null)
		: null;
	return c.json({
		runnerNode: runnerNode || null,
		machineId: pin.machineId || null,
		displayName: (pin.machineId && displayNames.get(pin.machineId)) || null,
		// A pin set before #1250 that the migration could not tie to a machine id: it still routes by
		// that hostname. Re-pin by display name or machine id to make it survive a hostname change.
		...(pin.legacyNode ? { legacy: true } : {}),
		nodes: available,
		nodesDetail,
		resolvedNode,
		...failoverField({ pinned: runnerNode, pinnedMachineId: pin.machineId, nodes: nodesDetail, resolvedNode }), // #1179
	});
});

registerRunnerPinRoutes(instanceRoutes); // preserve the runner-node route order after extraction (#887)

/** Read which terminal session was last selected in the UI for this instance (#491) — and, beside it,
 *  the one last DRIVEN through its tools (#878), which survives the tmux session ending: `lib/terminal-record.ts`. */
instanceRoutes.get("/:instanceId/terminal-session", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const cfg = await readInstanceConfig(c.env, instanceId, session.uid);
	const target = typeof cfg.activeTerminalTarget === "string" && cfg.activeTerminalTarget ? cfg.activeTerminalTarget : null;
	return c.json({ activeTerminalTarget: target, lastTerminalTarget: lastTerminalTargetOf(cfg) ?? target });
});

/** Persist (or clear) the last-selected terminal session for this instance (#491).
 *  Mirrors the `runnerNode` pattern — a per-instance pin written to config and read back on mount. */
instanceRoutes.put("/:instanceId/terminal-session", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { activeTerminalTarget?: unknown };
	const target = typeof body.activeTerminalTarget === "string" ? body.activeTerminalTarget.trim().slice(0, 200) : "";
	if (target) await patchInstanceConfig(c.env, instanceId, session.uid, "activeTerminalTarget", target);
	else await removeInstanceConfigKey(c.env, instanceId, session.uid, "activeTerminalTarget");
	// Choosing a target is using it (#878). Clearing the CHOICE leaves the last-used one — that is DELETE /terminal-history.
	if (target) await rememberTerminalTarget(c.env, instanceId, session.uid, target);
	return c.json({ activeTerminalTarget: target || null });
});
registerTerminalHistoryRoutes(instanceRoutes); // GET/DELETE /terminal-history — the record above survives the session (#878)
registerJobEventRoutes(instanceRoutes); // POST /runtime/job-event — a runner reports a background job ended (#1736)

/** Heartbeat from user/CLI after checking the browser runtime is online. */
instanceRoutes.post("/:instanceId/runtime/heartbeat", async (c) => {
	const receivedAt = Date.now();
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	await requireRuntime(c.env, instanceId, session.uid);
		const body = (await c.req.json().catch(() => ({}))) as { runnerNode?: unknown; resources?: unknown; capabilities?: unknown; capabilityHash?: unknown; machineId?: unknown; autoUpdateStatus?: unknown; latestVersion?: unknown; lastAttemptAt?: unknown; cleanup?: unknown; cleanupNowDoneAt?: unknown };
	const node = normalizeRunnerNode(body.runnerNode);
	await recordHeartbeatReceipt(c.env, session.uid, node, body.machineId, receivedAt).catch(() => undefined);
	await updateRuntimeStatus(c.env, instanceId, session.uid, "online", node);
		const saved = await saveResourceSample(c.env, instanceId, session.uid, node, body.resources).catch(() => null); // #924, best-effort: never fails a heartbeat
		// #1264: re-judge the admission gate off the sample just stored, so coding_loop_start reads a
		// verdict no older than this heartbeat. One notification per OVERLOAD EPISODE, not per
		// rejected job — gated on the accepting → rejecting transition itself, read off the DB write.
		if (node) {
			const gate = await updateGateState(c.env, instanceId, session.uid, node, Date.now(), saved).catch(() => null);
			if (gate?.enteredOverload) {
				const rejection = rejectionFor(gate.state, node);
				if (rejection) {
					await notifyUser(
						c.env,
						session.uid,
						"runner_overloaded",
						`⚠️ ${node} is overloaded`,
						describeRejection(rejection),
						deepLinkFor({ kind: "coding-tab", instanceId }),
						{ kind: "alert", instanceId, key: `runner-overload:${node}` },
					).catch(() => undefined);
				}
			}
		}
		const machineId = normalizeMachineId(body.machineId);
		await reportMachinePolicyStatus(c.env, session.uid, machineId, typeof body.autoUpdateStatus === "object" && body.autoUpdateStatus !== null
			? body.autoUpdateStatus
			: { status: body.autoUpdateStatus, latestVersion: body.latestVersion, lastAttemptAt: body.lastAttemptAt });
		// #1265: store what the runner says about its own cleanup (bounded telemetry — it can never change the mode), then
		// answer with the mode and switches the OWNER set, and a pending "clean now". Best-effort: never fails a heartbeat.
		const policy = await getMachinePolicy(c.env, session.uid, machineId);
		await reportMachineCleanup(c.env, session.uid, machineId, policy, body.cleanup, body.cleanupNowDoneAt).catch(() => undefined);
		const { cleanup: _cleanup, ...updatePolicy } = policy;
		// What the machine can do (#1312). The full record arrives only when the runner's hash differs from the platform's;
		// validated and clamped on the way in, best-effort (never fails a heartbeat), and the answer says whether the hash is now held.
		const capabilityAnswer: { capabilitiesStored?: true; capabilitiesWanted?: true } = {};
		if (machineId) {
			if (body.capabilities) await upsertMachineCapabilities(c.env, session.uid, machineId, body.capabilities).catch(() => undefined);
			if (typeof body.capabilityHash === "string") {
				const held = await storedCapabilityHash(c.env, session.uid, machineId).catch(() => null);
				if (held === body.capabilityHash) capabilityAnswer.capabilitiesStored = true;
				else capabilityAnswer.capabilitiesWanted = true;
			}
		}
		return c.json({ success: true, status: "online", ...capabilityAnswer, autoUpdatePolicy: { ...updatePolicy, fleetUpdating: await fleetUpdatingFor(c.env, session.uid, machineId) }, ...cleanupAnswer(await getMachinePolicy(c.env, session.uid, machineId)) });
});

/** R2 key for a voice turn's saved audio (owner-scoped path). */
const voiceAudioKey = (userId: string, instanceId: string, turnId: string) =>
	`voice-audio/${userId}/${instanceId}/${turnId}`;
const cleanTurnId = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);

/** Save a voice turn's raw audio so it can be replayed later (double-tap the message). */
instanceRoutes.put("/:instanceId/voice-audio/:turnId", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const turnId = cleanTurnId(c.req.param("turnId"));
	if (!turnId) return c.json({ error: "bad turnId" }, 400);
	const body = await c.req.arrayBuffer();
	if (!body.byteLength) return c.json({ error: "empty audio" }, 400);
	if (body.byteLength > 5 * 1024 * 1024) return c.json({ error: "audio too large (max 5MB)" }, 400);
	const contentType = c.req.header("content-type") || "audio/webm";
	await c.env.STORAGE.put(voiceAudioKey(session.uid, instanceId, turnId), body, {
		httpMetadata: { contentType },
	});
	return c.json({ ok: true, turnId });
});

/** Fetch a saved voice turn's audio (owner-only) — the console plays it on replay. */
instanceRoutes.get("/:instanceId/voice-audio/:turnId", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const turnId = cleanTurnId(c.req.param("turnId"));
	const obj = await c.env.STORAGE.get(voiceAudioKey(session.uid, instanceId, turnId));
	if (!obj) return c.json({ error: "not found" }, 404);
	return new Response(obj.body, {
		headers: {
			"Content-Type": obj.httpMetadata?.contentType || "audio/webm",
			"Cache-Control": "private, max-age=31536000",
		},
	});
});

/** Read voice settings for hands-off mode. */
instanceRoutes.get("/:instanceId/voice-settings", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const cfg = await readInstanceConfig(c.env, instanceId, session.uid);
	// Still `voiceSettings`, still the fully-resolved object: `getVoiceConfig` in
	// packages/sdk/src/voice/config.ts reads exactly that key, so the SDK, the console chat and
	// coder-web all keep working unchanged while resolution moves server-side.
	return c.json(await voiceSettingsBody(c.env, instanceId, session.uid, cfg));
});

/**
 * The voice-settings response, identical from GET, PUT and DELETE so the panel never repaints
 * differently depending on which one it just called.
 *
 * `voiceSettings` carries two READ-ONLY companions to `vocabulary`, inside the same object because
 * that is the object the SDK and the shared `VoiceFields` control both already receive. Neither is
 * a setting and neither survives a write — `sanitizeVoiceSettings` builds a fresh object from the
 * fields it knows, so an echo of either back through PUT is dropped rather than persisted.
 *
 *   inheritedVocabulary — your ACCOUNT words, which apply here AS WELL AS this agent's. Rendering
 *     them is what makes the union visible, since every other control on that panel overrides.
 *   derivedVocabulary — what the platform already knows (see `deriveVoiceVocabulary`). Delivered
 *     here rather than assembled in the console because this response is re-fetched on every mic
 *     start, so attaching a repo changes the NEXT turn's bias (#372).
 */
async function voiceSettingsBody(env: Env, instanceId: string, userId: string, cfg: Record<string, unknown>) {
	const { effective, hasOverride, accountVocabulary } = await effectiveVoice(env, instanceId, userId, cfg);
	return {
		voiceSettings: {
			...effective,
			inheritedVocabulary: accountVocabulary,
			derivedVocabulary: await deriveVoiceVocabulary(env, instanceId, userId),
		},
		hasOverride,
	};
}

// The unified run trace — the legacy window and the keyset walk over retained history (#1090). Registered
// HERE, where its handler used to be, so the route order the contract test pins is unchanged.
registerTraceRoutes(instanceRoutes); // the unified run trace: legacy window + the keyset walk over retained history (#1090)

/**
 * Resolve what this agent ACTUALLY uses: account defaults, then this instance's override if it has
 * one, then a declared `voiceLanguage` setting on top of the language.
 *
 * `hasOverride` is presence, not value equality — an override whose fields happen to match your
 * defaults is still an override, and the console's "follows your account / Override for this agent" row has to
 * show what the user chose, not what the numbers came out as.
 */
async function effectiveVoice(
	env: Env,
	instanceId: string,
	userId: string,
	cfg: Record<string, unknown>,
): Promise<{ effective: VoiceSettings; hasOverride: boolean; accountVocabulary: string[] }> {
	const row = await env.DB.prepare("SELECT preferences FROM users WHERE id = ?1")
		.bind(userId)
		.first<{ preferences: string | null }>();
	const account = parseAccountPreferences(row?.preferences);
	const override = cfg.voiceSettings;
	const hasOverride = override !== undefined && override !== null;
	// The declared language (Language Buddy's `target_language`) read LIVE from the agent's schema
	// + this instance's settings — never from a stored copy, which is what used to go stale.
	const schema = await settingsSchemaForInstance(env, instanceId, userId).catch(() => []);
	const values = resolveSettingsValues(schema, cfg.settings as Record<string, unknown> | undefined);
	const declared = schema.find((f) => f.voiceLanguage);
	const declaredLanguage = declared && typeof values[declared.id] === "string" ? String(values[declared.id]) : undefined;
	return {
		effective: resolveVoice(account.voice, hasOverride ? override : undefined, declaredLanguage),
		hasOverride,
		accountVocabulary: account.voice?.vocabulary || [],
	};
}

/**
 * Write a per-agent voice override. Sanitized against the ACCOUNT default, so a partial body keeps
 * the rest of your preferences instead of snapping unspecified fields back to platform defaults.
 */
instanceRoutes.put("/:instanceId/voice-settings", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
	// Strict on write: a caller asking for a provider we don't know must be told, not quietly
	// given "browser". The sanitizer stays lenient because it also parses stored rows.
	const bad = unknownVoiceField(body);
	if (bad) throw new HttpError(400, bad);
	const row = await c.env.DB.prepare("SELECT preferences FROM users WHERE id = ?1")
		.bind(session.uid)
		.first<{ preferences: string | null }>();
	const account = parseAccountPreferences(row?.preferences);
	// Everything seeds from your account EXCEPT the vocabulary, which seeds from this agent's own
	// current list — see `overrideVoiceBase`. A union that snapshots the thing it unions with is
	// not a union, and the snapshot is invisible from the panel that made it.
	const existing = await readInstanceConfig(c.env, instanceId, session.uid);
	const settings = sanitizeVoiceSettings(body, overrideVoiceBase(account.voice, existing.voiceSettings));
	await patchInstanceConfig(c.env, instanceId, session.uid, "voiceSettings", settings);
	// Resolve against the config AS WRITTEN, not the copy read beforehand. The patch now goes
	// straight to SQL without mutating a local blob, so resolving off the pre-write read would
	// echo the OLD override back — the panel would show your previous speed after saving a new one.
	return c.json(await voiceSettingsBody(c.env, instanceId, session.uid, { voiceSettings: settings }));
});

/** "Use my defaults" — drop the override entirely. Absence is what the resolver reads. */
instanceRoutes.delete("/:instanceId/voice-settings", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	await removeInstanceConfigKey(c.env, instanceId, session.uid, "voiceSettings");
	// Resolve against an EMPTY override — that is the state just written, and "use my defaults"
	// must report the account default, not the override it has just deleted.
	return c.json(await voiceSettingsBody(c.env, instanceId, session.uid, {}));
});

/** Rename this instance (per-instance display name — distinguishes multiple
 *  instances of the same agent on the dashboard). Empty name = back to the agent's.
 *  Gated on `requireOwnedInstance`, not the `readInstanceConfig` it discarded (#350): that
 *  answers `{}` for a row that is not yours exactly as for an owned instance with no config, so
 *  it could not tell them apart and never threw. The writes bind `user_id` — nothing crossed
 *  tenants — but a stranger got `200 {"name":…}` for an UPDATE matching zero rows, and a route
 *  must not report success for work it did not do. */
instanceRoutes.put("/:instanceId/name", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
	const name = displayNameFrom(body.name);
	await requireOwnedInstance(c.env, instanceId, session.uid);
	if (name) await patchInstanceConfig(c.env, instanceId, session.uid, "displayName", name);
	else await removeInstanceConfigKey(c.env, instanceId, session.uid, "displayName");
	return c.json({ name: name || null });
});

/** Resolve the agent's declared settings schema for an OWNED instance (404 if not yours). */
async function settingsSchemaForInstance(env: Env, instanceId: string, userId: string) {
	const row = await env.DB.prepare(
		`SELECT a.slug, a.category, a.config FROM agent_instances i
		 JOIN agents a ON a.id = i.agent_id
		 WHERE i.id = ?1 AND i.user_id = ?2`,
	)
		.bind(instanceId, userId)
		.first<{ slug: string | null; category: string | null; config: string | null }>();
	if (!row) throw new HttpError(404, "Instance not found");
	return agentCapabilities(row).settingsSchema ?? [];
}

/** Read this instance's typed agent settings (values merged over schema defaults).
 *  `fields` is included so the Settings tab never depends on a stale instance cache. */
instanceRoutes.get("/:instanceId/settings", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	const schema = await settingsSchemaForInstance(c.env, instanceId, session.uid);
	const cfg = await readInstanceConfig(c.env, instanceId, session.uid);
	return c.json({ settings: resolveSettingsValues(schema, cfg.settings), fields: schema });
});

/** Save typed agent settings (patch semantics — only sent fields change). A field
 *  declared `voiceLanguage: true` also updates the instance's voice-settings
 *  language, so STT/TTS follow the chosen language automatically. */
instanceRoutes.put("/:instanceId/settings", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	const schema = await settingsSchemaForInstance(c.env, instanceId, session.uid);
	if (!schema.length) throw new HttpError(400, "This agent has no settings");
	const body = (await c.req.json().catch(() => ({}))) as { settings?: unknown };
	const refused = settingsPatchRefusal(schema, body.settings);
	if (refused) throw new HttpError(400, refused);
	const cfg = await readInstanceConfig(c.env, instanceId, session.uid);
	const result = applySettingsPatch(schema, cfg.settings, body.settings);
	// A field declared `voiceLanguage: true` is NOT copied into voiceSettings any more (#211).
	// Writing it here made a stored duplicate of a declared value: change the setting and the old
	// language lingered until something re-saved, and — now that presence of `voiceSettings` marks
	// an agent as "customised" — merely picking a language would have silently flipped the agent
	// off your account defaults. `resolveVoice` applies it live from the declared setting instead.
	//
	// Patching just `$.settings` (#231) also means a settings save can no longer clobber
	// `voiceSettings` itself, which sits in the same blob and is written by a different route.
	await patchInstanceConfig(c.env, instanceId, session.uid, "settings", result.settings);

	// ── A settings field does NOT get to create or move a repo row (#411)
	//
	// `attachSettingRepo` used to run here: a `repo` setting on a coding agent created a
	// `coding_repos` row, once, if the instance had none. It was added for a real gap (#157/#182 —
	// you named the repo an agent owned and it still had none, so a delegated goal was refused with
	// "no repository yet"), and it is exactly HALF a wire, which turned out to be worse than none.
	//
	// It fired on create and never again. So the second edit — the one an owner makes because the
	// first path was wrong — was stored faithfully in `config.settings.repo` and read by nothing,
	// while every tool went on reading `coding_repos.workdir`. That is the whole of the reported
	// bug: "I updated it, but it is still using the old one." Both halves were true.
	//
	// Removed rather than finished. A mirror is a second place the same fact is written down; it
	// needs a sync, and a sync that can fail is a disagreement waiting to happen. `settings.repo`
	// was declared on ONE agent (`coder-repo`, migration 0063) and migration 0101 takes it off;
	// the repo row is the single home for a repo's address, and #410 makes that address editable
	// where the repo actually lives — the Coding tab's repo settings sheet.
	//
	// Stored `settings.repo` values are left ORPHANED on purpose. They were never validated and at
	// least one of them is wrong, so adopting one into `workdir` would install a broken path as
	// though somebody had chosen it — the false claim #405 spent a ticket removing.

	return c.json({ settings: resolveSettingsValues(schema, result.settings) });
});

/** Probe a registered runtime's health and capabilities through PAGS. */
instanceRoutes.get("/:instanceId/runtime/status", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	// Resolve the LIVE, pin-aware node first (#238). `requireRuntime` reads the single default
	// row, which the newest `pags up` overwrites and which is never cleared on disconnect — so
	// on a multi-machine account this route reported a machine that had gone away, and then
	// asked relayConnected about THAT node. The dot the user sees was derived from a row that
	// had no relationship to what is actually connected. Fall back to the default row only to
	// describe a registration that exists but is not live.
	const liveRuntime = await getLiveRuntime(c.env, instanceId, session.uid);
	const runtime = liveRuntime ?? (await requireRuntime(c.env, instanceId, session.uid));

	// A runner heartbeats every 30s (updateRuntimeStatus → "online"). If it was seen
	// in the last ~90s it's live, so a transient live-probe failure (the tunnel URL
	// just rotated on a `pags up` restart, a momentary blip) must NOT flip it offline:
	// getRunnerConn gates work on status != 'offline', so a destructive probe would
	// knock out coding/apply and flash "not connected" while the runner is actually fine.
	const recentlySeen = heartbeatFresh(runtime.last_seen_at);

	try {
		const [healthRes, capabilitiesRes] = await Promise.all([
			callRuntime(c.env, runtime, "/health", {}, { timeoutMs: RUNTIME_PROBE_TIMEOUT_MS }), // #1167: bounded — a wedged runtime must not hold this call for the relay's 120s
			callRuntime(c.env, runtime, "/capabilities", {}, { timeoutMs: RUNTIME_PROBE_TIMEOUT_MS }),
		]);
		const health = await healthRes.json().catch(() => ({}));
		const capabilities = await capabilitiesRes.json().catch(() => ({}));
		const online = healthRes.ok && capabilitiesRes.ok;
		// Persist offline only when the probe fails AND the heartbeat has gone stale.
		const effective = online || recentlySeen ? "online" : "offline";
		// Scoped to the machine we actually probed (#587). `runtime` here is the LIVE node's row
		// whenever there is one, and `getLiveRuntime` returns a row from `instance_runtime_nodes` —
		// so a node-less write recorded THIS machine's probe result on the shared row, which names
		// whichever machine registered last, and never on the probed machine's own row. That is the
		// same two-machine blend from the other direction, and it is also why the per-node table had
		// no `offline` writer at all (#570): the one call site that passed a node passed "online".
		await updateRuntimeStatus(c.env, instanceId, session.uid, effective, runtime.runner_node);
		// Echo what that write left, never `now` unconditionally — an always-fresh stamp makes
		// `heartbeatFresh` true by construction, which is how this route bypassed the derivation and
		// became the one call that could not report a machine offline. `d1Timestamp` and NOT
		// `toISOString`: an ISO stamp parses to NaN in `heartbeatFresh` (see its doc), so it would
		// publish `offline` for the machine this probe just reached (#587).
		const seenAt = effective === "online" ? d1Timestamp() : runtime.last_seen_at;
		// #380: liveness is the PIN-AWARE answer or nothing. This used to ask `relayConnected`
		// about `runtime.runner_node` — which, once `getLiveRuntime` returned null, is the FALLBACK
		// row's node, a machine the pin excludes. So the pin-blind question overrode the pin-aware
		// one and the endpoint whose job is "is this agent's runner up" answered "Connected." for
		// an agent that could not reach a runner at all. `getLiveRuntime` is itself relay-checked
		// (via `getBoundRunnerConn`), so its result IS the live check — no second probe, and no
		// route by which a node the pin excludes can contribute to this boolean.
		const relayIsConnected = Boolean(liveRuntime);
		// Only when it is NOT attached, and only to DESCRIBE: which machine is actually up, so the
		// sentence below can name it instead of prescribing a command the user is already running.
		const pinnedNode = liveRuntime ? "" : (await resolveRunnerPin(c.env, session.uid, instance.config)).node;
		const liveNodeExcludedByPin = pinnedNode
			? await liveNodeIgnoringPin(c.env, instanceId, session.uid).catch(() => null)
			: null;
		// Say WHY when it isn't attached (#237). The console previously had only a boolean, so a
		// machine that is demonstrably alive with one agent detached rendered as an unexplained
		// amber dot — the CLI knew the reason and the remedy and printed both to a terminal
		// nobody was watching.
		//
		// THIRD construction site for `diagnoseAttachment` (#468) — a direct call on purpose: the
		// liveness and the pin are already resolved above, so going through `describeFacts` would
		// re-probe the relay and swap this row's `last_seen_at` for a different fact. A sixth input
		// to the diagnosis must be added HERE as well as in the two adapters.
		const attachment = diagnoseAttachment({
			hasRuntimeRow: true,
			relayConnected: relayIsConnected,
			lastSeenAt: runtime.last_seen_at,
			pinnedNode,
			liveNodeExcludedByPin,
		});
		// #1032: heartbeat/relay/health/eligibility apart; a fresh heartbeat no longer passes a failed probe as online.
		const view = runnerStatusView({ registered: true, lastSeenAt: runtime.last_seen_at, heartbeatFresh: recentlySeen, relayConnected: relayIsConnected, ...healthOfResponse(healthRes.ok, health) });
		return c.json({
			runtime: runtimeResponse({ ...runtime, status: view.status === "unresponsive" ? view.status : effective, last_seen_at: seenAt }),
			statusView: view,
			health,
			capabilities,
			relay: {
				connected: relayIsConnected,
				// The node the answer is ABOUT: the live one when there is one, else the pin — never
				// the fallback row's machine, which is what made "Connected." name the wrong laptop.
				runnerNode: (liveRuntime?.runner_node || pinnedNode || runtime.runner_node) || null,
				live: Boolean(liveRuntime),
			},
			attachment,
		});
	} catch (error) {
		// Probe threw (network blip). A recently-seen runner stays online — don't clobber it.
		if (recentlySeen) {
			const statusView = runnerStatusView({ registered: true, lastSeenAt: runtime.last_seen_at, heartbeatFresh: true, relayConnected: Boolean(liveRuntime), ...healthOfError(error) });
			return c.json({ runtime: runtimeResponse({ ...runtime, status: "online" }), statusView, transient: true });
		}
		// Same node scope as the success path (#587): the machine we failed to reach is the one
		// being marked down, not whichever machine happens to own the shared row.
		await updateRuntimeStatus(c.env, instanceId, session.uid, "offline", runtime.runner_node);
		return c.json({
			runtime: runtimeResponse({ ...runtime, status: "offline" }),
			error: error instanceof Error ? error.message : String(error),
		}, 502);
	}
});

// ── Human takeover relay (console ⇄ PAGS ⇄ runner, through the tunnel) ──────

// Human-takeover proxies, Special Instructions, learned tips, and the ask-and-hold
// input channel live in instances-apply.ts to keep this file focused.
registerApplyRoutes(instanceRoutes);
registerOperatorManualRoutes(instanceRoutes); // the owner's manual + its generated operating guide (#739, #1109)
registerBehaviourRoutes(instanceRoutes);
// Which notifications this agent may send the owner, per event and channel (#992).
registerInstanceNotificationRoutes(instanceRoutes);
// The generated connection guide (#772) — its own module because it is derived state with a
// renderer of its own, and this file is already at its size pin.
registerGuideRoutes(instanceRoutes);
registerConsoleLinkRoutes(instanceRoutes); // a precise console URL for an agent to hand over (#938)
registerPermissionRequestRoutes(instanceRoutes); // durable owner permission recovery (#1009)
registerLocalBrowserRoutes(instanceRoutes); // local CLI browser research: settings, consent, runs (#945)
registerBrowserVerificationRoutes(instanceRoutes); // a declared local browser turned on per instance, eligible machines (#1031)
registerBrowserTakeoverRoutes(instanceRoutes); // durable takeover states before any remote control is shown (#1031)
registerBrowserEvidenceRoutes(instanceRoutes);
registerBrowserArtifactRoutes(instanceRoutes); // replay screenshots of browser runs, owner-only, by subject (#1063)
registerGmailScoutRoutes(instanceRoutes); // read-only Gmail alert ingestion into this Scout's private leads (#995)
registerCoderBrainRoutes(instanceRoutes); // the coder brain switch + product-owner triage reports (#1025, #1027)
registerInstanceDescriptionRoutes(instanceRoutes); // one secret-safe runtime projection for MCP / Console (#1002)
registerRunnerAttachRoutes(instanceRoutes); // the remote `pags up --force`, for one agent (#856)
registerRunnerSetupRoutes(instanceRoutes); // the local coding runner setup checklist (#868)
registerNativeRoutes(instanceRoutes); // the local_native machine preflight (#1057)
registerBrowserSettingsRoutes(instanceRoutes);
registerWebExtractDiagnosticRoutes(instanceRoutes);
registerWebsiteAccessRoutes(instanceRoutes);
registerBrowserModeRoutes(instanceRoutes);
registerBrowserScreenshotsRoutes(instanceRoutes); // the owner's browser-screenshot switch (#1064)
registerBrowseRoutes(instanceRoutes);
registerTranslationRoutes(instanceRoutes);
registerFileUploadRoutes(instanceRoutes);
// The connector bindings (#402, #447) — the subscriber's half of a creator-declared ceiling
// (`/terminal-target`, `/tmux-session`), the same shape as the `/runner-node` pin above and mounted
// from its own module for the same reason the others are: this file is already at its size pin.
registerConnectorBindingRoutes(instanceRoutes);
// Deployment / build status for any instance — the Operator counterpart to the Coder Build Status
// panel (#488). Mounted from its own module to keep this file at its size pin.
registerDeployStatusRoutes(instanceRoutes);
// Owner-initiated seed-personality resync (#496 AC2). Mounted from its own module.
registerIdentityResyncRoutes(instanceRoutes);
registerJobLeadRoutes(instanceRoutes); // explicit human job-lead triage → durable connection handoff (#955)
registerOriginalFinderRoutes(instanceRoutes); // lead with no original posting → research it on the owner's runner (#1608)
registerApplicationTailorRoutes(instanceRoutes); // approved lead → local tailored résumé + cover letter → materials_ready (#956)
registerApplicationRunnerRoutes(instanceRoutes); // materials_ready → local CLI fills the application under a bounded write policy (#957)
registerJobsPipelineRoutes(instanceRoutes); // the runs against the Jobs queue, and the one-off move of the legacy applications into Jobs (#1772)

/** Remove my registered runtime. */
instanceRoutes.delete("/:instanceId/runtime", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const runnerNode = normalizeRunnerNode(c.req.query("node"));
	if (runnerNode) {
		await c.env.DB.prepare(
			"DELETE FROM instance_runtime_nodes WHERE instance_id = ?1 AND user_id = ?2 AND runner_node = ?3",
		)
			.bind(instanceId, session.uid, runnerNode)
			.run();
		return c.json({ success: true });
	}
	await c.env.DB.prepare(
		"DELETE FROM instance_runtime_nodes WHERE instance_id = ?1 AND user_id = ?2",
	)
		.bind(instanceId, session.uid)
		.run();
	await c.env.DB.prepare(
		"DELETE FROM instance_runtimes WHERE instance_id = ?1 AND user_id = ?2",
	)
		.bind(instanceId, session.uid)
		.run();
	return c.json({ success: true });
});

/**
 * The board/ticket surface, the conversation and the instance knowledge base are registered from
 * sibling modules (#305) — and deliberately from HERE, the positions their route blocks occupied,
 * rather than gathered with the five calls above. Hono matches in registration order, so moving a
 * block past a sibling pattern is a behaviour change even when the route SET is unchanged; keeping
 * the calls in place is what makes the resolved surface identical to the file they came out of.
 * `instances.contract.test.ts` pins the ordered table, so this cannot be tidied by accident.
 */
registerTaskRoutes(instanceRoutes);
registerTaskActionRoutes(instanceRoutes); // a card's ordered action log, every task type (#1108)
// Board order is run order (#1097): placing a card, beside the board writes above.
registerBoardOrderRoutes(instanceRoutes);
registerBoardProjectionRoutes(instanceRoutes); // #1698
registerRuntimeBuilderRoutes(instanceRoutes);
registerChatRoutes(instanceRoutes);
registerKnowledgeRoutes(instanceRoutes);
// Pause / resume (#825) — the reversible lifecycle beside the cancel below.
registerInstanceLifecycleRoutes(instanceRoutes);

/**
 * Cancel subscription / deactivate instance. Two writes answering DIFFERENT questions (#669):
 * `agent_instances.status` is per instance and is the only per-instance authority (#649); the
 * `subscriptions` row is keyed `(agent_id, user_id)`, shared by every instance of that agent, and
 * so is retired only when this cancel takes the last live one — `lib/subscription-standing.ts`.
 */
instanceRoutes.post("/:instanceId/cancel", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");

	const instance = await c.env.DB.prepare(
		"SELECT id, agent_id FROM agent_instances WHERE id = ?1 AND user_id = ?2",
	)
		.bind(instanceId, session.uid)
		.first<InstanceRow>();
	if (!instance) throw new HttpError(404, "Instance not found");

	await c.env.DB.batch([
		c.env.DB.prepare(
			`UPDATE agent_instances SET status = 'canceled', updated_at = datetime('now') WHERE id = ?1`,
		).bind(instanceId),
		c.env.DB.prepare(retireSubscriptionSql()).bind(instance.agent_id, session.uid, instanceId),
	]);

	return c.json({ success: true });
});
