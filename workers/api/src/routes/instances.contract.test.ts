import { registerBrowserSettingsRoutes } from "./instances-browser-settings.js";
import { registerWebsiteAccessRoutes } from "./instances-website-access.js";
import { registerBrowserModeRoutes } from "./instances-browser-mode.js";
/**
 * The instance REST surface, held to a table — every value in it DERIVED by driving the
 * registered handler, never read out of the source (#305).
 *
 * ── Why a contract test and not just a split
 *
 * `routes/instances.ts` carried 55 of these 75 routes in one file. Size was not the
 * problem it caused. The problem is that a route's TENANT GATE is one `await
 * requireOwnedInstance(...)` line — or, on a dozen of them, an inline `SELECT id FROM
 * agent_instances WHERE id = ?1 AND user_id = ?2` — inside a closure that looks exactly
 * like its forty neighbours. Delete it and nothing typechecks differently, no test fails,
 * and no reviewer scrolling past the fortieth near-identical block sees it. `SECURITY.md`
 * calls per-route `user_id`/`owner_id` scoping the thing that stops cross-tenant reads,
 * and until this file nothing asserted it for more than a handful of routes by hand.
 *
 * So the table below is derived by ASKING each route, not by reading it:
 *
 *   1. the ordered route table            — `instanceRoutes.routes`
 *   2. which module registered each route — each `register*Routes` mounted on a bare Hono
 *   3. what an ANONYMOUS caller gets      — drive it with no Authorization header
 *   4. what a NON-OWNER caller gets       — drive it with a valid session for a user who
 *                                           owns nothing, against a D1 that resolves no
 *                                           ownership row for anybody
 *
 * (4) is the invariant. A route that loses its `WHERE user_id = ?` stops refusing and
 * starts doing work against someone else's instance, and the status it returns changes —
 * so it moves in this table, which is pinned. A route added without a gate arrives in the
 * table at once and fails until someone writes down what it is allowed to do.
 *
 * ── Also the evidence that the #305 split changed no behaviour
 *
 * This table was generated against the pre-split `instances.ts` (all 75 routes, 55 of them
 * in that one file) and is byte-identical against the post-split modules. Registration
 * ORDER is included on purpose: Hono matches in registration order, so a split that moves
 * a block past a sibling pattern is a behaviour change even when the route SET is equal.
 * That is why `registerTaskRoutes` / `registerChatRoutes` / `registerKnowledgeRoutes` are
 * called from the exact positions their blocks occupied rather than gathered with the
 * other five at the top of the file.
 *
 * ── Reading a status in the table
 *
 *   401  refused before identity resolved (no bearer)
 *   404  the tenant gate refused — the honest answer for "not yours", and what almost
 *        every `:instanceId` route must give a stranger
 *   403  a policy gate refused ahead of the tenant gate
 *   200  the route answered. On the NON-OWNER probe that has to be justified per route.
 *
 * A 500 here is a FAILURE, not a pass: it means the handler got past its gate and fell
 * over on a stubbed binding. "Did not return 2xx" would have accepted that, which is why
 * the exact code is pinned instead.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { HttpError } from "../lib/auth.js";
import { signSession } from "../lib/session.js";
import type { Env } from "../types.js";
import { registerApplyRoutes } from "./instances-apply.js";
import { registerOperatorManualRoutes } from "./instances-operator-manual.js";
import { registerBehaviourRoutes } from "./instances-behaviour.js";
import { registerBrowseRoutes } from "./instances-browse.js";
import { registerChatRoutes } from "./instances-chat.js";
import { registerFileUploadRoutes } from "./instances-files.js";
import { registerKnowledgeRoutes } from "./instances-knowledge.js";
import { registerTaskRoutes } from "./instances-tasks.js";
import { registerTaskActionRoutes } from "./instances-task-actions.js";
import { registerBoardOrderRoutes } from "./board-order-routes.js";
import { registerBoardProjectionRoutes } from "./board-projection-routes.js";
import { registerRuntimeBuilderRoutes } from "./instances-site-builder.js";
import { registerDeployStatusRoutes } from "./instances-deploy.js";
import { registerConnectorBindingRoutes } from "./instances-terminal.js";
import { registerTerminalHistoryRoutes } from "./instances-terminal-history.js";
import { registerJobEventRoutes } from "./instances-job-events.js";
import { CONNECTOR_CONSTRAINTS } from "../lib/surface-options.js";
import { registerTranslationRoutes } from "./instances-translation.js";
import { registerIdentityResyncRoutes } from "./instances-identity.js";
import { registerJobLeadRoutes } from "./instances-job-leads.js";
import { registerApplicationTailorRoutes } from "./instances-application-tailor.js";
import { registerApplicationRunnerRoutes } from "./instances-application-runner.js";
import { registerApplicationsRoutes } from "./instances-applications.js";
import { registerGmailScoutRoutes } from "./instances-gmail-scout.js";
import { registerCoderBrainRoutes } from "./instances-coder-brain.js";
import { registerInstanceDescriptionRoutes } from "./instances-description.js";
import { instanceRoutes } from "./instances.js";
import { registerBrowserEvidenceRoutes } from "./instances-browser-evidence.js";

const SECRET = "instances-contract-secret";

/**
 * A D1 that resolves NOTHING. Every ownership lookup — `requireOwnedInstance`, the inline
 * `SELECT id FROM agent_instances WHERE id = ?1 AND user_id = ?2`, the settings-schema
 * JOIN, the runtime rows — comes back empty, which is the state a stranger's request is
 * really in. Writes are counted rather than performed: a route that WRITES on this probe
 * has already lost, and the count is asserted below.
 */
function strangerEnv() {
	const writes: string[] = [];
	const DB = {
		prepare(sql: string) {
			const stmt = {
				bind: () => stmt,
				first: async () => null,
				all: async () => ({ results: [] }),
				run: async () => {
					writes.push(sql.replace(/\s+/g, " ").trim());
					return { meta: { changes: 0 } };
				},
			};
			return stmt;
		},
		batch: async (stmts: unknown[]) => {
			writes.push(`BATCH x${stmts.length}`);
			return [];
		},
	};
	// Bindings a gated handler must never reach. Each throws, so getting past the gate
	// surfaces as a 500 in the table rather than as a quiet pass.
	const boom = (what: string) => () => {
		throw new Error(`ungated: reached ${what}`);
	};
	const env = {
		SESSION_SIGNING_KEY: SECRET,
		DB,
		AGENT: { idFromName: boom("AgentDO.idFromName"), get: boom("AgentDO.get") },
		STORAGE: { get: boom("R2.get"), put: boom("R2.put"), createMultipartUpload: boom("R2.mpu") },
		AI: { run: boom("Workers AI") },
		RELAY: { idFromName: boom("RelayDO"), get: boom("RelayDO") },
	} as unknown as Env;
	return { env, writes };
}

function buildApp() {
	const { env, writes } = strangerEnv();
	const app = new Hono<{ Bindings: Env }>();
	app.route("/v1/instances", instanceRoutes);
	app.onError((err, c) => {
		if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
		return c.json({ error: (err as Error).message }, 500);
	});
	return { app, env, writes };
}

/** Concrete values for every path parameter the surface uses. */
const PARAMS: Record<string, string> = {
	agentId: "agent-1",
	instanceId: "instance-owned-by-someone-else",
	taskId: "task-1",
	runId: "site-builder-run-1",
	takeoverId: "takeover-1",
	index: "0",
	artifactId: "a".repeat(64),
	docId: "doc-1",
	turnId: "turn-1",
	uploadId: "upload-1",
	seq: "1",
	jobKey: "job-key-1",
	recordId: "lead-record-1",
	applicationId: "application-1",
	role: "resume",
	checkpointId: "checkpoint-1",
	handoffId: "handoff-1",
	requestId: "permission-request-1",
	hostname: "jobs.example.com",
};

function concrete(pattern: string): string {
	return pattern.replace(/:([A-Za-z_][\w]*)/g, (_m, name: string) => {
		const value = PARAMS[name];
		if (!value) throw new Error(`No probe value for :${name} — add one to PARAMS.`);
		return value;
	});
}

/** Every route the surface registers, in registration order, de-duplicated by method+path. */
function surface(): Array<{ method: string; path: string }> {
	const seen = new Set<string>();
	const out: Array<{ method: string; path: string }> = [];
	for (const r of instanceRoutes.routes) {
		const key = `${r.method} ${r.path}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ method: r.method, path: r.path });
	}
	return out;
}

/**
 * Bodies for the routes that VALIDATE before they check ownership. Without these the probe
 * short-circuits on a 400 and never reaches the tenant gate — it would assert that a
 * missing field is rejected, which is not the property under test.
 *
 * `POST /:instanceId/chat` used to be the clearest case and is deliberately NOT here any
 * more (#350): it now runs the ownership SELECT first, so an empty body from a stranger is
 * 404. Leaving it out is what makes that ordering an assertion — put a body back and the
 * probe stops being able to see the difference.
 */
const BODIES: Record<string, unknown> = {
	"POST /:instanceId/system-message": { content: "probe" },
	"POST /:instanceId/loop-decide": { objective: "probe", messages: [], iteration: 1, maxIterations: 2 },
	"POST /:instanceId/board/status": { jobKey: "j1", status: "" },
	"POST /:instanceId/board/order": { jobKey: "j1", to: "top" },
	"POST /:instanceId/tasks/direct": { title: "probe" },
	"POST /:instanceId/tasks/:taskId/hint": { hint: "probe" },
	"POST /:instanceId/tasks/:taskId/thread": { message: "probe" },
	"PUT /:instanceId/name": { name: "probe" },
	"POST /:instanceId/translate": { text: "probe", target: "fr" },
	"POST /:instanceId/browse": { url: "https://example.com" },
	"POST /:instanceId/apply": { url: "https://example.com/job" },
	"POST /:instanceId/input": { taskId: "task-1", value: "probe" },
};

/** Drive one route and report the status it answers with, plus any SQL it tried to write. */
async function probe(method: string, pattern: string, token?: string): Promise<{ status: number; writes: string[] }> {
	const { app, env, writes } = buildApp();
	const init: RequestInit = {
		method,
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			"Content-Type": "application/json",
		},
	};
	if (method !== "GET" && method !== "DELETE") init.body = JSON.stringify(BODIES[`${method} ${pattern}`] ?? {});
	const res = await app.request(`/v1/instances${concrete(pattern)}`, init, env);
	return { status: res.status, writes };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. The route table — set AND order
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generated from `instanceRoutes.routes` against the pre-split file and unchanged since.
 * `pnpm docs:drift` independently counts these against store/openapi.yaml; this pins the
 * ORDER too, which the OpenAPI scan (a set comparison over a regex) cannot see.
 */
const ROUTES = [
	"POST /:agentId/subscribe",
	"GET /my/instances",
	"GET /my/activity",
	"GET /my/disabled-instances",
	"GET /my/coding-history",
	"GET /:instanceId/tags",
	"PUT /:instanceId/tags",
	"GET /my/snapshot",
	"POST /:instanceId/runtime",
	"GET /:instanceId/runtime",
	"GET /:instanceId/runner-node",
	"PUT /:instanceId/runner-node",
	"GET /:instanceId/terminal-session",
	"PUT /:instanceId/terminal-session",
	"GET /:instanceId/terminal-history",
	"DELETE /:instanceId/terminal-history",
	"POST /:instanceId/runtime/job-event",
	"POST /:instanceId/runtime/heartbeat",
	"PUT /:instanceId/voice-audio/:turnId",
	"GET /:instanceId/voice-audio/:turnId",
	"GET /:instanceId/voice-settings",
	"GET /:instanceId/trace",
	"PUT /:instanceId/voice-settings",
	"DELETE /:instanceId/voice-settings",
	"PUT /:instanceId/name",
	"GET /:instanceId/settings",
	"PUT /:instanceId/settings",
	"GET /:instanceId/runtime/status",
	"PUT /:instanceId/apply-resume",
	"POST /:instanceId/apply-resume/parse",
	"GET /:instanceId/apply-resume/status",
	"DELETE /:instanceId/apply-resume",
	"GET /:instanceId/apply-resume",
	"GET /:instanceId/tasks/:taskId/shots/:seq",
	"GET /:instanceId/takeover",
	"GET /:instanceId/takeover/:taskId/frame",
	"POST /:instanceId/takeover/:taskId/input",
	"POST /:instanceId/takeover/:taskId/resume",
	"GET /:instanceId/instructions",
	"PUT /:instanceId/instructions",
	"GET /:instanceId/apply-tips",
	"POST /:instanceId/input",
	"POST /:instanceId/takeover/:taskId/end",
	"POST /:instanceId/apply",
	// The operator manual + its generated guide (#1109) — its own module, mounted after the apply group.
	"GET /:instanceId/operator-manual",
	"PUT /:instanceId/operator-manual",
	"GET /behaviour-schema",
	"GET /:instanceId/behaviour",
	"PUT /:instanceId/behaviour",
	"DELETE /:instanceId/behaviour",
	"GET /notification-vocabulary",
	"GET /:instanceId/notifications",
	"PUT /:instanceId/notifications",
	"DELETE /:instanceId/notifications",
	"GET /:instanceId/connection-guide",
	"GET /:instanceId/console-link",
	"GET /:instanceId/permission-requests",
	"GET /:instanceId/permission-requests/:requestId",
	"POST /:instanceId/permission-requests/:requestId/deny",
	"POST /:instanceId/permission-requests/:requestId/cancel",
	"POST /:instanceId/permission-requests/:requestId/approve",
	"POST /:instanceId/permission-requests/:requestId/resume",
	"GET /:instanceId/local-browser/settings",
	"PUT /:instanceId/local-browser/settings",
	"GET /:instanceId/local-browser/preflight",
	"GET /:instanceId/local-browser/consent",
	"PUT /:instanceId/local-browser/consent",
	"GET /:instanceId/local-browser/runs",
	"POST /:instanceId/local-browser/runs",
	"GET /:instanceId/local-browser/runs/:runId",
	"POST /:instanceId/local-browser/runs/:runId/findings/:index/save",
	"POST /:instanceId/local-browser/runs/:runId/findings/:index/skip",
	"POST /:instanceId/local-browser/runs/:runId/resume",
	"GET /:instanceId/local-browser/runs/:runId/frame",
	"POST /:instanceId/local-browser/runs/:runId/input",
	"POST /:instanceId/local-browser/runs/:runId/cancel",
	"GET /:instanceId/local-browser/runs/:runId/events",
	"POST /:instanceId/local-browser/runs/:runId/events",
	"POST /:instanceId/local-browser/runs/:runId/result",
	"GET /:instanceId/browser-verification",
	"PUT /:instanceId/browser-verification",
	"GET /:instanceId/browser-verification/runtimes",
	"GET /:instanceId/browser-takeovers",
	"POST /:instanceId/browser-takeovers",
	"GET /:instanceId/browser-takeovers/:takeoverId",
	"PATCH /:instanceId/browser-takeovers/:takeoverId",
	"GET /:instanceId/browser-runs/calls",
	"GET /:instanceId/browser-runs/state",
	"GET /:instanceId/browser-artifacts",
	"GET /:instanceId/browser-artifacts/:artifactId",
	"GET /:instanceId/gmail-scout/config",
	"PUT /:instanceId/gmail-scout/config",
	"POST /:instanceId/gmail-scout/scan",
	"POST /:instanceId/gmail-scout/reprocess",
	"POST /:instanceId/gmail-scout/repair-leads",
	"GET /:instanceId/gmail-scout/status",
	"GET /:instanceId/gmail-scout/scan-log",
	"GET /:instanceId/coder-brain",
	"PUT /:instanceId/coder-brain",
	"GET /:instanceId/auto-pickup",
	"PUT /:instanceId/auto-pickup",
	"GET /:instanceId/issue-quarantines",
	"POST /:instanceId/issue-quarantines/release",
	"GET /:instanceId/coder-questions",
	"GET /:instanceId/po-triage/reports",
	"GET /:instanceId/description",
	"POST /:instanceId/runner-attach",
	"GET /:instanceId/runner-setup",
	"GET /:instanceId/native/preflight",
	"GET /:instanceId/browser-settings",
	"PUT /:instanceId/browser-settings",
	"GET /:instanceId/browser-settings/session",
	"GET /:instanceId/website-requests",
	"GET /:instanceId/website-requests/:requestId",
	"POST /:instanceId/website-requests/:requestId/answer",
	"GET /:instanceId/website-grants",
	"DELETE /:instanceId/website-grants/:hostname",
	"GET /:instanceId/browser-mode",
	"PUT /:instanceId/browser-mode",
	"GET /:instanceId/browser-screenshots",
	"PUT /:instanceId/browser-screenshots",
	"POST /:instanceId/browse",
	"GET /:instanceId/translation",
	"PUT /:instanceId/translation",
	"DELETE /:instanceId/translation",
	"POST /:instanceId/translate",
	"POST /:instanceId/files/multipart/create",
	"PUT /:instanceId/files/multipart/:uploadId/part",
	"POST /:instanceId/files/multipart/:uploadId/complete",
	"DELETE /:instanceId/files/multipart/:uploadId",
	"GET /:instanceId/terminal-target",
	"PUT /:instanceId/terminal-target",
	"GET /:instanceId/tmux-session",
	"PUT /:instanceId/tmux-session",
	"GET /:instanceId/deploy-status",
	"GET /:instanceId/deploy-history",
	"PUT /:instanceId/deploy-status",
	"POST /:instanceId/resync-identity",
	"GET /:instanceId/job-leads/browser-verifications",
	"POST /:instanceId/job-leads/:recordId/browser-verification",
	"POST /:instanceId/job-applications/rekey",
	"POST /:instanceId/job-leads/manual-url",
	"POST /:instanceId/job-leads/:recordId/triage",
	"GET /:instanceId/original-finder/settings",
	"PUT /:instanceId/original-finder/settings",
	"GET /:instanceId/original-finder",
	"GET /:instanceId/application-tailor/settings",
	"PUT /:instanceId/application-tailor/settings",
	"GET /:instanceId/application-tailor/uploaded-sources",
	"GET /:instanceId/application-tailor/uploaded-sources/readiness",
	"PUT /:instanceId/application-tailor/uploaded-sources/:role",
	"DELETE /:instanceId/application-tailor/uploaded-sources/:role",
	"GET /:instanceId/applications",
	"POST /:instanceId/applications",
	"GET /:instanceId/applications/:applicationId",
	"POST /:instanceId/applications/:applicationId/cancel",
	"GET /:instanceId/application-runner/settings",
	"PUT /:instanceId/application-runner/settings",
	"GET /:instanceId/application-runs",
	"POST /:instanceId/application-runs",
	"GET /:instanceId/application-runs/:runId",
	"POST /:instanceId/application-runs/:runId/resume",
	"POST /:instanceId/application-runs/:runId/handoff",
	"GET /:instanceId/application-handoffs/:handoffId",
	"GET /:instanceId/application-runs/:runId/handoff",
	"GET /:instanceId/application-runs/:runId/handoff/frame",
	"POST /:instanceId/application-runs/:runId/handoff/input",
	"POST /:instanceId/application-runs/:runId/handoff/resume",
	"POST /:instanceId/application-runs/:runId/handoff/end",
	"GET /:instanceId/application-runs/:runId/reconciliation",
	"POST /:instanceId/application-runs/:runId/reconciliation",
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff",
	"GET /:instanceId/application-runs/:runId/reconciliation/handoff",
    "GET /:instanceId/application-reconciliation-handoffs/:handoffId",
	"GET /:instanceId/application-runs/:runId/reconciliation/handoff/frame",
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/input",
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/resume",
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/end",
	"POST /:instanceId/application-runs/:runId/cancel",
	"GET /:instanceId/application-runs/:runId/supervision",
	"POST /:instanceId/application-runs/:runId/supervision/checkpoints/:checkpointId/directives",
	"GET /:instanceId/application-queue",
	"GET /:instanceId/application-queue/item",
	"POST /:instanceId/application-queue/actions",
	"POST /:instanceId/applications/:applicationId/transfer",
	"GET /:instanceId/application-queue/:applicationId/trace",
	"DELETE /:instanceId/runtime",
	"GET /:instanceId/tasks",
	"GET /:instanceId/board",
	"POST /:instanceId/board/issues/sync",
	"POST /:instanceId/board/status",
	"GET /:instanceId/board-config",
	"PUT /:instanceId/board-config",
	"PUT /:instanceId/board/items/:jobKey/github-issue",
	"POST /:instanceId/board/github-issues/refresh",
	"POST /:instanceId/tasks",
	"POST /:instanceId/tasks/direct",
	"PATCH /:instanceId/tasks/:taskId",
	"POST /:instanceId/tasks/:taskId/run",
	"GET /:instanceId/tasks/:taskId/thread",
	"POST /:instanceId/tasks/:taskId/thread",
	"GET /:instanceId/tasks/:taskId",
	"POST /:instanceId/tasks/:taskId/approve",
	"POST /:instanceId/tasks/:taskId/hint",
	"POST /:instanceId/tasks/clear-finished",
	"DELETE /:instanceId/tasks/:taskId",
	"POST /:instanceId/tasks/:taskId/cancel",
	"GET /:instanceId/task-events",
	// A card's ordered action log, every task type (#1108) — `instances-task-actions.ts`.
	"GET /:instanceId/tasks/:taskId/actions",
	// Board order is run order (#1097) — `board-order-routes.ts`, registered right after the tasks group.
	"POST /:instanceId/board/order",
	// The shared card projection (#1698) — `board-projection-routes.ts`, registered right after board order.
	"GET /:instanceId/board/projection",
	"POST /:instanceId/site-builder/run",
	"GET /:instanceId/site-builder/:runId",
	"POST /:instanceId/site-builder/:runId/cancel",
	"POST /:instanceId/site-builder/:runId/approve",
	"POST /:instanceId/site-builder/:runId/refine",
	"POST /:instanceId/site-builder/:runId/capture",
	"POST /:instanceId/site-builder/:runId/evidence",
	"GET /:instanceId/site-builder/:runId/artifacts/:artifactId",
	"POST /:instanceId/chat",
	"POST /:instanceId/loop-decide",
	"POST /:instanceId/system-message",
	"GET /:instanceId/messages",
	"POST /:instanceId/knowledge",
	"DELETE /:instanceId/knowledge/:docId",
	"GET /:instanceId/knowledge/:docId",
	"PUT /:instanceId/knowledge/:docId",
	"POST /:instanceId/knowledge/ingest-url",
	"GET /:instanceId/knowledge",
	// Pause / resume (#825) — registered by `instances-lifecycle.ts` right after the knowledge group.
	"POST /:instanceId/pause",
	"POST /:instanceId/resume",
	"POST /:instanceId/enable",
	"POST /:instanceId/disable",
	"POST /:instanceId/cancel",
];

describe("the instance route surface", () => {
	it("registers exactly these routes, in this order", () => {
		expect(surface().map((r) => `${r.method} ${r.path}`)).toEqual(ROUTES);
	});

	it("has a probe value for every path parameter it uses", () => {
		// Non-vacuity. If a new parameter name appears, `concrete` throws here rather than in
		// the middle of a probe, where a thrown error would read as an ungated route.
		for (const r of surface()) expect(() => concrete(r.path)).not.toThrow();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Which module registered each route
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mount each helper on a BARE Hono and read what it put there — so the map below is the
 * modules' own answer, not a claim about where a handler is written. The routes left over
 * are `instances.ts`'s own.
 *
 * This is what makes a boundary hold. Nothing in the type system stops `POST
 * /:instanceId/knowledge` from being registered by whichever module a future edit happens
 * to be in; the split is only real while every route can still say where it lives.
 */
function routesOf(register: (app: Hono<{ Bindings: Env }>) => void): string[] {
	const probeApp = new Hono<{ Bindings: Env }>();
	register(probeApp);
	return probeApp.routes.map((r) => `${r.method} ${r.path}`);
}

const HELPERS: Record<string, (app: Hono<{ Bindings: Env }>) => void> = {
	"instances-browser-evidence.ts": registerBrowserEvidenceRoutes,
	"instances-website-access.ts": registerWebsiteAccessRoutes,
	"instances-browser-settings.ts": registerBrowserSettingsRoutes,
	"instances-browser-mode.ts": registerBrowserModeRoutes,
	"instances-apply.ts": registerApplyRoutes,
	"instances-operator-manual.ts": registerOperatorManualRoutes,
	"instances-behaviour.ts": registerBehaviourRoutes,
	"instances-browse.ts": registerBrowseRoutes,
	"instances-chat.ts": registerChatRoutes,
	"instances-files.ts": registerFileUploadRoutes,
	"instances-knowledge.ts": registerKnowledgeRoutes,
	"instances-tasks.ts": registerTaskRoutes,
	"instances-task-actions.ts": registerTaskActionRoutes,
	"board-order-routes.ts": registerBoardOrderRoutes,
	"board-projection-routes.ts": registerBoardProjectionRoutes,
	"instances-site-builder.ts": registerRuntimeBuilderRoutes,
	"instances-deploy.ts": registerDeployStatusRoutes,
	"instances-identity.ts": registerIdentityResyncRoutes,
	"instances-job-leads.ts": registerJobLeadRoutes,
	"instances-application-tailor.ts": registerApplicationTailorRoutes,
	"instances-application-runner.ts": registerApplicationRunnerRoutes,
	"instances-applications.ts": registerApplicationsRoutes,
	"instances-gmail-scout.ts": registerGmailScoutRoutes,
	"instances-coder-brain.ts": registerCoderBrainRoutes,
	"instances-description.ts": registerInstanceDescriptionRoutes,
	"instances-terminal.ts": registerConnectorBindingRoutes,
	"instances-terminal-history.ts": registerTerminalHistoryRoutes,
	"instances-job-events.ts": registerJobEventRoutes,
	"instances-translation.ts": registerTranslationRoutes,
};

/** module → the routes it owns. `instances.ts` is the remainder, computed not listed. */
const OWNERSHIP: Record<string, string[]> = {
	"instances-browser-evidence.ts": ["GET /:instanceId/browser-runs/calls", "GET /:instanceId/browser-runs/state"],
	"instances-apply.ts": [
		"PUT /:instanceId/apply-resume",
		"POST /:instanceId/apply-resume/parse",
		"GET /:instanceId/apply-resume/status",
		"DELETE /:instanceId/apply-resume",
		"GET /:instanceId/apply-resume",
		"GET /:instanceId/tasks/:taskId/shots/:seq",
		"GET /:instanceId/takeover",
		"GET /:instanceId/takeover/:taskId/frame",
		"POST /:instanceId/takeover/:taskId/input",
		"POST /:instanceId/takeover/:taskId/resume",
		"GET /:instanceId/instructions",
		"PUT /:instanceId/instructions",
		"GET /:instanceId/apply-tips",
		"POST /:instanceId/input",
		"POST /:instanceId/takeover/:taskId/end",
		"POST /:instanceId/apply",
	],
	"instances-operator-manual.ts": ["GET /:instanceId/operator-manual", "PUT /:instanceId/operator-manual"],
	"instances-behaviour.ts": [
		"GET /behaviour-schema",
		"GET /:instanceId/behaviour",
		"PUT /:instanceId/behaviour",
		"DELETE /:instanceId/behaviour",
	],
	"instances-notifications.ts": [
		"GET /notification-vocabulary",
		"GET /:instanceId/notifications",
		"PUT /:instanceId/notifications",
		"DELETE /:instanceId/notifications",
	],
	"instances-guide.ts": ["GET /:instanceId/connection-guide"],
	"instances-console-link.ts": ["GET /:instanceId/console-link"],
	"instances-permission-requests.ts": [
		"GET /:instanceId/permission-requests",
		"GET /:instanceId/permission-requests/:requestId",
		"POST /:instanceId/permission-requests/:requestId/deny",
		"POST /:instanceId/permission-requests/:requestId/cancel",
		"POST /:instanceId/permission-requests/:requestId/approve",
		"POST /:instanceId/permission-requests/:requestId/resume",
	],
	"instances-local-browser.ts": [
		"GET /:instanceId/local-browser/settings",
		"PUT /:instanceId/local-browser/settings",
		"GET /:instanceId/local-browser/preflight",
		"GET /:instanceId/local-browser/consent",
		"PUT /:instanceId/local-browser/consent",
		"GET /:instanceId/local-browser/runs",
		"POST /:instanceId/local-browser/runs",
		"GET /:instanceId/local-browser/runs/:runId",
		"POST /:instanceId/local-browser/runs/:runId/findings/:index/save",
		"POST /:instanceId/local-browser/runs/:runId/findings/:index/skip",
		"POST /:instanceId/local-browser/runs/:runId/resume",
		"GET /:instanceId/local-browser/runs/:runId/frame",
		"POST /:instanceId/local-browser/runs/:runId/input",
		"POST /:instanceId/local-browser/runs/:runId/cancel",
		"GET /:instanceId/local-browser/runs/:runId/events",
		"POST /:instanceId/local-browser/runs/:runId/events",
		"POST /:instanceId/local-browser/runs/:runId/result",
	],
	"instances-browser-verification.ts": ["GET /:instanceId/browser-verification", "PUT /:instanceId/browser-verification", "GET /:instanceId/browser-verification/runtimes"],
	"instances-browser-takeovers.ts": ["GET /:instanceId/browser-takeovers", "POST /:instanceId/browser-takeovers", "GET /:instanceId/browser-takeovers/:takeoverId", "PATCH /:instanceId/browser-takeovers/:takeoverId"],
	"instances-browser-artifacts.ts": ["GET /:instanceId/browser-artifacts", "GET /:instanceId/browser-artifacts/:artifactId"],
	"instances-runner-attach.ts": ["PUT /:instanceId/runner-node", "POST /:instanceId/runner-attach"],
	"instances-runner-setup.ts": ["GET /:instanceId/runner-setup"],
	"instances-native.ts": ["GET /:instanceId/native/preflight"],
	"instances-website-access.ts": ["GET /:instanceId/website-requests", "GET /:instanceId/website-requests/:requestId", "POST /:instanceId/website-requests/:requestId/answer", "GET /:instanceId/website-grants", "DELETE /:instanceId/website-grants/:hostname"],
	"instances-browser-settings.ts": ["GET /:instanceId/browser-settings", "PUT /:instanceId/browser-settings", "GET /:instanceId/browser-settings/session"],
	"instances-browser-mode.ts": ["GET /:instanceId/browser-mode", "PUT /:instanceId/browser-mode"],
	"instances-browser-screenshots.ts": ["GET /:instanceId/browser-screenshots", "PUT /:instanceId/browser-screenshots"],
	"instances-lifecycle.ts": ["POST /:instanceId/pause", "POST /:instanceId/resume", "POST /:instanceId/enable", "POST /:instanceId/disable"],
	"instances-job-leads.ts": ["GET /:instanceId/job-leads/browser-verifications", "POST /:instanceId/job-leads/:recordId/browser-verification", "POST /:instanceId/job-applications/rekey", "POST /:instanceId/job-leads/manual-url", "POST /:instanceId/job-leads/:recordId/triage"],
	"instances-gmail-scout.ts": [
		"GET /:instanceId/gmail-scout/config",
		"PUT /:instanceId/gmail-scout/config",
		"POST /:instanceId/gmail-scout/scan",
		"POST /:instanceId/gmail-scout/reprocess",
		"POST /:instanceId/gmail-scout/repair-leads",
		"GET /:instanceId/gmail-scout/status",
	"GET /:instanceId/gmail-scout/scan-log",
	],
	"instances-coder-brain.ts": ["GET /:instanceId/coder-brain", "PUT /:instanceId/coder-brain", "GET /:instanceId/auto-pickup", "PUT /:instanceId/auto-pickup", "GET /:instanceId/issue-quarantines", "POST /:instanceId/issue-quarantines/release", "GET /:instanceId/coder-questions", "GET /:instanceId/po-triage/reports"],
	"instances-description.ts": ["GET /:instanceId/description"],
	"instances-original-finder.ts": ["GET /:instanceId/original-finder/settings", "PUT /:instanceId/original-finder/settings", "GET /:instanceId/original-finder"],
	"instances-application-tailor.ts": [
		"GET /:instanceId/application-tailor/settings",
		"PUT /:instanceId/application-tailor/settings",
		"GET /:instanceId/application-tailor/uploaded-sources",
		"GET /:instanceId/application-tailor/uploaded-sources/readiness",
		"PUT /:instanceId/application-tailor/uploaded-sources/:role",
		"DELETE /:instanceId/application-tailor/uploaded-sources/:role",
		"GET /:instanceId/applications",
		"POST /:instanceId/applications",
		"GET /:instanceId/applications/:applicationId",
		"POST /:instanceId/applications/:applicationId/cancel",
	],
	"instances-application-runner.ts": [
		"GET /:instanceId/application-runner/settings",
		"PUT /:instanceId/application-runner/settings",
		"GET /:instanceId/application-runs",
		"POST /:instanceId/application-runs",
		"GET /:instanceId/application-runs/:runId",
		"POST /:instanceId/application-runs/:runId/resume",
		"POST /:instanceId/application-runs/:runId/handoff",
		"GET /:instanceId/application-handoffs/:handoffId",
		"GET /:instanceId/application-runs/:runId/handoff",
		"GET /:instanceId/application-runs/:runId/handoff/frame",
		"POST /:instanceId/application-runs/:runId/handoff/input",
		"POST /:instanceId/application-runs/:runId/handoff/resume",
		"POST /:instanceId/application-runs/:runId/handoff/end",
		"GET /:instanceId/application-runs/:runId/reconciliation",
		"POST /:instanceId/application-runs/:runId/reconciliation",
		"POST /:instanceId/application-runs/:runId/reconciliation/handoff",
		"GET /:instanceId/application-runs/:runId/reconciliation/handoff",
    "GET /:instanceId/application-reconciliation-handoffs/:handoffId",
		"GET /:instanceId/application-runs/:runId/reconciliation/handoff/frame",
		"POST /:instanceId/application-runs/:runId/reconciliation/handoff/input",
		"POST /:instanceId/application-runs/:runId/reconciliation/handoff/resume",
		"POST /:instanceId/application-runs/:runId/reconciliation/handoff/end",
		"POST /:instanceId/application-runs/:runId/cancel",
		"GET /:instanceId/application-runs/:runId/supervision",
		"POST /:instanceId/application-runs/:runId/supervision/checkpoints/:checkpointId/directives",
	],
	"instances-applications.ts": [
		"GET /:instanceId/application-queue",
		"GET /:instanceId/application-queue/item",
		"POST /:instanceId/application-queue/actions",
		"POST /:instanceId/applications/:applicationId/transfer",
		"GET /:instanceId/application-queue/:applicationId/trace",
	],
	"instances-browse.ts": ["POST /:instanceId/browse"],
	"instances-chat.ts": [
		"POST /:instanceId/chat",
		"POST /:instanceId/loop-decide",
		"POST /:instanceId/system-message",
		"GET /:instanceId/messages",
	],
	"instances-files.ts": [
		"POST /:instanceId/files/multipart/create",
		"PUT /:instanceId/files/multipart/:uploadId/part",
		"POST /:instanceId/files/multipart/:uploadId/complete",
		"DELETE /:instanceId/files/multipart/:uploadId",
	],
	"instances-knowledge.ts": [
		"POST /:instanceId/knowledge",
		"DELETE /:instanceId/knowledge/:docId",
		"GET /:instanceId/knowledge/:docId",
		"PUT /:instanceId/knowledge/:docId",
		"POST /:instanceId/knowledge/ingest-url",
		"GET /:instanceId/knowledge",
	],
	"instances-task-actions.ts": ["GET /:instanceId/tasks/:taskId/actions"],
	"instances-tasks.ts": [
		"GET /:instanceId/tasks",
		"GET /:instanceId/board",
		"POST /:instanceId/board/issues/sync",
		"POST /:instanceId/board/status",
		"GET /:instanceId/board-config",
		"PUT /:instanceId/board-config",
		"PUT /:instanceId/board/items/:jobKey/github-issue",
		"POST /:instanceId/board/github-issues/refresh",
		"POST /:instanceId/tasks",
		"POST /:instanceId/tasks/direct",
		"PATCH /:instanceId/tasks/:taskId",
		"POST /:instanceId/tasks/:taskId/run",
		"GET /:instanceId/tasks/:taskId/thread",
		"POST /:instanceId/tasks/:taskId/thread",
		"GET /:instanceId/tasks/:taskId",
		"POST /:instanceId/tasks/:taskId/approve",
		"POST /:instanceId/tasks/:taskId/hint",
		"POST /:instanceId/tasks/clear-finished",
		"DELETE /:instanceId/tasks/:taskId",
		"POST /:instanceId/tasks/:taskId/cancel",
		"GET /:instanceId/task-events",
	],
	"board-order-routes.ts": ["POST /:instanceId/board/order"],
	"board-projection-routes.ts": ["GET /:instanceId/board/projection"],
	"instances-deploy.ts": [
		"GET /:instanceId/deploy-status",
		"GET /:instanceId/deploy-history",
		"PUT /:instanceId/deploy-status",
	],
	"instances-identity.ts": ["POST /:instanceId/resync-identity"],
	"instances-terminal.ts": [
		"GET /:instanceId/terminal-target",
		"PUT /:instanceId/terminal-target",
		"GET /:instanceId/tmux-session",
		"PUT /:instanceId/tmux-session",
	],
	// A repo-less terminal's record, kept after the terminal ends (#878) — mounted right after the
	// terminal-session pair it extends.
	"instances-terminal-history.ts": ["GET /:instanceId/terminal-history", "DELETE /:instanceId/terminal-history"],
	"instances-job-events.ts": ["POST /:instanceId/runtime/job-event"],
	"instances-site-builder.ts": [
		"POST /:instanceId/site-builder/run",
		"GET /:instanceId/site-builder/:runId",
		"POST /:instanceId/site-builder/:runId/cancel",
		"POST /:instanceId/site-builder/:runId/approve",
		"POST /:instanceId/site-builder/:runId/refine",
		"POST /:instanceId/site-builder/:runId/capture",
		"POST /:instanceId/site-builder/:runId/evidence",
		"GET /:instanceId/site-builder/:runId/artifacts/:artifactId",
	],
	"instances-translation.ts": [
		"GET /:instanceId/translation",
		"PUT /:instanceId/translation",
		"DELETE /:instanceId/translation",
		"POST /:instanceId/translate",
	],
};

/** What is left in `instances.ts` after #305: subscribe/cancel, runtime + nodes, voice, settings, trace. */
const INSTANCES_TS = [
	"POST /:agentId/subscribe",
	"GET /my/instances",
	"GET /my/activity",
	"GET /my/disabled-instances",
	"GET /my/coding-history",
	"GET /:instanceId/tags",
	"PUT /:instanceId/tags",
	"GET /my/snapshot",
	"POST /:instanceId/runtime",
	"GET /:instanceId/runtime",
	"GET /:instanceId/runner-node",
	"GET /:instanceId/terminal-session",
	"PUT /:instanceId/terminal-session",
	"POST /:instanceId/runtime/heartbeat",
	"PUT /:instanceId/voice-audio/:turnId",
	"GET /:instanceId/voice-audio/:turnId",
	"GET /:instanceId/voice-settings",
	"GET /:instanceId/trace",
	"PUT /:instanceId/voice-settings",
	"DELETE /:instanceId/voice-settings",
	"PUT /:instanceId/name",
	"GET /:instanceId/settings",
	"PUT /:instanceId/settings",
	"GET /:instanceId/runtime/status",
	"DELETE /:instanceId/runtime",
	"POST /:instanceId/cancel",
];

describe("every route can say which module registered it", () => {
	for (const [module, register] of Object.entries(HELPERS)) {
		it(`${module} registers exactly its documented routes`, () => {
			expect(routesOf(register)).toEqual(OWNERSHIP[module]);
		});
	}

	it("the remainder is instances.ts's own, and nothing is unattributed", () => {
		const claimed = new Set(Object.values(OWNERSHIP).flat());
		const remainder = ROUTES.filter((r) => !claimed.has(r));
		expect(remainder).toEqual(INSTANCES_TS);
		// Both directions: a helper claiming a route the surface no longer has is dead config.
		const all = new Set(ROUTES);
		expect([...claimed].filter((r) => !all.has(r))).toEqual([]);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 3 + 4. What a stranger gets — the tenant gate, derived
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `route → [anonymous status, non-owner status]`, both DERIVED by driving the handler.
 *
 * The second number is the invariant. 404 means the tenant gate refused: the route asked
 * D1 for a row scoped to the caller, got nothing, and stopped. Anything else is written
 * down with a reason.
 */
const GATES: Record<string, [number, number]> = {
	// `subscribe` creates; there is no instance to own yet. It resolves an AGENT (404 here
	// because the stub D1 publishes none), so it is gated on the agent's visibility, not on
	// a tenant row — the one route on this surface for which that is correct.
	"POST /:agentId/subscribe": [401, 404],
	// The list route IS the tenant query: `WHERE i.user_id = ?1`. A stranger gets 200 and an
	// empty list, which is the right answer and not a hole — asserted as empty below.
	"GET /my/instances": [401, 200],
	// Same shape, same reason: the activity read is `WHERE user_id = ?1` twice over, so a stranger
	// gets 200 and an empty list rather than a 404 about someone else's instances.
	"GET /my/activity": [401, 200],
	// #1335: the owner-wide coding history reads every source by `user_id = ?1`, so a stranger gets 200 and an empty history.
	// #1383: the Disabled list reads `user_id = ?1` only, so a stranger gets 200 and an empty list.
	"GET /my/disabled-instances": [401, 200],
	"GET /my/coding-history": [401, 200],
	// #961: the snapshot is the tenant query too — a stranger gets 200 and no instances.
	"GET /:instanceId/tags": [401, 404],
	"PUT /:instanceId/tags": [401, 404],
	"GET /my/snapshot": [401, 200],
	"POST /:instanceId/runtime": [401, 404],
	"GET /:instanceId/runtime": [401, 404],
	"GET /:instanceId/runner-node": [401, 404],
	"PUT /:instanceId/runner-node": [401, 404],
	// The last-selected terminal session for this instance (#491). Same gate as runner-node.
	"GET /:instanceId/terminal-session": [401, 404],
	"PUT /:instanceId/terminal-session": [401, 404],
	"GET /:instanceId/terminal-history": [401, 404],
	"DELETE /:instanceId/terminal-history": [401, 404],
	"POST /:instanceId/runtime/job-event": [401, 404],
	"POST /:instanceId/runtime/heartbeat": [401, 404],
	"PUT /:instanceId/voice-audio/:turnId": [401, 404],
	"GET /:instanceId/voice-audio/:turnId": [401, 404],
	"GET /:instanceId/voice-settings": [401, 404],
	"GET /:instanceId/trace": [401, 404],
	"PUT /:instanceId/voice-settings": [401, 404],
	"DELETE /:instanceId/voice-settings": [401, 404],
	// Was [401, 200] — the hole this table found (#305) and #350 closed. `readInstanceConfig`
	// answers `{}` for a row that is not yours exactly as it does for an owned instance with no
	// config, so reading it was never a tenant check; the route is gated on `requireOwnedInstance`
	// now. The probe still sends a well-formed `{name:"probe"}` (see BODIES) so this asserts that
	// a REAL rename is refused, not merely that a malformed one is.
	"PUT /:instanceId/name": [401, 404],
	"GET /:instanceId/settings": [401, 404],
	"PUT /:instanceId/settings": [401, 404],
	"GET /:instanceId/runtime/status": [401, 404],
	"PUT /:instanceId/apply-resume": [401, 404],
	"POST /:instanceId/apply-resume/parse": [401, 404],
	"GET /:instanceId/apply-resume/status": [401, 404],
	"DELETE /:instanceId/apply-resume": [401, 404],
	// The runner's own résumé download. Authenticated by a signed, expiring `?uid&exp&token`
	// HMAC rather than a session — the runner has no bearer — so a session, valid or not, is
	// simply not the credential this route accepts. 401 for everyone without the signature.
	"GET /:instanceId/apply-resume": [401, 401],
	"GET /:instanceId/tasks/:taskId/shots/:seq": [401, 404],
	"GET /:instanceId/takeover": [401, 404],
	"GET /:instanceId/takeover/:taskId/frame": [401, 404],
	"POST /:instanceId/takeover/:taskId/input": [401, 404],
	"POST /:instanceId/takeover/:taskId/resume": [401, 404],
	"GET /:instanceId/instructions": [401, 404],
	"PUT /:instanceId/instructions": [401, 404],
	"GET /:instanceId/apply-tips": [401, 404],
	"GET /:instanceId/operator-manual": [401, 404],
	"PUT /:instanceId/operator-manual": [401, 404],
	"POST /:instanceId/input": [401, 404],
	"POST /:instanceId/takeover/:taskId/end": [401, 404],
	"POST /:instanceId/apply": [401, 404],
	// The behaviour FIELD TABLE — the vocabulary the console renders and the prompt is built
	// from. Public by design: it is the same table for every agent and carries no instance.
	"GET /behaviour-schema": [200, 200],
	"GET /:instanceId/behaviour": [401, 404],
	"PUT /:instanceId/behaviour": [401, 404],
	"DELETE /:instanceId/behaviour": [401, 404],
	// The notification VOCABULARY (#992) — the types, events, channels and severities a policy
	// rule may name. Public for the same reason the behaviour table above is: the same list for
	// every agent, carrying no instance and nothing user-specific.
	"GET /notification-vocabulary": [200, 200],
	// The policy itself is per-instance and owner-scoped, so a stranger gets the same 404 as
	// every other per-instance read — never an empty policy, which would be a statement about
	// whether that instance exists.
	"GET /:instanceId/notifications": [401, 404],
	"PUT /:instanceId/notifications": [401, 404],
	"DELETE /:instanceId/notifications": [401, 404],
	// The generated connection guide (#772). Derived state, but every input is tenant-scoped and
	// the route opens with `requireOwnedInstance`, so a stranger gets the same 404 as every other
	// per-instance read — not an empty guide, which would be a statement about an instance.
	"GET /:instanceId/connection-guide": [401, 404],
	"GET /:instanceId/console-link": [401, 404],
	"GET /:instanceId/permission-requests": [401, 404],
	"GET /:instanceId/permission-requests/:requestId": [401, 404],
	"POST /:instanceId/permission-requests/:requestId/deny": [401, 404],
	"POST /:instanceId/permission-requests/:requestId/cancel": [401, 404],
	"POST /:instanceId/permission-requests/:requestId/approve": [401, 404],
	"POST /:instanceId/permission-requests/:requestId/resume": [401, 404],
	"GET /:instanceId/local-browser/settings": [401, 404],
	"PUT /:instanceId/local-browser/settings": [401, 404],
	"GET /:instanceId/local-browser/preflight": [401, 404],
	"GET /:instanceId/local-browser/consent": [401, 404],
	"PUT /:instanceId/local-browser/consent": [401, 404],
	"GET /:instanceId/local-browser/runs": [401, 404],
	"POST /:instanceId/local-browser/runs": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/findings/:index/save": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/findings/:index/skip": [401, 404],
	"GET /:instanceId/local-browser/runs/:runId": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/resume": [401, 404],
	"GET /:instanceId/local-browser/runs/:runId/frame": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/input": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/cancel": [401, 404],
	"GET /:instanceId/local-browser/runs/:runId/events": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/events": [401, 404],
	"POST /:instanceId/local-browser/runs/:runId/result": [401, 404],
	"GET /:instanceId/browser-verification": [401, 404],
	"PUT /:instanceId/browser-verification": [401, 404],
	"GET /:instanceId/browser-verification/runtimes": [401, 404],
	"GET /:instanceId/browser-takeovers": [401, 404],
	"GET /:instanceId/browser-runs/calls": [401, 404],
	"GET /:instanceId/browser-runs/state": [401, 404],
	"GET /:instanceId/browser-artifacts": [401, 404],
	"GET /:instanceId/browser-artifacts/:artifactId": [401, 404],
	"POST /:instanceId/browser-takeovers": [401, 404],
	"GET /:instanceId/browser-takeovers/:takeoverId": [401, 404],
	"PATCH /:instanceId/browser-takeovers/:takeoverId": [401, 404],
	// Owner-scoped before it reads the pin or touches a relay (#856): a stranger learns nothing about the agent's machines.
	"POST /:instanceId/runner-attach": [401, 404],
	// Owner-scoped before it reads a heartbeat, an installation or a repo (#868): a stranger learns nothing about the owner's machines.
	"GET /:instanceId/runner-setup": [401, 404],
	// Owner-scoped before it reads a runner or the machine's opt-in (#1057).
	"GET /:instanceId/native/preflight": [401, 404],
	"GET /:instanceId/website-requests": [401, 404],
	"GET /:instanceId/website-requests/:requestId": [401, 404],
	"POST /:instanceId/website-requests/:requestId/answer": [401, 404],
	"GET /:instanceId/website-grants": [401, 404],
	"DELETE /:instanceId/website-grants/:hostname": [401, 404],
	"GET /:instanceId/browser-settings": [401, 404],
	"PUT /:instanceId/browser-settings": [401, 404],
	"GET /:instanceId/browser-settings/session": [401, 404],
	"GET /:instanceId/browser-mode": [401, 404],
	"PUT /:instanceId/browser-mode": [401, 404],
	"GET /:instanceId/browser-screenshots": [401, 404],
	"PUT /:instanceId/browser-screenshots": [401, 404],
	"POST /:instanceId/browse": [401, 404],
	"GET /:instanceId/translation": [401, 404],
	"PUT /:instanceId/translation": [401, 404],
	"DELETE /:instanceId/translation": [401, 404],
	"POST /:instanceId/translate": [401, 404],
	"POST /:instanceId/files/multipart/create": [401, 404],
	"PUT /:instanceId/files/multipart/:uploadId/part": [401, 404],
	"POST /:instanceId/files/multipart/:uploadId/complete": [401, 404],
	"DELETE /:instanceId/files/multipart/:uploadId": [401, 404],
	// The terminal-target binding (#402). Same shape as `/runner-node` above and gated the same
	// way: the subscriber's half of a creator-declared ceiling is still the subscriber's, so a
	// stranger must not read WHICH pane someone else's agent drives, let alone rebind it.
	"GET /:instanceId/terminal-target": [401, 404],
	"PUT /:instanceId/terminal-target": [401, 404],
	// The tmux-session binding (#447) — the same route pair for the connector the one PUBLISHED
	// Operator actually runs on. Gated identically, and it has to be: which pane an agent may drive
	// is exactly as much somebody else's business as which terminal.
	"GET /:instanceId/tmux-session": [401, 404],
	"PUT /:instanceId/tmux-session": [401, 404],
	// Deployment / build status (#488). Owner-only: a stranger must not see which repo someone
	// else's instance tracks or read their build history.
	"GET /:instanceId/deploy-status": [401, 404],
	"GET /:instanceId/deploy-history": [401, 404],
	"PUT /:instanceId/deploy-status": [401, 404],
	// Owner-initiated seed-personality resync (#496 AC2). Owner-only: only the instance owner
	// may pull an updated personality from the agent template into their instance DO.
	"POST /:instanceId/resync-identity": [401, 404],
	// The explicit human triage boundary (#955) opens with the instance owner check before it
	// reads the lead or can enqueue a downstream application handoff.
	"GET /:instanceId/job-leads/browser-verifications": [401, 404],
	"POST /:instanceId/job-leads/:recordId/browser-verification": [401, 404],
	"POST /:instanceId/job-leads/manual-url": [401, 404],
	"POST /:instanceId/job-applications/rekey": [401, 404],
	"POST /:instanceId/job-leads/:recordId/triage": [401, 404],
	"GET /:instanceId/gmail-scout/config": [401, 404],
	"PUT /:instanceId/gmail-scout/config": [401, 404],
	"POST /:instanceId/gmail-scout/scan": [401, 404],
	"POST /:instanceId/gmail-scout/reprocess": [401, 404],
	"POST /:instanceId/gmail-scout/repair-leads": [401, 404],
	"GET /:instanceId/gmail-scout/status": [401, 404],
	"GET /:instanceId/gmail-scout/scan-log": [401, 404],
	// #1027: the coder brain switch and triage reports open with the instance-owner check.
	"GET /:instanceId/coder-brain": [401, 404],
	"PUT /:instanceId/coder-brain": [401, 404],
	"GET /:instanceId/auto-pickup": [401, 404],
	"PUT /:instanceId/auto-pickup": [401, 404],
	"GET /:instanceId/issue-quarantines": [401, 404],
	"POST /:instanceId/issue-quarantines/release": [401, 404],
	"GET /:instanceId/coder-questions": [401, 404],
	"GET /:instanceId/po-triage/reports": [401, 404],
	// #1002's execution projection uses requireOwnedInstance before every dependent read.
	"GET /:instanceId/description": [401, 404],
	// Application Tailor (#956): every route opens with the instance-owner check.
	"GET /:instanceId/original-finder/settings": [401, 404],
	"PUT /:instanceId/original-finder/settings": [401, 404],
	"GET /:instanceId/original-finder": [401, 404],
	"GET /:instanceId/application-tailor/settings": [401, 404],
	"PUT /:instanceId/application-tailor/settings": [401, 404],
	"GET /:instanceId/application-tailor/uploaded-sources": [401, 404],
	"GET /:instanceId/application-tailor/uploaded-sources/readiness": [401, 404],
	"PUT /:instanceId/application-tailor/uploaded-sources/:role": [401, 404],
	"DELETE /:instanceId/application-tailor/uploaded-sources/:role": [401, 404],
	"GET /:instanceId/applications": [401, 404],
	"POST /:instanceId/applications": [401, 404],
	"GET /:instanceId/applications/:applicationId": [401, 404],
	"POST /:instanceId/applications/:applicationId/cancel": [401, 404],
	// Application Runner (#957): every route opens with the instance-owner check.
	"GET /:instanceId/application-runner/settings": [401, 404],
	"PUT /:instanceId/application-runner/settings": [401, 404],
	"GET /:instanceId/application-runs": [401, 404],
	"POST /:instanceId/application-runs": [401, 404],
	"GET /:instanceId/application-runs/:runId": [401, 404],
	"POST /:instanceId/application-runs/:runId/resume": [401, 404],
	"POST /:instanceId/application-runs/:runId/handoff": [401, 404],
	"GET /:instanceId/application-handoffs/:handoffId": [401, 404],
	"GET /:instanceId/application-runs/:runId/handoff": [401, 404],
	"GET /:instanceId/application-runs/:runId/handoff/frame": [401, 404],
	"POST /:instanceId/application-runs/:runId/handoff/input": [401, 404],
	"POST /:instanceId/application-runs/:runId/handoff/resume": [401, 404],
	"POST /:instanceId/application-runs/:runId/handoff/end": [401, 404],
	"GET /:instanceId/application-runs/:runId/reconciliation": [401, 404],
	"POST /:instanceId/application-runs/:runId/reconciliation": [401, 404],
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff": [401, 404],
	"GET /:instanceId/application-reconciliation-handoffs/:handoffId": [401, 404],
	"GET /:instanceId/application-runs/:runId/reconciliation/handoff": [401, 404],
	"GET /:instanceId/application-runs/:runId/reconciliation/handoff/frame": [401, 404],
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/input": [401, 404],
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/resume": [401, 404],
	"POST /:instanceId/application-runs/:runId/reconciliation/handoff/end": [401, 404],
	"POST /:instanceId/application-runs/:runId/cancel": [401, 404],
	"GET /:instanceId/application-runs/:runId/supervision": [401, 404],
	"POST /:instanceId/application-runs/:runId/supervision/checkpoints/:checkpointId/directives": [401, 404],
	// Applications control surface (#958): every route opens with the instance-owner check.
	"GET /:instanceId/application-queue": [401, 404],
	"GET /:instanceId/application-queue/item": [401, 404],
	"POST /:instanceId/application-queue/actions": [401, 404],
	"POST /:instanceId/applications/:applicationId/transfer": [401, 404],
	"GET /:instanceId/application-queue/:applicationId/trace": [401, 404],
	"DELETE /:instanceId/runtime": [401, 404],
	"GET /:instanceId/tasks": [401, 404],
	"GET /:instanceId/board": [401, 404],
	// Issue sync (#895). Owner-only: it reads GitHub with the owner's installation.
	"POST /:instanceId/board/issues/sync": [401, 404],
	"POST /:instanceId/board/status": [401, 404],
	"POST /:instanceId/board/order": [401, 404],
	"GET /:instanceId/board/projection": [401, 404],
	"GET /:instanceId/board-config": [401, 404],
	"PUT /:instanceId/board-config": [401, 404],
	// GitHub issue link/unlink (#682). Owner-only: linking a card to an issue is a
	// per-instance action; a stranger must not read or change which issue backs a card.
	"PUT /:instanceId/board/items/:jobKey/github-issue": [401, 404],
	// GitHub issue cache refresh (#682). Owner-only: the repo is read from the instance
	// config, so a stranger would trigger a read scoped to another owner's GitHub install.
	"POST /:instanceId/board/github-issues/refresh": [401, 404],
	"POST /:instanceId/tasks": [401, 404],
	"POST /:instanceId/tasks/direct": [401, 404],
	// Editing a ticket's wording (PAS #137). Gated before the body is looked at, so a
	// stranger is refused whether or not the patch itself is well-formed — which is why
	// this needs no BODIES entry.
	"PATCH /:instanceId/tasks/:taskId": [401, 404],
	"POST /:instanceId/tasks/:taskId/run": [401, 404],
	"GET /:instanceId/tasks/:taskId/thread": [401, 404],
	"POST /:instanceId/tasks/:taskId/thread": [401, 404],
	"GET /:instanceId/tasks/:taskId": [401, 404],
	"POST /:instanceId/tasks/:taskId/approve": [401, 404],
	"POST /:instanceId/tasks/:taskId/hint": [401, 404],
	"POST /:instanceId/tasks/clear-finished": [401, 404],
	"DELETE /:instanceId/tasks/:taskId": [401, 404],
	"POST /:instanceId/tasks/:taskId/cancel": [401, 404],
	"GET /:instanceId/task-events": [401, 404],
	"GET /:instanceId/tasks/:taskId/actions": [401, 404],
	"POST /:instanceId/site-builder/run": [401, 404],
	"GET /:instanceId/site-builder/:runId": [401, 404],
	"POST /:instanceId/site-builder/:runId/cancel": [401, 404],
	"POST /:instanceId/site-builder/:runId/approve": [401, 404],
	"POST /:instanceId/site-builder/:runId/refine": [401, 404],
	"POST /:instanceId/site-builder/:runId/capture": [401, 404],
	"POST /:instanceId/site-builder/:runId/evidence": [401, 404],
	"GET /:instanceId/site-builder/:runId/artifacts/:artifactId": [401, 401],
	"POST /:instanceId/chat": [401, 404],
	"POST /:instanceId/loop-decide": [401, 404],
	"POST /:instanceId/pause": [401, 404],
	"POST /:instanceId/resume": [401, 404],
	// #1383: disable and enable are the owner's alone, like pause and resume.
	"POST /:instanceId/enable": [401, 404],
	"POST /:instanceId/disable": [401, 404],
	"POST /:instanceId/system-message": [401, 404],
	"GET /:instanceId/messages": [401, 404],
	"POST /:instanceId/knowledge": [401, 404],
	"DELETE /:instanceId/knowledge/:docId": [401, 404],
	"GET /:instanceId/knowledge/:docId": [401, 404],
	"PUT /:instanceId/knowledge/:docId": [401, 404],
	"POST /:instanceId/knowledge/ingest-url": [401, 404],
	"GET /:instanceId/knowledge": [401, 404],
	"POST /:instanceId/cancel": [401, 404],
};

describe("what a stranger gets from every route", () => {
	it("the gate table covers the surface exactly", () => {
		expect(Object.keys(GATES).sort()).toEqual([...ROUTES].sort());
	});

	it("derives the same statuses the table records", async () => {
		const stranger = await signSession("stranger", SECRET, { roles: ["user"] });
		const derived: Record<string, [number, number]> = {};
		for (const { method, path } of surface()) {
			const anon = await probe(method, path);
			const owner = await probe(method, path, stranger);
			derived[`${method} ${path}`] = [anon.status, owner.status];
		}
		expect(derived).toEqual(GATES);
	});

	/**
	 * The routes that a caller who owns nothing can get a 2xx out of. Each one is a claim that
	 * needs a reason, and the set is compared EXACTLY — so a route that starts answering a
	 * stranger fails here even if someone updates GATES without reading it.
	 */
	const ANSWERS_A_STRANGER: Record<string, string> = {
		"GET /my/instances": "IS the tenant query (WHERE i.user_id = ?1) — answers with an empty list",
		"GET /my/activity": "both its queries ARE the tenant query (WHERE user_id = ?1) — answers with an empty list",
		"GET /my/disabled-instances": "the tenant query (WHERE i.user_id = ?1, and every enrichment read is scoped to the caller) — answers with an empty list",
		"GET /my/coding-history": "every source it reads is filtered by the tenant (user_id = ?1, in the shared CTE and every enrichment query) — a stranger gets an empty history and zero counts; an instance_id that is not theirs is a 404",
		"GET /my/snapshot": "every query is the tenant query (WHERE user_id = ?1) — answers with an empty list",
		"GET /behaviour-schema": "the behaviour field table: the same static vocabulary for every agent, public by design",
		"GET /notification-vocabulary": "the notification types, events, channels and severities a policy rule may name (#992): the same static vocabulary for every agent, carrying no instance and nothing user-specific — public for the same reason the behaviour table above is",
	};

	it("only the documented routes answer a caller who owns nothing", () => {
		expect(
			Object.entries(GATES)
				.filter(([, [, owner]]) => owner >= 200 && owner < 300)
				.map(([r]) => r)
				.sort(),
			`A route that answers 2xx to a session owning nothing must be justified. Add\n` +
				`requireOwnedInstance (or the inline user_id-scoped SELECT) — or, if the route genuinely\n` +
				`has no tenant, record it in ANSWERS_A_STRANGER with the reason.`,
		).toEqual(Object.keys(ANSWERS_A_STRANGER).sort());
	});

	it("no route writes anything for a caller who owns nothing", async () => {
		// A status probe cannot see a write. `PUT /:instanceId/name` used to answer 200 AND issue
		// an UPDATE; what made that survivable rather than a cross-tenant write was that the
		// statement bound user_id and matched zero rows. Since #350 it refuses before writing at
		// all, so the exception is gone and this asserts the stronger property for every route on
		// the surface: a caller who owns nothing never reaches a statement.
		const stranger = await signSession("stranger", SECRET, { roles: ["user"] });
		const writers: Record<string, string[]> = {};
		for (const { method, path } of surface()) {
			const { writes } = await probe(method, path, stranger);
			if (writes.length) writers[`${method} ${path}`] = writes;
		}
		expect(writers).toEqual({});
	});

	it("the list route really is empty for a stranger, not merely 200", async () => {
		const stranger = await signSession("stranger", SECRET, { roles: ["user"] });
		const { app, env } = buildApp();
		const list = await app.request("/v1/instances/my/instances", { headers: { Authorization: `Bearer ${stranger}` } }, env);
		expect(await list.json()).toEqual({ instances: [] });
	});
});

/**
 * The binding routes are DERIVED from the vocabulary, so the table and the mounts cannot drift.
 *
 * `instances-terminal.ts` mounts `/terminal-target` and `/tmux-session` as literal strings on
 * purpose — `scripts/openapi-coverage.mjs` finds routes by statically scanning for
 * `router.get("/…")`, so a loop over the table would delete the whole surface from the drift check
 * and turn its spec entries into phantoms. That literal is the cost, and this is what pays for it:
 * every `bindRoute` in `CONNECTOR_CONSTRAINTS` must appear as a mounted GET and PUT.
 *
 * It matters because the refusal a `single` agent gives when nothing is bound is built from
 * `bindRoute` (#447). A route renamed here and not there sends a user to a 404; a route renamed
 * there and not here sends them to a path that governs a DIFFERENT connector's resource, which is
 * worse — they would bind a terminal and wonder why their tmux agent still refuses.
 */
describe("connector bindings — every declared bindRoute is actually mounted", () => {
	const bindRoutes = Object.entries(CONNECTOR_CONSTRAINTS).flatMap(([connector, fields]) =>
		Object.entries(fields)
			.filter(([, def]) => def.kind === "binding")
			.map(([field, def]) => ({ connector, field, route: (def as { bindRoute: string }).bindRoute })),
	);

	it("covers both connectors that declare a binding, so this test cannot pass vacuously", () => {
		expect(bindRoutes.map((b) => `${b.connector}.${b.field}`)).toEqual(["terminal.targets", "tmux.sessions"]);
	});

	it.each(bindRoutes)("mounts GET and PUT /:instanceId/$route for $connector.$field", ({ route }) => {
		const mounted = surface().map(({ method, path }) => `${method} ${path}`);
		expect(mounted).toContain(`GET /:instanceId/${route}`);
		expect(mounted).toContain(`PUT /:instanceId/${route}`);
	});
});
