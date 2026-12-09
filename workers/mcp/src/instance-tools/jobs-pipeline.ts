import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authRequired, authedCall, jsonText, text } from "../http.js";
import { audit, requireConfirmation, requirePermission } from "../safety.js";
import type { InstanceToolsCtx } from "./shared.js";

/**
 * The Jobs-queue pipeline as PAGS holds it (#1772, epic #1768): only RUNS. `jobs_pipeline_runs` lists the runs an instance made
 * against the Jobs queue, each with the link to its Jobs application; `migrate_legacy_applications` is the one-off,
 * owner-triggered move of the legacy PAGS applications into Jobs (documents into CV), a dry run unless `dry_run: false`.
 */
export function registerJobsPipelineTools(server: McpServer, ctx: Pick<InstanceToolsCtx, "env" | "tokenFor" | "safetyFor">, pinnedInstanceId?: string): void {
	const { env, tokenFor, safetyFor } = ctx;
	const who: z.ZodRawShape = pinnedInstanceId ? {} : {
		token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
		instance_id: z.string().describe("The instance ID from my_instances: the Tailor or Runner whose Jobs-queue runs to list, or the instance that holds the Jobs and CV grants for the move."),
	};

	server.tool(
		"jobs_pipeline_runs",
		"The runs this Application Tailor or Runner made against the Jobs application queue (newest first, up to 50): kind (tailor or fill), status, the opaque Jobs application id and the link to it (https://jobs.proappstore.online/#/applications/<id>), any error. Also `problem` when the instance's pipeline is paused (a missing grant, an unconnected account, Jobs or CV unavailable) and `legacyApplications`, how many old PAGS applications are still to be moved with migrate_legacy_applications. The application itself, its decisions and documents are in Jobs and CV, never here. Read-only.",
		{ ...who },
		async (input: Record<string, unknown>) => {
			const instanceId = pinnedInstanceId ?? String(input.instance_id);
			const token = pinnedInstanceId ? undefined : (input.token as string | undefined);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "jobs_pipeline_runs", { instance_id: instanceId });
			if (denied) return denied;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instanceId)}/jobs-pipeline`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);

	server.tool(
		"migrate_legacy_applications",
		"One-off, idempotent move of the owner's remaining legacy PAGS applications into the Jobs app (#1772): each becomes a Jobs application (external_id = its PAGS id, same status), its résumé, cover letter and answers go to CV save_document keyed by the new Jobs application id, and each open question becomes a Jobs decision. The PAGS rows are deleted only after the Jobs application and every CV document are read back and match; a row that still has tailoring runs is emptied and keeps one opaque Jobs reference instead. Nothing is submitted and no auto-submit policy is touched. Made as ONE instance that holds the grants (Jobs: upsert_application, get_my_application, raise_decision; CV: save_document, get_document) and the owner's connected Jobs and CV accounts; the dry run names any that are missing. Dry run by default: lists what would move. A dry run needs the write scope; a real run (`dry_run: false`) needs the destructive scope and `confirm` set to the tool name.",
		{
			...who,
			dry_run: z.boolean().optional().describe("Default true: list what would move and which grants are missing, and change nothing. Pass false to move."),
			confirm: z.string().optional().describe("Required for a real run: the tool name."),
		},
		async (input: Record<string, unknown>) => {
			const instanceId = pinnedInstanceId ?? String(input.instance_id);
			const token = pinnedInstanceId ? undefined : (input.token as string | undefined);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const real = input.dry_run === false;
			const auditInput = { instance_id: instanceId, dry_run: !real };
			const denied = await requirePermission(safetyFor(token), real ? "destructive" : "write", "migrate_legacy_applications", auditInput);
			if (denied) return denied;
			if (real) {
				const unconfirmed = await requireConfirmation(safetyFor(token), "migrate_legacy_applications", input.confirm as string | undefined, "migrate_legacy_applications", auditInput);
				if (unconfirmed) return unconfirmed;
			}
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instanceId)}/jobs-pipeline/migrate-legacy`, t, { method: "POST", body: JSON.stringify({ dry_run: !real, ...(real ? { confirm: "migrate_legacy_applications" } : {}) }) }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			if (real) await audit(safetyFor(token), { tool: "migrate_legacy_applications", action: "completed", input: auditInput, result: data });
			return jsonText(data);
		},
	);
}
