import { Hono } from "hono";
import { HttpError, requireUser } from "../lib/auth.js";
import type { AppGrantsResponse } from "../lib/app-grant-types.js";
import { appGrantUsable, createAppGrant, eligibleAppGrantInstances, isAppId, listAppGrants, revokeAppGrant } from "../lib/app-grants.js";
import { requireOwnedInstance } from "./instances-runtime.js";
import type { Env } from "../types.js";

/**
 * The owner's side of an outside app's grant (#1752). The consent screen (MCP worker) lists the instances a grant may be made on and records the
 * choice; the console lists and revokes a grant under the instance's connections. Authenticated as the owner, like every other route here. The app's own
 * token never reaches this file: it is served by `app-grant-gate.ts`.
 */
export const appGrantRoutes = new Hono<{ Bindings: Env }>();

/** The instances a `web.extract` grant may be made on: the owner's active instances with no connector. */
appGrantRoutes.get("/eligible-instances", async (c) => {
	const session = await requireUser(c);
	return c.json({ instances: await eligibleAppGrantInstances(c.env, session.uid) });
});

/** Record the owner's consent for one app on one eligible instance. */
appGrantRoutes.post("/", async (c) => {
	const session = await requireUser(c);
	const body = (await c.req.json().catch(() => null)) as { instance_id?: unknown; app?: unknown; app_name?: unknown } | null;
	if (typeof body?.instance_id !== "string" || !isAppId(body.app)) throw new HttpError(400, "instance_id and a valid app id are required");
	const appName = typeof body.app_name === "string" && body.app_name.trim() ? body.app_name.trim() : body.app;
	if (appName.length > 60) throw new HttpError(400, "app_name is at most 60 characters"); // refused, never cut
	const grant = await createAppGrant(c.env, { userId: session.uid, instanceId: body.instance_id, appId: body.app, appName });
	if (grant === "ineligible") throw new HttpError(422, "That agent cannot be used: choose an active agent with no connectors.");
	return c.json({ id: grant.id, instanceId: grant.instance_id, app: grant.app, appName: grant.app_name, dailyCap: grant.daily_cap }, 201);
});

/** Outside-app grants on an instance, for the console's connections panel. */
export const instanceAppGrantRoutes = new Hono<{ Bindings: Env }>();

instanceAppGrantRoutes.get("/:instanceId/app-grants", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	// A grant the app withdrew at the OAuth provider is gone for good; do not list it as live.
	const live = [];
	for (const g of await listAppGrants(c.env, instanceId, session.uid)) if (await appGrantUsable(c.env, g)) live.push(g);
	const body: AppGrantsResponse = {
		grants: live.map((g) => ({ id: g.id, app: g.app, appName: g.app_name, dailyCap: g.daily_cap, createdAt: g.created_at, lastUsedAt: g.last_used_at })),
	};
	return c.json(body);
});

/** Revoke now: the refresh token stops working at once, and the app's next call is refused. */
instanceAppGrantRoutes.delete("/:instanceId/app-grants/:grantId", async (c) => {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId");
	await requireOwnedInstance(c.env, instanceId, session.uid);
	const grantId = c.req.param("grantId");
	const mine = (await listAppGrants(c.env, instanceId, session.uid)).some((g) => g.id === grantId);
	if (!mine || !(await revokeAppGrant(c.env, grantId, "owner"))) throw new HttpError(404, "Grant not found");
	return c.json({ ok: true });
});
