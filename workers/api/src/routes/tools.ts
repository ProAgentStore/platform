import { reconcileRunWithSession, sessionFactsFor } from "../lib/coding-run-session.js";
import { Hono } from "hono";
import { instanceGateView } from "../lib/machine-thresholds.js";
import { HttpError, requireUser } from "../lib/auth.js";
import { requirePro } from "../lib/billing.js";
import { requireOwnedInstance } from "./instances-runtime.js";
import { agentTypeMismatch } from "./agent-type-tools.js";
import { listConnectorAccounts, pinnedAccountsFrom, resolveConnectorAccount } from "../lib/connector-accounts.js";
import { APP_ACCOUNT_CHOICE, appConnectorAccounts } from "../lib/connectors/app-accounts.js";
import { getRegistryTool, runRegistryTool } from "../lib/tool-registry.js";
import { agentLacksTool, DISABLED_TOOLS_KEY, explainRefusal, instanceToolPolicy, projectToolListing, readDisabledTools } from "../lib/instance-tool-policy.js";
import { builtinToolRouteRefusal } from "../lib/builtin-tool-policy.js";
import { patchInstanceConfig } from "../lib/instance-config.js";
import { type ConsentMode, consentModeFor, ensureConsent, hasConsent, listConsents, revokeConsent, setConsent } from "../lib/connector-consent.js";
import { instanceMcpConnectionLink } from "../lib/console-links.js";
import { ALL_TOOLS, isDestructiveToolName, listMcpConsents, normalizeMcpEndpoint, revokeMcpConsent, setMcpConsent } from "../lib/mcp-consent.js";
import { CONNECTORS, getConnector } from "../lib/connectors/registry.js";
import { instanceConnectorPolicy } from "../lib/instance-connector-access.js";
import { connectorClient } from "../lib/connectors/client.js";
import { probeMcpEndpoint, probeMcpSurface } from "../lib/connectors/mcp.js";
import { discoverAuthServer } from "../lib/connectors/discovery.js";
import { connectionStatusFor, parseToolCatalog, summarizeConnection, summarizeSurface, summarizeTools, type McpConnectionReport } from "../lib/mcp-connection.js";
import { replaceMcpToolCatalog } from "../lib/mcp-tool-catalog.js";
import { describeAnswer, inputClosedNotice, mergeElicitedArgs, validateElicitationAnswer } from "../lib/mcp-elicitation.js";
import { claimMcpInputRequest, listMcpInputRequests, purgeExpiredMcpInputRequests, readMcpInputRequest } from "../lib/mcp-input-requests.js";
import { logEvent } from "../lib/events.js";
import { redactSecrets } from "../lib/redact.js";
import {
	adoptLegacyMcpCredential,
	deleteMcpCredential,
	discardLegacyMcpCredential,
	hasLegacyMcpCredential,
	listMcpAccounts,
	renameMcpAccount,
	listMcpCredentials,
	pinnedMcpAccountsFrom,
	resolveMcpAccount,
	saveMcpCredential,
	type McpAuthMode,
} from "../lib/mcp-credentials.js";
import { startPipelineRun } from "../lib/pipeline-run-start.js";
import { pipelineDefForKey, validatePipeline, type PipelineDef } from "../lib/pipeline.js";
import { pipelineDeclarationError } from "../lib/pipeline-tool-policy.js";
import { listRuns } from "../lib/pipeline-runs.js";
import { listConnections, createConnection, deleteConnection, setConnectionEnabled } from "../lib/connections.js";
import { listDeliveries, replayDelivery } from "../lib/connection-deliveries.js";
import { listSupervision, createSupervision, deleteSupervision, setSupervisionDirection, setSupervisionEnabled } from "../lib/supervision.js";
import { delegationDenial } from "../lib/supervision-capability.js";
import { answersPendingFor, countLoopRuns, getLoopRun, pageLoopRuns, requestCancel } from "../lib/agent-loop-store.js";
import { autoPickupStatus } from "../lib/auto-pickup.js";
// The run verdict, imported rather than re-derived — see `withHealth` (#580 AC3).
import { runHealth, waitClause } from "../lib/work-report.js";
import { loopDriverFor, pickLoopRepo, startRefusalIsWaitable } from "../lib/loop-drivers.js";
import { listRepos } from "../lib/coding-store.js";
import { dispatchLoopStartReceipt, getLoopStart, loopStartsPage } from "../lib/loop-start-receipts.js";
import { cursorParam } from "../lib/keyset-cursor.js";
import { recoverPolicyRefusal } from "../lib/instance-permission-recovery.js";
import { clientClaimFrom, trackStartOutcome } from "../lib/objective-lifecycle.js";
import { findDuplicateObjective } from "../lib/objective-dedupe.js";
import { BUSY_NEXT, describeBusyHolder } from "../lib/loop-busy.js";
import { instanceRepoCi } from "../lib/repo-ci-health.js";
import { REPAIR_RUN_OBJECTIVE } from "../lib/repo-sync-gate.js";
import { backingOffAhead, enqueueObjective } from "../lib/objective-queue.js";
import { approvalToRecord, liveIssueClosedRefusal, startIssueFor } from "../lib/start-idempotency.js";
import { registerLoopQueueRoutes } from "./loop-queue-routes.js";
import { registerLoopContinueRoutes } from "./loop-continue-routes.js";
import { readLoopPresets, writeLoopPresets } from "../lib/loop-presets-store.js";
import { capabilitiesForInstance } from "../lib/agent-capabilities.js";
import { sanitizeMaxIterations } from "../lib/agent-loop.js";
import { clampIterations, codingDefaultView, DEFAULT_CODING_ITERATIONS, effectiveMaxObjectiveChars, MAX_CONFIGURABLE_ITERATIONS, objectiveCapView, objectiveTooLong, resolveCodingIterations } from "../lib/loop-limits.js";
import { readLoopLimits, writeLoopLimits } from "../lib/loop-limits-store.js";
import { fallbackModelProblem, providerRetryView } from "../lib/provider-retry.js";
import { listQuestionDecisions, parseQuestionsPolicy } from "../lib/question-policy.js";
import { openBudget, resolveAccountCeilings } from "../lib/delegation-budget-store.js";
import { delegateToInstance } from "../lib/delegate-instance.js";
import type { TriggerAction } from "../lib/triggers.js";
import { coerceListFields, validateAgainstSchema } from "../lib/json-schema-validate.js";
import type { Env } from "../types.js";

/**
 * Generic connector/registry tool surface (issue #87). The SAME tools the agent
 * runtime dispatches (agent-think → runRegistryTool) are callable directly here and,
 * via a thin MCP proxy, over MCP — so a connector tool is defined once and usable
 * everywhere. Owner-scoped; tools run with the owner's own connector auth.
 */
export const toolRoutes = new Hono<{ Bindings: Env }>();

/**
 * GET /v1/instances/:id/connector-accounts — which of the owner's accounts this agent uses (#715).
 *
 * Returns, per connector the owner holds a credential for, the accounts available and the one
 * this instance is pinned to. `pinned: null` with more than one account is the state that makes
 * every call to that connector refuse — reported here so a console can show it as a decision
 * waiting, rather than leaving it to surface as a tool error mid-conversation.
 */
toolRoutes.get("/:id/connector-accounts", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const pinned = pinnedAccountsFrom(instance.config ? JSON.parse(instance.config) : {});

	const out: Array<Record<string, unknown>> = [];
	for (const connector of CONNECTORS) {
		// #1080: an `app` connector (GitHub) lists its installation bindings, chosen by the repository's owner.
		const appAccounts = await appConnectorAccounts(c.env, session.uid, connector);
		const accounts = appAccounts ?? (await listConnectorAccounts(c.env, session.uid, connector.id));
		if (accounts.length === 0) continue;
		if (appAccounts) {
			out.push({ connector: connector.id, label: connector.label, accounts: accounts.map((a) => ({ accountId: a.accountId, label: a.label, connectedAt: a.connectedAt })), pinned: null, resolves: null, chosenBy: "repository_owner", blocked: null, note: APP_ACCOUNT_CHOICE });
			continue;
		}
		const choice = pinned[connector.id];
		const resolved = resolveConnectorAccount(accounts, choice, connector.label);
		out.push({
			connector: connector.id,
			label: connector.label,
			accounts: accounts.map((a) => ({ accountId: a.accountId, label: a.label, connectedAt: a.connectedAt })),
			pinned: choice ?? null,
			// What a call would do right now, without making one.
			resolves: resolved.ok ? resolved.account.accountId : null,
			blocked: resolved.ok ? null : { reason: resolved.reason, message: resolved.message },
		});
	}
	return c.json({ connectors: out });
});

/**
 * PUT /v1/instances/:id/connector-accounts — pin this agent to one of the owner's accounts.
 *
 * Body `{ connector, accountId }`. A null/empty `accountId` clears the pin, which returns the
 * instance to "resolve automatically" — fine with one account connected, and a refusal with
 * several, which is the honest state rather than a silent revert to a default.
 *
 * The account must be one the OWNER already holds: this route chooses among existing
 * credentials and can never establish one. That is the line #355 drew — connect and disconnect
 * belong to the account page, and an instance picks from what the account has.
 */
toolRoutes.put("/:id/connector-accounts", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { connector?: string; accountId?: string | null };
	const connectorId = (body.connector ?? "").trim();
	if (!connectorId) throw new HttpError(400, "connector required");
	const connector = getConnector(connectorId);
	if (!connector) throw new HttpError(404, `Unknown connector "${connectorId}"`);
	if (connector.auth === "app") throw new HttpError(400, APP_ACCOUNT_CHOICE);

	const requested = (body.accountId ?? "").trim();
	if (requested) {
		const accounts = await listConnectorAccounts(c.env, session.uid, connectorId);
		if (!accounts.some((a) => a.accountId === requested)) {
			// Refused at write time rather than stored and discovered at run time — a pin to an
			// account that does not exist is the stale-pin failure, created deliberately.
			throw new HttpError(400, `You have no ${connector.label} account "${requested}" connected.`);
		}
	}

	const accountsMap = { ...pinnedAccountsFrom(instance.config ? JSON.parse(instance.config) : {}) };
	if (requested) accountsMap[connectorId] = requested;
	else delete accountsMap[connectorId];
	await patchInstanceConfig(c.env, instance.id, session.uid, "connectorAccounts", accountsMap);
	return c.json({ success: true, connector: connectorId, pinned: requested || null });
});

/**
 * GET /v1/instances/:id/tools — EVERY tool this instance could run, with its verdict on each.
 *
 * Returns the full list rather than only the runnable ones: "what can this agent do" is only answerable
 * if the answer also says what it can't and why. Each entry carries `allowed`, `disabled` and `reason` —
 * plus `writeConsent` (#351), the separate #90 gate that used to be invisible here, so a write-gated tool
 * read `allowed:true, reason:"ok"` until a call failed. `?allowed=true` narrows to the runnable set.
 *
 * "EVERY tool" became true in #525: it listed the REGISTRY only while being described as the way to
 * verify an agent is read-only, so eleven universal BASE tools — six of them writes — were missing
 * from that audit. `tier` and `invocableBy` keep the narrower question answerable by filtering.
 *
 * `?schemas=true` adds each ALLOWED tool's input schema (#569). Off by default because it was 41%
 * of a 89 KB response, which is a size a calling host can refuse outright — and a listing nobody
 * can receive audits nothing. `projectToolListing` owns that decision and states the measurements.
 */
toolRoutes.get("/:id/tools", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const policy = await instanceToolPolicy(c.env, instance.id, session.uid, instance.config);
	return c.json({
		tools: projectToolListing(policy, {
			allowedOnly: c.req.query("allowed") === "true",
			schemas: c.req.query("schemas") === "true",
		}),
		// What the instance IS (#958): a session pinned to it decides from this which typed
		// platform tools also belong on it (the application tools, for a Tailor or Runner).
		runtime: (await capabilitiesForInstance(c.env, instance.id, session.uid).catch(() => null))?.runtime ?? null,
	});
});

/**
 * PUT /v1/instances/:id/tools/:name — the owner's per-tool off-switch (`{enabled:boolean}`).
 *
 * The subscriber's veto over their own copy, independent of what the creator declared: a
 * creator can only ever GRANT capability, so without this the owner has no way to take one
 * away short of unsubscribing. Switching a tool off removes it from the chat runtime AND
 * refuses it on this route, because a control that only covers one surface isn't control.
 * Undeclared tools are rejected rather than stored, so the list can't fill with names this
 * agent could never run anyway.
 *
 * The gate is the LISTING, not the registry (#525): `getRegistryTool` meant this veto could not
 * reach `write_memory`, `create_task` or `fetch_url`, though `agent-think.ts` has always subtracted
 * `config.disabledTools` from every resolved name. The switch worked everywhere but where it is set.
 */
toolRoutes.put("/:id/tools/:name", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const name = c.req.param("name");
	const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
	if (typeof body.enabled !== "boolean") throw new HttpError(400, "`enabled` must be true or false.");

	const policy = await instanceToolPolicy(c.env, instance.id, session.uid, instance.config);
	const entry = policy.find((t) => t.name === name);
	if (!entry) throw new HttpError(404, `Unknown tool: ${name}`);
	// BOTH absence verdicts (#721) — an ungranted permission-gated tool is as absent as an
	// undeclared one, and parking an off-switch on it would fill the list with unrunnable names.
	if (agentLacksTool(entry.reason)) throw new HttpError(403, explainRefusal(name, entry.reason));

	const disabled = new Set(readDisabledTools(instance.config));
	if (body.enabled) disabled.delete(name);
	else disabled.add(name);
	// Patch only this key (#231). Rewriting the whole blob here would drop a Settings or
	// behaviour change saved from another tab between our read and our write — and the toggle
	// is exactly the kind of thing done while other settings are open.
	await patchInstanceConfig(c.env, instance.id, session.uid, DISABLED_TOOLS_KEY, [...disabled]);
	return c.json({ name, enabled: body.enabled, disabledTools: [...disabled] });
});

/** POST /v1/instances/:id/tools/:name — invoke a connector tool (body = its input args). */
toolRoutes.post("/:id/tools/:name", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	const expectedType = c.req.query("agent"); // set by a /mcp/t/<type> session (#771)
	const mismatch = expectedType ? await agentTypeMismatch(c.env, instance.agent_id, expectedType) : null;
	if (mismatch) throw new HttpError(400, mismatch);
	const name = c.req.param("name");
	const tool = getRegistryTool(name);
	// A BUILT-IN name gets its own answer rather than "unknown" (#525): the listing now carries
	// `write_memory` and `fetch_url` as `invocableBy:["chat"]`, so "Unknown tool" would be a false
	// statement about a tool this same API just described. Wording in lib/builtin-tool-policy.ts.
	if (!tool) throw new HttpError(404, builtinToolRouteRefusal(name) ?? `Unknown tool: ${name}`);
	// The capability gate. Owning the instance is NOT authority to run anything on it —
	// without this, `capabilities.tools` bounded only the chat, and a read-only agent's
	// instance could still be driven to any tool in the registry from here or via MCP.
	const policy = await instanceToolPolicy(c.env, instanceId, session.uid, instance.config);
	const entry = policy.find((t) => t.name === name);
	const rawInput = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	if (!entry?.allowed) {
		// An owner-liftable refusal becomes a request with a verified remedy link (#1009); a creator's declaration never does.
		const asked = entry ? await recoverPolicyRefusal(c.env, { instanceId, userId: session.uid, operation: name, reason: entry.reason, args: rawInput }).catch(() => null) : null;
		if (asked) return c.json({ error: explainRefusal(name, entry?.reason ?? "not_declared"), blocker: asked.blocker }, 403);
		throw new HttpError(403, explainRefusal(name, entry?.reason ?? "not_declared"));
	}
	// An array for a comma-list field is joined first (#1263); everything after sees the string the schema declares.
	const coerced = coerceListFields(tool.listFields, rawInput);
	if (coerced.error) throw new HttpError(400, coerced.error);
	const input = coerced.input;
	const invalid = validateAgainstSchema(tool.jsonSchema, input);
	if (invalid) throw new HttpError(400, invalid);
	// The owner invoking a tool directly (console, MCP call_instance_tool) is an explicit owner act (#1015).
	const result = await runRegistryTool(name, { env: c.env, userId: session.uid, instanceId, turn: { author: "owner", explicit: true } }, input);
	// Every dispatcher into runRegistryTool writes a row except this one — see the table in #726.
	// NOT every call: the console Terminal tab polls `*_list_*`/`*_capture_*` through here every
	// 4s on the active tier (TmuxTab.tsx). Those are reads of the owner's own screen, on the
	// owner's own machine, at the owner's own request; the calls worth a row are the ones that
	// change something (`mutates`) or leave the platform (`reach === "internet"`).
	// The union of the two is the smallest predicate that catches a mailbox read (`gmail_search`:
	// reach=internet, mutates=false) and misses the Terminal poll (`tmux_capture_pane`:
	// reach=machine, mutates=false). Both fields are already maintained and exhaustiveness-tested.
	if (entry.mutates || entry.reach === "internet") {
		await logEvent(c.env, {
			source: "tool",
			event: "tool.invoked",
			level: result.success ? "info" : "warn",
			message: `${name} ${result.success ? "ok" : "failed"} (direct)`,
			userId: session.uid,
			instanceId,
			context: redactSecrets({
				tool: name,
				success: result.success,
				reach: entry.reach,
				mutates: entry.mutates,
				// KEY NAMES AND A BYTE COUNT. Never the values — ADR 0004 and the same posture
				// `lib/connectors/mcp.ts:534-546` uses for outbound MCP calls. No result content
				// and no resultBytes for a success: the result is untrusted text (#308).
				argKeys: Object.keys(input),
				argBytes: new TextEncoder().encode(JSON.stringify(input)).length,
			}) as Record<string, unknown>,
		}).catch(() => undefined);
	}
	return c.json(result);
});

/**
 * GET /v1/instances/:id/pipelines — declarative pipelines (#97) configured on this
 * instance. Definitions live in the instance's `config.pipelines` (data, not code).
 */
toolRoutes.get("/:id/pipelines", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(instance.config || "{}") as Record<string, unknown>;
	} catch {
		/* malformed config → no pipelines */
	}
	const pipelines = (cfg.pipelines && typeof cfg.pipelines === "object" ? cfg.pipelines : {}) as Record<string, PipelineDef>;
	const list = Object.entries(pipelines).map(([name, def]) => ({
		name,
		steps: Array.isArray(def?.steps) ? def.steps.length : 0,
		sink: def?.sink?.collection,
		valid: validatePipeline(def) === null,
	}));
	return c.json({ pipelines: list });
});

/**
 * GET /v1/instances/:id/pipelines/:name — read back a single stored pipeline definition
 * (issue #464). Owner-scoped (same requireOwnedInstance the PUT uses). Returns
 * { name, definition, valid, error } — `error` is the validator's message when the stored
 * def fails validation so "why won't this run" is answerable without a write. 404 when the
 * name is not present on this instance.
 */
toolRoutes.get("/:id/pipelines/:name", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const name = c.req.param("name");
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(instance.config || "{}") as Record<string, unknown>;
	} catch {
		/* malformed config */
	}
	const pipelines = (cfg.pipelines && typeof cfg.pipelines === "object" ? cfg.pipelines : {}) as Record<string, PipelineDef>;
	if (!Object.hasOwn(pipelines, name)) throw new HttpError(404, `Pipeline "${name}" not found`);
	const def = pipelines[name];
	const validationError = validatePipeline(def);
	return c.json({
		name,
		definition: def,
		valid: validationError === null,
		error: validationError ?? null,
	});
});

/**
 * POST /v1/instances/:id/pipelines/:name/run { params } — start a durable pipeline run
 * (#97). Owner-scoped (requireOwnedInstance) + audited (startPipelineRun logs
 * pipeline.requested with the caller's uid). Kicks the PipelineRunWorkflow and returns the
 * run + workflow ids; results land in the trace/collection, not inline.
 */
toolRoutes.post("/:id/pipelines/:name/run", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const name = c.req.param("name");
	const body = (await c.req.json().catch(() => ({}))) as { params?: Record<string, unknown> };
	const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};
	const started = await startPipelineRun(c.env, instanceId, session.uid, name, params, "api");
	if (!started.ok) throw new HttpError(404, started.error);
	return c.json({ ok: true, runId: started.runId, workflowId: started.workflowId });
});

/**
 * PUT /v1/instances/:id/pipelines/:name — ATTACH (or replace) a declarative pipeline on
 * this instance. Definitions live in `config.pipelines[name]` (data, not code) and are the
 * only thing `run_pipeline`/…/run read — but nothing could set them per-instance, so a
 * runner-less agent could never be made runnable. Owner-authenticated; the body IS the
 * PipelineDef, rejected with 400 if `validatePipeline` fails.
 */
toolRoutes.put("/:id/pipelines/:name", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	const name = c.req.param("name");
	const def = await c.req.json().catch(() => null);
	const err = validatePipeline(def);
	if (err !== null) throw new HttpError(400, `Invalid pipeline: ${typeof err === "string" ? err : JSON.stringify(err)}`);
	// #632: the `sink` field is a plain INSERT per record with no dedupe and no emit — so a
	// pipeline that persists through its declared sink can never start a chain, and one with a
	// `keyField` deduped nothing. New definitions should end in a `dedupe_upsert` step instead,
	// which IS the upsert-by-key primitive and the only path that can emit. Rejected here (at
	// authoring time, while the creator is present) rather than at run time, for the same reason
	// `create_connection` validates its filter on create. Existing stored definitions that already
	// carry a `sink` still load — `validatePipeline` is unchanged — but no new one is accepted.
	if (def && typeof def === "object" && !Array.isArray(def) && "sink" in (def as Record<string, unknown>)) {
		throw new HttpError(
			400,
			`Pipeline definitions may not declare a "sink". Use a \`dedupe_upsert\` step instead — ` +
				`it is the only path that deduplicates by key AND can emit events to start a chain. ` +
				`The \`sink\` field is kept for existing definitions but rejected on new ones (#632).`,
		);
	}
	// The declared-tools gate at AUTHORING time (#381). `validatePipeline` is pure and knows only
	// the registry, so it cannot ask whose agent this is; that answer needs the capability join,
	// which only a route has. Refused here rather than only at run time for the reason
	// `create_connection` validates its filter on create: the human is present now, and a pipeline
	// naming a tool its agent cannot run is otherwise discovered mid-run, after it has spent money.
	const declarationError = pipelineDeclarationError(def as PipelineDef, await capabilitiesForInstance(c.env, instanceId, session.uid), getRegistryTool);
	if (declarationError) throw new HttpError(400, declarationError);
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(instance.config || "{}") as Record<string, unknown>;
	} catch {
		cfg = {};
	}
	const pipelines = (cfg.pipelines && typeof cfg.pipelines === "object" ? cfg.pipelines : {}) as Record<string, unknown>;
	// File it under the key AND make the def agree with the key, so a run has one name across the
	// runs table, the board and every workflow log line (#173).
	pipelines[name] = pipelineDefForKey(name, def as { name: string });
	const serialized = JSON.stringify(pipelines);
	if (serialized.length > 256_000) throw new HttpError(413, "Instance config too large");
	// Patch ONLY `config.pipelines` (#231). Rewriting the whole blob discarded any concurrent
	// write to an unrelated key — settings, coding engines, board — silently, with no conflict.
	await patchInstanceConfig(c.env, instanceId, session.uid, "pipelines", pipelines);
	return c.json({ ok: true, name });
});

/**
 * GET /v1/instances/:id/pipeline-runs — run observability (#98). Lists this instance's
 * pipeline runs (most recent first) with counts + status, owner-scoped. `pipeline` narrows
 * to one pipeline's history; `limit` caps rows. Per-record audit rides on each record's
 * `audit` field in the sink collection (read via the collections/records routes).
 */
toolRoutes.get("/:id/pipeline-runs", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const runs = await listRuns(c.env, {
		userId: session.uid,
		instanceId,
		pipeline: c.req.query("pipeline") || undefined,
		limit: Number(c.req.query("limit")) || 50,
	});
	return c.json({ runs });
});

/**
 * Agent-to-agent connections (the "pump", lib/connections.ts). Scoped to the SOURCE instance
 * (:id). A connection routes this instance's emitted events (e.g. "lead.created") into another
 * of the caller's instances by running a trigger action — so one agent feeds another without
 * sharing storage. Owner-scoped; createConnection verifies the caller owns BOTH instances.
 */
toolRoutes.get("/:id/connections", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	return c.json({ connections: await listConnections(c.env, session.uid, { sourceInstanceId: instanceId }) });
});

toolRoutes.post("/:id/connections", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as {
		eventType?: string;
		targetInstanceId?: string;
		action?: string;
		config?: Record<string, unknown>;
	};
	const res = await createConnection(c.env, session.uid, {
		sourceInstanceId: instanceId,
		eventType: String(body.eventType ?? ""),
		targetInstanceId: String(body.targetInstanceId ?? ""),
		action: body.action as TriggerAction,
		config: body.config,
	});
	if (!res.ok) throw new HttpError(res.status as 400, res.error);
	// `warnings` (#181) rides on the 201 rather than blocking it: a credential that cannot survive
	// unattended makes the connection fragile, not invalid, and the owner is entitled to wire it
	// anyway. What they are not entitled to is finding out from a dead letter days later.
	return c.json({ ...res.connection, warnings: res.warnings }, 201);
});

/**
 * The pump's delivery log (migration 0058) — what each connection actually delivered, what is
 * queued for retry, and what died. Without this a chain fails invisibly: the emitting agent
 * looks fine, the consuming agent simply never ran, and nothing says why. Owner-scoped, and
 * account-wide rather than per-connection because "what is stuck anywhere" is the question
 * you actually have. Filter with ?status=pending|delivered|dead.
 */
toolRoutes.get("/:id/connections/deliveries", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const status = c.req.query("status");
	const limit = Number(c.req.query("limit") ?? 50);
	const rows = await listDeliveries(c.env, session.uid, { status: status || undefined, limit });
	return c.json({
		deliveries: rows.map((r) => ({
			id: r.id,
			connectionId: r.connection_id,
			// The outbox is SHARED with triggers (#17), and this listing is account-wide — so
			// without these two a row is unreadable: you cannot tell a stuck connection from a
			// stuck trigger, nor which of your agents emitted the event in the first place.
			source: r.source ?? "connection",
			sourceInstanceId: r.source_instance_id,
			eventType: r.event_type,
			action: r.action,
			targetInstanceId: r.target_instance_id,
			status: r.status,
			attempts: r.attempts,
			nextAttemptAt: r.next_attempt_at,
			lastError: r.last_error,
			traceId: r.trace_id,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		})),
	});
});

/** Re-arm a dead delivery. The manual escape hatch for "the dependency is back up now". */
toolRoutes.post("/:id/connections/deliveries/:did/replay", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const ok = await replayDelivery(c.env, session.uid, c.req.param("did"));
	if (!ok) throw new HttpError(404, "no dead delivery with that id");
	return c.json({ ok: true, status: "pending" });
});

/**
 * Pause or resume one edge (#644). `enabled` gated every delivery and had no writer at all, so the
 * only way to stop a chain was to DELETE the connection — which throws away its routing filter and
 * its target pipeline, and orphans the outbox rows that say what is stuck. This is the reversible
 * version of that: the edge, its config and its delivery history stay.
 */
toolRoutes.patch("/:id/connections/:cid", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
	// Strictly a boolean: `"false"` and `0` are the shapes a hand-written body arrives in, and
	// coercing them would silently do the opposite of what was asked on the one field whose whole
	// job is to stop deliveries.
	if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
	const updated = await setConnectionEnabled(c.env, session.uid, c.req.param("cid"), body.enabled);
	if (!updated) throw new HttpError(404, "connection not found");
	return c.json(updated);
});

toolRoutes.delete("/:id/connections/:cid", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const removed = await deleteConnection(c.env, session.uid, c.req.param("cid"));
	if (!removed) throw new HttpError(404, "connection not found");
	return c.json({ ok: true });
});

/**
 * GET /v1/instances/:id/connectors — every connector, with this instance's verdict on it (#352).
 *
 * `/tools` above already answers this for the eleven connectors that HAVE tools, because a
 * connector belongs to an agent precisely when one of its tools does. The three connected accounts
 * declared in #352 Stage 1 declare `tools: []` on purpose, so they fell through that answer
 * entirely — which is why connecting Drive once, at account level, put its folder-grant panel back
 * on every instance the owner has, terminal Operators included.
 *
 * The rule is pure and lives in lib/instance-connector-policy.ts; resolving its inputs is
 * `instanceConnectorPolicy`, shared with the grant routes that now REFUSE on the same verdict.
 * Sharing it is the point: this endpoint deciding not to offer a connector while a grant route
 * happily creates one is the exact drift a second copy of the resolution would reintroduce.
 */
toolRoutes.get("/:id/connectors", async (c) => {
	const session = await requireUser(c);
	const instance = await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	return c.json({ connectors: await instanceConnectorPolicy(c.env, instance.id, session.uid, instance.config) });
});

/** GET /v1/instances/:id/connectors/consent — write-consents granted on this instance. */
toolRoutes.get("/:id/connectors/consent", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	return c.json({ consents: await listConsents(c.env, c.req.param("id")) });
});

/**
 * PUT /v1/instances/:id/connectors/:connector/consent { enabled } | { mode } — grant, revoke, or
 * change the MODE of write consent for a connector (#90, #722). Owner-scoped. Scope is "write"
 * (reads never need consent).
 *
 * Three positions, and they are two different facts rather than one scale:
 *   off    — no consent row. Every write through this connector is refused.
 *   ask    — a row, mode `ask`. A write is not dispatched; it goes to the board and runs only if
 *            the owner approves that specific call.
 *   always — a row, mode `always`. Today's behaviour, and still the default for a new grant.
 *
 * `{ enabled: true|false }` is the pre-#722 body and keeps its exact meaning (`true` → always,
 * `false` → off), because the console is not the only caller of this route and a body that changed
 * meaning would silently re-grant or re-mode a connector for anything that still sent it.
 */
toolRoutes.put("/:id/connectors/:connector/consent", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const connector = c.req.param("connector");
	const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean; mode?: string };

	// `mode` wins when present; otherwise fall back to the boolean. An UNRECOGNISED mode is a 400,
	// not a silent coercion to `always`: a typo'd "Ask" that stored "dispatch everything" is the
	// exact class of bug where the owner believes there is a gate and there is not.
	let mode: ConsentMode | null = null; // null = off (no row)
	let explicit = false;
	if (typeof body.mode === "string") {
		if (body.mode !== "off" && body.mode !== "ask" && body.mode !== "always") {
			throw new HttpError(400, "mode must be one of: off, ask, always.");
		}
		mode = body.mode === "off" ? null : body.mode;
		explicit = true;
	} else if (body.enabled) {
		mode = "always"; // only the mode a MISSING row is created with — see below
	}
	const enabled = mode !== null;

	// Validate against the registry before writing (#216). runRegistryTool would refuse an
	// unknown or read-only connector's write tools anyway, so this is not a live bypass — but
	// storing the row anyway produced consent state that LOOKS granted and can never do
	// anything. A permission record that lies about what it permits is the raw material for a
	// later bypass: the next thing to read `instance_connector_consent` would have to
	// independently re-derive that "granted" here doesn't mean granted.
	//
	// Revocation is deliberately NOT validated: a row written before this check existed, or one
	// whose connector has since gone read-only, must remain removable.
	let effective: ConsentMode | null = mode;
	if (enabled && mode) {
		const def = getConnector(connector);
		if (!def) throw new HttpError(404, `Unknown connector: ${connector}`);
		if (!def.scopes.write) {
			throw new HttpError(400, `The ${def.id} connector is read-only — write access cannot be granted to it.`);
		}
		if (explicit) {
			await setConsent(c.env, instanceId, session.uid, connector, "write", mode);
		} else {
			// `{ enabled: true }` MEANS "grant", and it has never meant "and dispatch every call
			// without asking" — there was nothing else it could mean before #722. So it creates a
			// missing row as `always` and leaves an existing row's mode ALONE.
			//
			// This is a security boundary, not tidiness. MCP's `set_instance_connector_consent`
			// sends exactly this body, so treating it as "set mode = always" would let an agent take
			// a connector its owner had deliberately set to "Ask each time" and quietly restore
			// dispatch-without-asking — obtaining, in one write-scoped tool call, the sends the
			// per-call gate exists to hold back. Widening a grant is the owner's act, and saying so
			// HERE covers every caller rather than the one we happened to think of.
			await ensureConsent(c.env, instanceId, session.uid, connector, "write");
			// Read BACK rather than echo, so the answer is the stored mode and not the one implied by
			// the request — on this path the caller did not choose a mode, and if a row already
			// existed the stored value is whatever the owner set. An unreadable read-back falls back
			// to `always`, the same direction `normalizeConsentMode` takes and for the same reason:
			// the row is known to exist (ensureConsent just ran), so the only question is which mode,
			// and `always` is what a row that predates modes means. This value is a REPORT — the gate
			// itself re-reads the row on every call and never trusts this.
			effective = (await consentModeFor(c.env, instanceId, connector, "write")) ?? "always";
		}
	} else {
		await revokeConsent(c.env, instanceId, connector, "write");
	}
	// `enabled` still reports whether a row exists, unchanged, so a pre-#722 caller reading it gets
	// the same answer it always did; `mode` is additive, and it is read BACK on the implicit path
	// rather than echoed, so the answer is what is stored and not what was asked for.
	return c.json({ ok: true, connector, scope: "write", enabled, mode: effective ?? "off" });
});

/**
 * Outbound-MCP grants (#262, migration 0078). Separate from the connector consent above
 * because the connector-level row cannot name a server: the endpoint is user config, so one
 * `mcp`/write grant used to reach every MCP server the instance could name. These rows name it.
 *
 * GET  /v1/instances/:id/mcp/consent            → the grants on this instance
 * PUT  /v1/instances/:id/mcp/consent { url, tool, enabled }
 */
toolRoutes.get("/:id/mcp/consent", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const grants = await listMcpConsents(c.env, c.req.param("id"));
	// `destructive` is advisory for the UI — the same name test the enforcement uses, returned
	// so the console can explain WHY a wildcard grant doesn't cover a particular tool instead of
	// re-deriving the rule client-side and drifting from it.
	return c.json({ grants: grants.map((g) => ({ ...g, destructive: g.tool !== ALL_TOOLS && isDestructiveToolName(g.tool) })) });
});

toolRoutes.put("/:id/mcp/consent", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { url?: string; tool?: string; enabled?: boolean };

	const endpoint = normalizeMcpEndpoint(String(body.url ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");
	const tool = String(body.tool ?? "").trim();
	if (!tool) throw new HttpError(400, '`tool` is required — a remote tool name, or "*" for every non-destructive tool on that server.');
	if (tool.length > 128) throw new HttpError(400, "`tool` is too long to be a tool name.");

	if (body.enabled) {
		await setMcpConsent(c.env, instanceId, session.uid, endpoint, tool);
		// Granting reach to a specific server IS a decision to let this agent write via MCP, so
		// the outer connector gate is satisfied in the same explicit action rather than left as a
		// second checkbox the user has to discover after the first one silently does nothing.
		// The implication runs one way only: granting the connector still names no server. And it
		// only ever CREATES the outer grant — `ensureConsent`, not `setConsent` — so an owner who
		// set `mcp` to "Ask each time" (#722) does not have that quietly undone by approving a
		// server: a gate must not be removed as a side effect of an unrelated click.
		await ensureConsent(c.env, instanceId, session.uid, "mcp", "write");
	} else {
		await revokeMcpConsent(c.env, instanceId, endpoint, tool);
	}
	return c.json({ ok: true, endpoint, tool, enabled: !!body.enabled });
});

/**
 * Endpoint-scoped MCP credentials (#286, migration 0083).
 *
 * WHY THESE EXIST AT ALL. The connector's credential used to be the account's single
 * `user_api_keys` row at provider `mcp` — one bearer slot shared by every authenticated MCP
 * server the user could name, while the endpoint itself is config supplied at call time. A token
 * issued by server A therefore went to server B as soon as anything pointed at B. These routes
 * bind credential material to the SAME normalized endpoint consent already keys on, so the two
 * cannot disagree and a credential cannot reach a server it was not issued for.
 *
 * WHAT THEY ARE NOT. Not a connection record: no id, no nickname, no cached status. #266's model
 * stands — a connection is derived from grants on an endpoint and health is tested live.
 *
 * A TOKEN NEVER COMES BACK OUT. GET returns metadata only. There is no reveal route: unlike the
 * user's own AI provider key (which their browser needs to re-display), an MCP server token has
 * no client-side use, so read-back would be pure attack surface.
 *
 * GET    /v1/instances/:id/mcp/credentials              → metadata per endpoint + legacy state
 * PUT    /v1/instances/:id/mcp/credentials { url, token | adoptLegacy, authMode?, expiresAt? }
 * DELETE /v1/instances/:id/mcp/credentials?url=…  |  ?legacy=1
 *
 * Instance-scoped for UI locality and the ownership check; the STORAGE is per (user, endpoint),
 * matching the connector's `grantModel: "user"` — a credential belongs to the account, reach
 * belongs to the instance.
 */
toolRoutes.get("/:id/mcp/credentials", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	return c.json({
		credentials: await listMcpCredentials(c.env, session.uid),
		// Reported so the console can say "you have a token bound to nothing, bind or discard it"
		// instead of the user reading a suddenly-failing agent as data loss. Never sent anywhere.
		legacy: { present: await hasLegacyMcpCredential(c.env, session.uid) },
	});
});

toolRoutes.put("/:id/mcp/credentials", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const body = (await c.req.json().catch(() => ({}))) as {
		url?: string;
		token?: string;
		adoptLegacy?: boolean;
		authMode?: string;
		issuer?: string;
		scopes?: string;
		expiresAt?: string;
		accountLabel?: string;
		accountId?: string;
		/** Rename an EXISTING account's label without touching its credential (#1267). Explicit
		 *  rather than inferred from an absent token, so a caller cannot rename by accident on a
		 *  request that meant to paste a token and dropped it. */
		rename?: boolean;
	};

	// Normalize FIRST, and refuse anything that isn't an https MCP endpoint. Storing under an
	// un-normalized key would create a credential the connector can never find (it resolves on the
	// normalized form) — a silent no-op that looks like a successful save.
	const endpoint = normalizeMcpEndpoint(String(body.url ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");
	// '' (default, unset) = the unnamed account; a caller connecting a SECOND account on the same
	// endpoint names one (#1267). Not re-derived from `accountLabel` — a label is a display hint
	// and may be renamed later without the identifier it was stored under moving too.
	const accountId = body.accountId ? String(body.accountId).trim().slice(0, 120) : "";

	if (body.rename) {
		const renamed = await renameMcpAccount(c.env, session.uid, endpoint, accountId, body.accountLabel ? String(body.accountLabel).slice(0, 120) : null);
		if (!renamed) throw new HttpError(404, `No account "${accountId || "(default)"}" on ${endpoint} to rename.`);
		return c.json({ ok: true, endpoint, accountId });
	}

	if (body.adoptLegacy) {
		// Bind the old account-wide token to this one server without the user re-typing it. The
		// ciphertext is copied verbatim, so no plaintext is produced to perform the move.
		const adopted = await adoptLegacyMcpCredential(c.env, session.uid, endpoint, accountId);
		if (!adopted) throw new HttpError(404, "There is no account-wide MCP token to bind.");
		return c.json({ ok: true, endpoint, accountId, adoptedLegacy: true });
	}

	const token = String(body.token ?? "").trim();
	if (!token) throw new HttpError(400, "`token` is required — the access token this MCP server issued.");
	if (token.length > 8192) throw new HttpError(400, "`token` is too long to be an access token.");
	const authMode: McpAuthMode = body.authMode === "oauth" ? "oauth" : "bearer";
	if (body.expiresAt && !Number.isFinite(Date.parse(String(body.expiresAt)))) {
		throw new HttpError(400, "`expiresAt` must be an ISO-8601 timestamp.");
	}

	await saveMcpCredential(c.env, {
		userId: session.uid,
		endpoint,
		accountId,
		token,
		authMode,
		issuer: body.issuer ? String(body.issuer).slice(0, 300) : null,
		scopes: body.scopes ? String(body.scopes).slice(0, 500) : null,
		expiresAt: body.expiresAt ? String(body.expiresAt) : null,
		accountLabel: body.accountLabel ? String(body.accountLabel).slice(0, 120) : null,
	});
	// Deliberately echoes the endpoint and NOTHING derived from the token — not a prefix, not a
	// length. A "saved ••••abcd" confirmation is a credential fragment in a response body, a log
	// and a browser history entry, for no diagnostic value the endpoint doesn't already carry.
	return c.json({ ok: true, endpoint, accountId, authMode });
});

toolRoutes.delete("/:id/mcp/credentials", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);

	if (c.req.query("legacy")) {
		return c.json({ ok: true, legacy: true, removed: await discardLegacyMcpCredential(c.env, session.uid) });
	}
	const endpoint = normalizeMcpEndpoint(String(c.req.query("url") ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");
	const accountId = c.req.query("accountId") ? String(c.req.query("accountId")).trim().slice(0, 120) : "";
	// Removing one endpoint's credential touches no other endpoint, and now no other ACCOUNT on
	// that endpoint either (#1267) — that isolation is the point of keying on (endpoint, account),
	// and is the acceptance criterion this route exists to satisfy.
	return c.json({ ok: true, endpoint, accountId, removed: await deleteMcpCredential(c.env, session.uid, endpoint, accountId) });
});

/**
 * Per-instance MCP account pinning (#1267) — `set_instance_connector_account` /
 * `get_instance_connector_account`'s shape, one dimension over: those pin an instance to one of
 * the owner's accounts on a FIXED connector id, while an MCP endpoint is itself user-supplied
 * config, so the pin is keyed on the normalized endpoint rather than on a connector id.
 *
 * GET /v1/instances/:id/mcp/accounts?url=…  → accounts on that endpoint + pinned + resolves + blocked
 * PUT /v1/instances/:id/mcp/accounts { url, accountId }  → pin this instance to one, or clear with ""
 */
toolRoutes.get("/:id/mcp/accounts", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	const endpoint = normalizeMcpEndpoint(String(c.req.query("url") ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");

	const accounts = await listMcpAccounts(c.env, session.uid, endpoint);
	const pinned = pinnedMcpAccountsFrom(instance.config ? JSON.parse(instance.config) : {})[endpoint];
	const resolved = await resolveMcpAccount(c.env, session.uid, endpoint, instanceId);
	return c.json({
		endpoint,
		accounts: accounts.map((a) => ({ accountId: a.accountId, label: a.label, connectedAt: a.connectedAt })),
		pinned: pinned ?? null,
		// What a real call would do right now, without making one — same contract as
		// GET /v1/instances/:id/connector-accounts.
		resolves: resolved.ok ? resolved.account.accountId : null,
		// A not-connected block carries the exact Permissions-tab link, so nobody has to build it (#1612).
		blocked: resolved.ok ? null : { reason: resolved.reason, message: resolved.message, ...(resolved.reason === "not_connected" ? { link: instanceMcpConnectionLink(instanceId, endpoint) } : {}) },
	});
});

toolRoutes.put("/:id/mcp/accounts", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { url?: string; accountId?: string | null };
	const endpoint = normalizeMcpEndpoint(String(body.url ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");

	const requested = (body.accountId ?? "").trim();
	if (requested) {
		const accounts = await listMcpAccounts(c.env, session.uid, endpoint);
		if (!accounts.some((a) => a.accountId === requested)) {
			// Refused at write time, not stored and discovered at run time — a pin to an account
			// that does not exist is the stale-pin failure, created deliberately.
			throw new HttpError(400, `You have no account "${requested}" connected on ${endpoint}.`);
		}
	}

	const pins = { ...pinnedMcpAccountsFrom(instance.config ? JSON.parse(instance.config) : {}) };
	if (requested) pins[endpoint] = requested;
	else delete pins[endpoint];
	await patchInstanceConfig(c.env, instance.id, session.uid, "mcpAccounts", pins);
	return c.json({ success: true, endpoint, pinned: requested || null });
});

/**
 * Interactive outbound-MCP calls (#264, migration 0094).
 *
 * A remote server that needs more from the person answers `tools/call` with an
 * `elicitation/create` request instead of a result. This client cannot answer that in band (see
 * lib/mcp-elicitation.ts for the three independent reasons), so the call PAUSES: the ask is stored,
 * the console renders it, and the answer RETRIES the original call with the values merged into the
 * remote tool's arguments.
 *
 * GET  /v1/instances/:id/mcp/input-requests               → the asks waiting on this agent
 * POST /v1/instances/:id/mcp/input-requests/:requestId    { action: "submit" | "cancel", values? }
 *
 * THE RESUME RE-ENTERS `mcp_call_tool` THROUGH `runRegistryTool`, which is the whole security
 * argument for this shape and not an implementation convenience. It means the retry passes the
 * connector's write-consent gate (#90), the per-(endpoint, tool) grant (#262) and the per-endpoint
 * credential resolution (#286) exactly as the first attempt did — so a grant revoked, a tool
 * switched off or a credential deleted while the ask sat in the console STOPS the resume. A route
 * that dispatched the stored call directly would be a way to spend a permission the owner had since
 * taken away.
 *
 * `traceId` is carried from the stored row into the retry's ctx, so the paused call and the call
 * that completes it sit under one run in the trace rather than looking like two unrelated attempts.
 */
toolRoutes.get("/:id/mcp/input-requests", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	// Opportunistic, like `purgeExpiredFlows`: the deadline is already enforced by
	// `resolveInputStatus`, so this is not the gate — it is making sure an encrypted copy of
	// somebody's arguments does not outlive the ask that justified holding it.
	await purgeExpiredMcpInputRequests(c.env);
	return c.json({ requests: await listMcpInputRequests(c.env, instanceId, session.uid) });
});

toolRoutes.post("/:id/mcp/input-requests/:requestId", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const requestId = c.req.param("requestId");
	const body = (await c.req.json().catch(() => ({}))) as { action?: string; values?: unknown };

	const ask = await readMcpInputRequest(c.env, requestId, instanceId, session.uid);
	if (!ask) throw new HttpError(404, "There is no such input request on this agent.");
	// The derived status, not the column: an ask past its deadline is closed whether or not the
	// sweeper has run, so the console badge and this gate cannot disagree about whether the answer
	// still counts.
	if (ask.status !== "pending") throw new HttpError(409, inputClosedNotice(ask.status));

	if (body.action === "cancel") {
		if (!(await claimMcpInputRequest(c.env, requestId, instanceId, session.uid, "cancelled"))) {
			throw new HttpError(409, "That request was already resolved.");
		}
		await logEvent(c.env, {
			source: "mcp",
			event: "mcp.input_cancelled",
			message: `${ask.tool} → ${ask.endpoint} cancelled by the owner`,
			level: "warn",
			userId: session.uid,
			instanceId,
			traceId: ask.traceId,
			context: { endpoint: ask.endpoint, tool: ask.tool, round: ask.round, requestId },
		}).catch(() => undefined);
		return c.json({ ok: true, status: "cancelled", detail: "Nothing was sent to that server." });
	}

	// Validated BEFORE the claim. A typo must not burn the ask — the claim is one-shot by design
	// (a remote tool call is not idempotent), so spending it on a rejected form would leave the user
	// holding an answer with nowhere to put it.
	const checked = validateElicitationAnswer(ask.fields, body.values ?? {});
	if (!checked.ok) throw new HttpError(400, checked.error);

	const paused = await claimMcpInputRequest(c.env, requestId, instanceId, session.uid, "answered");
	if (!paused) throw new HttpError(409, "That request was already resolved.");

	const supplied = describeAnswer(checked.values);
	await logEvent(c.env, {
		source: "mcp",
		event: "mcp.input_answered",
		message: `${ask.tool} → ${ask.endpoint} resumed with the owner's answer`,
		level: "info",
		userId: session.uid,
		instanceId,
		traceId: ask.traceId,
		// KEY NAMES AND A BYTE COUNT. Never the values: an elicited value is more likely to be a
		// password than an ordinary argument is, and #265's rule for arguments applies here twice
		// over. `redactSecrets` is not a substitute for not writing them down.
		context: { endpoint: ask.endpoint, tool: ask.tool, round: ask.round, requestId, fields: supplied.keys, bytes: supplied.bytes },
	}).catch(() => undefined);

	const result = await runRegistryTool(
		"mcp_call_tool",
		{ env: c.env, userId: session.uid, instanceId, traceId: ask.traceId ?? undefined },
		{
			url: ask.endpoint,
			tool: ask.tool,
			args: mergeElicitedArgs(paused.args, checked.values),
			auth: paused.useAuth ? "vault" : "none",
			elicitationRound: ask.round + 1,
		},
	);
	return c.json({ ok: result.success, status: "answered", content: result.content });
});

/**
 * POST /v1/instances/:id/mcp/test { url, auth? } — connect to a user-named MCP endpoint and
 * report what is actually true about it (#266, and #265's "connection test exposes actionable
 * diagnostics").
 *
 * WHAT MAKES THIS HONEST. The obvious version of this button answers "did the HTTP call work",
 * which is the failure mode the ticket names: a test that reports success while consent would
 * still refuse every real call is a lie the user only discovers when the agent silently does
 * nothing. So the answer carries all three gates a real `mcp_call_tool` passes — the agent's
 * declared tool allowlist, the connector-level write kill switch (#90), and the per-(endpoint,
 * tool) grant (#262) — and every discovered tool says whether it is callable and, if not, which
 * gate to fix.
 *
 * SSRF. The endpoint is user-supplied config, which makes a "test this" button a textbook
 * server-side request forgery primitive: it is an authenticated, low-friction way to make our
 * Worker fetch an arbitrary URL. It therefore gets NO fast path of its own — it goes through
 * `probeMcpEndpoint` → the ordinary connector call → `safeFetch` (https-only, redirect
 * revalidated, metadata/RFC1918/CGNAT refused), and a refusal comes back as `status:"blocked"`
 * rather than as a network error the user would read as "the server is down".
 *
 * It is also rate-limited strictly (index.ts) for the same reason, and — like every other
 * outbound MCP call — writes one redacted `agent_events` row, so a test is as auditable as a
 * real call rather than being a side channel around the log.
 */
toolRoutes.post("/:id/mcp/test", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	const instance = await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { url?: string; auth?: string; accountId?: string };

	// Normalize FIRST and refuse anything that isn't an https MCP endpoint, so the URL the panel
	// echoes back is the one consent and the trace log key on — a test that reported success for
	// `https://Host/mcp/` while grants were stored under `https://host/mcp` would be a lie of a
	// subtler kind.
	const endpoint = normalizeMcpEndpoint(String(body.url ?? ""));
	if (!endpoint) throw new HttpError(400, "`url` must be an https MCP endpoint, e.g. https://example.com/mcp.");
	const useAuth = body.auth !== "none";
	// Pin ONE account for this probe without touching the instance's standing pin (#1267) — the
	// console offers this to test a second account before deciding to pin the instance to it.
	// Omitted entirely when not given, so the normal auto-resolve/ambiguous/pinned-gone path runs.
	const accountId = typeof body.accountId === "string" ? body.accountId.trim().slice(0, 120) : undefined;

	// The three gates, read once, before any network call.
	const policy = await instanceToolPolicy(c.env, instanceId, session.uid, instance.config);
	const gates = {
		callToolEnabled: policy.find((t) => t.name === "mcp_call_tool")?.allowed === true,
		writeConsent: await hasConsent(c.env, instanceId, "mcp", "write"),
	};
	const grantsForEndpoint = (await listMcpConsents(c.env, instanceId)).filter((g) => g.endpoint === endpoint);

	// One context for every probe on this route, so the tool probe and the read-surface probes
	// resolve the same credential, share the era cache, and log under the same identity.
	const probeCtx = { env: c.env, userId: session.uid, instanceId, connectorClient: (provider: string) => connectorClient(c.env, provider, { userId: session.uid, instanceId }) };
	const probe = await probeMcpEndpoint(probeCtx, endpoint, useAuth, accountId);

	// The connector only asks a server about its auth model when a credential is REJECTED (a 401/403
	// is the moment that question matters to it). The panel needs the answer one step earlier: the
	// most common state here is "no credential yet", and without the metadata the console cannot
	// tell an OAuth server it could authorize in one click from one that genuinely wants a pasted
	// token. Same guarded path (safeFetch), on a strictly rate-limited route, only when we have not
	// already learned it.
	let discovery = probe.discovery;
	if (!discovery && (probe.failure === "no_credential" || probe.failure === "credential_expired")) {
		discovery = await discoverAuthServer(endpoint).catch(() => undefined);
	}

	let discovered: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> = [];
	if (probe.success) {
		try {
			discovered = parseToolCatalog(JSON.parse(probe.content));
		} catch {
			/* a success whose body won't parse is a server bug, not a connection failure — report
			   the connection as up with an empty catalog rather than inventing a transport error */
		}
		// THIS is the refresh action for imported tools (#261). The catalog the agent runtime
		// projects from is written on the one path that already asks the server what it publishes,
		// and a refresh REPLACES the endpoint's rows — so a tool the server has removed stops being
		// offered rather than lingering as a callable ghost.
		//
		// Only on SUCCESS: a failed probe taught us nothing about the server, and emptying the
		// catalog because it was briefly unreachable would silently strip an agent of tools it is
		// still granted, with the outage long over by the time anyone noticed.
		await replaceMcpToolCatalog(c.env, session.uid, endpoint, discovered);
	}
	const tools = summarizeTools(discovered, grantsForEndpoint, gates);

	// The read surfaces (#263). Two more read-scoped calls, on the connection we just proved —
	// so the panel can say what a server offers besides tools, and say it with the same honesty
	// the tool list gets: a count the agent cannot reach is reported as unreachable, not as
	// availability.
	//
	// Only on SUCCESS, and never on a failed connection: an unreachable server taught us nothing
	// about what it publishes, and "no resources" for a host that was briefly down is a confident
	// wrong answer where silence was available. Both are `-32601`-tolerant, so a server with no
	// resources costs one round trip and reads as "it has none" rather than as a fault.
	const enabled = (name: string) => policy.find((t) => t.name === name)?.allowed === true;
	let resources: McpConnectionReport["resources"];
	let prompts: McpConnectionReport["prompts"];
	if (probe.success) {
		const [resProbe, promptProbe] = await Promise.all([
			probeMcpSurface(probeCtx, endpoint, useAuth, "resources"),
			probeMcpSurface(probeCtx, endpoint, useAuth, "prompts"),
		]);
		resources = summarizeSurface("resources", resProbe, { listEnabled: enabled("mcp_list_resources"), readEnabled: enabled("mcp_read_resource") });
		prompts = summarizeSurface("prompts", promptProbe, { listEnabled: enabled("mcp_list_prompts"), readEnabled: enabled("mcp_get_prompt") });
	}

	const base: Omit<McpConnectionReport, "detail"> = {
		endpoint,
		status: connectionStatusFor(probe.failure, probe.success),
		failure: probe.failure,
		era: probe.era,
		protocolVersion: probe.version,
		httpStatus: probe.status,
		durationMs: probe.durationMs,
		accountId: probe.accountId,
		accountLabel: probe.accountLabel,
		tools,
		toolCount: tools.length,
		callableCount: tools.filter((t) => t.callable).length,
		gates,
		resources,
		prompts,
		// Only the SHAPE of the auth model, never a token, an endpoint's query string, or a
		// header. `probe.content` is already redacted upstream (redactText) before it reaches
		// either the transcript or the log.
		auth: discovery
			? discovery.protected
				? {
						protectedResource: true,
						authorizationServer: discovery.authorizationServer,
						dynamicRegistration: discovery.dcr,
						pkceS256: discovery.pkceS256,
						unattended: discovery.unattended,
					}
				: { protectedResource: false }
			: undefined,
	};
	return c.json({ ...base, detail: summarizeConnection(base, probe.content.slice(0, 600)) } satisfies McpConnectionReport);
});

/**
 * Supervision edges (#183, migration 0060) — who supervises whom, as configured data rather
 * than one agent's hardcoded structure. Scoped to the SUPERVISOR instance, mirroring how the
 * connection routes scope to the source.
 *
 * Deliberately separate from /connections: that is choreography (emit a FACT, consumers unknown),
 * this is delegation (name a subordinate, hand it a goal, own the result). Same delivery
 * substrate, different edge.
 */
toolRoutes.get("/:id/supervision", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	return c.json({ supervision: await listSupervision(c.env, session.uid, { supervisorInstanceId: instanceId }) });
});

toolRoutes.post("/:id/supervision", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as {
		subordinateInstanceId?: string;
		config?: Record<string, unknown>;
	};
	// Every rejection here (cycle, tower, fan-out, two managers) is invisible at run time until
	// it has already spent money, so it is surfaced now, while the human is looking at the form.
	// Including the one the graph rules could not see: a supervisor whose AGENT declares no
	// delegation tool (#354). The graph is instance-level, the ability is agent-level, and until
	// this line the two halves never asked each other anything.
	const denial = delegationDenial(await capabilitiesForInstance(c.env, instanceId, session.uid).catch(() => null));
	if (denial) throw new HttpError(400, denial);
	const res = await createSupervision(c.env, session.uid, {
		supervisorInstanceId: instanceId,
		subordinateInstanceId: String(body.subordinateInstanceId ?? ""),
		config: body.config,
	});
	if (!res.ok) throw new HttpError(res.status as 400, res.error);
	return c.json(res.supervision, 201);
});

/** Pause or resume one edge (#664) — the reversible form of the DELETE below, which throws away the
 *  edge's budget defaults and the owner's standing direction. Rationale in `setSupervisionEnabled`. */
toolRoutes.patch("/:id/supervision/:sid", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
	// Strictly a boolean: `"false"` and `0` are the shapes a hand-written body arrives in, and
	// coercing them would silently do the opposite of what was asked on the one field whose job is
	// to stop a supervisor spending money through this edge.
	if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
	const updated = await setSupervisionEnabled(c.env, session.uid, c.req.param("sid"), body.enabled);
	if (!updated) throw new HttpError(404, "supervision link not found");
	return c.json(updated);
});

toolRoutes.delete("/:id/supervision/:sid", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const removed = await deleteSupervision(c.env, session.uid, c.req.param("sid"));
	if (!removed) throw new HttpError(404, "supervision link not found");
	return c.json({ ok: true });
});

/**
 * The subordinate's standing DIRECTION (#330) — the epic, on the edge that already names the pair.
 *
 * THIS ROUTE IS THE ONLY WAY `setBy: "user"` IS EVER WRITTEN, and that is the security boundary,
 * not a detail of the URL. A direction is durable and reaches the supervisor's prompt on every
 * later turn, so an agent able to write its own would turn one prompt injection — in a repo file,
 * an issue body, a remote MCP resource — into a STANDING instruction. The `set_direction` tool
 * writes DO-side through the registry and never speaks HTTP, so provenance can only ever move
 * agent → owner: the agent proposes here (`setBy: "agent"`, surfaced as `proposedDirection`), and
 * confirming it means the owner re-sending the text through this route.
 *
 * Same reasoning, same mechanism as memory's `(user-set)` marker and #337's tasks.
 */
toolRoutes.put("/:id/supervision/:sid/direction", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { direction?: unknown; text?: unknown };
	// `direction` or `text` — the field is called `direction` in the payload the console reads
	// back, and a body that names it either way means the same thing.
	const raw = typeof body.direction === "string" ? body.direction : typeof body.text === "string" ? body.text : "";
	const res = await setSupervisionDirection(c.env, session.uid, {
		supervisorInstanceId: instanceId,
		supervisionId: c.req.param("sid"),
		text: raw,
		setBy: "user",
	});
	if (!res.ok) throw new HttpError(res.status as 400, res.error);
	return c.json(res.supervision);
});

/** Clearing it is how the owner CLOSES an epic — no lifecycle, no status field, one delete. */
toolRoutes.delete("/:id/supervision/:sid/direction", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const res = await setSupervisionDirection(c.env, session.uid, {
		supervisorInstanceId: instanceId,
		supervisionId: c.req.param("sid"),
		text: null,
		setBy: "user",
	});
	if (!res.ok) throw new HttpError(res.status as 400, res.error);
	return c.json(res.supervision);
});

/**
 * Durable agent loops (#158, migration 0062).
 *
 * The console Loop used to run in the browser — poll `/loop-decide`, send the next instruction —
 * so closing the tab killed an in-flight objective, and spend could not be bounded because the
 * platform did not drive the loop. These start/watch/stop endpoints put the loop on the server;
 * the console becomes a thin UI over them.
 */
toolRoutes.post("/:id/loop", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as {
		requestId?: string;
		objective?: string;
		maxIterations?: number;
		repoId?: string;
		requireRepoChoice?: boolean;
		queueIfBusy?: boolean;
		/** With `queueIfBusy`: `next` queues it at the top of Waiting, ahead of every queued entry (#1097). */
		queuePosition?: "end" | "next";
		repairCheckout?: boolean;
		/** The GitHub issue this run works on (#895); its card is linked to the run. */
		issue?: number;
		/** Start although the issue is closed or finished recently (#1253); needs `forceReason`. Never overrides a run in flight. */
		force?: boolean;
		forceReason?: string;
		/** What the machine must be able to do (#1312): `webkit`, `node>=22`, `wrangler`… Refused at once, naming what is missing. */
		requires?: unknown;
		budget?: { costMicros?: number; delegations?: number; maxDepth?: number };
		/** What the run does with a question it would park on (#1385): `ask` (default) or `decide`. Absent ⇒ the instance default, else `ask`. */
		questions?: unknown;
	};
	// Refused before a budget is opened or anything is queued: a typo here must not silently become `ask` on a run the caller meant to leave unattended.
	const parsedQuestions = parseQuestionsPolicy(body.questions);
	if (!parsedQuestions.ok) return c.json({ error: parsedQuestions.error, startState: "not_started" }, 400);
	const questions = parsedQuestions.value;
	if (body.requires !== undefined && (!Array.isArray(body.requires) || body.requires.length > 20 || body.requires.some((r) => typeof r !== "string" || !r.trim() || r.length > 60))) throw new HttpError(400, "requires must be a list of at most 20 requirements, each 1-60 characters (for example webkit, node>=22, wrangler, docker).");
	const requires = Array.isArray(body.requires) ? (body.requires as string[]).map((r) => r.trim()) : undefined;
	if (body.queuePosition !== undefined && body.queuePosition !== "end" && body.queuePosition !== "next") throw new HttpError(400, "queuePosition must be end or next");
	if (body.requestId !== undefined && (typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.requestId))) throw new HttpError(400, "requestId must contain 1–128 letters, numbers, underscores or hyphens");
	// A REPAIR run needs no words from the caller (#804): the Pilot's objective is the platform's
	// brief either way, and the run record carries a fixed label when none were given.
	const repairCheckout = body.repairCheckout === true;
	const objective = String(body.objective ?? "").trim() || (repairCheckout ? REPAIR_RUN_OBJECTIVE : "");
	if (!objective) return c.json({ error: "objective is required", startState: "not_started" }, 400);
	const loopLimits = await readLoopLimits(c.env, instanceId, session.uid).catch(() => ({})); // the objective cap (#854), then iterations (#820)
	const tooLong = objectiveTooLong(objective, effectiveMaxObjectiveChars(loopLimits));
	if (tooLong) return c.json({ error: tooLong, startState: "not_started" }, 400);
	// Which repo, when the caller knows (#374). Optional because it is driver-specific: a
	// supervisor delegating a goal names an agent, not a checkout, and the chat driver ignores it
	// entirely — but the Coding tab is open on ONE session and `repos[0]` is the wrong engine for
	// it. Not ownership-checked here: `pickLoopRepo` matches it against `listRepos`, which is
	// already scoped to this caller and instance.
	const repoId = typeof body.repoId === "string" && body.repoId.trim() ? body.repoId.trim() : undefined;
	// #877: `coding_loop_start` asks to be refused rather than guessed for on a multi-repo agent.
	// Absent everywhere else, so the console's Loop and supervisors keep "absent means you pick".
	const requireRepoChoice = body.requireRepoChoice === true;
	if (body.issue !== undefined && body.issue !== null && !(Number.isInteger(body.issue) && (body.issue as number) > 0)) {
		return c.json({ error: "issue must be a positive GitHub issue number", startState: "not_started" }, 400);
	}
	const issue = typeof body.issue === "number" ? body.issue : undefined;

	// Match the driver clamp so the returned iteration limit equals the limit actually run (#477, #820).
	// A coding agent with no count named gets the platform default of 30 (#1731); the chat driver keeps its 10.
	const ceilings = await resolveAccountCeilings(c.env, session.uid);
	// ONE Loop, in the ONE chat — but what it DRIVES is whatever the agent declares (#210).
	// Hardcoding AGENT_LOOP here meant a Repo Coder's Loop looped a chat with no write tools:
	// it could read its repo in a circle and never touch the engine. The supervisor path already
	// dispatched correctly; the owner's own button did not.
	const caps = await capabilitiesForInstance(c.env, instanceId, session.uid).catch(() => null);
	const driver = loopDriverFor(caps);
	const maxIterations =
		driver.id === "coding"
			? resolveCodingIterations({ requested: body.maxIterations, limits: loopLimits, ceiling: ceilings.loopMaxIterations })
			: clampIterations(sanitizeMaxIterations(body.maxIterations, ceilings.loopMaxIterations), loopLimits, ceilings.loopMaxIterations);
	// Only a coding run has a checkout to repair; a chat driver given the flag would loop its chat
	// on a brief about git, which is a run that can only fail.
	if (repairCheckout && driver.id !== "coding") return c.json({ error: "repairCheckout needs a coding agent — this agent's runs drive its chat, and there is no checkout to repair", startState: "not_started" }, 400);
	// A coding run drives the owner's local runner, which is a Pro feature (#868) — refused here,
	// before a pool is opened, rather than after it reaches a machine the paywall let it register.
	if (driver.id === "coding") {
		try { await requirePro(c.env, session); }
		catch (error) {
			if (error instanceof HttpError) return c.json({ error: error.message, startState: "not_started" }, error.status as 402);
			throw error;
		}
	}

	// Every server-driven loop gets a budget, even an unconfigured one — an autonomous run with
	// no spend bound is the failure #184 exists to prevent, and "we'll set a limit later" is how
	// the first runaway happens. sanitizeLimits clamps a request to the ceiling.
	const start = async () => {
		// Same issue already waiting or running in the repo this start resolves to (#925, #1253): hand THAT back on
		// every path, not only when the repo is busy. Resolved the way the driver resolves it, so repo-qualified.
		let dedupeRepoId = repoId;
		let dedupeGithubRepo: string | null = null;
		let repoResolved = false;
		if (driver.id === "coding") {
			const repos = await listRepos(c.env, instanceId, session.uid).catch(() => []);
			const dupRepo = pickLoopRepo(repos, repoId, { requireChoice: requireRepoChoice });
			if (dupRepo.ok) {
				dedupeRepoId = dupRepo.repo.id;
				dedupeGithubRepo = dupRepo.repo.githubRepo ?? null;
				repoResolved = true;
			}
			if (dupRepo.ok && !repairCheckout) {
				const dup = await findDuplicateObjective(c.env, { userId: session.uid, instanceId, repoId: dupRepo.repo.id, objective, issue });
				if (dup?.kind === "queued") return c.json({ queued: true, entry: dup.entry, duplicate_of: dup.entry.id, reason: "duplicate", startState: "not_started" }, 202);
				if (dup) return c.json({ runId: dup.runId, status: "running", duplicate_of: dup.runId, reason: "duplicate", objective: dup.objective, startState: "not_started" }, 200);
			}
		}
		// About to queue rather than run now (#1404): a LIVE check, not the cache `driver.start()` reads below,
		// because a stale cache is exactly how an already-closed issue got queued and only failed admission at
		// drain time, hours later, with the owner told nothing in between. `force` still overrides it.
		const refuseIfLinkedIssueClosed = async (): Promise<Response | null> => {
			if (body.force === true || !dedupeGithubRepo) return null;
			const liveIssue = startIssueFor({ issue, objective, githubRepo: dedupeGithubRepo });
			if (liveIssue == null) return null;
			const refusal = await liveIssueClosedRefusal(c.env, { userId: session.uid, githubRepo: dedupeGithubRepo, repoId: dedupeRepoId ?? "", issue: liveIssue });
			return refusal ? c.json({ error: refusal.error, reason: refusal.reason, startState: "not_started", ...(refusal.detail ?? {}) }, 409) : null;
		};
		// A forced start that queues keeps the owner's approval for the drain (#1728); nothing is recorded without `force` + a reason.
		const approvalFor = (audited: boolean) => approvalToRecord({ force: body.force, forceReason: body.forceReason, repair: repairCheckout, repoId: repoResolved ? (dedupeRepoId ?? null) : null, githubRepo: dedupeGithubRepo, objective, issue, audited });
		// Queued behind an earlier objective that is waiting out a timed backoff (#1388): do not start ahead of it. Objectives queued in
		// order (#507 → #508 → #509) depend on each other, and a runner that briefly missed a ping must not reorder them.
		if (driver.id === "coding" && body.queueIfBusy === true && body.queuePosition !== "next") {
			const ahead = await backingOffAhead(c.env, instanceId, dedupeRepoId ?? null);
			if (ahead) {
				const closed = await refuseIfLinkedIssueClosed();
				if (closed) return closed;
				const blocked = `An earlier queued objective is waiting to retry (${ahead.deferReason ?? "deferred"}, in ${Math.max(1, Math.ceil((ahead.nextRetryAt - Date.now()) / 60_000))} min), so this one is queued behind it to keep the order. Reorder the queue to change that.`;
				const dup = await findDuplicateObjective(c.env, { userId: session.uid, instanceId, repoId: dedupeRepoId, objective, issue });
				if (dup?.kind === "queued") return c.json({ queued: true, entry: dup.entry, duplicate_of: dup.entry.id, blocked }, 202);
				if (dup) return c.json({ runId: dup.runId, status: "running", duplicate_of: dup.runId, objective: dup.objective }, 200);
				// No start ran here, so no audit comment was posted: the drain posts the one (#1728).
				const entry = await enqueueObjective(c.env, { instanceId, repoId, userId: session.uid, objective, maxIterations: body.maxIterations ?? null, metadata: questions ? JSON.stringify({ questions }) : null, position: body.queuePosition, approval: approvalFor(false) });
				return c.json({ queued: true, entry, blocked }, 202);
			}
		}
		const budget = await openBudget(c.env, session.uid, instanceId, body.budget);
		const started = await driver.start({
			env: c.env,
			instanceId,
			userId: session.uid,
			objective,
			objectiveOrigin: body.objective ? { kind: "account", by: "console, API or MCP client" } : undefined, // proves the account, not the author (#1019)
			maxIterations,
			repoId,
			requireRepoChoice,
			questions,
			budgetId: budget.id,
			depth: 0,
			repairCheckout,
			issue,
			force: body.force === true,
			forceReason: typeof body.forceReason === "string" ? body.forceReason : undefined,
			requires,
		});
		if (!started.ok) {
			// Queue only the refusals WAITING fixes: an unusable checkout cannot be, while a busy repo, one
			// holding a closed run's unfinished work (#984) and a machine that is away (#1161) can.
			// The drain opens its own budget; this unspent pool is not reused.
			if (body.queueIfBusy === true && startRefusalIsWaitable(started.reason)) {
				const closed = await refuseIfLinkedIssueClosed();
				if (closed) return closed;
				// Same issue already waiting or running on this repo (#925): hand THAT back, not a second entry.
				const dup = await findDuplicateObjective(c.env, { userId: session.uid, instanceId, repoId: dedupeRepoId, objective, issue });
				if (dup?.kind === "queued") return c.json({ queued: true, entry: dup.entry, duplicate_of: dup.entry.id, blocked: started.error }, 202);
				if (dup) return c.json({ runId: dup.runId, status: "running", duplicate_of: dup.runId, objective: dup.objective }, 200);
				// A start that names `questions` keeps it through the wait (#1385); one that does not inherits the instance default when the drain starts it.
				const entry = await enqueueObjective(c.env, { instanceId, repoId, userId: session.uid, objective, maxIterations: body.maxIterations ?? null, metadata: questions ? JSON.stringify({ questions }) : null, position: body.queuePosition, deferral: started.reason ? { reason: started.reason, note: started.error } : undefined, approval: approvalFor(true) }); // true: this start already passed the guard and posted the audit comment (#1728)
				// 202, not 201: nothing was created that is running. The `blocked` sentence is the driver's
				// own refusal, kept so the caller can see WHAT it is waiting behind rather than only that
				// it is waiting.
				return c.json({ queued: true, entry, blocked: started.error }, 202);
			}
			if (started.reason === "duplicate" || started.reason === "issue_closed" || started.reason === "already_done") {
				return c.json({ error: started.error, reason: started.reason, startState: "not_started", ...(started.detail ?? {}) }, 409);
			}
			if (started.reason === "engine_auth") return c.json({ error: started.error, stopReason: "engine_auth", needsReauth: true, runId: started.runId ?? null }, 409); // #891: see lib/engine-auth-refusal.ts
			// A busy refusal names what holds the repo (#886), so "my earlier start landed" is a field, not a sentence.
			const holder = started.reason === "busy" ? await describeBusyHolder(c.env, { userId: session.uid, instanceId, repoId, excludeRequestId: body.requestId }).catch(() => null) : null;
			return c.json({ error: started.error, reason: started.reason ?? "refused", startState: "not_started", ...(holder ?? {}), ...(started.reason === "busy" ? { next: BUSY_NEXT } : {}) }, started.status as 409);
		}
		return c.json({ runId: started.runId, driver: started.driver, budgetId: budget.id, maxIterations, status: "running", startState: "started" }, 201);
	};
	// What the start became, recorded with its verified actor and linked to this request (#1017).
	const clientClaimed = clientClaimFrom(c.req.header("X-PAGS-Client"));
	const tracked = () => trackStartOutcome(c.env, { userId: session.uid, instanceId, requestId: body.requestId ?? null, clientClaimed }, start);
	return body.requestId
		? dispatchLoopStartReceipt(c.env, session.uid, instanceId, body.requestId, { objective, maxIterations: body.maxIterations ?? (driver.id === "coding" ? DEFAULT_CODING_ITERATIONS : 10), repoId: repoId ?? null, requireRepoChoice, queueIfBusy: body.queueIfBusy === true, repairCheckout, issue: issue ?? null, force: body.force === true, forceReason: body.forceReason ?? null, budget: body.budget ?? null, ...(questions ? { questions } : {}) }, tracked, (operation) => c.executionCtx.waitUntil(operation), clientClaimed)
		: tracked();
});

// Registered HERE, above `GET /:id/loop/:runId` — Hono matches in order, and `/loop/queue` would
// otherwise be read as a run id (#788). See `routes/loop-queue-routes.ts`.
registerLoopQueueRoutes(toolRoutes);
registerLoopContinueRoutes(toolRoutes);

/**
 * Loop presets (#234) — the named objectives the loop form offers, per instance.
 *
 * GET resolves creator-default-under-subscriber-override and says which one you are looking at, so
 * the editor knows whether "Reset" means anything. PUT stores the subscriber's list; an empty list
 * clears the override rather than storing an empty one.
 */
toolRoutes.get("/:id/loop-presets", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	return c.json(await readLoopPresets(c.env, instanceId, session.uid));
});

/**
 * Per-instance iteration bounds (#820) — how long a run on THIS agent may be, whatever the caller
 * asked for.
 *
 * GET answers with the configured bounds and the account ceiling they sit under, because a floor
 * read on its own cannot be judged: 30 means one thing beneath a ceiling of 50 and nothing at all
 * beneath a ceiling of 20. PUT stores them; sending neither field clears the configuration, the
 * same "remove the last one" gesture the presets editor uses. The stored result is handed back
 * rather than the request echoed, so a value the server normalised is visible rather than assumed.
 */
toolRoutes.get("/:id/loop-limits", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const [limits, ceilings] = await Promise.all([
		readLoopLimits(c.env, instanceId, session.uid),
		resolveAccountCeilings(c.env, session.uid),
	]);
	return c.json({ limits, accountCeiling: ceilings.loopMaxIterations, maxConfigurable: MAX_CONFIGURABLE_ITERATIONS, ...objectiveCapView(limits), ...codingDefaultView(limits, ceilings.loopMaxIterations), effectiveQuestions: limits.questions ?? "ask", ...providerRetryView(limits) });
});

toolRoutes.put("/:id/loop-limits", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { minIterations?: unknown; maxIterations?: unknown; maxObjectiveChars?: unknown; questions?: unknown; providerRetry?: unknown };
	// The provider-retry policy (#1391) is an object of numbers or `null` (back to the defaults); anything else is a 400, not a quiet "no change".
	if ("providerRetry" in body && body.providerRetry !== null && (typeof body.providerRetry !== "object" || Array.isArray(body.providerRetry))) {
		throw new HttpError(400, "providerRetry must be an object ({ attempts, baseMs, maxMs, jitter, fallbackModel }) or null");
	}
	// The fallback model (#1392) is the one field a typo must not quietly lose: refused, not dropped.
	if (body.providerRetry && typeof body.providerRetry === "object" && "fallbackModel" in body.providerRetry) {
		const problem = fallbackModelProblem((body.providerRetry as Record<string, unknown>).fallbackModel);
		if (problem) throw new HttpError(400, problem);
	}
	// An unrecognised value is a 400, not a quiet "no change": this setting decides whether runs may go unattended (#1385).
	if ("questions" in body) {
		const parsed = parseQuestionsPolicy(body.questions);
		if (!parsed.ok) throw new HttpError(400, parsed.error);
	}
	const saved = await writeLoopLimits(c.env, instanceId, session.uid, body);
	if (!saved) throw new HttpError(404, "instance not found");
	const ceilings = await resolveAccountCeilings(c.env, session.uid);
	return c.json({ limits: saved, accountCeiling: ceilings.loopMaxIterations, maxConfigurable: MAX_CONFIGURABLE_ITERATIONS, ...objectiveCapView(saved), ...codingDefaultView(saved, ceilings.loopMaxIterations), effectiveQuestions: saved.questions ?? "ask", ...providerRetryView(saved) });
});

toolRoutes.put("/:id/loop-presets", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as { presets?: unknown };
	const saved = await writeLoopPresets(c.env, instanceId, session.uid, body.presets);
	if (!saved) throw new HttpError(404, "instance not found");
	return c.json(saved);
});

/**
 * The run record plus the platform's OWN verdict on it (#580 AC3).
 *
 * `fd1c323` split liveness, progress and a park into three fields that can no longer contradict
 * each other. What it did not do is send the READING of them anywhere but the agent-facing work
 * report — so an MCP client still received `status:"running"`, two timestamps and an iteration
 * counter, and had to derive "is this alright" itself. That derivation is the defect, not the
 * fields: `work-report.ts:136-141` records a model reading "step 3/50 after 9 minutes" as a stall
 * and telling the owner there was "nothing I can do" while the engine was mid-edit, and the
 * intervention that invites destroys work that was progressing normally.
 *
 * So the verdict is computed ONCE, by the module that defines it, and shipped. Two surfaces
 * deriving health independently is precisely what #580 documents; `runHealth` and `waitClause` are
 * exported for this, and re-implementing either here would recreate the disagreement.
 *
 * The raw columns stay alongside it. The verdict is the answer; the fields are the evidence, and a
 * caller that wants to check the arithmetic must be able to.
 */
function withHealth<T extends Parameters<typeof runHealth>[0] & { runId: string }>(run: T, now: number, pending: Map<string, number>) {
	// `waitClause` returns null unless the run is running AND parked, so `waitNote` is present exactly when there
	// is something to say. #1231: an answer recorded and not yet applied is `answerPending`, said in the note too.
	const answerPendingSince = run.status === "running" && run.waitingReason === "decision" ? (pending.get(run.runId) ?? null) : null;
	return { ...run, health: runHealth(run, now), answerPending: answerPendingSince != null, waitNote: waitClause({ ...run, answerPendingSince }, now) };
}

toolRoutes.get("/:id/loop", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const now = Date.now();
	// A page with its place in the whole (#898): this returned the newest 50 and said nothing of
	// the rest, so an older run was unreachable and its absence read as "never ran".
	const limit = Math.max(1, Math.min(200, Number(c.req.query("limit")) || 50));
	const offset = Math.max(0, Math.trunc(Number(c.req.query("offset")) || 0));
	// `cursor` / `starts_cursor` (#1017): keyset continuations, stable under runs and receipts written or
	// deleted between page reads. `offset` / `starts_offset` remain the weaker legacy contract.
	const after = cursorParam(c.req.query("cursor"), "cursor");
	const startsAfter = cursorParam(c.req.query("starts_cursor"), "starts_cursor");
	const [{ runs, more, nextCursor }, { total, lowerBound: totalIsLowerBound }] = await Promise.all([pageLoopRuns(c.env, session.uid, instanceId, { limit, offset, after }), countLoopRuns(c.env, session.uid, instanceId, after ? 0 : offset + limit)]); // #1681: bounded
	const nextOffset = !after && more ? offset + runs.length : null;
	// The repository's pipeline, BESIDE the runs' `health` and never folded into it (#903).
	const repoCi = await instanceRepoCi(c.env, instanceId, session.uid);
	const startsPage = c.req.query("include_starts") === "true" ? await loopStartsPage(c.env, session.uid, instanceId, Number(c.req.query("starts_offset")), startsAfter) : {};
	const [pending, autoPickup, runnerGate] = await Promise.all([answersPendingFor(c.env, runs.map((r) => r.runId)), autoPickupStatus(c.env, instanceId, session.uid), instanceGateView(c.env, instanceId, session.uid)]); // #1231, #1233, #1275
	const facts = await sessionFactsFor(c.env, session.uid, runs.map((r) => r.sessionId ?? "")); // #1185: a run is read beside its session
	return c.json({ runs: runs.map((run) => reconcileRunWithSession(withHealth(run, now, pending), facts, now)), autoPickup, runnerGate, total, ...(totalIsLowerBound ? { totalIsLowerBound } : {}), offset: after ? null : offset, nextOffset, nextCursor, complete: !more, ...(repoCi ? { repoCi } : {}), ...startsPage });
});

/**
 * Poll ONE start by its request id (#1071) — what a caller that lost a `coding_loop_start` answer reads
 * instead of re-sending the whole start. Registered before `/:id/loop/:runId/…` so its literal segment
 * always wins. A request id this instance never received answers 200 `found:false`, not 404: "it never
 * arrived" is the answer the poll exists to give.
 */
toolRoutes.get("/:id/loop/starts/:requestId", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("id");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const requestId = c.req.param("requestId");
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new HttpError(400, "request_id must be 1-128 letters, digits, _ or - (the shape coding_loop_start accepts).");
	return c.json(await getLoopStart(c.env, session.uid, instanceId, requestId));
});

toolRoutes.get("/:id/loop/:runId", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	const run = await getLoopRun(c.env, session.uid, c.req.param("runId"));
	if (!run) throw new HttpError(404, "loop run not found");
	const repoCi = await instanceRepoCi(c.env, c.req.param("id"), session.uid);
	const now = Date.now();
	return c.json({ ...reconcileRunWithSession(withHealth(run, now, await answersPendingFor(c.env, [run.runId])), await sessionFactsFor(c.env, session.uid, [run.sessionId ?? ""]), now), ...(repoCi ? { repoCi } : {}), decisions: await listQuestionDecisions(c.env, session.uid, run.runId) });
});

toolRoutes.post("/:id/loop/:runId/cancel", async (c) => {
	const session = await requireUser(c);
	await requireOwnedInstance(c.env, c.req.param("id"), session.uid);
	// Cooperative: the flag is read at the top of the next iteration so the in-flight step
	// finishes and its spend settles. A hard kill would strand a budget reservation.
	const ok = await requestCancel(c.env, session.uid, c.req.param("runId"));
	if (!ok) throw new HttpError(404, "no running loop with that id");
	return c.json({ ok: true, status: "cancelling" });
});

/**
 * Agent-to-agent delegation (#159) — hand a goal to a subordinate's brain.
 *
 * Scoped to the SUPERVISOR. The configured graph decides who may drive whom: delegating to an
 * instance that is not your subordinate is a 403, which is what stops the supervision graph from
 * being merely advisory. Depth comes from the graph and the budget is inherited, so neither can
 * be understated by the caller.
 */
toolRoutes.post("/:id/delegate", async (c) => {
	const session = await requireUser(c);
	const supervisorInstanceId = c.req.param("id");
	await requireOwnedInstance(c.env, supervisorInstanceId, session.uid);
	const body = (await c.req.json().catch(() => ({}))) as {
		subordinateInstanceId?: string;
		objective?: string;
		maxIterations?: number;
		budgetId?: string;
		parentTraceId?: string;
	};
	const res = await delegateToInstance(c.env, {
		userId: session.uid,
		supervisorInstanceId,
		subordinateInstanceId: String(body.subordinateInstanceId ?? ""),
		objective: String(body.objective ?? ""),
		maxIterations: body.maxIterations,
		budgetId: body.budgetId ?? null,
		parentTraceId: body.parentTraceId ?? null,
	});
	if (!res.ok) throw new HttpError(res.status as 400, res.error);
	return c.json({ runId: res.runId, budgetId: res.budgetId, depth: res.depth, status: "running" }, 201);
});
