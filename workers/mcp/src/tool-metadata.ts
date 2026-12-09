/**
 * What the server publishes ABOUT a tool, as opposed to what the tool does.
 *
 * Everything here is advisory metadata read by the calling host and model. None of it is a
 * check: `safety.ts` remains the only thing that decides whether a call runs. Nothing in
 * this module may ever be imported by a handler or by the safety layer — `index.test.ts`
 * fails the build if it is.
 */
import { z } from "zod";
import { DIRECT_BEFORE_RUN, NESTED_TOOL_SEQUENCE } from "./instance-tool-guidance.js";
import type { McpScope } from "./safety.js";

/**
 * Sent once, in the `initialize` response, and read by the host alongside every tool's own
 * description. Until #561 the second `McpServer` constructor argument was absent, so this
 * server said NOTHING about itself: 135 tools with no ordering between them, and no way for
 * a model to learn that almost every tool needs an instance id it can only get from
 * `my_instances`.
 *
 * OpenAI's guidance: "Use server instructions for guidance that applies across tools, such
 * as required tool sequences … Keep the most important details in the first 512 characters."
 * So the sequence comes first and the safety vocabulary second — a caller that reads no
 * further than the cut still learns the order it has to call things in.
 *
 * The second sentence is the OTHER required sequence (#743). This surface is the management
 * layer; an instance's own connector tools are one level down, and nothing told a caller they
 * existed. Measured 2026-08-23: an external client asked to triage a repo's issues, concluded it
 * had "no GitHub connector", and drove the owner's CLI to shell out for `gh issue list` — while
 * `github_list_issues` was declared, consented and callable on that instance through
 * `call_instance_tool`. It then advised the owner to configure a connector that was already
 * working. That is a routing failure, not a model error: no string on this surface named the
 * pattern. `platform_guide` carries the same rule for the population whose `tools/list` is
 * cached (#703); this is the copy every client reads at `initialize`.
 *
 * `index.test.ts` asserts `my_instances` still falls inside the first 512 characters, so an
 * addition goes AFTER the id-first sentence, never before it.
 */
export const SERVER_INSTRUCTIONS = [
	"ProAgentStore hosts server-side AI agents. Almost every tool acts on ONE agent instance, so start by getting an id: my_instances lists the ones the connected user already runs, recent_instances the few they drove most recently with each one's live run health; list_agents is the public catalogue and subscribe_agent creates an instance from it.",
	"Before calling a tool, read its input schema from tools/list and send exactly those snake_case parameter names. IDs, task IDs, session IDs, job keys, node names and cursors are opaque: copy them exactly from the tool that returned them, do not derive, shorten, pluralize or rename them.",
	"An instance's OWN tools are one level down from this surface and are usually the direct path: list_instance_tools names what one instance may actually run — its GitHub, HTTP and search connectors as well as its own memory, files and knowledge — and call_instance_tool invokes one. Check there BEFORE reaching for coding_session_message: driving a terminal to shell out for something an instance tool already does returns a truncated pane instead of structured data, and is the fallback rather than the first path.",
	NESTED_TOOL_SEQUENCE,
	DIRECT_BEFORE_RUN,
	"Common tasks (#1243): hand an agent work with coding_loop_start (your own request_id; queue_if_busy: true when its repo may be busy), follow it with coding_loop_status and coding_timeline, answer its question with answer_instance_input, and for a runner or session problem start at coding_diagnostics. platform_guide opens with the full task-to-tool map.",
	"To debug what an agent did, call agent_trace first (chat turns, steps and errors on one timeline), then instance_messages or list_errors for detail. usage_summary reports spend.",
	"Tool annotations are accurate: readOnlyHint true means the tool only reads. Most tools that change state take dry_run — call it that way first to see what would happen. The most consequential tools require a connection holding the destructive scope and, where their schema asks for it, an exact confirm string; those refusals are real and cannot be argued past.",
	"If you already know the one instance you will drive for this whole session, connect to /mcp/i/<instance_id> instead: that session publishes only that instance's own tools under their real names with no instance_id argument, plus chat, guide and messages, and none of the platform-wide tools above.",
	"A call your client reports as still in progress is still running: wait for its result. Do not call the tool again to resume or join it, and never invent an argument the schema does not list (such as _deferred_result_for) — there is no such mechanism, and an unlisted argument is rejected. Retry only after a call FAILED or its response was LOST, and only the way that tool's description says (request_id where it has one).",
].join(" ");

/** Words that read wrong in sentence case — expanded rather than title-cased. */
const ACRONYMS: Record<string, string> = {
	ai: "AI",
	api: "API",
	cli: "CLI",
	kb: "KB",
	mcp: "MCP",
	sdk: "SDK",
	url: "URL",
};

/**
 * A human-readable title, DERIVED from the tool's own name rather than written down
 * per tool — `coding_session_capture` → "Coding session capture".
 *
 * OpenAI's plugin guidance asks each tool for "an action-oriented name and human-readable
 * title", and the title is one of the fields its review scan imports. A hand-written title
 * per tool would be 135 strings that no test could hold to the name they belong to; derived,
 * a renamed tool retitles itself.
 */
export function titleFor(name: string): string {
	const words = name.split("_").filter(Boolean);
	if (words.length === 0) return name;
	return words
		.map((word, index) => {
			const acronym = ACRONYMS[word];
			if (acronym) return acronym;
			return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
		})
		.join(" ");
}

// ── Tool annotations (#561) ──────────────────────────────────────────────────
//
// MCP's four hints are the channel a host reads to decide whether a call needs a
// confirmation. This server declared none of them, and the spec's defaults are the
// pessimistic ones — `readOnlyHint` false, `destructiveHint` true, `openWorldHint` true
// (schema/2025-06-18 lines 890-922). So every tool presented as not-read-only, destructive
// and open-world: `list_agents` and `usage_summary` on the same footing as `delete_agent`.
//
// The server already knows better than that. `safety.ts` classifies each tool read / write
// / runtime / destructive, and the classification is ENFORCED: `DEFAULT_SCOPES` grants
// read+write+runtime and never `destructive`, and a destructive tool additionally demands
// an exact `confirm` string. What is published below is that same boundary, restated in
// the vocabulary a host understands.
//
// Why this is a table and not a derivation. The enforced scope lives inside each handler,
// as an argument to a `requirePermission` call that runs at INVOCATION time; `tools/list`
// is answered at registration time, when no handler has run. Worse, the scope does not
// cover the surface: 58 of the 135 tools never call `requirePermission` at all — a read
// gate that can never deny is dead code — and "ungated" is not the same claim as
// "read-only" (`chat_with_agent` is ungated and runs inference). A naive
// ungated ⇒ readOnlyHint:true would have mislabelled it.
//
// So the risk class is written down here and then DERIVED BACK from the handlers in the
// test, over the whole registered surface (ADR 0002):
//
//   · every registered tool has exactly one entry, and no entry has no tool;
//   · the announced class is never LAXER than the scope the handler enforces;
//   · a tool announced read-only must issue no non-GET request when driven;
//   · a tool announced non-destructive must demand no `confirm` and must not be
//     destructive-scoped — i.e. the published line is exactly the enforced one.
//
// Four entries are deliberately STRICTER than the gate, which the test permits and the
// reverse of which it fails. They are marked below.

/** What the server ANNOUNCES about a tool. Same vocabulary as `McpScope` on purpose: this
 *  is the enforced classification restated, not a second one. */
export const TOOL_RISK: Record<string, McpScope> = {
	get_web_extract_capture: "read",
	set_web_extract_capture: "write",
	web_extract_diagnostics: "read",
	web_extract_artifact: "read",
	purge_web_extract_capture: "destructive",
	browser_run_calls: "read",
	browser_run_state: "read",
	browser_run_screenshots: "read",
	browser_run_screenshot: "read",
	// ── read: only reads. Announced `readOnlyHint: true`. ──
	agent_activity: "read",
	agent_analytics: "read",
	agent_deploy_status: "read",
	agent_info: "read",
	agent_trace: "read",
	billing_status: "read",
	check_instance_loop: "read",
	coding_diagnostics: "read",
	coding_instance_deploy_status: "read",
	coding_loop_trace: "read",
	coding_loop_queue: "read",
	coding_loop_lifecycle: "read",
	coding_fleet_history: "read",
	coding_loop_status: "read",
	coding_repos_list: "read",
	coding_engine_get: "read",
	coding_session_capture: "read",
	coding_terminal: "read",
	coding_timeline: "read",
	get_instance_connection_guide: "read",
	coding_sessions_list: "read",
	connector_status: "read",
	email_status: "read",
	get_agent_board_config: "read",
	account_activity: "read",
	fleet_snapshot: "read",
	get_account_preferences: "read",
	get_account_operator_manual: "read",
	get_agent_settings_schema: "read",
	get_agent_stats_schema: "read",
	get_apply_tips: "read",
	get_budget_limits: "read",
	get_instance_board_config: "read",
	get_instance_behaviour_schema: "read",
	get_instance_instructions: "read",
	get_instance_notification_policy: "read",
	get_notification_vocabulary: "read",
	get_instance_connector_account: "read",
	get_instance_loop_limits: "read",
	get_instance_terminal_session: "read",
	list_instance_drive_files: "read",
	get_instance_loop_presets: "read",
	get_instance_operator_manual: "read",
	get_agent_operator_manual: "read",
	get_instance_memory: "read",
	get_instance_pipeline: "read",
	get_instance_settings: "read",
	get_instance_state: "read",
	get_instance_task: "read",
	get_instance_voice_settings: "read",
	get_instance_stats: "read",
	get_profile: "read",
	get_creator_dashboard: "read",
	get_usage_dashboard: "read",
	get_translation_config: "read",
	ingest_repo_status: "read",
	instance_activity: "read",
	instance_board: "read",
	instance_messages: "read",
	instance_runner_node: "read",
	runner_setup: "read",
	instance_runtime_status: "read",
	describe_instance: "read",
	instance_task_events: "read",
	keys_status: "read",
	list_agent_files: "read",
	list_agent_tasks: "read",
	list_agent_repo_files: "read",
	list_agents: "read",
	list_collections: "read",
	list_connection_deliveries: "read",
	list_connections: "read",
	error_summary: "read",
	telemetry_health: "read",
	admin_mcp_audit: "read",
	admin_action_audit: "read",
	preview_instance_run_continue: "read",
	my_agent: "read",
	get_agent_capabilities: "read",
	get_agent_state: "read",
	get_agent_memory: "read",
	agent_messages: "read",
	export_agent: "read",
	plan_agent_builder: "read",
	list_errors: "read",
	list_feedback: "read",
	inbox: "read",
	inbox_triage: "write",
	list_notifications: "read",
	list_instance_collections: "read",
	list_instance_connector_grants: "read",
	read_instance_file: "read",
	list_instance_files: "read",
	upload_instance_file: "write",
	list_instance_knowledge: "read",
	list_connectors: "read",
	// #1081: binds GitHub App installations this account controls, through the install callback's own proof.
	sync_github_installations: "write",
	list_instance_connectors: "read",
	list_instance_connector_consents: "read",
	list_instance_mcp_grants: "read",
	list_instance_mcp_input_requests: "read",
	list_instance_mcp_accounts: "read",
	list_mcp_presets: "read",
	list_instance_tools: "read",
	list_trigger_actions: "read",
	preview_instance_trigger: "read",
	list_instance_trigger_events: "read",
	list_instance_triggers: "read",
	list_knowledge: "read",
	list_pipeline_runs: "read",
	list_runner_nodes: "read",
	runner_resource_history: "read",
	triage_job_lead: "write",
	// #958: the Applications control surface. Reads are the queue, one item and its trace; triage
	// (a decision on PAGS records, plus the lead's handoff) and cancel (stops a run, deletes nothing)
	// are writes; the five that start or continue a run on the owner's machine are runtime.
	list_applications: "read",
	get_application: "read",
	application_trace: "read",
	approve_application: "read",
	// #1073: an owner assertion — a statement and a lifecycle move; the retry it allows is runtime.
	assert_application_not_submitted: "read",
	application_runs: "read",
	application_run: "read",
	application_run_supervision: "read",
	// #1013: safe state reads plus the two explicit machine requests. A handoff only exposes an
	// opaque Console continuity link; reconciliation asks the existing Runner for structured
	// read-only evidence and cannot accept an owner's assertion as proof.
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
	cancel_application: "read",
	generate_application_materials: "read",
	start_application_fill: "read",
	request_application_review: "read",
	transfer_prepared_application: "read",
	retry_application: "read",
	resume_application: "read",
	// #953: the Runner's handoff + submission policy — a config read and a config write (starts nothing).
	get_application_runner_settings: "read",
	set_application_runner_settings: "write",
	get_application_tailor_settings: "read",
	set_application_tailor_settings: "write",
	repair_job_leads: "write",
	rekey_job_applications: "read",
	// #1772: the Jobs-queue runs of an instance, and the one-off owner-triggered move of the legacy PAGS applications into Jobs (deletes the PAGS rows once read back).
	jobs_pipeline_runs: "read",
	migrate_legacy_applications: "write",
	runner_node_forget_preflight: "read",
	list_supervision: "read",
	list_stats_sources: "read",
	mcp_audit_log: "read",
	mcp_server_info: "read",
	my_agents: "read",
	my_instances: "read",
	platform_guide: "read",
	platform_health: "read",
	query_instance_records: "read",
	query_records: "read",
	read_agent_file: "read",
	recent_instances: "read",
	sdk_reference: "read",
	// The two reads that POST: the API expresses a vector query as a request BODY, so the
	// method says "write" and the tool does not. Named in the test's exemption list, which
	// fails if either of them stops POSTing (a stale exemption is a hole).
	search_agent_knowledge: "read",
	search_instance_knowledge: "read",
	secure_input_status: "read",
	get_console_link: "read",
	list_instance_permission_requests: "read",
	local_browser_preflight: "read",
	gmail_scout_config_get: "read",
	gmail_scout_status: "read",
	gmail_scout_scan_log: "read",
	po_triage_reports: "read",
	coder_questions: "read",
	get_instance_local_browser_settings: "read",
	// Browser verification (#1031): the owner's settings for a declared local browser, and live eligibility.
	get_instance_browser_verification: "read",
	set_instance_browser_verification: "write",
	get_instance_browser_settings: "read",
	list_instance_website_requests: "read",
	get_instance_website_request: "read",
	list_instance_website_decisions: "read",
	answer_instance_website_request: "runtime",
	revoke_instance_website_decision: "write",
	get_instance_browser_session: "read",
	set_instance_browser_settings: "write",
	get_instance_browser_mode: "read",
	set_instance_browser_mode: "write",
	get_browser_screenshots: "read",
	set_browser_screenshots: "write",
	list_eligible_browser_runtimes: "read",
	// Durable browser takeovers (#1031): read the records, ask for one, and move one — resuming drives the machine.
	browser_takeover_list: "read",
	browser_takeover_get: "read",
	browser_takeover_request: "write",
	browser_takeover_transition: "runtime",
	// Browser verification of Gmail job leads (#1030): the queue + receipts, and a dispatch now.
	job_lead_browser_verifications: "read",
	verify_job_lead_now: "runtime",
	list_local_browser_runs: "read",
	set_instance_local_browser_settings: "write",
	cancel_local_browser_run: "write",
	start_local_browser_run: "runtime",
	resume_local_browser_run: "runtime",
	get_local_browser_consent: "read",
	set_local_browser_consent: "write",
	review_local_browser_finding: "write",
	system_status: "read",
	ticket_thread: "read",
	task_action_log: "read",
	usage_summary: "read",
	usage_drivers: "read",
	vector_stats: "read",
	whoami: "read",
	// #1123: HTTP credential profiles — metadata only, never a secret.
	list_http_profiles: "read",
	get_http_profile: "read",
	test_http_profile: "read",
	list_instance_http_bindings: "read",
	// #1132: the native Discord bot — its live status, what it can reach, and an instance's grants. Never the token.
	calendar_connection_status: "read",
	list_instance_calendar_grants: "read",
	get_machine_capabilities: "read",
	get_instance_auto_resume: "read",
	check_capability_requirements: "read",
	discord_bot_status: "read",
	list_discord_guilds: "read",
	list_discord_channels: "read",
	list_discord_members: "read",
	get_discord_channel_access: "read",
	list_instance_discord_grants: "read",
	// #1217: an instance's release-notes setting, and the Slack bot's status, channels and an instance's grants. Never the token.
	get_instance_release_notes: "read",
	// #1348: the delivery trail is read-only; a retry re-queues a FAILED note once; reconcile settles an uncertain send and may duplicate it.
	list_release_note_deliveries: "read",
	// #1208/#1209: the GitHub Actions runners on an agent's pinned machine.
	actions_runner_status: "read",
	slack_bot_status: "read",
	list_slack_channels: "read",
	list_instance_slack_grants: "read",

	// ── write: adds to or updates PAGS state, and this server grants it on a default
	//    connection. Announced `readOnlyHint: false, destructiveHint: false`. ──
	add_instance_knowledge: "write",
	add_knowledge: "write",
	ask_ticket: "write",
	clear_finished_tasks: "write",
	coding_loop_queue_cancel: "write",
	coding_loop_queue_reorder: "write", // #1097 — changes which queued entry starts first; starts nothing
	coding_loop_stop: "write",
	coding_repo_add: "write",
	coding_repo_mirror: "write", // #1142 — starts background clones on the instance's connected machines; adds checkouts, removes nothing
	retarget_repository_binding: "write",
	coding_engine_set: "write",
	create_agent: "write",
	create_collection: "write",
	create_connection: "write",
	create_instance_ticket: "write",
	create_instance_trigger: "write",
	create_supervision: "write",
	grant_instance_connector_folder: "write",
	hint_instance_task: "write",
	ingest_repo: "write",
	insert_instance_record: "write",
	ingest_instance_knowledge_url: "write",
	insert_record: "write",
	mark_all_notifications_read: "write",
	mark_notification_read: "write",
	record_instance_feedback: "write",
	rename_instance: "write",
	resolve_feedback: "write",
	scaffold_agent: "write",
	secure_input_request: "write",
	set_account_preferences: "write",
	set_account_operator_manual: "write",
	set_agent_settings_schema: "write",
	set_agent_stats_schema: "write",
	set_board_item_status: "write",
	promote_board_item: "write", // #757 — makes a card a first-class ticket; idempotent
	reorder_board_item: "write", // #1097 — places a card in its column; board order is run order
	link_board_item_issue: "write", // #895 — links a card to a GitHub issue; reads GitHub, changes nothing there
	unlink_board_item_issue: "write", // #895 — removes that link; reversible, nothing deleted
	sync_board_issues: "write", // #895 — writes issue cards from GitHub's issues; never starts work
	set_budget_limits: "write",
	set_connection_enabled: "write",
	set_instance_board_config: "write",
	set_instance_instructions: "write",
	set_instance_notification_policy: "write",
	set_instance_connector_account: "write",
	gmail_scout_config_set: "write",
	gmail_scout_scan: "write",
	gmail_scout_reprocess: "write",
	job_lead_intake_url: "write",
	set_coder_brain: "write",
	set_auto_pickup: "write",
	get_auto_pickup: "read",
	import_instance_drive_file: "write",
	import_instance_workdrive_file: "write",
	set_instance_loop_limits: "write",
	set_instance_loop_presets: "write",
	set_instance_model: "write",
	set_instance_operator_manual: "write",
	set_agent_operator_manual: "write",
	set_instance_runner_node: "write",
	set_instance_tags: "write",
	set_instance_terminal_session: "write",
	set_instance_settings: "write",
	set_instance_stats: "write",
	set_instance_connector_consent: "write",
	set_instance_mcp_grant: "write",
	set_instance_mcp_account: "write",
	create_agent_task: "write",
	update_agent_task: "write",
	set_instance_tool: "write",
	// #980: change a trigger that exists — switch a Scout's scan schedule on or off, move its
	// cadence. `write`, not `destructive`: disabling keeps the trigger and its history, and
	// deleting one is `delete_instance_trigger`.
	set_instance_trigger: "write",
	set_supervision_enabled: "write",
	set_translation_config: "write",
	set_instance_voice_settings: "write",
	clear_instance_voice_settings: "write",
	stop_instance_loop: "write",
	pause_instance: "write",
	resume_instance: "write",
	disable_instance: "write",
	enable_instance: "write",
	list_disabled_instances: "read",
	update_board_ticket: "write",
	update_instance_knowledge: "write",
	update_instance_record: "write",
	subscribe_agent: "write",
	update_agent: "write",
	update_agent_board_config: "write",
	update_profile: "write",
	update_record: "write",
	upload_agent_file: "write",
	upload_resume: "write",
	write_instance_memory: "write",
	// #1123: profile metadata, rotation and per-instance bindings — reversible owner state.
	create_http_profile: "write",
	update_http_profile: "write",
	rotate_http_profile_secret: "write",
	bind_http_profile: "write",
	unbind_http_profile: "write",
	// #1132: connecting/rotating the bot (verified with Discord first) and granting one channel — reversible owner state.
	grant_instance_calendar: "write",
	set_instance_auto_resume: "write",
	verify_provider_key: "write", // #1343 — spends one small provider request and a pass lifts an automatic-run pause on that key; changes no stored key, deletes nothing
	connect_discord_bot: "write",
	grant_instance_discord_channel: "write",
	create_discord_channel: "write",
	update_discord_channel: "write",
	sort_discord_category: "write",
	set_discord_channel_member_access: "write",
	// #1217: who receives release notes, a test note to one granted channel, and the Slack bot + its grants — reversible owner state.
	set_instance_release_notes: "write",
	send_test_release_note: "write",
	retry_release_note_delivery: "write",
	reconcile_release_note_delivery: "destructive",
	connect_slack_bot: "write",
	grant_instance_slack_channel: "write",

	// ── runtime: drives something whose effects this server does not model — a machine, a
	//    deploy, an agent turn. Announced `destructiveHint: true`, which reads "MAY perform
	//    destructive updates": we cannot promise these are additive, so the honest value is
	//    the pessimistic one, stated rather than left to the default. It lands on the same
	//    annotation as `destructive` deliberately — the difference between those two is a
	//    difference in the GATE (scope + confirm), not in what a host should ask a user. ──
	answer_instance_mcp_input_request: "runtime",
	apply_account_coding_default: "runtime",
	approve_instance_task: "runtime",
	replay_connection_delivery: "runtime",
	test_instance_mcp_server: "runtime",
	answer_instance_input: "runtime",
	end_instance_takeover: "runtime",
	resume_instance_takeover: "runtime",
	send_instance_takeover_input: "runtime",
	// STRICTER than its gate (it has none): the trial-chat surface is public, so nothing
	// gates it — but a trial chat runs inference and opens a session, and "ungated" is not
	// "read-only". This is the tool a scope-shaped derivation would have got wrong.
	chat_with_agent: "runtime",
	chat_with_instance: "runtime",
	// STRICTER than its gate (`write`): a generic invoker. What it does is decided by the
	// registry entry for the tool it is handed, which this worker deliberately does not
	// model — so it cannot promise the call is additive.
	call_instance_tool: "runtime",
	coding_loop_start: "runtime",
	// It drives a machine: clears a relay socket and makes that machine's runner reconnect (#856).
	force_runner_attach: "runtime",
	// Reads the owner-scoped automatic-update policy and lifecycle on one stable physical machine (#859).
	get_machine_policy: "read",
	native_preflight: "read",
	// Installs software on a machine and restarts its runner (#859).
	runner_update: "runtime",
	// #1209: installs (or removes) the actions/runner service on the owner's machine.
	actions_runner_setup: "runtime",
	actions_runner_recover: "runtime",
	// Restarts a machine's runner on the CLI it has — the recovery for a wedged runtime (#1032).
	runner_restart: "runtime",
	// #1324: act on a checkout's local changes on the machine that holds it. A stash keeps every byte on a ref (`runtime`);
	// a discard throws the work away after backing it up (`destructive`); the auto-stash approval is a reversible platform setting (`write`).
	stash_checkout: "runtime",
	discard_checkout: "destructive",
	coding_branches: "read",
	coding_branch_integrate: "destructive",
	coding_branch_delete: "destructive",
	coding_stashes: "read",
	coding_stash_drop: "destructive",
	coding_run_abandon: "destructive",
	coding_worktree_discard: "destructive",
	coding_worktree_publish: "destructive",
	set_auto_stash: "write",
	// #990: reads one machine's latest update operation. A read, and deliberately so — it answers
	// the question a lost `runner_update` reply leaves open, and must not need the scope that
	// drives a machine to do it.
	runner_update_status: "read",
	// Saves a reversible platform policy; the runner applies it later when it is safe and idle (#859).
	set_machine_policy: "write",
	// #1275: a machine's admission thresholds - reading is a read; changing or resetting them is a reversible platform setting.
	get_machine_thresholds: "read",
	set_machine_thresholds: "write",
	reset_machine_thresholds: "write",
	// #1277: worker-backed mail management. Reading status is a read; enrollment, test, pin and sender approval change reversible owner
	// configuration. None sends or reads mail, and none can change the write consent that gates sends.
	get_instance_email_worker: "read",
	begin_email_worker_enrollment: "write",
	complete_email_worker_enrollment: "write",
	test_email_worker_connection: "write",
	set_instance_email_worker_account: "write",
	set_email_worker_identities: "write",
	// #1279: a Gmail identity is reversible owner configuration (which verified sender, which recipient scope). Reading it is a read; neither tool sends or reads mail, holds a credential, or changes write consent.
	// #1268: the account approval gate. Reading it and where a held change stands are reads; changing the gate is reversible owner
	// configuration, and weakening an enabled gate is itself held for the owner. Nothing here can approve or deny.
	approval_status: "read",
	get_approval_gate: "read",
	set_approval_gate: "write",
	get_instance_gmail_identity: "read",
	set_instance_gmail_identity: "write",
	coding_session_end: "runtime",
	coding_session_fresh: "runtime",
	coding_session_message: "runtime",
	// Opens a repo's conversation, which launches the engine on the user's machine — the same
	// act `coding_session_fresh` performs, so it takes the same class (#696).
	coding_session_open: "runtime",
	coding_session_restart: "runtime",
	// #881: runs the engine's subscription login on the runner and relays it. `runtime` for every
	// action, including `status` — it opens a terminal and drives a CLI on the machine.
	coding_engine_reauth: "runtime",
	// #1156: installs a coding CLI on the runner's machine with the vendor's own installer; `runtime` for every action.
	coding_engine_install: "runtime",
	register_instance_runtime: "runtime",
	run_instance_task: "runtime",
	run_instance_trigger: "runtime",
	secure_input_inject: "runtime",
	// #1131: runs the owner-approved command as root on the owner's machine with the stored password on sudo's stdin; `runtime` like the terminal path it replaces.
	secure_input_sudo: "runtime",
	// STRICTER than its gate (`write`): starting a loop hands the agent an objective and
	// lets it act unattended until it stops.
	start_instance_loop: "runtime",
	// A continue STARTS a run, so it carries the same scope as starting one (#806).
	continue_instance_run: "runtime",
	trigger_agent_deploy: "runtime",

	// ── destructive: deletes, overwrites, or commits an irreversible external action.
//    Announced `destructiveHint: true`. They all demand a connection holding the
//    `destructive` scope; most also demand a confirmation string. ──
	// STRICTER than its gate on one path: `write` for one repo, `destructive` for all
	// (contract.test.ts). An annotation has one value per tool, so it takes the worse one.
	remove_repo: "destructive",
	// Always destructive: it sends an application to a third party and cannot be recalled.
	// The destructive scope is the caller's explicit delegation; the public MCP schema has
	// no fill-only or dry-run alternative and therefore no separate confirmation string.
	apply_to_job: "destructive",
	// Gated `write`, but both overwrite a file in a GitHub repo, which is why they were
	// given confirmation strings. The confirm requirement is the honest discriminator here,
	// not the scope name.
	batch_write_agent_files: "destructive",
	write_agent_file: "destructive",
	cancel_instance: "destructive",
	cancel_instance_task: "destructive",
	delete_instance_task: "destructive",
	start_instance_browser_task: "destructive",
	// #692: detaching a repo from a coding instance. The BINDING is cheap to recreate with
	// `coding_repo_add`, which on its own would argue for `write` — but removing it asks the runner
	// to end any active session on that repo first, so the call reaches out and stops engine
	// processes on the owner's machine. A scope is about what a call can disturb, not about how hard
	// the row is to retype.
	coding_repo_remove: "destructive",
	clear_instance_messages: "destructive",
	delete_instance_message: "destructive",
	delete_instance_connector_grant: "destructive",
	delete_instance_file: "destructive",
	delete_instance_knowledge: "destructive",
	delete_instance_memory: "destructive",
	delete_agent_task: "destructive",
	delete_agent: "destructive",
	delete_agent_knowledge: "destructive",
	set_agent_capabilities: "destructive",
	set_agent_state: "destructive",
	chat_with_my_agent: "destructive",
	create_agent_version: "destructive",
	rollback_agent_version: "destructive",
	resync_instance_personality: "destructive",
	execute_agent_builder_plan: "destructive",
	delete_connection: "destructive",
	delete_feedback: "destructive",
	delete_instance_trigger: "destructive",
	delete_supervision: "destructive",
	forget_runner_node: "destructive",
	unregister_instance_runtime: "destructive",
	// #1123: deleting a profile drops its secret and every binding to it — not recoverable.
	delete_http_profile: "destructive",
	// #1132: disconnecting drops the bot token and every Discord grant; a revoke cuts an agent off a channel.
	revoke_instance_calendar_grant: "destructive",
	disconnect_discord_bot: "destructive",
	revoke_instance_discord_grant: "destructive",
	delete_discord_channel: "destructive",
	// #1217: disconnecting drops the Slack bot token and every Slack grant; a revoke stops an instance's notes reaching a channel.
	disconnect_slack_bot: "destructive",
	revoke_instance_slack_grant: "destructive",
};

export { MCP_RISK_COUNTS } from "./tool-risk-counts.js";

/** The subset of MCP's `ToolAnnotations` this server can state honestly.
 *
 *  `idempotentHint` and `openWorldHint` are deliberately absent, everywhere. PAGS has no
 *  notion of idempotency, and no per-tool record of which tools reach an external system —
 *  `tier` in `lib/builtin-tool-policy.ts` classifies an AGENT's tools, not this server's,
 *  and does not map onto these names. Both spec defaults (idempotent false, open-world
 *  true) err on the cautious side, so omitting them costs a host nothing; guessing them
 *  would cost it exactly what this issue is about. */
export interface ToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
}

/**
 * What `tools/list` publishes for one tool, or `undefined` for a tool with no entry — an
 * unclassified tool falls back to the spec's pessimistic defaults rather than to a guess.
 */
export function annotationsFor(name: string): ToolAnnotations | undefined {
	return annotationsForRisk(TOOL_RISK[name]);
}

/**
 * The same mapping, from a risk CLASS rather than a tool name. `annotationsFor` is the
 * platform-wide surface's lookup through `TOOL_RISK`; a pinned session (#783, `pinned.ts`)
 * registers tools named by an instance's policy rows, which no static table can classify, so
 * it announces each row's own `mutates` through this — one place turns a class into the wire
 * object, whichever surface asked.
 */
export function annotationsForRisk(risk: McpScope | undefined): ToolAnnotations | undefined {
	switch (risk) {
		case "read":
			// destructiveHint is only meaningful when readOnlyHint is false, but it is stated
			// anyway: a host that reads the two independently must not see the default `true`
			// on a tool that cannot write.
			return { readOnlyHint: true, destructiveHint: false };
		case "write":
			return { readOnlyHint: false, destructiveHint: false };
		case "runtime":
			// `destructiveHint` reads "MAY perform destructive updates", and a tool that types
			// into a live CLI or fires a deploy may. Stating the pessimistic value explicitly
			// rather than leaving it to the spec's default is the same claim, and it is the one
			// Anthropic's directory policy §5.E asks to be declared rather than implied.
			return { readOnlyHint: false, destructiveHint: true };
		case "destructive":
			return { readOnlyHint: false, destructiveHint: true };
		default:
			return undefined;
	}
}

// ── Output schemas (#561, part 2) ────────────────────────────────────────────
//
// MCP 2025-06-18 pairs `outputSchema` with `structuredContent`: a caller reads a field out
// of one result and puts it into the next call instead of parsing prose. OpenAI asks for
// one "when the tool returns structured data" and its review scan imports them.
//
// Declared for TWO tools, and the restraint is the design. An output schema is a BINDING
// contract — "Servers MUST provide structured results that conform to this schema", which
// the pinned SDK enforces by rejecting the call (`validateToolOutput`, mcp.js:185-207). So
// a schema that drifts from what the API actually returns does not degrade a result, it
// fails one. And drift is the likely case here: the response shapes belong to
// `workers/api`, a SEPARATE deployable this worker cannot import, so a transcribed schema
// for something like `/v1/usage` — totals, six groupings, payer coverage, unmetered — would
// be a copy with nothing able to hold it to its source. The `columnFor` comment in
// `instance-tools/shared.ts` is what that costs when it goes wrong.
//
// The two below are the ones that pay for themselves anyway: their whole content is the
// IDENTIFIER the next call needs (`agent_info`, `subscribe_agent`, and every instance tool
// in the server). Every field is optional and the objects passthrough, so a field added or
// renamed in `workers/api` cannot fail a call — the schema describes what a caller may rely
// on finding, not everything it will receive.
//
// The rest of the surface deliberately declares none: a tool that returns a one-line
// acknowledgement gains nothing from a schema and takes on the obligation anyway.

/** Zod raw shapes, keyed by tool name. `undefined` for a tool that declares no schema. */
export const TOOL_OUTPUT: Record<string, z.ZodRawShape> = {
	list_agents: {
		agents: z
			.array(
				z
					.object({
						id: z.string().optional(),
						slug: z.string().optional(),
						name: z.string().optional(),
						category: z.string().optional(),
						description: z.string().optional(),
					})
					.passthrough(),
			)
			.optional()
			.describe("Published agents. `id` or `slug` is what agent_info and subscribe_agent take."),
		error: z.string().optional().describe("Set instead of the payload when the call was refused."),
	},
	my_instances: {
		instances: z
			.array(
				z
					.object({
						id: z.string().optional(),
						agent_id: z.string().optional(),
						slug: z.string().optional(),
						name: z.string().optional(),
						status: z.string().optional(),
					})
					.passthrough(),
			)
			.optional()
			.describe("Your subscribed instances. `id` is the instance_id every instance tool takes."),
		error: z.string().optional().describe("Set instead of the payload when the call was refused."),
	},
};

export function outputSchemaFor(name: string): z.ZodRawShape | undefined {
	return TOOL_OUTPUT[name];
}
