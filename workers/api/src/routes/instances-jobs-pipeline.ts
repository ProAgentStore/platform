/**
 * The Jobs-queue pipeline as PAGS sees it (#1772, epic #1768): PAGS holds agents, instances and RUNS. An
 * application, its decisions, approvals and documents are the Jobs and CV apps' records, so this surface lists only
 * the runs an instance made against the Jobs queue - each with an opaque Jobs application id and the link to it - and
 * carries the one-off, owner-triggered move of the legacy PAGS applications into Jobs (`migrate-legacy`).
 */
import type { Context, Hono } from "hono";
import { requireUser } from "../lib/auth.js";
import { JOBS_BOARD_URL, LEGACY_MIGRATION_CONFIRM, legacyApplicationCount, migrateLegacyApplications } from "../lib/application-pipeline/legacy-migration.js";
import { jobsPipelineProblems } from "../lib/application-pipeline/jobs-tailor.js";
import { jobsApplicationUrl } from "../lib/jobs-app.js";
import type { Env } from "../types.js";
import { requireOwnedInstance } from "./instances-runtime.js";

type C = Context<{ Bindings: Env }>;

async function owned(c: C): Promise<{ uid: string; instanceId: string }> {
	const session = await requireUser(c);
	const instanceId = c.req.param("instanceId") ?? "";
	await requireOwnedInstance(c.env, instanceId, session.uid);
	return { uid: session.uid, instanceId };
}

const RUN_LIMIT = 50;

interface RunRow { id: string; kind: "tailor" | "fill"; status: string; jobs_application_id: string; error: string | null; created_at: number; ended_at: number | null }

export function registerJobsPipelineRoutes(router: Hono<{ Bindings: Env }>): void {
	/** This instance's runs against the Jobs queue (newest first), the pipeline problem if it is paused, and how many legacy applications are still to move. */
	router.get("/:instanceId/jobs-pipeline", async (c) => {
		const { uid, instanceId } = await owned(c);
		const [tailor, fill, problems, legacy] = await Promise.all([
			c.env.DB.prepare("SELECT id, 'tailor' AS kind, status, jobs_application_id, error, created_at, ended_at FROM jobs_tailor_runs WHERE instance_id = ?1 AND user_id = ?2 ORDER BY created_at DESC LIMIT ?3").bind(instanceId, uid, RUN_LIMIT).all<RunRow>(),
			c.env.DB.prepare("SELECT id, 'fill' AS kind, status, jobs_application_id, error, created_at, ended_at FROM jobs_apply_runs WHERE instance_id = ?1 AND user_id = ?2 ORDER BY created_at DESC LIMIT ?3").bind(instanceId, uid, RUN_LIMIT).all<RunRow>(),
			jobsPipelineProblems(c.env, uid),
			legacyApplicationCount(c.env, uid),
		]);
		const runs = [...(tailor.results ?? []), ...(fill.results ?? [])].sort((a, b) => b.created_at - a.created_at).slice(0, RUN_LIMIT)
			.map((r) => ({ id: r.id, kind: r.kind, status: r.status, jobsApplicationId: r.jobs_application_id, link: jobsApplicationUrl(r.jobs_application_id), error: r.error, createdAt: r.created_at, endedAt: r.ended_at }));
		const problem = problems.find((p) => p.instanceId === instanceId);
		return c.json({ board: JOBS_BOARD_URL, runs, ...(problem ? { problem: { kind: problem.problem, detail: problem.detail } } : {}), legacyApplications: legacy });
	});

	/**
	 * Move the owner's remaining legacy PAGS applications into Jobs (and their documents into CV), as this instance. A dry run
	 * (the default) lists what would move and which grants are missing. A real run needs `confirm` and deletes a PAGS row only
	 * after reading the Jobs application and every CV document back.
	 */
	router.post("/:instanceId/jobs-pipeline/migrate-legacy", async (c) => {
		const { uid, instanceId } = await owned(c);
		const body = (await c.req.json().catch(() => null)) as { dry_run?: unknown; confirm?: unknown } | null;
		const dryRun = body?.dry_run !== false;
		if (!dryRun && body?.confirm !== LEGACY_MIGRATION_CONFIRM) return c.json({ error: `A real run needs confirm: "${LEGACY_MIGRATION_CONFIRM}". Run it with dry_run first.` }, 400);
		return c.json({ migration: await migrateLegacyApplications(c.env, { userId: uid, instanceId }, { dryRun }) });
	});
}
