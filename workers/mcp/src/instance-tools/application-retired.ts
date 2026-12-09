import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonText } from "../http.js";

/**
 * The retired application tools (#1772, epic #1768). PAGS holds agents, instances and runs only: an application, its
 * decisions, approvals and the auto-submit policy are the Jobs app's record (proappstore-online/jobs#48-#51), and the
 * documents are the CV app's, keyed by the Jobs application id. Each tool below keeps its name so a caller that still
 * uses it learns where the work moved, instead of meeting "unknown tool". None of them calls the API, reads or writes
 * anything, or needs a scope; every one answers `error: "moved_to_jobs"` with the Jobs tool that does the same job.
 */
const JOBS_BOARD = "https://jobs.proappstore.online/#/applications";
const JOBS_MCP = "https://mcp.proappstore.online/mcp/apps/jobs";
const CV_MCP = "https://mcp.proappstore.online/mcp/apps/cv";

const pointer = (tool: string, use: string, how: string) => async () =>
	jsonText({
		error: "moved_to_jobs",
		message: `${tool} is retired: applications live in the Jobs app, not in PAGS (#1772). ${how}`,
		board: JOBS_BOARD,
		mcp_endpoint: JOBS_MCP,
		use,
		documents: `Résumés, cover letters and answers are in the CV app (${CV_MCP}): get_document / save_document, keyed by the Jobs application id.`,
	});

export function registerRetiredApplicationTools(server: McpServer, pinnedInstanceId?: string): void {
	// Optional on purpose: a pointer needs no instance, so a call that still sends the old arguments (or none) gets the answer.
	const shape: z.ZodRawShape = pinnedInstanceId ? {} : { token: z.string().optional().describe("Ignored."), instance_id: z.string().optional().describe("Ignored.") };
	const retired = (what: string) => `Retired (#1772): ${what} Answers with a pointer to the Jobs app and does nothing else.`;

	server.tool("list_applications", retired("the application queue is the Jobs app's: use list_my_applications on the Jobs MCP endpoint."), shape, pointer("list_applications", "list_my_applications", "Read the queue there (status, company, stuck leases, status counts)."));
	server.tool("get_application", retired("one application is the Jobs app's: use get_my_application."), shape, pointer("get_application", "get_my_application", "It returns the application, its questions and its event timeline."));
	server.tool("application_trace", retired("an application's timeline is the Jobs app's: use get_my_application (its events)."), shape, pointer("application_trace", "get_my_application", "Its `events` are the timeline. A run's own steps are application_run on the Runner."));
	server.tool("tailoring_run", retired("a Tailor run against the Jobs queue is listed by jobs_pipeline_runs."), shape, pointer("tailoring_run", "jobs_pipeline_runs", "It lists the instance's runs with the link to each Jobs application."));
	server.tool("triage_application", retired("deciding a lead or an application (apply, skip, defer, archive) is a status change in Jobs: use upsert_application."), shape, pointer("triage_application", "upsert_application", "Set status apply_requested, skipped, deferred or archived; the Tailor takes apply_requested applications on its schedule."));
	server.tool("approve_application", retired("approving a submission is the owner's decision in the Jobs app, which no agent can make."), shape, pointer("approve_application", "decide_decision", "The owner approves in the Jobs UI (Needs you). An approval lets the Runner claim one single-use submit authorization (claim_submit_authorization)."));
	server.tool("assert_application_not_submitted", retired("an uncertain submission is settled by the owner's answer to the Was this sent? decision in the Jobs app."), shape, pointer("assert_application_not_submitted", "get_decision", "The owner answers not_sent or was_sent in the Jobs UI."));
	server.tool("cancel_application", retired("stopping work on an application is releasing its lease in Jobs: use release_application."), shape, pointer("cancel_application", "release_application", "outcome done, requeue or failed. A run on the owner's machine is stopped with application_run's Runner controls."));
	server.tool("generate_application_materials", retired("tailoring starts when an application is apply_requested in Jobs; the Tailor's schedule trigger claims it."), shape, pointer("generate_application_materials", "upsert_application", "Set status apply_requested. The Tailor needs a cron trigger with action generate_application_materials."));
	server.tool("start_application_fill", retired("filling starts when an application is materials_ready in Jobs; the Runner's schedule trigger claims it."), shape, pointer("start_application_fill", "claim_next_application", "The Runner needs a cron trigger with action start_application_fill. It submits only on the owner's single-use claim."));
	server.tool("request_application_review", retired("filling for review is the Runner's work on a materials_ready application in Jobs."), shape, pointer("request_application_review", "claim_next_application", "The Runner claims materials_ready applications on its schedule and stops before the final submit unless the owner has approved."));
	server.tool("transfer_prepared_application", retired("materials are the CV app's and the queue is the Jobs app's, so nothing is transferred between PAGS agents."), shape, pointer("transfer_prepared_application", "upsert_application", "Save the documents with CV save_document, then set the Jobs application materials_ready."));
	server.tool("retry_application", retired("retrying is a status change in Jobs: use upsert_application."), shape, pointer("retry_application", "upsert_application", "Set apply_requested to re-tailor or materials_ready to re-fill."));
	server.tool("resume_application", retired("a question a run waits on is a decision in the Jobs app, answered by the owner there."), shape, pointer("resume_application", "list_decisions", "The owner answers in the Jobs UI; the run resumes on the decided answer."));
	server.tool("rekey_job_applications", retired("legacy PAGS application ids are moved to Jobs by migrate_legacy_applications."), shape, pointer("rekey_job_applications", "migrate_legacy_applications", "Run it with dry_run first."));
}
