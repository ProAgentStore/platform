import { Hono } from "hono";
import { HttpError, requireUser } from "../lib/auth.js";
import type { AppGrantsResponse } from "../lib/app-grant-types.js";
import { appGrantUsable, createAppGrant, eligibleAppGrantInstances, eligibleAppGrantMachines, isAppId, listAppGrants, revokeAppGrant, WEB_LOOKUP_AGENT_ID } from "../lib/app-grants.js";
import { setRunnerNodePin } from "../lib/runner-node-pin.js";
import { subscribeToAgent } from "./instances.js";
import { requireOwnedInstance } from "./instances-runtime.js";
import type { Env } from "../types.js";

/**
 * The owner's side of an outside app's grant (#1752). The consent screen (MCP worker) lists the instances a grant may be made on and records the
 * choice; the console lists and revokes a grant under the instance's connections. Authenticated as the owner, like every other route here. The app's own
 * token never reaches this file: it is served by `app-grant-gate.ts`.
 */
export const appGrantRoutes = new Hono<{ Bindings: Env }>();

/**
 * What the consent screen offers: the owner's Web Lookup instances a grant may be made on and, only when there is none yet, the machines one could be
 * created on (#1762). `machines` is empty when no connected machine runs a `pags up` new enough for `web.extract`.
 */
appGrantRoutes.get("/eligible-instances", async (c) => {
	const session = await requireUser(c);
	const instances = await eligibleAppGrantInstances(c.env, session.uid);
	return c.json({ instances, machines: instances.length ? [] : await eligibleAppGrantMachines(c.env, session.uid) });
});

/**
 * Record the owner's consent for one app on one eligible instance. With `provision: true` and no Web Lookup instance yet, the instance is created first
 * (the same subscribe path as `subscribe_agent`) and pinned to the chosen machine, then the grant is recorded. Nothing is created without a machine.
 * Idempotent: an owner who already has an eligible instance gets it, and `idempotency_key` makes a repeated submit return the instance it created.
 */
appGrantRoutes.post("/", async (c) => {
	const session = await requireUser(c);
	const body = (await c.req.json().catch(() => null)) as { instance_id?: unknown; provision?: unknown; machine_id?: unknown; idempotency_key?: unknown; app?: unknown; app_name?: unknown } | null;
	if (!isAppId(body?.app) || (body.provision !== true && typeof body.instance_id !== "string")) throw new HttpError(400, "instance_id (or provision) and a valid app id are required");
	const appName = typeof body.app_name === "string" && body.app_name.trim() ? body.app_name.trim() : body.app;
	if (appName.length > 60) throw new HttpError(400, "app_name is at most 60 characters"); // refused, never cut
	let instanceId = typeof body.instance_id === "string" ? body.instance_id : "";
	let provisioned = false;
	if (body.provision === true && !instanceId) {
		const existing = await eligibleAppGrantInstances(c.env, session.uid);
		if (existing.length) {
			instanceId = existing[0].id;
		} else {
			const machines = await eligibleAppGrantMachines(c.env, session.uid);
			const machine = typeof body.machine_id === "string" && body.machine_id ? machines.find((m) => m.id === body.machine_id) : machines[0];
			if (!machine) throw new HttpError(422, "None of your computers is ready for web lookups. Run `pags up` (current version) on a computer, then connect the app again. Nothing was created.");
			const key = typeof body.idempotency_key === "string" && body.idempotency_key ? `app-grant:${body.idempotency_key}` : undefined;
			const made = await subscribeToAgent(c.env, session, WEB_LOOKUP_AGENT_ID, { idempotencyKey: key });
			await setRunnerNodePin(c.env, made.instanceId, session.uid, machine.id, { via: "app-grant" });
			instanceId = made.instanceId;
			provisioned = true;
		}
	}
	const grant = await createAppGrant(c.env, { userId: session.uid, instanceId, appId: body.app, appName });
	if (grant === "ineligible") throw new HttpError(422, "That agent cannot be used: choose an active Web Lookup agent with no connectors.");
	return c.json({ id: grant.id, instanceId: grant.instance_id, app: grant.app, appName: grant.app_name, dailyCap: grant.daily_cap, provisioned }, 201);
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
