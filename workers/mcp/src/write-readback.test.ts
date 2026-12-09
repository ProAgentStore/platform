/**
 * Can a field the MCP WRITER accepts be read back by some MCP READER? (#574)
 *
 * ── The bug this generalises ────────────────────────────────────────────────────────────
 *
 * `create_instance_ticket` has always taken a `reasoning` argument, described as the
 * decision/audit. `instance_board` built each card from a fixed field list that mapped
 * `detail: it.description` and never carried `reasoning`. So MCP could WRITE the field and no
 * MCP reader could FETCH it — `ask_ticket` reaches it, but that is a model call over one
 * ticket, not a read. Measured on one real card: `description` 375 chars, `reasoning` 691.
 *
 * `reasoning` is one instance. The general defect is a write surface and a read surface that
 * are specified separately and never checked against each other, and nothing in this repo
 * looked at the pair. This file looks — over the WHOLE write-tool argument set, not a
 * hand-picked list, because a guard that examines a subset certifies ground it never walked
 * (ADR 0002).
 *
 * ── How it gets its input ───────────────────────────────────────────────────────────────
 *
 * From the WIRE: the real `PagsMcp.init()`, a real `Client` over `InMemoryTransport`, and
 * `listTools()` — the same harness `conformance.test.ts` uses, and for the same reason. Every
 * surface is gated on so the denominator is the whole registrable surface
 * (`MCP_TOOL_COUNT`), not the always-on subset. A tool is a WRITER when the annotations it
 * publishes say `readOnlyHint !== true`, so the classification is the one a host actually
 * receives rather than a second opinion held here.
 *
 * ── What is DECLARED, and why it cannot be derived ──────────────────────────────────────
 *
 * "Does reader R return field F" is not statically decidable: a reader returns whatever
 * `workers/api` sends, and this worker cannot import that. So the readback is DECLARED, once,
 * in {@link READBACK} — and every write argument must appear either there or in
 * {@link CONTROL_ARGS}. An argument in neither FAILS this test rather than being skipped,
 * which is the property that makes the denominator real: a new write argument cannot join the
 * surface without someone writing down where it can be read back, exactly as
 * `BUILTIN_TOOL_SCOPES` forces the read/write decision in the API worker.
 *
 * The honest limit, stated: this file proves the QUESTION was asked of every argument. It
 * cannot prove a declared answer is true. `reasoning` gets that second proof separately, in
 * `board-reasoning.test.ts`, by driving the tool.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/workers-oauth-provider", () => ({ OAuthProvider: class {} }));
vi.mock("agents/mcp", () => ({
	McpAgent: class {
		env: unknown;
		props: unknown;
		static serve() {
			return { fetch: () => new Response("mock") };
		}
	},
}));

const { PagsMcp } = await import("./index.js");
const { MCP_TOOL_COUNT } = await import("./tool-count.js");

type WireTool = {
	name: string;
	annotations?: { readOnlyHint?: boolean };
	inputSchema?: { properties?: Record<string, unknown> };
};

/**
 * Arguments that are not persisted content, so "can it be read back" does not apply:
 * authentication, addressing (which record), preview/confirmation, and read-shaping
 * (paging, filtering, projection).
 *
 * A NAME-level list, because these mean the same thing on every tool that takes them. It is
 * deliberately short and closed — anything not here has to be decided per tool.
 */
const CONTROL_ARGS: ReadonlySet<string> = new Set([
	// auth + preview + confirmation
	"token",
	"dry_run",
	"confirm",
	"pause", // Instruction to pause AI before owner handoff, not stored content; resulting lifecycle reads via application_handoff/application_run.
	"confirm_full_browser_tools", // #1532: acknowledgement control; the server-owned receipt is read via settings.
	// compare-and-set (#955): the state the caller READ, checked and never stored
	"expected_status",
	"expected_version",
	// #1052: which historical mail `gmail_scout_reprocess` reads — the owner's selected message ids or
	// an after/before window. Addressing, never stored as given: what it creates is leads, whose Gmail
	// provenance reads back through the Scout's job_leads, and the run reads back as a receipt.
	"message_ids",
	"after",
	"before",
	// addressing: which record this call is about
	"instance_id",
	"agent_id",
	"task_id",
	"trigger_id",
	"feedback_id",
	"supervision_id",
	"supervisor_instance_id",
	"document_id",
	"file_id",
	"record_id",
	// #958: which application / which Scout's lead / which Runner an application action addresses.
	"application_id",
	"scout_instance_id",
	"runner_instance_id",
	"destination_runner_instance_id",
	"session_id",
	"connection_id",
	"grant_id",
	"run_id",
	"handoff_id", // Exact existing browser-control lease; lifecycle is read through application_handoff.
	"job_key",
	"repo_id",
	"node_id",
	// Stable physical-machine address for get/set_machine_policy. It selects the record and is
	// obtained from list_runner_nodes/get_machine_policy; the policy fields themselves read back
	// through get_machine_policy.
	"machine_id",
	// #857: `coding_repo_add.clone` is an instruction — clone before binding — not a stored field.
	"clone",
	// #1150: `runner_update.retry_rolled_back` is an instruction — clear the rolled-back mark, install again — not a stored
	// field; the rollbacks it clears read back through get_machine_policy's `rollbacks`.
	"retry_rolled_back",
	// #858: `coding_repo_add.clone_protocol` picks the transport for that clone — also not stored.
	"clone_protocol",
	// #613: `forget_runner_node.node` identifies the registration to remove. The preflight/list
	// reads it before the destructive action; deletion deliberately leaves no stored field to echo.
	"node",
	// #613: which conversation turn `delete_instance_message` removes. Taken from
	// `instance_messages`; it addresses the deletion and is never written as content.
	"message_id",
	// read-shaping on a tool that also writes
	"limit",
	// #898: which page of an oversized `call_instance_tool` result to return — never stored.
	"offset",
	"before",
	"trace_id",
	"source",
	"scope",
	"status",
	"query",
	"top_k",
	"pipeline",
	"allowed_only",
	"schemas",
	"probe",
	"reset",
	"enabled",
	// #788: whether a busy repo should QUEUE this objective rather than refuse it. A routing
	// decision, not content — nothing stores the boolean. What it can cause to exist (the queue
	// entry) is content, and reads back through `coding_loop_queue`; see the objective below.
	"queue_if_busy",
	// #788: addressing, like every id above it — which queue entry `coding_loop_queue_cancel`
	// is about. Obtained from `coding_loop_queue`, never composed by the caller.
	"entry_id",
	// #692: addressing, the same job as `repo_id` above — WHICH repo `coding_repo_remove` is
	// about, for a caller holding the owner's words rather than an id. Nothing stores it: the
	// tool resolves it to an id and the id is what goes on the wire.
	"repo_name",
	// #613: addressing — WHICH notification `mark_notification_read` flips. Taken from
	// `list_notifications`, never composed; the read-state it changes reads back there too.
	"notification_id",
	// #613: addressing — WHICH connector `set_instance_connector_consent` grants or revokes on.
	// A registry id taken from `list_connectors` / `list_instance_connectors`, never composed;
	// the route validates it and 404s an unknown one rather than storing it.
	"connector",
	// #613: addressing — WHICH paused outbound-MCP ask `answer_instance_mcp_input_request`
	// resolves. Taken from `list_instance_mcp_input_requests`, never composed.
	"request_id",
	// #613: addressing — WHICH dead delivery `replay_connection_delivery` re-arms. Taken from
	// `list_connection_deliveries`, never composed; the row's status reads back there too.
	"delivery_id",
	// #613 agent-template authoring: WHICH saved snapshot to replace the live template
	// with. This is addressing, not content; it comes from the template's version list
	// outside the MCP write and is never itself stored by the rollback route.
	"version_id",
	// The Tailor uploaded-source role (resume or profile) selects the independent
	// source slot to write or clear. It is addressing, not separately persisted
	// content; the resulting selection is visible through the uploaded-sources reader.
	"role",
]);

/**
 * Every CONTENT argument of every write tool → the MCP reader that can fetch it back.
 *
 * `null` means "written and NOT readable over MCP" — the `reasoning` shape. Those are counted
 * and printed, because the number is the finding: the issue deliberately declined to claim
 * whether others existed, and this is what measures it.
 */
const READBACK: Record<string, string | null> = {
 "set_web_extract_capture.accept":"get_web_extract_capture", // The accepted disclosure revision is exposed by the owner configuration read.

	// ── the ticket the issue is about ──
	"create_instance_ticket.title": "instance_board",
	"create_instance_ticket.description": "instance_board",
	"create_instance_ticket.type": "instance_board",
	// #574: the fix. `instance_board(reasoning:true)` returns it; `board-reasoning.test.ts`
	// proves that by driving the tool, not by trusting this line.
	"create_instance_ticket.reasoning": "instance_board",
	// PAS #137 — the same three fields, amended rather than filed. They read back through the
	// same card, so if `instance_board` ever stops returning one of them BOTH the create and
	// the edit path go unreadable together, which is the honest coupling.
	"update_board_ticket.title": "instance_board",
	"update_board_ticket.description": "instance_board",
	"update_board_ticket.reasoning": "instance_board",

	// ── conversation ──
	"chat_with_agent.message": "instance_messages",
	"chat_with_instance.message": "instance_messages",
	"coding_session_message.message": "coding_session_capture",

	// ── memory / knowledge / files / collections ──
	"write_instance_memory.key": "get_instance_memory",
	"write_instance_memory.type": "get_instance_memory",
	"write_instance_memory.content": "get_instance_memory",
	"delete_instance_memory.key": "get_instance_memory",
	"add_instance_knowledge.title": "list_instance_knowledge",
	"add_instance_knowledge.content": "search_instance_knowledge",
	"add_instance_knowledge.source_url": "list_instance_knowledge",
	// #613 knowledge writes: the same readers as the add path — an edit lands in the same document,
	// and an ingested page is a document whose `sourceUrl` is the URL.
	"update_instance_knowledge.title": "list_instance_knowledge",
	"update_instance_knowledge.content": "search_instance_knowledge",
	"ingest_instance_knowledge_url.url": "list_instance_knowledge",
	"ingest_instance_knowledge_url.title": "list_instance_knowledge",
	"add_knowledge.title": "list_knowledge",
	"add_knowledge.content": "search_agent_knowledge",
	"upload_agent_file.name": "list_agent_files",
	"upload_agent_file.content": "read_agent_file",
	"upload_agent_file.content_base64": null, // raw bytes — no MCP reader returns them; extracted text is readable via read_agent_file
	"upload_agent_file.mime_type": "list_agent_files",
	"upload_agent_file.tags": "list_agent_files",
	"create_collection.name": "list_collections",
	"create_collection.fields": "list_collections",
	"insert_record.collection": "query_records",
	"insert_record.data": "query_records",
	"update_record.collection": "query_records",
	"update_record.data": "query_records",
	"insert_instance_record.collection": "query_instance_records",
	"insert_instance_record.data": "query_instance_records",
	"update_instance_record.collection": "query_instance_records",
	"update_instance_record.data": "query_instance_records",
	// #955: triage fields are stored on the Job Search Scout record. The action is
	// represented as `triage_action` in the record, while defer/note retain their names.
	// #958: the decision is read back as the item's status and the lifecycle audit; the note is the
	// audit row's reason (application) or the lead's triage_note; defer_until is stored on the lead.
	"assert_application_not_submitted.statement": "application_trace",
	"assert_application_not_submitted.fill_run_id": "application_trace",
	"triage_application.action": "application_trace",
	"triage_application.note": "application_trace",
	// #973: the authorization carries the key it was granted under; the card returns it.
	"approve_application.idempotency_key": "get_application",
	// #1010: the exact material handles/hashes remain on the source application; the stable
	// caller receipt key is intentionally not a general query key.
	"transfer_prepared_application.resume_sha256": "get_application",
	"transfer_prepared_application.cover_letter_sha256": "get_application",
	// #1081: which account to check, and "check without binding" — addressing and a switch. What the call
	// creates is a GitHub binding, which no MCP tool reads back yet (the connector account listing is #1080).
	"sync_github_installations.owner": null,
	"sync_github_installations.check_only": null,
	"transfer_prepared_application.idempotency_key": null,
	"triage_application.defer_until": "query_instance_records",
	"generate_application_materials.action": "application_trace",
	"retry_application.action": "application_trace",
	// #1079: the owner's answers are stored on the application's `owner_decisions` (and given to the next fill) —
	// no MCP tool reads that table yet, so there is no readback to declare.
	"resume_application.answers": null,
	// Per-run browser permission is transient, not a stored instance setting.
	"resume_application.allow_domains": null,
	// #1066: retry_tailoring answers are saved to the owner's Profile as custom answers — get_profile returns them.
	"retry_application.answers": "get_profile",
	// #953: the policy written is the policy read.
	"set_application_runner_settings.settings": "get_application_runner_settings",
	"set_application_tailor_settings.settings": "get_application_tailor_settings",
	"triage_job_lead.action": "query_instance_records",
	"triage_job_lead.defer_until": "query_instance_records",
	"triage_job_lead.note": "query_instance_records",

	// ── settings / identity / behaviour ──
	"rename_instance.name": "my_instances",
	"set_instance_settings.settings": "get_instance_settings",
	"start_local_browser_run.objective": "list_local_browser_runs",
	"set_local_browser_consent.scope": "get_local_browser_consent",
	"set_local_browser_consent.domain": "get_local_browser_consent",
	"set_local_browser_consent.decision": "get_local_browser_consent",
	"set_local_browser_consent.ttl_days": "get_local_browser_consent",
	"review_local_browser_finding.decision": "list_local_browser_runs",
	"review_local_browser_finding.index": "list_local_browser_runs",
	// An instruction for this one call (save past a duplicate), not state anything keeps.
	"review_local_browser_finding.force": null,
	"set_instance_local_browser_settings.engine": "get_instance_local_browser_settings",
	"set_instance_browser_verification.enabled": "get_instance_browser_verification",
	"set_instance_browser_verification.runtime": "get_instance_browser_verification",
	"set_instance_browser_verification.fallback": "get_instance_browser_verification",
	"set_instance_browser_verification.wait_limit_minutes": "get_instance_browser_verification",
	"set_instance_browser_verification.takeover": "get_instance_browser_verification",
	"set_instance_browser_verification.allow_mobile": "get_instance_browser_verification",
	"set_instance_browser_settings.mode": "get_instance_browser_settings",
	"answer_instance_website_request.decision": "get_instance_website_request",
	"revoke_instance_website_decision.hostname": "list_instance_website_decisions",
	"set_instance_browser_settings.engine": "get_instance_browser_settings",
	"set_instance_browser_settings.profile_policy": "get_instance_browser_settings",
	"set_instance_browser_settings.website_access": "get_instance_browser_settings",
	"set_agent_capabilities.browser_engine": "get_agent_capabilities",
	"set_agent_capabilities.browser_profile_policy": "get_agent_capabilities",
	"set_agent_capabilities.browser_website_access": "get_agent_capabilities",
	"set_instance_browser_mode.mode": "get_instance_browser_mode",
	"set_agent_capabilities.browser_mode": "get_agent_capabilities",
	"set_browser_screenshots.blur_form_fields": "get_browser_screenshots",
	"set_browser_screenshots.enabled": "get_browser_screenshots",
	"browser_takeover_request.subject_kind": "browser_takeover_list",
	"browser_takeover_request.subject_id": "browser_takeover_list",
	"browser_takeover_request.reason": "browser_takeover_list",
	"disable_instance.reason": "list_disabled_instances", // #1383: the Disabled list returns each instance's recorded reason
	"browser_takeover_transition.state": "browser_takeover_get",
	"browser_takeover_transition.takeover_id": "browser_takeover_get",
	// The caller's own statement of where it is, checked against the preference and not kept.
	"browser_takeover_transition.device": null,
	"verify_job_lead_now.record_id": "job_lead_browser_verifications",
	// #1056: stored only in its canonical form, which reads back as the lead's `canonicalUrl` there.
	"job_lead_intake_url.url": "job_lead_browser_verifications",
	"set_instance_local_browser_settings.auth_mode": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.workspace_path": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.browser_profile": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.allow_domains": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.brief": "get_instance_local_browser_settings",
	// Persisted AS `brief`: the copied text is what the reader returns (#1065).
	"set_instance_local_browser_settings.brief_from_memory": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.deny_domains": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.limits": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.trace_retention_days": "get_instance_local_browser_settings",
	"set_instance_local_browser_settings.collection": "get_instance_local_browser_settings",
	// #995: the source configuration (including its mailbox pin) reads back through its own
	// read-only MCP tool; scan itself has no caller-provided content to classify.
	"gmail_scout_config_set.pinned_email": "gmail_scout_config_get",
	"gmail_scout_config_set.enabled": "gmail_scout_config_get",
	"set_coder_brain.enabled": "po_triage_reports",
	"set_coder_brain.po_enabled": "po_triage_reports",
	// #1061: stored as the created trigger's `config.dryRun`, which po_triage_reports returns per trigger.
	"set_coder_brain.po_dry_run": "po_triage_reports",
	"set_coder_brain.model": "coder_questions",
	"set_coder_brain.pilot_model": "po_triage_reports",
	"set_coder_brain.human_timeout_minutes": "coder_questions",
	"set_coder_brain.escalation_timeout_minutes": "coder_questions",
	"set_coder_brain.max_decisions_per_run": "coder_questions",
	"set_coder_brain.confidence_threshold": "coder_questions",
	// #1233: get_auto_pickup returns every auto-pickup setting (coding_loop_status's `autoPickup` carries them too).
	"set_auto_pickup.enabled": "get_auto_pickup",
	"set_auto_pickup.priority_labels": "get_auto_pickup",
	"set_auto_pickup.exclude_labels": "get_auto_pickup",
	"set_auto_pickup.max_per_day": "get_auto_pickup",
	"set_auto_pickup.max_iterations": "get_auto_pickup",
	"set_instance_instructions.instructions": "get_instance_instructions",
	// #992: the policy is read back WITH its resolution — `get_instance_notification_policy`
	// returns the stored rules and the effective state per channel, which is the half a writer
	// cannot infer. `allOff` is stored as the rule it means, so it reads back through the same
	// tool rather than as a flag nothing reflects.
	"set_instance_notification_policy.rules": "get_instance_notification_policy",
	"set_instance_notification_policy.allOff": "get_instance_notification_policy",
	"set_instance_operator_manual.manual": "get_instance_operator_manual",
	"set_instance_model.model": "get_instance_state",
	// #613/#722: consent is a MODE, not a boolean. The reader landed with the explicit setter so
	// `ask` cannot be written into an MCP-only blind spot while list_instance_connectors merely
	// reports availability.
	"set_instance_connector_consent.mode": "list_instance_connector_consents",
	// #671. Readable by the tool added alongside it — the gap this closed was precisely that the
	// pin could be neither read nor written here, so a reader had to exist for the writer to land.
	"set_instance_runner_node.runner_node": "instance_runner_node",
	// #961: the tags are read back on every my_instances entry, and by fleet_snapshot.
	"set_instance_tags.tags": "my_instances",
	"force_runner_attach.runner_node": "instance_runner_node",
	"set_machine_policy.auto_update": "get_machine_policy",
	"set_machine_policy.display_name": "get_machine_policy", // #1250: returned as `displayName` (also on list_runner_nodes)
	"set_machine_policy.cleanup_mode": "get_machine_policy", // #1265: returned as `cleanup.mode` (also `cleanup_mode` on list_runner_nodes)
	"set_machine_policy.cleanup_overrides": "get_machine_policy", // #1265: returned as `cleanup.overrides`, with the resolved `cleanup.behaviours`
	"set_machine_thresholds.maxSessions": "get_machine_thresholds", // #1275: returned as `thresholds.maxSessions` (effective) and `overrides.maxSessions` (what the machine sets)
	"set_machine_thresholds.cpuLoad1PerCpu": "get_machine_thresholds", // #1275: returned as `thresholds.cpuLoad1PerCpu` (effective) and `overrides.cpuLoad1PerCpu` (what the machine sets)
	"set_machine_thresholds.cpuLoad5PerCpu": "get_machine_thresholds", // #1275: returned as `thresholds.cpuLoad5PerCpu` (effective) and `overrides.cpuLoad5PerCpu` (what the machine sets)
	"set_machine_thresholds.memUsedPctMax": "get_machine_thresholds", // #1275: returned as `thresholds.memUsedPctMax` (effective) and `overrides.memUsedPctMax` (what the machine sets)
	"set_machine_thresholds.memAvailableMinBytes": "get_machine_thresholds", // #1275: returned as `thresholds.memAvailableMinBytes` (effective) and `overrides.memAvailableMinBytes` (what the machine sets)
	"set_machine_thresholds.diskUsedPctMax": "get_machine_thresholds", // #1275: returned as `thresholds.diskUsedPctMax` (effective) and `overrides.diskUsedPctMax` (what the machine sets)
	"set_machine_thresholds.diskFreeMinBytes": "get_machine_thresholds", // #1275: returned as `thresholds.diskFreeMinBytes` (effective) and `overrides.diskFreeMinBytes` (what the machine sets)
	"set_machine_thresholds.recoveryBand": "get_machine_thresholds", // #1275: returned as `thresholds.recoveryBand` (effective) and `overrides.recoveryBand` (what the machine sets)
	"set_machine_thresholds.recoveryStreak": "get_machine_thresholds", // #1275: returned as `thresholds.recoveryStreak` (effective) and `overrides.recoveryStreak` (what the machine sets)
	"set_machine_policy.cleanup_now": "get_machine_policy", // #1265: a request, read back as `cleanup.now_requested_at` / `now_done_at`
	"runner_update.runner_node": "list_runner_nodes",
	// #1209: what is installed is read back by actions_runner_status; the scope and group are on each runner GitHub reports.
	"actions_runner_setup.action": "actions_runner_status",
	"actions_runner_setup.scope": "actions_runner_status",
	"actions_runner_setup.runner_group": "actions_runner_status",
	"actions_runner_recover.scope": "actions_runner_status",
	"actions_runner_setup.service_mode": "actions_runner_status",
	"runner_restart.runner_node": "list_runner_nodes",
	// A per-call choice for that one restart, not state anything keeps.
	"runner_restart.force": null,
	// #1324: the checkout actions name a repo from coding_repos_list; their label/pull/node are per-call choices, and the result is read back from the call itself.
	"stash_checkout.repo_id": "coding_repos_list",
	"stash_checkout.label": null,
	"stash_checkout.pull": null,
	"stash_checkout.runner_node": "list_runner_nodes",
	"discard_checkout.repo_id": "coding_repos_list",
	"discard_checkout.label": null,
	"discard_checkout.pull": null,
	"discard_checkout.runner_node": "list_runner_nodes",
	// #1700: the branch tools act on a ref that coding_branches reads back; the tip is the guard, not stored content, and the receipt reads the remote itself.
	"coding_branch_integrate.runner_node": "list_runner_nodes",
	"coding_branch_integrate.branch": "coding_branches",
	"coding_branch_integrate.expected_tip": "coding_branches",
	"coding_branch_delete.runner_node": "list_runner_nodes",
	"coding_branch_delete.branch": "coding_branches",
	"coding_branch_delete.expected_tip": "coding_branches",
	"coding_stash_drop.runner_node": "list_runner_nodes",
	"coding_stash_drop.sha": "coding_stashes",
	// #1709: abandon acts on a run coding_loop_status reads back; the discard acts on a session whose preview names the head.
	"coding_run_abandon.run_id": "coding_loop_status",
	"coding_worktree_discard.runner_node": "list_runner_nodes",
	"coding_worktree_discard.session_id": "coding_branches",
	"coding_worktree_discard.expected_head": "coding_branches",
	// #1717: the publish names the machine and session the same way, and the head its preview returned.
	"coding_worktree_publish.runner_node": "list_runner_nodes",
	"coding_worktree_publish.session_id": "coding_branches",
	"coding_worktree_publish.expected_head": "coding_branches",
	// The approval is read back with GET /coding/auto-stash and on the run timeline; the MCP surface returns it from the write itself.
	"set_auto_stash.enabled": null,
	// #613: terminal-tab selection is durable instance state, not ephemeral client state. The
	// matching reader must land with its writer so an MCP-only caller can verify a clear/save.
	"set_instance_terminal_session.active_terminal_target": "get_instance_terminal_session",
	"set_agent_settings_schema.settings_schema": "get_agent_settings_schema",
	// #1237: the template manual reads back through its own tool (and every instance's get_instance_operator_manual).
	"set_agent_operator_manual.manual": "get_agent_operator_manual",
	// #1238: the account manual reads back through its own tool (and every instance's get_instance_operator_manual).
	"set_account_operator_manual.manual": "get_account_operator_manual",
	"set_translation_config.enabled": "get_translation_config",
	"set_translation_config.target": "get_translation_config",
	"set_translation_config.transliterate": "get_translation_config",
	"set_translation_config.word_tap": "get_translation_config",
	"set_translation_config.font_size": "get_translation_config",
	// #613, the voice-settings group. Every field is readable through the one reader added
	// beside the writer — the group had no tool at all, so the reader had to land with it.
	"set_instance_voice_settings.provider": "get_instance_voice_settings",
	"set_instance_voice_settings.speed": "get_instance_voice_settings",
	"set_instance_voice_settings.stt_mode": "get_instance_voice_settings",
	"set_instance_voice_settings.stt_model": "get_instance_voice_settings",
	"set_instance_voice_settings.language": "get_instance_voice_settings",
	"set_instance_voice_settings.commands_enabled": "get_instance_voice_settings",
	"set_instance_voice_settings.disabled_commands": "get_instance_voice_settings",
	"set_instance_voice_settings.sensitivity": "get_instance_voice_settings",
	"set_instance_voice_settings.silence_ms": "get_instance_voice_settings",
	"set_instance_voice_settings.max_dictation_ms": "get_instance_voice_settings",
	"set_instance_voice_settings.tts_max_chars": "get_instance_voice_settings",
	"set_instance_voice_settings.keep_awake": "get_instance_voice_settings",
	"set_instance_voice_settings.vocabulary": "get_instance_voice_settings",
	"update_profile.fields": "get_profile",

	// ── #613: the agent's OWN standing tasks (not the runtime board) ──
	// All three fields are stored on the task and come back from the reader added beside them.
	// Title and description are TRUNCATED at ingest (200 / 2000 chars), so what reads back may
	// be shorter than what was sent — the readback is of the stored task, which is the thing
	// the prompt renders.
	"create_agent_task.title": "list_agent_tasks",
	"create_agent_task.description": "list_agent_tasks",
	"update_agent_task.title": "list_agent_tasks",
	"update_agent_task.description": "list_agent_tasks",

	// ── #613: outbound MCP connections (PAGS as an MCP client) ──
	// A grant is stored as an (endpoint, tool) pair and both come back from the reader beside it.
	// The url is NORMALIZED before storage, so what reads back is the canonical form, not the
	// string sent — which is the point of normalizing: consent, credentials and the trace all key
	// on one spelling.
	"set_instance_mcp_grant.url": "list_instance_mcp_grants",
	"set_instance_mcp_grant.tool": "list_instance_mcp_grants",
	// Which way the ask was resolved shows up as the request's status.
	"answer_instance_mcp_input_request.action": "list_instance_mcp_input_requests",
	// NOT readable, and deliberately so rather than by omission:
	// · the probe target is config for ONE call. It does refresh a per-endpoint tool catalog
	//   server-side, but no MCP reader returns that catalog — the endpoint comes back in the
	//   tool's own response, which is an answer, not a reader.
	"test_instance_mcp_server.url": null,
	// · whether to use the stored credential is a per-call choice; nothing stores it.
	"test_instance_mcp_server.auth": null,
	// · the elicited values are sent to the REMOTE server and are never written down here. The
	//   route logs field names and a byte count precisely so the values are not persisted —
	//   an elicited value is likelier than an ordinary argument to be a secret. A reader that
	//   returned them would undo that decision, so this null is the correct answer rather than
	//   a gap to close.
	"answer_instance_mcp_input_request.values": null,

	// ── #613: a run's detail view and its human handoffs ──
	// The value the owner supplies to a paused run is saved to their Profile, which is where
	// the apply agent reads it from next time — so it reads back through `get_profile`.
	"answer_instance_input.value": "get_profile",
	// A browser task's url and objective are written onto the ticket it creates
	// (`createBrowserRuntimeTask(… input: {url, objective})`, `routes/instances-browse.ts`),
	// so `get_instance_task` returns them; the objective is truncated to 500 chars there.
	"start_instance_browser_task.url": "get_instance_task",
	"start_instance_browser_task.objective": "get_instance_task",
	// NOT readable, and worth stating rather than hiding: `commit` becomes the job's `dryRun`,
	// which goes to the workflow and is never written to the ticket. So nothing over MCP can
	// answer "was this run allowed to commit?" after the fact — only whether it did something.
	"start_instance_browser_task.commit": null,
	// A takeover event is a CDP mouse/key dispatch against a live page. Nothing stores it — the
	// readback is the page itself, via the takeover frame, which is not an MCP reader.
	"send_instance_takeover_input.type": null,

	// ── #906: secure input / one-time secret handoff ──
	// The four fields written by `secure_input_request` are stored and come back from `secure_input_status`.
	"secure_input_request.label": "secure_input_status",
	"secure_input_request.purpose": "secure_input_status",
	"secure_input_request.destination_scope": "secure_input_status",
	"secure_input_request.one_shot": "secure_input_status",
	"secure_input_request.target": "secure_input_status", // #966: the session a tmux request is for
	"secure_input_request.command": "secure_input_status", // #1131: the argv a sudo request will run, shown back with `commandApproved`
	// #966: inject's `target` and `submit` steer ONE delivery and are not stored; the verdict echoes the target.
	"secure_input_inject.target": null,
	"secure_input_inject.submit": null,
	// #1140: `hidden_prompt` chooses how that one delivery is verified; the verdict reports it as `verifiedBy`.
	"secure_input_inject.hidden_prompt": null,
	"send_instance_takeover_input.x": null,
	"send_instance_takeover_input.y": null,
	"send_instance_takeover_input.delta_x": null,
	"send_instance_takeover_input.delta_y": null,
	"send_instance_takeover_input.text": null,
	"send_instance_takeover_input.key": null,

	// ── board ──
	"set_board_item_status.status": "instance_board",
	"promote_board_item.job_key": "instance_board", // read back as the card's `ticketId` (#757)
	// #1097: a card's place reads back as its `position`, and the queue's order with `next` marked.
	"reorder_board_item.job_key": "instance_board",
	"reorder_board_item.to": "instance_board",
	"reorder_board_item.before": "instance_board",
	"reorder_board_item.after": "instance_board",
	"coding_loop_queue_reorder.entry_id": "coding_loop_queue",
	"coding_loop_queue_reorder.to": "coding_loop_queue",
	"coding_loop_queue_reorder.before": "coding_loop_queue",
	"coding_loop_queue_reorder.after": "coding_loop_queue",
	// #895: the link reads back as the card's `issue`; sync's effect is the cards themselves.
	"link_board_item_issue.job_key": "instance_board",
	"link_board_item_issue.repo": "instance_board",
	"link_board_item_issue.issue_number": "instance_board",
	"unlink_board_item_issue.job_key": "instance_board",
	"set_instance_board_config.columns": "get_instance_board_config",
	"set_instance_board_config.view": "get_instance_board_config",
	"update_agent_board_config.config": "get_agent_board_config",
	"hint_instance_task.hint": "ticket_thread",
	"ask_ticket.question": "ticket_thread",

	// ── tasks / runtime ──
	"run_instance_task.type": "instance_task_events",
	"run_instance_task.input": "instance_task_events",
	"run_instance_task.requires_approval": "instance_task_events",
	"run_instance_task.approval_prompt": "instance_task_events",
	"register_instance_runtime.endpoint_url": "instance_runtime_status",
	"register_instance_runtime.placement": "instance_runtime_status",
	"register_instance_runtime.capabilities": "instance_runtime_status",
	"register_instance_runtime.runner_version": "instance_runtime_status",
	// A shared secret. Never returned by any reader, and that is the correct design, not a
	// gap — the same rule keeps the credentials vault and the Gmail refresh token off MCP.
	"register_instance_runtime.runner_token": null,

	// ── tools / invocation ──
	"set_instance_tool.tool": "list_instance_tools",
	"call_instance_tool.tool": "mcp_audit_log",
	"call_instance_tool.input": "mcp_audit_log",

	// ── triggers / connections / supervision ──
	"create_instance_trigger.name": "list_instance_triggers",
	"create_instance_trigger.type": "list_instance_triggers",
	"create_instance_trigger.action": "list_instance_triggers",
	"create_instance_trigger.schedule": "list_instance_triggers",
	"create_instance_trigger.config": "list_instance_triggers",
	// #980: the same three fields, written in place by the schedule controls. `enabled` is a
	// CONTROL arg by the table's own rule (a switch, not stored content) — and it is read back the
	// same way, plus as `schedule.enabled` on get_instance_local_browser_settings for a Scout.
	"set_instance_trigger.name": "list_instance_triggers",
	"set_instance_trigger.schedule": "list_instance_triggers",
	"set_instance_trigger.config": "list_instance_triggers",
	"run_instance_trigger.payload": "list_instance_trigger_events",
	"create_supervision.subordinate_instance_id": "list_supervision",
	"create_connection.event_type": "list_connections",
	"create_connection.target_instance_id": "list_connections",
	"create_connection.action": "list_connections",
	"create_connection.config": "list_connections",

	// ── loops ──
	// `start_instance_loop` is a deprecated alias of coding_loop_start (#1243): its arguments, its readers.
	"start_instance_loop.objective": "coding_loop_status",
	"start_instance_loop.queue_position": "coding_loop_queue",
	"start_instance_loop.request_id": "coding_loop_status",
	"start_instance_loop.max_iterations": "coding_loop_status",
	"start_instance_loop.repair_checkout": "coding_loop_status",
	"start_instance_loop.requires": "check_capability_requirements",
	"start_instance_loop.force": "coding_loop_status",
	"start_instance_loop.force_reason": "coding_loop_status",
	"start_instance_loop.issue": "instance_board",
	// The NEW run's cap, read back on the run the call returns — not on the stopped one it
	// continues, whose own row is unchanged by a continue (#806).
	"continue_instance_run.max_iterations": "coding_loop_status",
	// Appended to the new run's OBJECTIVE, which is what `coding_loop_status` returns for it.
	"continue_instance_run.note": "coding_loop_status",
	"set_instance_auto_resume.mode": "get_instance_auto_resume",
	// #1343: names which stored key to probe; the verdict is read back from the call itself, and keys_status lists only provider names.
	"verify_provider_key.provider": null,
	"set_instance_loop_limits.min_iterations": "get_instance_loop_limits",
	"set_instance_loop_limits.max_iterations": "get_instance_loop_limits",
	"set_instance_loop_limits.max_objective_chars": "get_instance_loop_limits",
	"set_instance_loop_limits.questions": "get_instance_loop_limits", // #1385: limits.questions / effectiveQuestions
	"set_instance_loop_limits.provider_retry": "get_instance_loop_limits", // #1391: limits.providerRetry / effectiveProviderRetry
	"set_instance_loop_presets.presets": "get_instance_loop_presets",
	// When `queue_if_busy` parks it instead of starting it, the SAME objective reads back through
	// `coding_loop_queue` until it becomes a run — at which point this reader is the right one
	// again. One entry per argument, so the reader named is the one for the started case (#788).
	"coding_loop_start.objective": "coding_loop_status",
	"coding_loop_start.queue_position": "coding_loop_queue", // #1097: the queued entry's place and `next`
	"coding_loop_start.request_id": "coding_loop_status",
	"coding_loop_start.max_iterations": "coding_loop_status",
	"coding_loop_start.questions": "coding_loop_status", // #1385: the run view carries `questions` and its `decisions`
	"start_instance_loop.questions": "coding_loop_status", // the deprecated alias of coding_loop_start
	// A repair run's record carries the platform's fixed objective label, which is what the status
	// tool reads back (#804).
	"coding_loop_start.repair_checkout": "coding_loop_status",
	// #1312: a start-time requirement, checked against the machine's record and never stored on the run; the same strings are verified by this reader.
	"coding_loop_start.requires": "check_capability_requirements",
	"coding_loop_start.force": "coding_loop_status",
	"coding_loop_start.force_reason": "coding_loop_status",
	"coding_loop_start.issue": "instance_board", // #895: the run on its issue card (`issue`, `run`)

	// ── feedback ──
	"resolve_feedback.issue_url": "list_feedback",
	// #613: every field record_instance_feedback files is a column list_feedback returns.
	"record_instance_feedback.body": "list_feedback",
	"record_instance_feedback.sentiment": "list_feedback",
	"record_instance_feedback.surface": "list_feedback",
	"record_instance_feedback.trace_id": "list_feedback",
	"record_instance_feedback.message_id": "list_feedback",
	"record_instance_feedback.session_id": "list_feedback",
	"record_instance_feedback.target_text": "list_feedback",

	// ── budget ──
	"set_budget_limits.token_ceiling": "usage_summary",
	"set_budget_limits.charged_micros_ceiling": "usage_summary",
	"set_budget_limits.per_tree_cost_micros": "usage_summary",
	"set_budget_limits.per_tree_delegations": "usage_summary",
	"set_budget_limits.per_tree_max_depth": "usage_summary",
	"set_budget_limits.loop_max_iterations": "usage_summary",
	"set_budget_limits.spend_alert_micros": "get_budget_limits",
	// #613: every section `set_account_preferences` writes comes back from the one GET it patches.
	"set_account_preferences.timezone": "get_account_preferences",
	"set_account_preferences.notifications": "get_account_preferences",
	"set_account_preferences.voice": "get_account_preferences",
	"set_account_preferences.translation": "get_account_preferences",
	"set_account_preferences.coding": "get_account_preferences",
	// #991: the per-event push control. Read back from the same GET, which also serves the event
	// vocabulary (`attentionEvents`) a write has to pick its ids from.
	"set_account_preferences.attention": "get_account_preferences",

	// ── connector grants ──
	"grant_instance_connector_folder.provider": "list_instance_connector_grants",
	"grant_instance_connector_folder.url": "list_instance_connector_grants",
	"grant_instance_connector_folder.resource_id": "list_instance_connector_grants",
	"grant_instance_connector_folder.name": "list_instance_connector_grants",
	"delete_instance_connector_grant.provider": "list_instance_connector_grants",

	// ── file-connector imports (#613) ──
	// `title` is the one argument that becomes stored content: it lands as the knowledge
	// document's title, so the document list reads it back.
	"import_instance_drive_file.title": "list_instance_knowledge",
	"import_instance_workdrive_file.title": "list_instance_knowledge",
	// The rest ADDRESS a file at the provider and are never stored. `null` rather than
	// `list_instance_knowledge` on purpose: the imported document keeps `sourceUrl`, which is the
	// provider's own canonical link read off the file — NOT an echo of the `url` the caller sent,
	// and nothing at all when the caller sent an id. Declaring a reader here would claim a
	// round-trip that does not hold.
	"import_instance_drive_file.url": null,
	"import_instance_workdrive_file.url": null,
	"import_instance_workdrive_file.resource_id": null,
	// #736: the pin set_instance_connector_account saves is the `pinned` get_instance_connector_account returns.
	"set_instance_connector_account.connector": "get_instance_connector_account",
	"set_instance_connector_account.account_id": "get_instance_connector_account",
	// #1267: the endpoint and pin set_instance_mcp_account saves are the `endpoint`/`pinned` list_instance_mcp_accounts returns.
	"set_instance_mcp_account.url": "list_instance_mcp_accounts",
	"set_instance_mcp_account.account_id": "list_instance_mcp_accounts",
	// #1277: enrollment, test, pin and identities are all read back from get_instance_email_worker (connections[].endpoint/accountId/label,
	// pinned, connections[].identities.senders[].approved/replyIdentity; with enrollment_id, the enrollment's endpoint/accountId/label/state).
	"begin_email_worker_enrollment.endpoint": "get_instance_email_worker",
	"begin_email_worker_enrollment.account_id": "get_instance_email_worker",
	"begin_email_worker_enrollment.label": "get_instance_email_worker",
	"complete_email_worker_enrollment.enrollment_id": "get_instance_email_worker",
	"test_email_worker_connection.endpoint": "get_instance_email_worker",
	"test_email_worker_connection.account_id": "get_instance_email_worker",
	"set_instance_email_worker_account.endpoint": "get_instance_email_worker",
	"set_instance_email_worker_account.account_id": "get_instance_email_worker",
	"set_email_worker_identities.endpoint": "get_instance_email_worker",
	"set_email_worker_identities.account_id": "get_instance_email_worker",
	"set_email_worker_identities.approved_senders": "get_instance_email_worker",
	"set_email_worker_identities.reply_identity": "get_instance_email_worker",
	// #1279: the saved identity is the `pin` (sendAs, inboundScope, previewChars) get_instance_gmail_identity returns; clear empties it (state none).
	// #1268: the saved gate is the `enabled` / `actions` / `expirySeconds` get_approval_gate returns.
	"set_approval_gate.enabled": "get_approval_gate",
	"set_approval_gate.actions": "get_approval_gate",
	"set_approval_gate.expiry_seconds": "get_approval_gate",
	"set_instance_gmail_identity.send_as": "get_instance_gmail_identity",
	"set_instance_gmail_identity.inbound_scope": "get_instance_gmail_identity",
	"set_instance_gmail_identity.preview_chars": "get_instance_gmail_identity",
	"set_instance_gmail_identity.clear": "get_instance_gmail_identity",

	// ── stats ──
	"set_agent_stats_schema.cards": "get_agent_stats_schema",
	"set_instance_stats.ops": "get_instance_stats",

	// ── repos ──
	"ingest_repo.repo_url": "ingest_repo_status",
	"ingest_repo.branch": "ingest_repo_status",
	"remove_repo.repo_url": "ingest_repo_status",
	"coding_repo_add.path": "coding_repos_list",
	"coding_repo_add.github_repo": "coding_repos_list",
	// #1012: the retarget writes the binding's GitHub coordinate, id and version, all listed there.
	"retarget_repository_binding.expected_current": "coding_repos_list",
	"retarget_repository_binding.destination": "coding_repos_list",
	"coding_engine_set.engine_id": "coding_engine_get",
	"coding_engine_set.model": "coding_engine_get",
	"coding_engine_set.fallback_id": "coding_engine_get",
	// #881: which engine a relay signs in is the relay record `coding_diagnostics` returns
	// (`engineReauth.clientType`). The rest are COMMANDS to a live login CLI, never stored — and `text`
	// is a one-time sign-in code, which no reader may ever return.
	// #1156: which CLI to install reads back as `installed`/`version` per engine in coding_engine_get's `machine`; the action is an instruction.
	"coding_engine_install.client_type": "coding_engine_get",
	"coding_engine_install.action": null,
	"coding_engine_reauth.client_type": "coding_diagnostics",
	"coding_engine_reauth.action": null,
	"coding_engine_reauth.text": null,
	"coding_engine_reauth.keys": null,
	"coding_session_fresh.engine_id": "coding_sessions_list",
	"coding_session_open.engine_id": "coding_sessions_list",

	// ── #1123: HTTP credential profiles + bindings ──
	// `profile_id` is addressing for update/rotate/delete; for a binding it is the content (which
	// profile the name points at), and reads back as such.
	"create_http_profile.name": "list_http_profiles",
	"create_http_profile.description": "list_http_profiles",
	"create_http_profile.allowed_origins": "list_http_profiles",
	// #1124: the strategy and its non-secret config read back on the profile (`strategy`, `strategyConfig`, `renders`).
	"create_http_profile.strategy": "list_http_profiles",
	"create_http_profile.strategy_config": "list_http_profiles",
	"update_http_profile.strategy": "get_http_profile",
	"update_http_profile.strategy_config": "get_http_profile",
	// The credential itself. Never returned by any reader, by design: the profile reports only
	// `secret.version` and `rotatedAt` — the same rule keeps the credentials vault off MCP.
	"create_http_profile.secret": null,
	"update_http_profile.profile_id": "get_http_profile",
	"update_http_profile.name": "get_http_profile",
	"update_http_profile.description": "get_http_profile",
	"update_http_profile.allowed_origins": "get_http_profile",
	"rotate_http_profile_secret.profile_id": "get_http_profile",
	"rotate_http_profile_secret.secret": null,
	"delete_http_profile.profile_id": "list_http_profiles",
	"bind_http_profile.binding_name": "list_instance_http_bindings",
	"bind_http_profile.profile_id": "list_instance_http_bindings",
	"bind_http_profile.connector": "list_instance_http_bindings",
	"unbind_http_profile.binding_name": "list_instance_http_bindings",
	"unbind_http_profile.connector": "list_instance_http_bindings",

	// ── #1132: the native Discord bot + channel grants ──
	// The bot token itself is never returned — `discord_bot_status` reports which BOT it is, not the token.
	"connect_discord_bot.bot_token": null,
	"grant_instance_calendar.calendar_id": "list_instance_calendar_grants",
	"grant_instance_discord_channel.channel_id": "list_instance_discord_grants",
	"grant_instance_discord_channel.purpose": "list_instance_discord_grants",
	"grant_instance_discord_channel.guild_id": "list_instance_discord_grants",
	"revoke_instance_discord_grant.grant_id": "list_instance_discord_grants",
	// #1625: what the owner's bot made or changed reads back from the channel list.
	"create_discord_channel.guild_id": "list_discord_channels",
	"create_discord_channel.name": "list_discord_channels",
	"create_discord_channel.type": "list_discord_channels",
	"create_discord_channel.topic": null,
	"create_discord_channel.category": "list_discord_channels",
	"create_discord_channel.category_id": "list_discord_channels",
	"update_discord_channel.channel_id": "list_discord_channels",
	"update_discord_channel.name": "list_discord_channels",
	"update_discord_channel.topic": null,
	"update_discord_channel.category": "list_discord_channels",
	"update_discord_channel.category_id": "list_discord_channels",
	"delete_discord_channel.channel_id": "list_discord_channels",
	// #1697: an item's triage reads back as `triage` on the item in inbox (filter with triage / needs_computer).
	"inbox_triage.item_id": "inbox",
	"inbox_triage.defer_until": "inbox",
	"inbox_triage.needs_computer": "inbox",
	// #1702: the new order reads back from list_discord_channels, which lists channels in position order.
	"sort_discord_category.guild_id": "list_discord_channels",
	"sort_discord_category.category": "list_discord_channels",
	"sort_discord_category.category_id": "list_discord_channels",
	// #1633: a member's access reads back from the channel's overwrites.
	"set_discord_channel_member_access.channel_id": "get_discord_channel_access",
	"set_discord_channel_member_access.user_id": "get_discord_channel_access",
	"set_discord_channel_member_access.access": "get_discord_channel_access",

	// ── #1217: release notes + the Slack bot and channel grants ──
	"set_account_preferences.releaseNotes": "get_account_preferences",
	"set_instance_release_notes.enabled": "get_instance_release_notes",
	"set_instance_release_notes.channels": "get_instance_release_notes",
	"set_instance_release_notes.requiredWorkflows": "get_instance_release_notes",
	// A test note is a message posted to a channel, not stored state — the channel's own history is where it is read.
	"send_test_release_note.grant_id": "get_instance_release_notes",
	// #1348: retry and reconcile act on a delivery row; list_release_note_deliveries reads back its state, attempts and permalink.
	"retry_release_note_delivery.delivery_id": "list_release_note_deliveries",
	"retry_release_note_delivery.idempotency_key": null, // a replay key: it keys the attempt receipt, which is listed but not echoed as an argument
	"reconcile_release_note_delivery.delivery_id": "list_release_note_deliveries",
	"reconcile_release_note_delivery.action": "list_release_note_deliveries",
	"reconcile_release_note_delivery.permalink": "list_release_note_deliveries",
	"reconcile_release_note_delivery.channel_checked": null, // an attestation recorded in the audit attempt, not a stored setting
	"reconcile_release_note_delivery.retry_confirmation": null, // the typed confirmation phrase; never stored
	"reconcile_release_note_delivery.idempotency_key": null,
	// The bot token itself is never returned — `slack_bot_status` reports which workspace's bot it is, not the token.
	"connect_slack_bot.bot_token": null,
	"grant_instance_slack_channel.channel_id": "list_instance_slack_grants",
	"revoke_instance_slack_grant.grant_id": "list_instance_slack_grants",

	// ── subscribe ──
	// The idempotency key is stored on the instance row as a dedup guard (#716). It is not
	// a piece of content the subscriber manages; no reader surfaces it, and that is correct —
	// the same rule keeps the credentials vault and the relay token off MCP.
	"subscribe_agent.idempotency_key": null,

	// ── apply ──
	"apply_to_job.url": "instance_board",
	"apply_to_job.submit": "instance_board",
	"upload_resume.url": "list_instance_files",
	"upload_resume.filename": "list_instance_files",
	// The résumé BYTES. `list_instance_files` returns the metadata; MCP deliberately exposes no
	// binary download (see the "Deliberately NOT exposed via MCP" list in the platform docs).
	"upload_resume.content_base64": null,
	"upload_instance_file.name": "list_instance_files",
	"upload_instance_file.mime_type": "list_instance_files",
	// Bytes have no MCP reader and must never become a durable readback or audit payload.
	"upload_instance_file.content_base64": null,

	// ── agent authoring ──
	"create_agent.slug": "agent_info",
	"create_agent.name": "agent_info",
	"create_agent.description": "agent_info",
	"create_agent.category": "agent_info",
	"create_agent.model": "agent_info",
	"create_agent.personality": "agent_info",
	"create_agent.goal": "agent_info",
	"create_agent.capabilities": "agent_info",
	"create_agent.settings_schema": "get_agent_settings_schema",
	"scaffold_agent.slug": "agent_info",
	"scaffold_agent.name": "agent_info",
	"scaffold_agent.description": "agent_info",
	"scaffold_agent.category": "agent_info",
	"scaffold_agent.model": "agent_info",
	"scaffold_agent.template": "agent_deploy_status",
	"scaffold_agent.personality": "agent_info",
	"scaffold_agent.goal": "agent_info",
	"scaffold_agent.auto_deploy": "agent_deploy_status",
	"update_agent.name": "agent_info",
	"update_agent.description": "agent_info",
	"update_agent.visibility": "agent_info",
	"update_agent.model": "agent_info",
	"update_agent.capabilities": "agent_info",
	// #613, agent-template authoring write half. Capability and state writes each have the
	// owner-scoped reader that was added with the earlier read half. A creator test-chat is
	// its own template conversation, so it reads back through agent_messages, not an
	// instance conversation. Version descriptions have no MCP version-list reader yet, so
	// name that intentional projection loss rather than pretending create_agent_version is
	// readable. Builder execution takes the exact proposal that plan_agent_builder returns.
	"set_agent_capabilities.surfaces": "get_agent_capabilities",
	"set_agent_capabilities.runtime": "get_agent_capabilities",
	"set_agent_capabilities.workflow": "get_agent_capabilities",
	"set_agent_capabilities.local_browser": "get_agent_capabilities",
	"set_agent_capabilities.tools": "get_agent_capabilities",
	"set_agent_capabilities.custom_surfaces": "get_agent_capabilities",
	"set_agent_state.state": "get_agent_state",
	"chat_with_my_agent.message": "agent_messages",
	"create_agent_version.description": null,
	"execute_agent_builder_plan.plan": "plan_agent_builder",
	"write_agent_file.path": "list_agent_files",
	"write_agent_file.content": "read_agent_file",
	"write_agent_file.message": "agent_deploy_status",
	"batch_write_agent_files.files": "list_agent_files",
	"batch_write_agent_files.message": "agent_deploy_status",
};

async function listPublishedTools(): Promise<WireTool[]> {
	const store = new Map<string, string>();
	const kv = {
		get: async (k: string) => store.get(k) ?? null,
		put: async (k: string, v: string) => void store.set(k, v),
		delete: async (k: string) => void store.delete(k),
		list: async () => ({ keys: [], list_complete: true, cursor: undefined, cacheStatus: null }),
	} as unknown as KVNamespace;

	vi.stubGlobal("fetch", async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input.toString();
		const body = new URL(url).pathname === "/v1/instances/my/instances"
			? { instances: ["apply", "repo", "coding"].map((s) => ({ capabilities: { surfaces: [s] } })) }
			: {};
		return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	});

	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
	// biome-ignore lint/suspicious/noExplicitAny: constructing the mocked-base subclass
	const inst = new (PagsMcp as any)();
	inst.env = { API_BASE: "https://api.test", OAUTH_KV: kv, GITHUB_ORG: "ProAgentStore" };
	inst.props = { authToken: "session-token", mcpScopes: ["read", "write", "runtime", "destructive"], mcpSubject: "user-1" };
	await inst.init();

	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "pags-write-readback", version: "0.0.0" });
	await Promise.all([client.connect(clientTransport), inst.server.connect(serverTransport)]);

	const tools: WireTool[] = [];
	let cursor: string | undefined;
	do {
		const page = await client.listTools(cursor ? { cursor } : {});
		tools.push(...(page.tools as WireTool[]));
		cursor = page.nextCursor;
	} while (cursor);
	return tools;
}

describe("every field an MCP writer accepts is reachable by an MCP reader (#574)", () => {
	it("classifies the whole write-tool argument set, and states its size", async () => {
		const published = await listPublishedTools();

		// G1 — the input set is asserted, not assumed. A registration path that silently
		// produced a short list would otherwise make every count below look clean.
		expect(published.length).toBe(MCP_TOOL_COUNT);

		const writers = published.filter((t) => t.annotations?.readOnlyHint !== true);

		const unclassified: string[] = [];
		const unreadable: string[] = [];
		const readable: string[] = [];
		const control: string[] = [];
		let argCount = 0;

		for (const t of writers) {
			for (const arg of Object.keys(t.inputSchema?.properties ?? {})) {
				argCount++;
				const key = `${t.name}.${arg}`;
				if (CONTROL_ARGS.has(arg)) {
					control.push(key);
					continue;
				}
				if (!(key in READBACK)) {
					unclassified.push(key);
					continue;
				}
				(READBACK[key] === null ? unreadable : readable).push(key);
			}
		}

		// G3 — a thing the classifier could not place is REPORTED, never skipped. This is the arm
		// that fires when a new write argument ships: it names the argument and stops.
		expect(
			unclassified,
			`${unclassified.length} write-tool argument(s) are neither control nor declared in READBACK. ` +
				"Add each to CONTROL_ARGS (not persisted content) or to READBACK (naming the MCP reader " +
				"that returns it, or null if nothing does):\n" +
				unclassified.map((k) => `  "${k}": "<reader tool>" | null,`).join("\n"),
		).toEqual([]);

		// Sanity on the denominator itself: these numbers are the point of the file, so a
		// collapse to zero must fail rather than read as a clean surface.
		expect(writers.length).toBeGreaterThan(50);
		expect(argCount).toBeGreaterThan(300);

		// G2 — the denominator is stated in the passing output.
		console.log(
			`✓ write→read reachability: ${published.length} published tools, ${writers.length} writers, ` +
				`${argCount} arguments examined — ${control.length} control, ${readable.length} readable, ` +
				`${unreadable.length} written-but-unreadable (${unreadable.join(", ") || "none"})`,
		);
	});

	it("every declared reader is a tool that exists and actually only reads", async () => {
		// Without this, the table decays into prose: a reader could be renamed or removed and the
		// entries pointing at it would keep passing. It also catches the subtler error of naming a
		// WRITE tool as the readback path.
		const published = await listPublishedTools();
		const byName = new Map(published.map((t) => [t.name, t]));

		const declared = [...new Set(Object.values(READBACK).filter((v): v is string => v !== null))];
		expect(declared.length).toBeGreaterThan(20);

		const missing = declared.filter((n) => !byName.has(n));
		expect(missing, `READBACK names ${missing.length} reader(s) that no longer exist: ${missing.join(", ")}`).toEqual([]);

		const notReadOnly = declared.filter((n) => byName.get(n)?.annotations?.readOnlyHint !== true);
		expect(
			notReadOnly,
			`READBACK names ${notReadOnly.length} tool(s) that are not read-only, so they cannot be the read path: ${notReadOnly.join(", ")}`,
		).toEqual([]);

		console.log(`✓ readback targets: ${declared.length} distinct reader tools named, all published and all read-only`);
	});

	it("a ticket's reasoning is declared readable, by instance_board (#574)", () => {
		// AC4 — the specific regression. If someone drops `reasoning` from `groupBoard` again, the
		// honest thing is for this table to go back to `null`, and this arm is what stops that
		// happening quietly.
		expect(READBACK["create_instance_ticket.reasoning"]).toBe("instance_board");
	});
});
