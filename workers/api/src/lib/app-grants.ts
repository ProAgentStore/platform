/**
 * Scoped grants for outside apps (#1752, epic #1750): one FreeAppStore app may run `web.extract` on ONE instance, nothing else.
 *
 * The OAuth tokens belong to the MCP worker's provider; this is the platform's side of the same grant: the row the owner sees and revokes, the daily
 * counter, the list of tasks the grant created, and the audit trail. Every audit event points at ids and sizes, never at content (ADR-0004).
 */
import { logEvent } from "./events.js";
import { MACHINE_SILENT_MS } from "./machine-silence.js";
import { machineDisplayNames } from "./machine-names.js";
import { WEB_EXTRACT_NETGUARD_CAPABILITY, WEB_EXTRACT_TASK_TYPE } from "./web-extract/constants.js";
import { instanceListView } from "./instance-config.js";
import type { Env } from "../types.js";

/** The one task type a grant may create: #1751's constant, so a rename cannot leave the grant allowing one name while the route enforces another. */
export const APP_GRANT_RUN_TYPE = WEB_EXTRACT_TASK_TYPE;
export const APP_GRANT_DEFAULT_DAILY_CAP = 50;
/** The header the FAS proxy sets, server-side, to the app id. It must name the app the token was granted to. */
export const APP_HEADER = "X-FAS-App";
/** What an outside app may send in a task body, beyond `type`: the lookup's input, bounded here and again by the task itself. */
export const APP_GRANT_MAX_BODY_BYTES = 32 * 1024;

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const isAppId = (v: unknown): v is string => typeof v === "string" && APP_ID.test(v);
/** The grant's `app` claim for a FreeAppStore app id. */
export const fasApp = (appId: string): string => `fas:${appId}`;

export interface AppGrantRow {
	id: string;
	instance_id: string;
	user_id: string;
	app: string;
	app_name: string;
	daily_cap: number;
	oauth_user_id: string | null;
	oauth_grant_id: string | null;
	created_at: string;
	last_used_at: string | null;
	revoked_at: string | null;
}

export type AppGrantEvent = "grant" | "refresh" | "use" | "revoke";

/** One audit event: ids and the grant's name only. `source: "app_grant"` so the instance timeline can show them. */
export async function auditAppGrant(env: Env, event: AppGrantEvent, grant: Pick<AppGrantRow, "id" | "instance_id" | "user_id" | "app">, context: Record<string, unknown> = {}): Promise<void> {
	await logEvent(env, { source: "app_grant", event: `app_grant.${event}`, userId: grant.user_id, instanceId: grant.instance_id, message: `${event} ${grant.app}`, context: { grantId: grant.id, app: grant.app, ...context } });
}

export async function getAppGrant(env: Env, grantId: string): Promise<AppGrantRow | null> {
	return env.DB.prepare("SELECT * FROM instance_app_grants WHERE id = ?1").bind(grantId).first<AppGrantRow>();
}

/** The grant is usable now: it exists, is not revoked, and the provider's own record of it (when bound) still stands. */
export async function appGrantUsable(env: Env, grant: AppGrantRow | null): Promise<boolean> {
	if (!grant || grant.revoked_at) return false;
	// The app can also withdraw the grant at the provider (RFC 7009 on the token endpoint), which deletes the provider's record.
	if (grant.oauth_user_id && grant.oauth_grant_id && env.OAUTH_KV) {
		const record = await env.OAUTH_KV.get(`grant:${grant.oauth_user_id}:${grant.oauth_grant_id}`);
		if (record === null) return false;
	}
	return true;
}

/** The one catalog agent an app grant may run on (seeded by migration 0359, #1762). Checked by id, never by name. */
export const WEB_LOOKUP_AGENT_ID = "agent_web_lookup";
/** The slug the consent screen subscribes the owner to; the same agent. */
export const WEB_LOOKUP_AGENT_SLUG = "web-lookup";

/** Is this instance one of the owner's instances of the Web Lookup agent? The gate asks it on every call, so a grant can never run on another agent. */
export async function isWebLookupInstance(env: Env, instanceId: string, userId: string): Promise<boolean> {
	const row = await env.DB.prepare("SELECT 1 AS ok FROM agent_instances WHERE id = ?1 AND user_id = ?2 AND agent_id = ?3").bind(instanceId, userId, WEB_LOOKUP_AGENT_ID).first();
	return Boolean(row);
}

export interface EligibleInstance {
	id: string;
	name: string;
}

export interface EligibleMachine {
	id: string;
	name: string;
}

/**
 * The owner's machines a Web Lookup instance may be pinned to: seen recently, with a stable machine id, and advertising the connect-time network guard
 * (`web.extract.netguard`, #1759) that `web.extract` requires. Most recently seen first.
 */
export async function eligibleAppGrantMachines(env: Env, userId: string): Promise<EligibleMachine[]> {
	const { results } = await env.DB.prepare(
		`SELECT machine_id, runner_node, last_seen_at FROM instance_runtime_nodes
     WHERE user_id = ?1 AND machine_id IS NOT NULL AND machine_id != '' AND last_seen_at >= datetime('now', ?2)
       AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(capabilities) THEN capabilities ELSE '[]' END) WHERE value = ?3)
     ORDER BY last_seen_at DESC LIMIT 100`,
	)
		.bind(userId, `-${MACHINE_SILENT_MS / 60_000} minutes`, WEB_EXTRACT_NETGUARD_CAPABILITY)
		.all<{ machine_id: string; runner_node: string }>();
	const names = await machineDisplayNames(env, userId);
	const seen = new Set<string>();
	const out: EligibleMachine[] = [];
	for (const row of results ?? []) {
		if (seen.has(row.machine_id)) continue;
		seen.add(row.machine_id);
		out.push({ id: row.machine_id, name: names.get(row.machine_id) ?? row.runner_node });
	}
	return out;
}

/**
 * The owner's instances a `web.extract` grant may be made on: active instances of the Web Lookup agent (#1762) with NO connector attached.
 * "Attached" is what the Connections panel shows for an instance: a file-connector resource grant, a write consent, an MCP consent, an HTTP credential
 * binding or a vault login. An instance with any of them is never offered, so a grant cannot be made on an agent that holds reach into an account.
 */
export async function eligibleAppGrantInstances(env: Env, userId: string): Promise<EligibleInstance[]> {
	const { results } = await env.DB.prepare(
		`SELECT i.id, i.config AS instance_config, a.name FROM agent_instances i JOIN agents a ON a.id = i.agent_id
     WHERE i.user_id = ?1 AND i.status = 'active' AND i.agent_id = ?2
       AND NOT EXISTS (SELECT 1 FROM instance_connector_grants x WHERE x.instance_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM instance_connector_consent x WHERE x.instance_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM instance_mcp_consent x WHERE x.instance_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM http_credential_bindings x WHERE x.instance_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM agent_credentials x WHERE x.instance_id = i.id)
     ORDER BY COALESCE(i.last_activity_at, i.updated_at) DESC LIMIT 100`,
	)
		.bind(userId, WEB_LOOKUP_AGENT_ID)
		.all<{ id: string; instance_config: string | null; name: string }>();
	return (results ?? []).map((row) => ({ id: row.id, name: instanceListView(row.instance_config).displayName || row.name }));
}

/** Record the owner's consent. The instance must be one of the owner's eligible ones; the caller has already authenticated the owner. */
export async function createAppGrant(env: Env, input: { userId: string; instanceId: string; appId: string; appName: string }): Promise<AppGrantRow | "ineligible"> {
	const eligible = await eligibleAppGrantInstances(env, input.userId);
	if (!eligible.some((i) => i.id === input.instanceId)) return "ineligible";
	const id = crypto.randomUUID();
	await env.DB.prepare("INSERT INTO instance_app_grants (id, instance_id, user_id, app, app_name, daily_cap) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
		.bind(id, input.instanceId, input.userId, fasApp(input.appId), input.appName, APP_GRANT_DEFAULT_DAILY_CAP)
		.run();
	const grant = (await getAppGrant(env, id)) as AppGrantRow;
	await auditAppGrant(env, "grant", grant, { dailyCap: grant.daily_cap });
	return grant;
}

export async function listAppGrants(env: Env, instanceId: string, userId: string): Promise<AppGrantRow[]> {
	const { results } = await env.DB.prepare("SELECT * FROM instance_app_grants WHERE instance_id = ?1 AND user_id = ?2 AND revoked_at IS NULL ORDER BY created_at DESC")
		.bind(instanceId, userId)
		.all<AppGrantRow>();
	return results ?? [];
}

/**
 * Revoke now: the row first (every later call and refresh reads it), then the provider's own grant record, so the refresh token is gone even for a client
 * that never asks the platform. Idempotent. Returns false when the owner has no such grant.
 */
export async function revokeAppGrant(env: Env, grantId: string, by: "owner" | "app"): Promise<boolean> {
	const grant = await getAppGrant(env, grantId);
	if (!grant) return false;
	if (!grant.revoked_at) {
		await env.DB.prepare("UPDATE instance_app_grants SET revoked_at = datetime('now') WHERE id = ?1 AND revoked_at IS NULL").bind(grantId).run();
		await auditAppGrant(env, "revoke", grant, { by });
	}
	if (grant.oauth_user_id && grant.oauth_grant_id && env.OAUTH_KV) {
		await env.OAUTH_KV.delete(`grant:${grant.oauth_user_id}:${grant.oauth_grant_id}`).catch(() => undefined);
	}
	return true;
}

/** Bind the provider's grant record to this row, at the first token. Only ever sets it once. */
export async function bindOauthGrant(env: Env, grantId: string, oauthUserId: string, oauthGrantId: string): Promise<void> {
	await env.DB.prepare("UPDATE instance_app_grants SET oauth_user_id = ?2, oauth_grant_id = ?3 WHERE id = ?1 AND oauth_grant_id IS NULL").bind(grantId, oauthUserId, oauthGrantId).run();
}

const utcDay = (): string => new Date().toISOString().split("T")[0];

/**
 * Count one run against the grant's day, atomically: the increment only happens while the count is under the cap, so two concurrent calls at the cap cannot
 * both pass. Returns the count after, or null when the cap is reached.
 */
export async function consumeAppGrantRun(env: Env, grant: AppGrantRow): Promise<number | null> {
	const res = await env.DB.prepare(
		`INSERT INTO instance_app_grant_usage (grant_id, day, count) VALUES (?1, ?2, 1)
     ON CONFLICT(grant_id, day) DO UPDATE SET count = count + 1 WHERE count < ?3`,
	)
		.bind(grant.id, utcDay(), grant.daily_cap)
		.run();
	if ((res.meta?.changes ?? 0) === 0) return null;
	const row = await env.DB.prepare("SELECT count FROM instance_app_grant_usage WHERE grant_id = ?1 AND day = ?2").bind(grant.id, utcDay()).first<{ count: number }>();
	return row?.count ?? 1;
}

/** Seconds to the next UTC midnight, when the cap resets: the 429's `Retry-After`. */
export function secondsToCapReset(now = new Date()): number {
	const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
	return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export async function recordAppGrantTask(env: Env, grantId: string, taskId: string): Promise<void> {
	await env.DB.batch([
		env.DB.prepare("INSERT OR IGNORE INTO instance_app_grant_tasks (grant_id, task_id) VALUES (?1, ?2)").bind(grantId, taskId),
		env.DB.prepare("UPDATE instance_app_grants SET last_used_at = datetime('now') WHERE id = ?1").bind(grantId),
	]);
}

export async function appGrantCreatedTask(env: Env, grantId: string, taskId: string): Promise<boolean> {
	const row = await env.DB.prepare("SELECT 1 AS ok FROM instance_app_grant_tasks WHERE grant_id = ?1 AND task_id = ?2").bind(grantId, taskId).first();
	return Boolean(row);
}

/** Give a counted run back when it never started (the runner was offline, the task was refused): a refusal must not spend the app's day. */
export async function refundAppGrantRun(env: Env, grant: AppGrantRow): Promise<void> {
	await env.DB.prepare("UPDATE instance_app_grant_usage SET count = MAX(count - 1, 0) WHERE grant_id = ?1 AND day = ?2").bind(grant.id, utcDay()).run();
}

/**
 * What an outside app sees of a task: the outcome and nothing the runner kept besides. The result, its sources, the pages visited and the failure are the
 * lookup's own (`web.extract`, #1751); the task's input and anything else on the runner's record are not the app's to read back.
 */
export function appTaskView(task: unknown): Record<string, unknown> {
	const t = typeof task === "object" && task !== null && !Array.isArray(task) ? (task as Record<string, unknown>) : {};
	const out: Record<string, unknown> = {};
	for (const key of ["id", "type", "status", "result", "sources", "error", "reason", "visited", "steps", "createdAt", "finishedAt"]) if (t[key] !== undefined) out[key] = t[key];
	return out;
}

/** How many runs the grant has used today (UTC). */
export async function appGrantUsedToday(env: Env, grantId: string): Promise<number> {
	const row = await env.DB.prepare("SELECT count FROM instance_app_grant_usage WHERE grant_id = ?1 AND day = ?2").bind(grantId, utcDay()).first<{ count: number }>();
	return row?.count ?? 0;
}
