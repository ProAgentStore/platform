import type { Context, MiddlewareHandler } from "hono";
import { isSuspended } from "../lib/auth.js";
import { isRecord } from "./instances-runtime.js";
import { startWebExtract } from "../lib/web-extract/start.js";
import { getWebExtractRun } from "../lib/web-extract/store.js";
import { readAppGrantToken, type AppGrantToken } from "../lib/session.js";
import {
	APP_GRANT_MAX_BODY_BYTES,
	APP_GRANT_RUN_TYPE,
	APP_HEADER,
	type AppGrantRow,
	appGrantCreatedTask,
	appGrantUsedToday,
	appGrantUsable,
	appTaskView,
	auditAppGrant,
	bindOauthGrant,
	consumeAppGrantRun,
	fasApp,
	getAppGrant,
	isAppId,
	isWebLookupInstance,
	recordAppGrantTask,
	refundAppGrantRun,
	secondsToCapReset,
} from "../lib/app-grants.js";
import type { Env } from "../types.js";

/**
 * The only door an outside app's grant token opens (#1752). It is not a session, so nothing else in the API accepts it; here it is checked, then either
 * served by one of the three routes below or refused with 403, however valid the token is:
 *
 *   POST /v1/instances/{its instance | self}/tasks               — `web.extract` only, counted against the daily cap
 *   GET  /v1/instances/{its instance | self}/tasks/{taskId}      — only a task this grant created
 *   GET  /v1/app-grants/self                              — which instance, app and cap this grant is, and the runs used today
 *   POST /v1/app-grants/self/exchange                     — the MCP worker's report that it issued or refreshed a token (audit, bind, revoked check)
 *
 * The task itself is #1751's `startWebExtract` / `getWebExtractRun`; this file only decides who may call them. An ALLOWLIST: a route added to the API later is closed to a grant until it is added here. Chat, files, other instances, other task types and every admin
 * route fall through to the 403.
 */
const TASKS = /^\/v1\/instances\/([^/]+)\/tasks$/;
const TASK = /^\/v1\/instances\/([^/]+)\/tasks\/([^/]+)$/;
const SELF = "/v1/app-grants/self";
const EXCHANGE = "/v1/app-grants/self/exchange";

type Ctx = Context<{ Bindings: Env }>;

const refuse = (c: Ctx, status: 401 | 403 | 413 | 429, error: string, message: string, extra: Record<string, unknown> = {}) => c.json({ error, message, ...extra }, status);

export function appGrantGate(): MiddlewareHandler<{ Bindings: Env }> {
	return async (c, next) => {
		const header = c.req.header("Authorization");
		if (!header?.startsWith("Bearer ") || !c.env.SESSION_SIGNING_KEY) return next();
		const claims = await readAppGrantToken(header.slice(7), c.env.SESSION_SIGNING_KEY);
		if (!claims) return next();
		return serveGrant(c, claims);
	};
}

async function serveGrant(c: Ctx, claims: AppGrantToken): Promise<Response> {
	if (claims.exp < Math.floor(Date.now() / 1000)) return refuse(c, 401, "invalid_token", "This access token has expired; refresh it.");
	const grant = await getAppGrant(c.env, claims.gid);
	// The row decides, not the token: the token only names the grant. A revoked or withdrawn grant refuses at once, whatever the token's own expiry.
	if (!grant || grant.user_id !== claims.uid || grant.instance_id !== claims.instanceId || grant.app !== claims.app || !(await appGrantUsable(c.env, grant))) {
		return refuse(c, 403, "grant_revoked", "This grant was revoked or no longer exists.");
	}
	// A grant only ever runs on the Web Lookup agent (#1762): asked every call, so an instance that is not one (or no longer is) is refused whatever the row says.
	if (!(await isWebLookupInstance(c.env, grant.instance_id, grant.user_id))) return refuse(c, 403, "wrong_agent", "This grant is not on a Web Lookup agent.");
	if (await isSuspended(c, grant.user_id)) return refuse(c, 403, "account_suspended", "Account suspended");
	// The app binding: the FAS proxy sets this header server-side, so a token lifted out of the vault cannot be used by another app.
	const claimed = c.req.header(APP_HEADER);
	if (!isAppId(claimed) || fasApp(claimed) !== grant.app) return refuse(c, 403, "app_mismatch", `${APP_HEADER} must name the app this token was granted to.`);

	const path = c.req.path.length > 1 ? c.req.path.replace(/\/+$/, "") : c.req.path;
	const method = c.req.method.toUpperCase();
	if (method === "GET" && path === SELF) return describe(c, grant);
	if (method === "POST" && path === EXCHANGE) return exchange(c, grant);
	const tasks = TASKS.exec(path);
	if (method === "POST" && tasks) return instanceOnly(c, grant, tasks[1], () => createTask(c, grant));
	const task = TASK.exec(path);
	if (method === "GET" && task) return instanceOnly(c, grant, task[1], () => readTask(c, grant, decode(task[2]) ?? ""));
	return refuse(c, 403, "scope", `This token may only create ${APP_GRANT_RUN_TYPE} tasks on its instance and read the ones it created.`);
}

/** A path segment decoded, or null when it is not valid percent-encoding. */
function decode(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

async function instanceOnly(c: Ctx, grant: AppGrantRow, rawId: string, then: () => Promise<Response>): Promise<Response> {
	// `self` names the grant's own instance, so an app never has to know the id (GET /v1/app-grants/self still tells it).
	const id = decode(rawId);
	if (id !== grant.instance_id && id !== "self") return refuse(c, 403, "wrong_instance", "This token is for one instance only.");
	return then();
}

async function createTask(c: Ctx, grant: AppGrantRow): Promise<Response> {
	const text = await c.req.text();
	if (text.length > APP_GRANT_MAX_BODY_BYTES) return refuse(c, 413, "payload_too_large", `A ${APP_GRANT_RUN_TYPE} request may be at most ${APP_GRANT_MAX_BODY_BYTES} bytes.`);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return c.json({ error: "invalid_request", message: "The body must be JSON." }, 400);
	}
	// Only `type` and `input` are the app's to set: no approval flags, titles or any other runner field.
	if (!isRecord(body) || body.type !== APP_GRANT_RUN_TYPE) return refuse(c, 403, "task_type_not_allowed", `This token may only create ${APP_GRANT_RUN_TYPE} tasks.`);
	if (Object.keys(body).some((k) => k !== "type" && k !== "input")) return c.json({ error: "invalid_request", message: "Send only `type` and `input`." }, 400);

	if ((await consumeAppGrantRun(c.env, grant)) === null) {
		await auditAppGrant(c.env, "use", grant, { outcome: "cap_reached", dailyCap: grant.daily_cap });
		const retryAfter = secondsToCapReset();
		c.header("Retry-After", String(retryAfter));
		return refuse(c, 429, "daily_cap_reached", `This app has used its ${grant.daily_cap} runs for today on this agent; the count resets at 00:00 UTC.`, { dailyCap: grant.daily_cap, retryAfterSeconds: retryAfter });
	}
	// #1751's own path: the sandbox, the one-run-at-a-time claim, runner_offline and runner_outdated live there, so the grant adds no second way to the runner.
	let started: Record<string, unknown>;
	try {
		started = await startWebExtract(c.env, grant.instance_id, grant.user_id, body.input, {app:grant.app,grantId:grant.id,requestId:c.req.header("X-FAS-Request-Id"),attemptId:c.req.header("X-FAS-Attempt-Id")});
	} catch (err) {
		await refundAppGrantRun(c.env, grant);
		throw err;
	}
	const id = started.id;
	if (typeof id !== "string") {
		await refundAppGrantRun(c.env, grant);
		return c.json({ error: "task_not_created", message: "The agent did not accept the task." }, 502);
	}
	await recordAppGrantTask(c.env, grant.id, id);
	await auditAppGrant(c.env, "use", grant, { outcome: "created", taskId: id, inputBytes: text.length });
	return c.json(appTaskView(started), 202);
}

async function readTask(c: Ctx, grant: AppGrantRow, taskId: string): Promise<Response> {
	if (!(await appGrantCreatedTask(c.env, grant.id, taskId))) return refuse(c, 403, "task_not_created_by_grant", "This token may only read tasks it created.");
	const run = await getWebExtractRun(c.env, grant.instance_id, grant.user_id, taskId);
	return run ? c.json(appTaskView(run), 200) : c.json({ error: "Task not found" }, 404);
}

/** The MCP worker tells us it issued (`grant`) or renewed (`refresh`) a token. Reaching here at all proves the grant is not revoked. */
async function exchange(c: Ctx, grant: AppGrantRow): Promise<Response> {
	const body = (await c.req.json().catch(() => null)) as { kind?: unknown; oauth_user_id?: unknown; oauth_grant_id?: unknown } | null;
	if (body?.kind === "grant" && typeof body.oauth_user_id === "string" && typeof body.oauth_grant_id === "string") {
		await bindOauthGrant(c.env, grant.id, body.oauth_user_id, body.oauth_grant_id);
	} else if (body?.kind === "refresh") {
		await auditAppGrant(c.env, "refresh", grant);
	} else {
		return c.json({ error: "invalid_request", message: "kind must be grant (with oauth_user_id, oauth_grant_id) or refresh." }, 400);
	}
	return c.json({ ok: true, instanceId: grant.instance_id, dailyCap: grant.daily_cap });
}

/** What the app needs to know about its own grant: the instance it may call (the token response does not carry it), the cap and today's use. */
async function describe(c: Ctx, grant: AppGrantRow): Promise<Response> {
	return c.json({ instanceId: grant.instance_id, app: grant.app, appName: grant.app_name, dailyCap: grant.daily_cap, usedToday: await appGrantUsedToday(c.env, grant.id) });
}
