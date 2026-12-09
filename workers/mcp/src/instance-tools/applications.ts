import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authRequired, authedCall, jsonText, text } from "../http.js";
import { type McpScope, audit, dryRun, requirePermission } from "../safety.js";
import type { InstanceToolsCtx } from "./shared.js";
import { registerApplicationHandoffResume } from "./application-handoff-resume.js";
import { registerApplicationTailorSettings } from "./application-tailor-settings.js";
import { registerJobRepairs } from "./job-repairs.js";
import { registerJobsPipelineTools } from "./jobs-pipeline.js";
import { registerRetiredApplicationTools } from "./application-retired.js";

/**
 * The Applications control surface (#958) — the job-application lifecycle as TYPED tools, so a
 * connected AI discusses the queue and acts through schemas, never through free-text instructions.
 *
 * Every tool calls the routes the console's Applications tab calls (`routes/instances-applications.ts`
 * → `lib/applications/control.ts`), with the same request body the tab builds — so a decision made
 * here and one made in the console land the same transition and the same audit row.
 *
 * `instance_id` may be ANY member of the owner's pipeline — the Job Search Scout, the Application
 * Tailor or the Application Runner; the API finds the rest through the owner's connections.
 * Every state change carries the `expected_status` (and `expected_version`) the caller read, and is
 * refused as stale when the item has moved since. Defer and archive change PAGS records only.
 *
 * `pinnedInstanceId`: the same tools on a session pinned to one Tailor or Runner (#783's
 * `/mcp/i/<id>`, registered from `pinned.ts`) — bound to that instance, so they take no
 * `instance_id` and no `token` (a pinned session is its OAuth grant).
 */
/**
 * Each tool's scope — what its handler demands, and what a pinned session annotates it with.
 * `runtime` for the ones that start or continue a run on the owner's machine. The retired application tools (#1772) only
 * answer with a pointer to the Jobs app, so they are `read`.
 */
export const APPLICATION_TOOL_SCOPES = {
	list_applications: "read",
	get_application: "read",
	application_trace: "read",
	application_runs: "read",
	application_run: "read",
	application_run_supervision: "read",
	application_handoff: "read",
	create_application_handoff: "runtime",
	resume_application_handoff: "runtime",
	application_reconciliation: "read",
	request_application_reconciliation: "runtime",
	tailoring_run: "read",
	get_application_tailor_uploaded_sources: "read",
	get_application_tailor_uploaded_source_readiness: "read",
	set_application_tailor_uploaded_source: "write",
	clear_application_tailor_uploaded_source: "write",
	triage_application: "read",
	approve_application: "read",
	assert_application_not_submitted: "read",
	cancel_application: "read",
	generate_application_materials: "read",
	start_application_fill: "read",
	request_application_review: "read",
	transfer_prepared_application: "read",
	retry_application: "read",
	resume_application: "read",
	get_application_runner_settings: "read",
	set_application_runner_settings: "write",
	get_application_tailor_settings: "read",
	set_application_tailor_settings: "write",
	repair_job_leads: "write",
	rekey_job_applications: "read",
} as const satisfies Record<string, McpScope>;

export function registerApplicationTools(server: McpServer, ctx: Pick<InstanceToolsCtx, "env" | "tokenFor" | "safetyFor">, opts: { pinnedInstanceId?: string } = {}): void {
	const { env, tokenFor, safetyFor } = ctx;
	const pinned = opts.pinnedInstanceId;
	registerApplicationTailorSettings(server, ctx, pinned);
	registerJobRepairs(server, ctx, pinned);
	registerJobsPipelineTools(server, ctx, pinned);
	registerApplicationHandoffResume(server, ctx, pinned);
	// Every path is written out in full: the MCP-parity check reads these literals to prove each
	// console capability has an MCP path (scripts/lib/api-calls.mjs).

	const tokenArg = z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in.");
	const instanceArg = z.string().describe("Any instance of the pipeline — the Scout, the Application Tailor or the Application Runner — from my_instances. Copy it exactly.");
	/** The caller's identity and instance — absent on a pinned session, which is bound to both. */
	const who: z.ZodRawShape = pinned ? {} : { token: tokenArg, instance_id: instanceArg };
	const instanceOf = (input: Record<string, unknown>) => pinned ?? String(input.instance_id);
	const tokenOf = (input: Record<string, unknown>) => (pinned ? undefined : (input.token as string | undefined));
	// ── Live run visibility (#971) ────────────────────────────────────────────
	//
	// `application_trace` answers "what happened to this application" across the whole pipeline.
	// These four answer "what is THIS run doing" — the question `coding_session_capture` and
	// `coding_timeline` answer for a coding agent, and the one that had no MCP path at all: not a
	// single tool reached `/application-runs/*` or the Tailor's `/applications/:id`, so a run's
	// policy, its pause, its submit-gate verdicts, its per-event trace and its supervisor
	// checkpoints were readable over HTTP and from nowhere else.
	//
	// Two of them are LIVE in the strict sense: the route pulls the runner before it answers, so a
	// just-emitted event is in the reply without trusting a client to have polled for it.
	//
	// What they CANNOT show, said plainly in the descriptions rather than discovered: the engine is
	// a CLI on the owner's machine, and its stdout never crosses the runner contract — only the
	// `summary` the runner derives from it. A run whose CLI called no bridge tool therefore has no
	// page-by-page detail to return, and that absence is itself the finding (it is why such a run
	// ends `blocked`/`incomplete`). Claiming otherwise would send a reader looking for a record
	// that was never written.

	server.tool(
		"application_runs",
		"The Application Runner's fill runs, newest first: each run's status, which application it is for, the machine it ran on, its policy mode and submit-gate verdict, and its timings. Pass the RUNNER's instance_id. This is how you find the run that holds a concurrency slot — a dispatch refused with \"already filling N application(s) for this agent, limit N\" names no run id, and this lists the one that does. For what that run is DOING, read application_run. Read-only.",
		{ ...who, limit: z.coerce.number().int().min(1).max(200).optional().describe("How many of the newest runs to return (default 50, max 200).") },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const limit = input.limit === undefined ? undefined : Number(input.limit);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "application_runs", { instance_id, limit });
			if (denied) return denied;
			const q = limit === undefined ? "" : `?limit=${limit}`;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runs${q}`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);

	server.tool(
		"application_run",
		"ONE fill run as it stands RIGHT NOW — the live view of an Application Runner, the counterpart of coding_session_capture for a coding agent. Reading it pulls the owner's machine first, so a just-emitted event is already here. Returns the run (`status`, `pause` — what it is waiting for and the questions it asked, `policy` with the mode, limits, allowed domains and every submit-gate check with its verdict, `result` with the outcome, how many fields were filled, what was uploaded and whether a submit was attempted, `engineAuth`, `runnerNode`, `errorCode`/`error`, timings), its `trace` of runner-reported events (`browser.navigated`, `field.filled`, `artifact.uploaded`, `policy.decision`, `browser.blocked`, `submit.*`, `supervisor.*`) with `runnerSeq`, plus the application and its lifecycle audit. A trace holding only `engine.started`/`engine.ended` is a real finding, not a gap in this tool: the CLI called no browser tool, which is usually why such a run ends blocked and incomplete. In full tool mode, native code can have unobserved effects; missing browser/submit events and result.submitAttempted false do not verify no submission. The CLI's own output stays on the machine by contract — `result.summary` is the only part of it the platform receives. Read-only.",
		{ ...who, run_id: z.string().describe("The fill run's id (`id` from application_runs, or fillRunId from list_applications).") },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "application_run", { instance_id, run_id });
			if (denied) return denied;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runs/${encodeURIComponent(run_id)}`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);

	server.tool(
		"application_run_supervision",
		"The cloud-supervision state of one fill run: every checkpoint the runner reported — its phase (`initial`, `post_navigation`, `before_submit`, `uncertain`), the bounded facts it was decided on (actions, fields filled, uploads, blockers, domain) and its `runnerSeq` — each with the single immutable `directive` recorded for it (`continue`, `request_review`, `stop`) and when that directive was delivered. This is what a run paused at a checkpoint is waiting on, and why the Runner's own brain decided as it did. Reading it pulls the machine first. Facts only, never page text or typed values. Read-only.",
		{ ...who, run_id: z.string().describe("The fill run's id (`id` from application_runs).") },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "application_run_supervision", { instance_id, run_id });
			if (denied) return denied;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runs/${encodeURIComponent(run_id)}/supervision`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);

	// ── Exact Application Runner browser continuity (#1013) ──────────────────
	//
	// These deliberately expose only the cloud's safe projection: opaque handoff id/link, ids,
	// lifecycle/expiry reasons and reconciliation state.  Browser cookies, profile state, page
	// text, screenshots, typed values and any employer-site history do not cross this boundary.
	// A request cannot assert that a submission did not happen; only the Runner's structured,
	// read-only evidence can later make an audited transition.
	const runArg = { run_id: z.string().describe("The exact Application Runner fill run id (`id` from application_runs).") };
	const handoffArg = { handoff_id: z.string().describe("The opaque handoff id returned by create_application_handoff. It is not a browser URL, profile id, cookie or credential.") };
	server.tool(
		"application_handoff",
		"Read the bounded browser-handoff state for ONE Application Runner run (#1013): opaque continuity id/link, safe lifecycle state, expiry and closed reason only. It never returns a browser URL, profile id, cookie, token, page text, typed value, screenshot or employer-site history. A closed/lost/expired handoff is not a completed submission. Read-only.",
		{ ...who, ...runArg, ...handoffArg },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const handoff_id = String(input.handoff_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "application_handoff", { instance_id, run_id, handoff_id });
			if (denied) return denied;
			// Console resolves its canonical deep link by opaque id.  Keep MCP on that same
			// owner-scoped resolver (while retaining run_id in the tool schema/audit scope).
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-handoffs/${encodeURIComponent(handoff_id)}`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);
	server.tool(
		"create_application_handoff",
		"Explicitly request ONE short-lived, exact-owner browser handoff for ONE live Application Runner run (#1013). It reuses only the already-authorized local browser profile for that run; it never signs in, stores credentials, expands profile lifetime, changes OAuth/security settings, submits, resets submit_attempted/submit_unconfirmed, or creates approval. Idempotent while that exact live run/profile remains valid; returns a mobile-usable authenticated Console link. Use dry_run first.",
		{ ...who, ...runArg, pause: z.boolean().optional().describe("Explicitly pause AI browser dispatch before taking owner control of this running application. Requires CLI 0.4.225; native execution must settle before control opens. Does not prove arbitrary code has no background effects."), dry_run: z.boolean().optional().describe("Describe the bounded handoff request without contacting the Runner or creating it.") },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const auditInput = { instance_id, run_id, ...(input.pause !== undefined ? { pause: input.pause } : {}) };
			const denied = await requirePermission(safetyFor(token), "runtime", "create_application_handoff", auditInput);
			if (denied) return denied;
			const endpoint = `/v1/instances/${encodeURIComponent(instance_id)}/application-runs/${encodeURIComponent(run_id)}/handoff`;
			if (input.dry_run) return dryRun(safetyFor(token), "create_application_handoff", "request one short-lived exact-run browser handoff", auditInput, {
				endpoint, method: "POST", effect: input.pause === true ? "AI browser dispatch would be paused on this exact run. Owner control opens only after native requests settle; pending or unknown execution remains unavailable. Background effects from arbitrary code are not proved stopped. Submission permission and source/profile boundaries remain unchanged." : "The Runner would be asked for an owner-bound live handoff only if this exact run, application and already-authorized profile remain valid. No sign-in, submission, approval, browser-profile change or credential storage would occur.",
			});
			const data = (await authedCall(endpoint, t, { method: "POST", body: JSON.stringify(input.pause !== undefined ? { pause: input.pause } : {}) }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			await audit(safetyFor(token), { tool: "create_application_handoff", action: "completed", input: auditInput, result: data });
			return jsonText(data);
		},
	);
	server.tool(
		"application_reconciliation",
		"Read the durable, secret-safe reconciliation state for ONE Application Runner run (#1013): whether a runner-authoritative read-only reconciliation was requested/completed and its closed-vocabulary outcome. It never exposes site history, browser/profile state, screenshots, page text, credentials, typed answers or raw evidence. `submit_attempted` and `submit_unconfirmed` remain facts; a login redirect is never evidence of no submission. Read-only.",
		{ ...who, ...runArg },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "application_reconciliation", { instance_id, run_id });
			if (denied) return denied;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runs/${encodeURIComponent(run_id)}/reconciliation`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);
	server.tool(
		"request_application_reconciliation",
		"Explicitly ask the exact Application Runner to perform its supported read-only reconciliation for an uncertain attempt (#1013). This does not accept an owner assertion as proof, does not log in, replay a submit, mint an approval, reset submit_attempted/submit_unconfirmed, or infer no submission from a redirect. The Runner may record only its structured authoritative outcome and audited transition. Use dry_run first.",
		{ ...who, ...runArg, dry_run: z.boolean().optional().describe("Describe the read-only reconciliation request without contacting the Runner.") },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const run_id = String(input.run_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const auditInput = { instance_id, run_id };
			const denied = await requirePermission(safetyFor(token), "runtime", "request_application_reconciliation", auditInput);
			if (denied) return denied;
			const endpoint = `/v1/instances/${encodeURIComponent(instance_id)}/application-runs/${encodeURIComponent(run_id)}/reconciliation`;
			if (input.dry_run) return dryRun(safetyFor(token), "request_application_reconciliation", "request read-only authoritative reconciliation for one uncertain attempt", auditInput, {
				endpoint, method: "POST", effect: "The Runner would inspect only its supported structured evidence for this exact run. It would not sign in, submit/retry, replace approval, or treat a login redirect as proof.",
			});
			const data = (await authedCall(endpoint, t, { method: "POST", body: "{}" }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			await audit(safetyFor(token), { tool: "request_application_reconciliation", action: "completed", input: auditInput, result: data });
			return jsonText(data);
		},
	);

	server.tool(
		"get_application_tailor_uploaded_sources",
		"The Application Tailor's explicit uploaded résumé and profile selections. Each selection is an exact owner-scoped Instance File snapshot, never inferred from a filename or a historical/local résumé. Returns metadata and provenance only — never file or extracted text — and does not start tailoring. Read-only.",
		{ ...who },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "get_application_tailor_uploaded_sources", { instance_id });
			if (denied) return denied;
			const data = await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-tailor/uploaded-sources`, t, {}, env);
			return jsonText(data);
		},
	);

	server.tool(
		"get_application_tailor_uploaded_source_readiness",
		"Whether the Application Tailor's selected uploaded résumé and profile are safe to use. Returns live owner-scoped file provenance (filename, file id, version, original/extracted hashes and extraction time) and every blocker, including stale, missing, unreadable or runner-materialization blockers. Read this before starting tailoring: an uploaded selection fails closed and never falls back to a local or historical résumé. Read-only.",
		{ ...who },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "get_application_tailor_uploaded_source_readiness", { instance_id });
			if (denied) return denied;
			const data = await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-tailor/uploaded-sources/readiness`, t, {}, env);
			return jsonText(data);
		},
	);

	const uploadedSourceRole = z.enum(["resume", "profile"]);

	server.tool(
		"set_application_tailor_uploaded_source",
		"Select ONE exact uploaded Instance File as the Application Tailor's résumé or profile source. The API verifies the file belongs to this owner and snapshots its version, hashes and extraction metadata; it never selects by filename and never reads bytes through MCP. This changes selection only — it does not start tailoring. Call get_application_tailor_uploaded_source_readiness afterwards, and use dry_run first.",
		{
			...who,
			role: uploadedSourceRole.describe("Which required source this File becomes."),
			file_id: z.string().describe("Exact File id from list_instance_files for this same instance; copy it unchanged."),
			dry_run: z.boolean().optional().describe("Describe the selection without saving it."),
		},
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const role = input.role as "resume" | "profile";
			const file_id = String(input.file_id ?? "");
			const t = tokenFor(token);
			if (!t) return authRequired();
			const auditInput = { instance_id, role, file_id };
			const denied = await requirePermission(safetyFor(token), "write", "set_application_tailor_uploaded_source", auditInput);
			if (denied) return denied;
			const endpoint = `/v1/instances/${encodeURIComponent(instance_id)}/application-tailor/uploaded-sources/${encodeURIComponent(role)}`;
			if (input.dry_run) {
				return dryRun(safetyFor(token), "set_application_tailor_uploaded_source", "select an exact uploaded Tailor source", auditInput, {
					endpoint,
					method: "PUT",
					body: { fileId: file_id },
				});
			}
			const data = (await authedCall(endpoint, t, { method: "PUT", body: JSON.stringify({ fileId: file_id }) }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			await audit(safetyFor(token), { tool: "set_application_tailor_uploaded_source", action: "completed", input: auditInput });
			return jsonText(data);
		},
	);

	server.tool(
		"clear_application_tailor_uploaded_source",
		"Clear the selected uploaded résumé or profile source for the Application Tailor. This removes only the source selection record — it never deletes the uploaded File or its extracted text. With no uploaded selections, local-source mode remains explicit and unchanged. Call with dry_run first.",
		{
			...who,
			role: uploadedSourceRole.describe("Which uploaded source selection to clear."),
			dry_run: z.boolean().optional().describe("Describe the clear without saving it."),
		},
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const role = input.role as "resume" | "profile";
			const t = tokenFor(token);
			if (!t) return authRequired();
			const auditInput = { instance_id, role };
			const denied = await requirePermission(safetyFor(token), "write", "clear_application_tailor_uploaded_source", auditInput);
			if (denied) return denied;
			const endpoint = `/v1/instances/${encodeURIComponent(instance_id)}/application-tailor/uploaded-sources/${encodeURIComponent(role)}`;
			if (input.dry_run) {
				return dryRun(safetyFor(token), "clear_application_tailor_uploaded_source", "clear an uploaded Tailor source selection", auditInput, {
					endpoint,
					method: "DELETE",
				});
			}
			const data = (await authedCall(endpoint, t, { method: "DELETE" }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			await audit(safetyFor(token), { tool: "clear_application_tailor_uploaded_source", action: "completed", input: auditInput });
			return jsonText(data);
		},
	);

	server.tool(
		"get_application_runner_settings",
		"An Application Runner's handoff and submission policy (#953): signed-in CLI, local browser model/reasoningEffort, browserCommandTimeoutSeconds (600 seconds by default), owner sources, sites, escalationLevel (conservative by default), toolAccess and server-recorded toolAccessAcceptance, current toolAccessDisclosure. Escalation permits model-assessed source-supported judgments; it does not authorize submission or invent missing personal facts. Returns effective settings for roundtrip through set_application_runner_settings. Pass the Runner's instance_id. Read-only.",
		{ ...who },
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "get_application_runner_settings", { instance_id });
			if (denied) return denied;
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runner/settings`, t, {}, env)) as { error?: string };
			return data.error ? text(`Error: ${data.error}`) : jsonText(data);
		},
	);

	server.tool(
		"set_application_runner_settings",
		"Change an Application Runner's handoff and submission policy. Only the fields you pass change. Manual review (fill_and_review) is the default. Auto-submit is not a Runner setting (#1771, #1772): the owner's auto-submit rules, daily cap and approvals live in the Jobs app (owner-only there), and its single-use submit claim decides every submission. Full toolAccess exposes the installed Playwright MCP tools, including arbitrary unsafe code with machine files/network/process access: it is not a sandbox and can bypass masking, website and submission controls. Enabling it requires confirm_full_browser_tools: \"full_playwright_v1\" for the owner risk acceptance. Read toolAccessDisclosure from get_application_runner_settings first. Full-tool acceptance does not enable auto-submit, and auto-submit off is not a guarantee of no real actions in full mode. Disabling full tools clears acceptance and invalidates queued full-tool runs; active runs keep their frozen policy until stopped. Never takes a provider API key. Call with dry_run first.",
		{
			...who,
			settings: z
				.object({
					engine: z.enum(["claude", "codex"]).optional(),
					model: z.string().nullable().optional().describe("Local browser-driving CLI model ID, independent of the cloud supervisor. null uses the CLI default."),
					reasoningEffort: z.string().nullable().optional().describe("Codex reasoning effort token supported by the selected model/client. null uses the CLI default. Other engines refuse explicit effort."),
					escalationLevel: z.enum(["conservative", "balanced", "autonomous"]).optional().describe("Owner's delegation of model-assessed judgments: conservative (default) asks for minor and major decisions; balanced permits minor and asks for major; autonomous permits both. Unknown personal facts remain unresolved. Submission authorization, Stop, credential-origin and source permissions remain independent. Frozen per run; nondefault levels require CLI 0.4.220 or newer."),
					toolAccess: z.enum(["guarded", "full"]).optional().describe("Guarded (default) exposes the constrained Application Runner surface. Full exposes all installed Playwright MCP tools, including unsafe code; requires separate confirm_full_browser_tools acceptance and CLI 0.4.221+. Full tools may bypass fill-only intent, website and masking controls. Changing this does not enable auto-submit."),
					authMode: z.enum(["machine", "subscription"]).optional(),
					browserProfile: z.enum(["isolated", "default"]).optional(),
					workspace: z.string().optional(),
					sources: z.object({ profile: z.string().nullable().optional(), answers: z.string().nullable().optional() }).optional(),
					allowDomains: z.array(z.string()).optional(),
					browserCommandTimeoutSeconds: z.coerce.number().int().min(1).max(3600).optional().describe("Native browser command caller deadline in seconds: default 600, range 1–3600. Frozen per run; requires CLI 0.4.225+. The transport deadline is 60 seconds longer. Timeout does not cancel the action; uncertainty still quarantines native tools."),
					maxMinutes: z.coerce.number().int().optional(),
					maxPages: z.coerce.number().int().optional(),
					maxActions: z.coerce.number().int().optional(),
					signInEmail: z.string().nullable().optional().describe("The address your SEEK account uses (#1106). Set, a fill paused for a SEEK sign-in signs itself in with the code SEEK emails there, read from the Gmail this Runner is pinned to (which must be the same address, with email access on). null turns it off."),
					accountCreation: z.boolean().optional().describe("The owner's standing authorization (#1619), default false, for the Application Runner to register an employer-site account or reset its password on a sign-in wall: Profile address, a generated password saved to the vault, Gmail code or link. Frozen into each run when it starts; a later change affects only later runs. It needs Full browser tools, email access, and the Gmail pinned to the Profile address. CAPTCHA, MFA and unaccepted terms still go to the owner"),
				})
				.describe("The fields to change, as GET returns them."),
			confirm_full_browser_tools: z.literal("full_playwright_v1").optional().describe("Explicit owner acceptance of the current full-browser risk disclosure from get_application_runner_settings. Required when settings.toolAccess is full; The API stamps acceptance identity, instance and time; never supply a fabricated stored acceptance."),
			dry_run: z.boolean().optional().describe("Describe the change without saving it."),
		},
		async (input: Record<string, unknown>) => {
			const token = tokenOf(input);
			const instance_id = instanceOf(input);
			const t = tokenFor(token);
			if (!t) return authRequired();
			const auditInput = { instance_id };
			const denied = await requirePermission(safetyFor(token), "write", "set_application_runner_settings", auditInput);
			if (denied) return denied;
			const fullTools = (input.settings as { toolAccess?: unknown } | undefined)?.toolAccess === "full";
			if (input.dry_run) {
				return dryRun(safetyFor(token), "set_application_runner_settings", "change an Application Runner's submission policy", auditInput, {
					endpoint: `/v1/instances/${instance_id}/application-runner/settings`,
					method: "PUT",
					effect: ["Auto-submit is not a Runner setting: it is the owner's rule in the Jobs app.", fullTools ? "Full browser tools would be enabled after explicit confirm_full_browser_tools=full_playwright_v1 acceptance. Unsafe code can access machine files, network and processes; no sandbox or reliable no-submit, website or masking boundary is promised. This dry run changes nothing." : "The Runner's settings would be patched with the fields given."].join(" "),
				});
			}
			if (fullTools && input.confirm_full_browser_tools !== "full_playwright_v1") {
				await audit(safetyFor(token), { tool: "set_application_runner_settings", action: "denied", reason: "missing_confirmation", expected: "full_playwright_v1", input: auditInput });
				return text('Error: set_application_runner_settings requires confirm_full_browser_tools="full_playwright_v1" after the owner accepts toolAccessDisclosure. Full tools can perform unintended real actions and are not a sandbox.');
			}
			const body = { ...((input.settings as Record<string, unknown>) ?? {}), ...(fullTools ? { acknowledgeFullBrowserTools: "full_playwright_v1" } : {}) };
			const data = (await authedCall(`/v1/instances/${encodeURIComponent(instance_id)}/application-runner/settings`, t, { method: "PUT", body: JSON.stringify(body) }, env)) as { error?: string };
			if (data.error) return text(`Error: ${data.error}`);
			await audit(safetyFor(token), { tool: "set_application_runner_settings", action: "completed", input: auditInput });
			return jsonText(data);
		},
	);

	registerRetiredApplicationTools(server, pinned);
}
