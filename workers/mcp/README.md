# ProAgentStore MCP Server

`proagentstore-mcp` — the authenticated control plane for ProAgentStore. It is a
Cloudflare Worker that exposes the platform's agents, private instances, knowledge,
runtime, and observability as MCP tools.

ProAgentStore is MCP-first: a calling agent should operate account state through this
server rather than scraping the console or calling the REST API directly.

- Endpoint: `https://mcp.proagentstore.online/mcp` (Streamable HTTP)
- Health: `https://mcp.proagentstore.online/health`
- Registry entry: [`server.json`](../../server.json) at the repo root
- Published doc: [`platform-docs/mcp.md`](../../platform-docs/mcp.md)
- Agent-facing contract: [`AGENTS.md`](./AGENTS.md)
- Working in this directory: [`CLAUDE.md`](./CLAUDE.md)

## Connecting

### Claude Code

```bash
claude mcp add --transport http proagentstore https://mcp.proagentstore.online/mcp
claude mcp list
```

### Codex

```bash
codex mcp add proagentstore --url https://mcp.proagentstore.online/mcp
codex mcp list
# If the server shows "Not logged in":
codex mcp login proagentstore
```

### Any MCP client (remote proxy)

```bash
npx mcp-remote https://mcp.proagentstore.online/mcp
```

### Pinned to one instance (#783)

If a client will drive ONE instance for its whole life — a chat project pinned to a single
Coder, say — connect it to that instance's own URL instead of `/mcp`:

```
https://mcp.proagentstore.online/mcp/i/<instance_id>
```

Same OAuth, same session lifetime, different `tools/list`: that session publishes the
instance's **own** tools under their real names with their real field names and **no
`instance_id` argument** (`github_read_issue {repo, number}` rather than
`call_instance_tool {instance_id, tool, input}`), plus three fixed tools — `chat`, `guide`
and `messages` — and **none** of the platform-wide tools in the table below. Only tools the
instance may run AND that `call_instance_tool` could reach are registered; chat-only tools are
named in `guide` rather than registered. The pin is a routing hint, not a grant: an instance
that is not yours registers one tool, `pinned_instance_unavailable`, that says so, and every
call still passes the API's owner check and live tool policy. Get the id from `my_instances`
on `/mcp`. The platform-wide connector is unchanged.

### Pinned to one agent type (#771)

Several instances of one agent TYPE (a pilot driving three Coders, say)? Connect to the type's URL
instead (#771):

```
https://mcp.proagentstore.online/mcp/t/<agent_slug>
```

It publishes the tools that agent type **declares**, under their real names with their real field
names **plus an `instance_id` argument** naming which of your instances of that type runs the call
(`github_read_issue {repo, number, instance_id}`), and `call_instance_tool` for a tool one instance
has beyond the type (e.g. one its owner unlocked by a permission). No `chat` / `guide` / `messages` —
those are about one instance. Every call goes to that instance's invoke route, which checks you own
it, applies its live tool policy, and refuses an instance of a different type. A type that cannot be
read registers one tool, `agent_type_unavailable`, that says so.

### stdio-only clients

```json
{
  "mcpServers": {
    "proagentstore": {
      "command": "npx",
      "args": ["-y", "@proagentstore/cli", "mcp"]
    }
  }
}
```

### Project-local config

`.mcp.json`:

```json
{
  "mcpServers": {
    "proagentstore": {
      "type": "streamable-http",
      "url": "https://mcp.proagentstore.online/mcp"
    }
  }
}
```

`.codex/config.toml`:

```toml
[mcp_servers.proagentstore]
url = "https://mcp.proagentstore.online/mcp"
tool_timeout_sec = 120
default_tools_approval_mode = "prompt"
```

### Registry discovery

`server.json` at the repo root is the published MCP registry entry:

```json
{
  "name": "io.github.ProAgentStore/platform",
  "title": "ProAgentStore",
  "remotes": [
    { "type": "streamable-http", "url": "https://mcp.proagentstore.online/mcp" }
  ]
}
```

The same metadata is served at
`https://proagentstore.online/.well-known/mcp-server.json`. Changing `server.json` on
`main` republishes it to the MCP registry via
`.github/workflows/publish-mcp-registry.yml`.

## Auth

Two paths, both resolving to a ProAgentStore session:

| Path | How | Notes |
|---|---|---|
| OAuth 2.1 + PKCE (default) | The client discovers `/authorize` + `/token`, registers dynamically at `/register`, and the browser consent page delegates to ProAgentStore's own GitHub or Google sign-in | PKCE `S256` is mandatory — `code_challenge` is required and plain PKCE is rejected. Access tokens live one hour and renew with rotating refresh tokens inside a window you choose on the consent page (30, 90 — the default — or 180 days); see `docs/mcp-connection-retention.md`. Requested scopes are stored on the grant. |
| Per-call `token` argument | Every authenticated tool accepts an optional `token` (a PAGS session token) | Bypasses the OAuth grant, so it carries no requested scope set and uses the default grant. It is still audited: the signed session's `uid` becomes the audit subject. Prefer OAuth unless you are scripting. |

The endpoint under `/mcp` is gated by the OAuth provider. Every other path is served by
the login handler: `/authorize`, `/authorize/continue`, `/oauth/callback`, `/health`,
and a plain-text root. Unknown paths return 404, and `/` answers a protocol client with
a JSON-RPC 405 pointing at `/mcp` — deliberately, because a 200 there makes a client
reconnect in a tight loop.

## Scopes

`read` · `write` · `runtime` · `destructive`.

The default grant — used when a client requests no scope, or only standard OIDC scopes
like `openid email profile` — is `read write runtime`. **`destructive` is never granted
by default**, so delete- and overwrite-style tools cannot run on a plain browser
sign-in.

Set `MCP_READ_ONLY=1` on the Worker to force server-wide read-only: every
non-`read` scope check is denied regardless of the grant.

See [`AGENTS.md`](./AGENTS.md) for the full safety contract, and `src/safety.ts` for the
implementation.

## Tools

**452 tool registrations.** 423 are always registered; 29 are gated to the console
surfaces of the connected user's subscribed agents (`apply`, `repo`, `coding`), so a
Repo Chat user never sees `apply_to_job`.

Legend: **Scope** is the scope asserted via `requirePermission`. `—` means the tool
performs no scope check and is gated only by having a valid session (all such tools are
reads, with the noted exceptions). **Dry** = accepts `dry_run: true`. **Confirm** = the
exact string the `confirm` argument must carry.

Published alongside the table, and cheaper for a client to read than any of it: every tool
carries `readOnlyHint` / `destructiveHint` annotations, and the server sends an
`instructions` block on `initialize`. `list_agents` and `my_instances` additionally declare
an `outputSchema` and answer with `structuredContent` — their payloads are `{"agents": […]}`
and `{"instances": […]}`, **objects rather than bare arrays**. All results are serialised
compactly.

### Avoid First-Call Parameter Errors

Treat `tools/list` input schemas as exact. Argument names are `snake_case`; do not translate
them to camelCase, pluralise them, or add wrapper objects. IDs, task IDs, session IDs, job
keys, runner node names, cursors, and confirmation strings are opaque values: copy them
exactly from the tool that returned them.

Use JSON booleans for boolean fields (`true` / `false`, not `"true"` / `"false"`). Numeric
fields that say they coerce may accept numeric strings, but send numbers when the host can.
When a parameter says it accepts either an object/array or a JSON string, send the
object/array unless your host cannot.

For `call_instance_tool`, do not guess the nested shape. Call:

```text
list_instance_tools { instance_id, allowed_only: true, schemas: true }   # then cursor: page.nextCursor while page.hasMore
call_instance_tool { instance_id, tool: "<exact nested tool name>", input: { ...nested args... } }
```

`input` is the nested tool's argument object itself, not another wrapper around it.

### Catalog and reference (no auth)

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `list_agents` | List all published agents | — | | |
| `agent_info` | Detail for one **published** agent — the public catalogue projection. For one you own (incl. drafts) use `my_agent` | — | | |
| `chat_with_agent` | Trial chat against a published agent (preview only, 20-message cap) | — | | |
| `platform_guide` | Static platform guide text | — | | |
| `sdk_reference` | Static SDK usage examples | — | | |

### Creator: agents, repos, deploys

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `my_agents` | List agents you own | — | | |
| `my_agent` | Read ONE agent you own in full, including a **draft** — the owner view `agent_info`'s public projection cannot serve (#613) | — | | |
| `get_agent_capabilities` | An agent's declared surfaces, runtime, workflow, tools and custom surfaces, plus the workflow vocabulary (#613) | — | | |
| `get_agent_state` | The TEMPLATE's DO state — the seed a new instance is copied from, not a running instance's (#613) | — | | |
| `get_agent_memory` | The TEMPLATE's seed memory; does not sync with any instance's (#613) | — | | |
| `agent_messages` | The TEMPLATE's own test conversation, paged with `before` (#613) | — | | |
| `export_agent` | Whole JSON backup: config + state + every document and memory entry (#613) | — | | |
| `plan_agent_builder` | Preview the deterministic builder plan; changes nothing (#613) | — | | |
| `delete_agent` | Permanently delete a template (refuses if another subscriber has an instance) | destructive | yes | `delete_agent` |
| `delete_agent_knowledge` | Permanently delete one template knowledge document | destructive | yes | `delete_agent_knowledge` |
| `set_agent_capabilities` | Replace supplied template capability fields | destructive | yes | `set_agent_capabilities` |
| `set_agent_state` | Replace the template seed state for future subscribers | destructive | yes | `set_agent_state` |
| `chat_with_my_agent` | Run one creator test-chat turn against a template | destructive | yes | `chat_with_my_agent` |
| `create_agent_version` | Save a template-state version snapshot | destructive | yes | `create_agent_version` |
| `rollback_agent_version` | Replace live template state with a saved version | destructive | yes | `rollback_agent_version` |
| `execute_agent_builder_plan` | Create or scaffold from a reviewed builder plan | destructive | yes | `execute_agent_builder_plan` |
| `create_agent` | Create an agent, including declarative `capabilities` + `settings_schema` | write | yes | |
| `update_agent` | Patch an agent's settings and capabilities | write | yes | |
| `scaffold_agent` | Create an agent *and* its GitHub repo from a starter template | write | yes | |
| `agent_analytics` | Usage stats for an owned agent | — | | |
| `get_agent_board_config` | Read the creator console board config | — | | |
| `update_agent_board_config` | Replace the creator console board columns | write | yes | |
| `get_agent_settings_schema` | Read an agent's declared subscriber settings schema | — | | |
| `set_agent_settings_schema` | Replace it (max 12 fields) | write | yes | |
| `get_agent_stats_schema` | Read an agent's declared stats cards (the default set subscribers inherit) | — | | |
| `set_agent_stats_schema` | Replace them (max 12 cards, closed source vocabulary) | write | yes | |
| `list_agent_repo_files` | List files in an owned agent's GitHub repo | — | | |
| `read_agent_file` | Read one file from that repo | — | | |
| `write_agent_file` | Create or overwrite one file | write | yes | `write_agent_file` |
| `batch_write_agent_files` | Create or overwrite many files | write | yes | `batch_write_agent_files` |
| `agent_deploy_status` | Latest GitHub Actions deploy runs | — | | |
| `trigger_agent_deploy` | Dispatch the deploy workflow | runtime | yes | |

### Creator: template knowledge, storage, files

Agent-scoped (the creator's template), not instance-scoped.

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `add_knowledge` | Add a document to an agent's KB | write | yes | |
| `list_knowledge` | List KB documents | — | | |
| `search_agent_knowledge` | Semantic search over KB, history, files | — | | |
| `list_agent_files` | List files stored by an agent | — | | |
| `upload_agent_file` | Upload a **text** file to agent storage | write | | |
| `agent_activity` | Recent activity log | — | | |
| `list_collections` | List an agent's collections with schema + counts | — | | |
| `create_collection` | Create a collection | write | | |
| `query_records` | Query a collection | — | | |
| `insert_record` | Insert a record | write | | |
| `update_record` | Update a record | write | | |

### Instances: lifecycle and chat

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `subscribe_agent` | Subscribe to a published agent, creating your private instance | write | yes | |
| `my_instances` | List your subscribed instances | — | | |
| `describe_instance` | Secret-safe joined execution projection: template, declared tools, runtime/nodes, credential posture counts, named handoffs, current run and storage-migration provenance. Never tokens, credential values, connection config, traces or artifacts. | read | | |
| `get_creator_dashboard` | Creator totals, subscribers, usage and per-agent ranking | — | | |
| `get_usage_dashboard` | Subscriber usage totals and the last 30 days by day and agent | — | | |
| `account_activity` | Every instance's live health (`working`/`waiting`/`stalled`/`idle`), queue depth and last outcome, in one call — two queries, uncapped, unlike `recent_instances` (#815) | read | | |
| `fleet_snapshot` | Every instance carrying a tag (or all), each with one derived `status` (`decision_blocked`/`idle_needs_work`/`hard_blocked`/`waiting`/`queued`/`working`/`unknown`/`paused`/`idle`), its reason, the run it is working on, the question waiting on you and its open-issue summary — most-needs-attention first (#961). Paused instances are left out unless `include_paused: true` (#1137) | read | | |
| `recent_instances` | The instances you are driving or drove most recently over MCP — every instance with a run open comes first (`active-run`), then your own recency (`recent-touch`); `limit` (default 5, max 20) with `total` / `truncated` / `working` so a cut is never silent (#787, #192) | read | | |
| `chat_with_instance` | The real runtime chat path (your state, your credentials) | runtime | yes | |
| `instance_messages` | Recent messages, newest page first — page older ones with `before` = the previous call's `nextCursor` (#566) | — | | |
| `clear_instance_messages` | Delete all messages and voice recordings | destructive | yes | `clear_instance_messages` |
| `delete_instance_message` | Permanently delete the whole turn containing one message (and attached voice audio) | destructive | yes | `delete_instance_message` |
| `rename_instance` | Set or clear the display name | write | yes | |
| `set_instance_model` | Pick the instance's brain model — Sonnet or a cheap tool-capable Cloudflare model, with cost hints; refuses a non-tool model or a Cloudflare pick without Cloudflare credentials | write | yes | |
| `get_instance_state` | Read DO state (identity, guardrails, permissions) — read-only | — | | |
| `pause_instance` | Temporarily stop an instance without unsubscribing — blocks new runs, asks live ones to stop; everything is kept (#825); lost confirmation returns `outcome: unknown`; poll my_instances including paused instances and coding_loop_status | write | yes | |
| `resume_instance` | Put a paused instance back to work. Does not restart the runs the pause stopped (#825) | write | yes | |
| `disable_instance` | Switch an instance OFF with a recorded reason (disabled_at, disabled_by, reason): hidden from the default lists, no new runs, queue starts or triage; everything kept. `pause_instance` plus a record; idempotent (#1383) | write | yes | |
| `enable_instance` | Switch a disabled instance back on and clear its record; restores pins, repos, queue and schedules exactly. `resume_instance` under the Disabled list's name (#1383) | write | yes | |
| `list_disabled_instances` | Only the instances you have disabled: id, name, repos, pinned machine, who/when/why, last run, queued objectives (#1383) | read | — | |
| `cancel_instance` | Cancel the subscription, deactivating the instance | destructive | yes | `cancel_instance` |

### Instance knowledge, vectors, files

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `add_instance_knowledge` | Add a document to your instance's KB | write | yes | |
| `list_instance_knowledge` | List KB documents | — | | |
| `update_instance_knowledge` | Edit one document in place — same id; omitted fields kept; re-indexed (#613) | write | yes | |
| `ingest_instance_knowledge_url` | Fetch a public https page into a new document (SSRF-guarded server-side, 50KB, counts toward the 20-doc cap) | write | yes | |
| `delete_instance_knowledge` | Delete one document | destructive | yes | `delete_instance_knowledge` |
| `search_instance_knowledge` | Vector search — what is actually retrievable | — | | |
| `vector_stats` | Vector-store inventory grouped by source | — | | |
| `read_instance_file` | Read original private UTF-8 file text with SHA-256 provenance and hash-bound pages; refuses binary/oversize files | read | | |
| `list_instance_files` | List uploaded files + extraction status | — | | |
| `upload_instance_file` | Upload base64 bytes to owner-scoped instance Files (12 MiB decoded limit; returns metadata/hashes, never bytes) | write | yes | |
| `delete_instance_file` | Delete a file, its metadata, and its vectors | destructive | yes | `delete_instance_file` |

### Instance memory, settings, instructions, translation

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `get_instance_memory` | Read memory entries | — | | |
| `write_instance_memory` | Create or update one memory entry | write | yes | |
| `delete_instance_memory` | Delete one memory entry by key | destructive | yes | `delete_instance_memory` |
| `get_instance_settings` | Read typed settings values + declared schema | — | | |
| `resync_instance_personality` | Replace an instance personality from its template seed; leaves guardrails, goal, welcome message, model and user data intact | destructive | yes | `resync_instance_personality` |
| `get_instance_behaviour_schema` | Static behaviour fields, allowed bands and prompt prose | — | | |
| `set_instance_settings` | Patch settings (only sent fields change) | write | yes | |
| `list_stats_sources` | Closed stats-card source vocabulary, allowed kinds, parameters and caveats | — | | |
| `get_instance_stats` | Resolved stats cards + their current numbers (`null` in a series = nothing ran, not zero) | — | | |
| `set_instance_stats` | Patch your own stats cards (`card: null` removes/hides; never edits the template) | write | yes | |
| `get_instance_instructions` | Read Special Instructions | — | | |
| `set_instance_instructions` | Replace them (max 4000 chars) | write | yes | |
| `get_instance_notification_policy` | One instance's notification rules, what they inherit, and the RESOLVED state per type/event × channel with the level that decided it (#992) | — | | |
| `set_instance_notification_policy` | Replace that instance's rules (select by `type`/`event`/`severity`, decide `inapp`/`push`), `allOff` to silence it entirely, or send none to restore inheritance | write | yes | |
| `get_notification_vocabulary` | What a rule may name: notification types, generic events, delivery channels, severities | — | | |
| `get_instance_connection_guide` | The pasteable per-instance connection guide: id, agent type, repos, exposed tools with exact field names, worked `call_instance_tool` example | read | | |
| `get_console_link` | A console URL for an instance, one of its loop runs, a task, a secret request or a tab — `url` for chat, `path` for a push; refuses a tab the instance does not show | read | | |
| `list_instance_permission_requests` | An instance's permission recovery requests (#1009), newest first: status, control, connector, resource, requested/current scope, operation, the verified `link` to the exact Permissions & Connections control and, while open, the structured blocker. Grants and decides nothing | read | | |
| `get_application_tailor_settings` | Read the Tailor document-generation engine, authentication mode, local source paths, workspace and limits; separate from browser Runner settings | read | | |
| `set_application_tailor_settings` | Patch only supplied Tailor engine, auth mode, workspace or limits without starting work; local source-path writes are not exposed | write | yes | |
| `repair_job_leads` | One-off repair of a Scout's stored leads to the current job identity (re-key, link duplicates/reposts, archive search pages, fill employers). Dry run by default returns the counts; a real run needs `dry_run: false` and the destructive scope | write | yes | |
| `jobs_pipeline_runs` | The runs an Application Tailor or Runner made against the Jobs application queue, each with its Jobs application id and link; `legacyApplications` counts old PAGS applications still to move (#1772) | read | | |
| `migrate_legacy_applications` | One-off, owner-triggered move of the legacy PAGS applications into Jobs (documents to CV, open questions to Jobs decisions); the PAGS rows go only after read-back. Dry run by default; a real run needs `dry_run:false`, the destructive scope and `confirm` set to the tool name (#1772) | destructive | yes | `migrate_legacy_applications` |
| `rekey_job_applications` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `get_application_runner_settings` | An Application Runner's effective policy: engine, local browser model/effort, escalation level, browser tool access/disclosure/acceptance, files, sites and auto-submit rules | read | | |
| `set_application_runner_settings` | Patch that policy, including model-assessed judgment delegation (`conservative`, `balanced`, `autonomous`); submission permission remains separate. Auto-submit is not a Runner setting: it is the owner-only rule in the Jobs app (#1771, #1772). | write | yes | |
| `list_applications` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `get_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `application_trace` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `approve_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `assert_application_not_submitted` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `application_runs` | An Application Runner's fill runs, newest first — which run holds a concurrency slot | read | | |
| `application_run` | ONE fill run as it stands now (pulls the machine): status, pause, policy + submit-gate verdicts, result, and its runner event trace | read | | |
| `application_run_supervision` | One fill run's supervisor checkpoints and the immutable directive recorded for each | read | | |
| `application_handoff` | Read one exact opaque browser handoff's safe state; never returns profile/browser secrets, screenshots or site history | read | | |
| `resume_application_handoff` | Close exact owner browser control and resume the same paused run; refuses stale handoffs, grants no submission permission | runtime | yes | |
| `create_application_handoff` | Request one short-lived, owner-bound handoff to the exact live Runner browser; never signs in, submits or changes approval | runtime | yes | |
| `application_reconciliation` | Read one uncertain attempt's durable, secret-safe read-only reconciliation state | read | | |
| `request_application_reconciliation` | Ask the exact Runner for authoritative read-only reconciliation; no owner assertion, login, replay or approval replacement | runtime | yes | |
| `tailoring_run` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `get_application_tailor_uploaded_sources` | Read the exact owner-selected uploaded résumé/profile Files and provenance; never returns document text or starts a run | read | | |
| `get_application_tailor_uploaded_source_readiness` | Read live uploaded-source readiness, version/hash provenance and fail-closed blockers before tailoring | read | | |
| `set_application_tailor_uploaded_source` | Select one exact owner-owned uploaded File as résumé or profile; selection only, no run | write | yes | |
| `clear_application_tailor_uploaded_source` | Clear an uploaded résumé/profile selection without deleting its File | write | yes | |
| `triage_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `generate_application_materials` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `start_application_fill` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `request_application_review` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `transfer_prepared_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `retry_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `resume_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `cancel_application` | Retired (#1772): answers `moved_to_jobs` with a pointer to the Jobs app; reads and changes nothing | read | | |
| `local_browser_preflight` | Is a local CLI browser research agent ready to run: settings vs the agent's limits, runner connected, runner supports it, signed-in-profile consent, and the engine sign-in the runner last observed (`engineAuth`) — with the step that fixes each | read | | |
| `gmail_scout_config_get` | Read the Gmail Job Search Scout source configuration | read | | |
| `gmail_scout_status` | Read mailbox binding, scan counts and failures | read | | |
| `gmail_scout_scan_log` | Read one scan's per-email decisions: link, sender, subject, classification, decision and reason (paged, 30 days) | read | | |
| `gmail_scout_config_set` | Configure the pinned, read-only Gmail source | write | yes | |
| `gmail_scout_scan` | Scan configured Gmail job alerts into new private Scout leads | write | yes | |
| `gmail_scout_reprocess` | Reprocess selected or windowed (≤30 days, ≤25 messages) historical job alerts into private Scout leads; never moves the cursor, never replays a job that has an application | write | yes | |
| `set_coder_brain` | Turn a coder's brain and its scheduled product-owner triage on or off (#1027); on creates a live `run_po_triage` trigger (`po_dry_run: true` for a dry run, #1061), off disables them | write | yes | |
| `get_auto_pickup` | Read brain-free auto-pickup (#1233): its settings, which picker an empty queue wakes, and its last ten decisions | read | | |
| `set_auto_pickup` | Turn brain-free auto-pickup on or off and set its rules (#1233): when the queue empties, start the next open issue by priority label, bug before enhancement, board order, then oldest — zero model calls; skips needs-human/blocked/assigned/queued issues and one failed twice | write | yes | |
| `coder_questions` | Read the questions a coder's runs stopped on, each with its state, who answered, the brain's decision and the full history (#1025), and its source issue (link, title, summary, state, `issueStatus`) with a `stale` flag and reason when the premise needs a refresh (#1363) | read | | |
| `po_triage_reports` | Read the brain switch, the triage triggers and recent triage reports (per-issue category, reason, action) | read | | |
| `get_instance_local_browser_settings` | A local browser research agent's chosen settings, the effective run policy, the agent's ceilings and the runner pin; no credentials | read | | |
| `set_instance_local_browser_settings` | Patch engine, sign-in mode, workspace, browser profile, sites, limits, retention and result collection; refuses anything outside the agent's ceiling | write | yes | |
| `get_instance_browser_verification` | Browser verification settings for one instance (#1031): enabled, runtime (pinned / any_eligible), fallback, wait limit, takeover preference, mobile; plus whether the agent declares a local browser, its pin, and the events it raises (push decided by the notification policy) | read | | |
| `set_instance_browser_verification` | Change those settings; turning it on needs a declared local browser, out-of-range values are refused, never clamped. Not the pin, consent or notifications | write | yes | |
| `get_instance_browser_settings` | Read next-session browser engine, visibility and profile policy, with inheritance | read | | |
| `get_web_extract_capture` | Read owner-only default-off lookup payload capture policy and versioned disclosure | read | | |
| `set_web_extract_capture` | Enable new-task capture with accepted disclosure, or revoke further active-task capture | write | yes | |
| `web_extract_diagnostics` | Page versioned lookup metadata, steps and actual usage receipts; explicit missing/retention coverage | read | | |
| `web_extract_artifact` | Read separately authorized sanitized lookup payload chunks | read | | |
| `purge_web_extract_capture` | Delete one lookup's captured payloads and fence further writes; metadata tombstone remains | destructive | yes | `purge_web_extract_capture` |
| `browser_run_calls` | Ordered browser calls and bounded errors for one owned run, with pagination and explicit evidence gaps | read | | |
| `browser_run_state` | Current or last-observed tab, selected page and modal state for one owned run, with availability and observation time | read | | |
| `browser_run_screenshots` | Page the recorded screenshot metadata for one owned browser run | read | | |
| `browser_run_screenshot` | Read one owned run screenshot as image content; validates both artifact and run ownership | read | | |
| `list_instance_website_requests` | Page exact-host website questions and unique owner links for one agent | read | | |
| `get_instance_website_request` | Read one immutable website question without granting access | read | | |
| `list_instance_website_decisions` | Read remembered exact-host allow and deny choices | read | | |
| `answer_instance_website_request` | Record the owner's website choice; approval may resume only its original waiting run, never submits | runtime + write | yes | |
| `revoke_instance_website_decision` | Forget one remembered website decision; old answered links cannot restore it | write | yes | |
| `set_instance_browser_settings` | Independently set or clear browser engine, visibility and profile policy overrides | write | yes | |
| `get_instance_browser_session` | Read actual runner browser session evidence without launching a browser | read | | |
| `get_instance_browser_mode` | Read browser visibility override, agent default and inheritance source | read | | |
| `set_instance_browser_mode` | Choose headed/headless for one instance, or clear its override; next browser session only | write | yes | |
| `get_browser_screenshots` | Read screenshot capture and form-field blur for this instance; both default on, independent controls | read | | |
| `set_browser_screenshots` | Independently patch capture and form-field blur for future runs. Blur off saves rendered form values; changes no stored frames | write | yes | |
| `list_eligible_browser_runtimes` | Each of your machines with heartbeat, attachment (transport only), health, version and eligibility apart, and the machine the runtime setting would use | read | | |
| `browser_takeover_list` | One instance's durable browser takeovers (#1031), recorded before any remote control is shown: requested → active → resumed, or ended / expired; subject, reason, mobile preference, times — ids only | read | | |
| `browser_takeover_get` | One takeover by id | read | | |
| `browser_takeover_request` | Ask the owner to take over (idempotent per subject) and notify them with a link to it; refused under takeover "never" | write | yes | |
| `browser_takeover_transition` | Move it: active (opened; refused from a phone when mobile is off), resumed (resumes the run or runner task), ended (declined) | runtime | yes | |
| `job_lead_browser_verifications` | A Scout's Gmail leads the server could not check, verified in its browser (#1030): each lead's state (awaiting, dispatched, active, expired, mismatch, unverifiable, superseded), attempts and last outcome, plus every attempt's receipt (run id, typed outcome) | read | | |
| `verify_job_lead_now` | Check one waiting lead in the browser now instead of at its next turn — the same read-only dispatch the platform makes | runtime | yes | |
| `job_lead_intake_url` | Add one owner-chosen Indeed/SEEK/LinkedIn posting by URL (canonicalised, personal tokens dropped, idempotent per owner); it waits for browser verification — never a handoff or a submit | write | yes | |
| `list_local_browser_runs` | A local browser research agent's runs, or one run with its redacted trace (pages, consent, pauses, findings) | read | | |
| `start_local_browser_run` | Start a read-only research run: the Codex or Claude Code CLI signed in on the owner's machine researches in a real browser through the runner's policy bridge; idempotent on `request_id` | runtime | yes | |
| `cancel_local_browser_run` | Stop an active research run; the findings already recorded stay | write | | |
| `resume_local_browser_run` | Release a paused research run once the owner has allowed the site, solved the captcha or signed in | runtime | yes | |
| `get_local_browser_consent` | The owner's live decisions for local browser research: sites allowed or denied, and the signed-in profile | read | | |
| `set_local_browser_consent` | Record or withdraw the owner's decision on a site or on the signed-in profile; resume a paused run after it | write | yes | |
| `review_local_browser_finding` | Save one finding of a finished research run to the results collection (a duplicate is reported before any write; `force` saves it anyway), or skip it | write | yes | |
| `get_instance_operator_manual` | Read the operator manual (caller-facing; echoes rules) | — | | |
| `set_instance_operator_manual` | Replace the operator manual (max 16000 chars) | write | yes | |
| `get_agent_operator_manual` | Read a template's operator manual, inherited by every instance of it (#1237) | read | | |
| `set_agent_operator_manual` | Replace a template's operator manual (max 16000 chars); every instance shows it on its next read, no resync (#1237) | write | yes | |
| `get_translation_config` | Read the translation display config | — | | |
| `set_translation_config` | Patch it | write | yes | |
| `get_instance_voice_settings` | Read the resolved voice config (TTS, STT, language, commands) + `hasOverride` | — | | |
| `set_instance_voice_settings` | Customise it for this agent (reads first, so an unnamed field keeps its value) | write | yes | |
| `clear_instance_voice_settings` | Drop the override — inherit your account voice preferences again | write | yes | |

### Instance collections and tickets

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `list_instance_collections` | List collections on a subscribed instance | read | | |
| `query_instance_records` | Query records | read | | |
| `insert_instance_record` | Insert a record (respects unique/dedup constraints) | write | | |
| `update_instance_record` | Merge fields into one existing record — omitted fields kept; schema and unique constraints enforced (#613) | write | yes | |
| `triage_job_lead` | Record a Job Search Scout lead decision. Only explicit `apply` emits its durable application handoff; `skip`, `defer`, and `archive` do not. | write | yes | |
| `create_instance_ticket` | Put a ticket on the board without a runner | write | | |

### Board and runtime tasks

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `instance_board` | Read the live kanban board (one card per job); `reasoning:true` also returns each ticket's recorded decision/audit | — | | |
| `get_instance_board_config` | Read board columns + preferred view | — | | |
| `set_instance_board_config` | Override columns / view per instance | write | yes | |
| `set_board_item_status` | Move a card, or reset it to automation | write | yes | |
| `reorder_board_item` | Place a card in its column (`to: top/bottom`, `before`/`after` a card in the same column) — board order is run order (#1097) | write | yes | |
| `promote_board_item` | Make a card a first-class ticket — its runs are stored as its history (idempotent, #757) | write | yes | |
| `link_board_item_issue` | Link a board card to a GitHub issue (`repo` + `issue_number`); reads GitHub once, changes nothing there (#895) | write | yes | |
| `unlink_board_item_issue` | Remove a card's GitHub issue link (#895) | write | yes | |
| `sync_board_issues` | Sync a coder's repos' GitHub issues into its board now: backlog, parked, closed (#895). Never starts work | write | yes | |
| `update_board_ticket` | Amend an existing ticket's title / description / reasoning (never its column) | write | yes | |
| `run_instance_task` | Create a task on the registered runtime | runtime | yes | |
| `approve_instance_task` | Approve a task waiting for human approval | runtime | yes | |
| `cancel_instance_task` | Cancel a runtime task | destructive | yes | `cancel_instance_task` |
| `get_instance_task` | Read ONE ticket in full (live runner, else the mirrored copy) | — | | |
| `delete_instance_task` | Delete a ticket; stops it on the machine first, and fails if that stop fails | destructive | yes | `delete_instance_task` |
| `answer_instance_input` | Answer a needs_input handoff so the paused run continues | runtime | yes | |
| `resume_instance_takeover` | Resume after a human dealt with the handoff (captcha, sign-in) | runtime | yes | |
| `end_instance_takeover` | End the takeover session, handing the browser back | runtime | yes | |
| `send_instance_takeover_input` | One CDP mouse/key event into the taken-over page (needs the frame to aim) | runtime | yes | |
| `start_instance_browser_task` | Drive the owner's browser at an objective; rehearses unless `commit` | destructive | yes | |
| `hint_instance_task` | Attach guidance the agent reads on its next step | write | yes | |
| `clear_finished_tasks` | Clear cancelled/completed/failed tasks from the board (`blocked` is kept — it means the agent needs you) | write | yes | |
| `list_agent_tasks` | The agent's OWN standing tasks (prompt-injected), with the store's limits — not the board | — | | |
| `create_agent_task` | Add a standing task as the owner | write | yes | |
| `update_agent_task` | Edit one — title, description or status; re-stamps it as the owner's | write | yes | |
| `delete_agent_task` | Remove a standing task for good (`status: complete` retires it instead) | destructive | yes | `delete_agent_task` |
| `instance_task_events` | Recent runtime events | — | | |
| `ticket_thread` | Read one ticket's question-and-answer thread | — | | |
| `task_action_log` | Read one board card's ordered action log — every step, any task type, paged by cursor (#1108) | — | | |
| `ask_ticket` | Ask one ticket about its own record — explains, never acts | write | yes | |

### Runtime registration

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `register_instance_runtime` | Register a local or managed browser runtime | runtime | yes | |
| `instance_runtime_status` | Is a runtime registered? | — | | |
| `unregister_instance_runtime` | Remove the registered runtime endpoint | destructive | yes | `unregister_instance_runtime` |
| `list_runner_nodes` | Every machine running a CLI, across all agents | — | | |
| `runner_resource_history` | A machine's resource history — every heartbeat for ~2h (`dense`) or 5-minute worst-of buckets for ~24h (`coarse`): load, memory, disk/inodes, relay round trip, runner restarts, heaviest sessions | — | | |
| `instance_runner_node` | Which machine one instance is pinned to, and the alternatives | — | | |
| `runner_setup` | A coding agent's local runner setup checklist — CLI and `pags up`, attachment, GitHub App, bound repository, engine sign-in — each with a live verdict | — | | |
| `set_instance_runner_node` | Pin an instance to a machine — by display name, machine id, or a hostname of exactly one machine; stored as the machine id (#1250) — and move it there — the connected `pags up` attaches it now and the old machine lets go (empty clears the pin); lost/slow confirmation returns `outcome: unknown` with `instance_runner_node` polling guidance | write | yes | |
| `set_instance_tags` | Replace an instance's tags (`[]` clears them) so fleet_snapshot can ask about it as a group (#961) | write | yes | |
| `force_runner_attach` | Force a machine's connected `pags up` to (re)attach one agent now — the remote `pags up --force` for that agent: clears a stale socket from its relay slot and takes the slot over. Does not change the pin; lost/slow confirmation returns `outcome: unknown` with `instance_runner_node` polling guidance | runtime | yes | |
| `runner_update` | Update a machine's `pags` CLI to the latest release and restart it in place — waits for busy engines so no run is cut off, then checks every agent it held is attached again (re-attaching stragglers). `pags up` restarts itself on the new release; a runner under launchd/systemd (`PAGS_SERVICE=1`) or with `PAGS_RESTART_COMMAND` is restarted by that. The first update of a CLI older than 0.4.62 still needs the machine; the update is a durable operation: this answers `{operationId, state}` at once and `runner_update_status` reports the outcome, so a lost or slow confirmation can no longer make it unknowable | runtime | yes | |
| `runner_restart` | Restart a machine's `pags` runner on the CLI it has, no install (#1032) — the recovery when the relay socket is attached but the runner behind it fails its health check, which attaching again cannot fix. The machine's relay client answers it, so it reaches a runner whose `/health` does not. Refuses while work runs, or when the machine cannot show itself idle; `force` restarts anyway and loses that work. Durable and single-flight with `runner_update`; read the outcome with `runner_update_status`. A CLI too old for it answers `unsupported`. | runtime | yes | `runner_restart` (only with `force`) |
| `stash_checkout` | Stash a repo checkout's local changes on the machine that holds it, then fast-forward it (#1324) — `git stash push --include-untracked` with a labelled message, pinned on a `refs/pags/stash/<time>` ref; HEAD and `clean` are re-read from the machine. Refused while a run is working there; an unreachable, old or refusing machine is named with a `reason`. `runtime` scope. |
| `discard_checkout` | Discard a checkout's local changes after backing them up, then fast-forward it (#1324) — a binary patch plus an untracked-file list under `.git/pags-backups`, then `reset --hard HEAD` and `clean -fd` (never `-x`). Needs `confirm: "discard_checkout"`. `destructive` scope. |
| `coding_branches` | A repo's branches on the machine that holds its checkout (#1700): local branches (tip, upstream, ahead/behind, default, protected, checked out in which work tree — linked worktrees included) and the remote's heads read LIVE, with stale cached tracking refs marked `cached-only` / `cacheStale`. `compare` = one branch against the freshly fetched default (unique commits and files, bounded); `preview` = what integrating or deleting `branch` would do, with the `tip` to pass back. An offline, old or inaccessible machine is named with a `reason`. | — | | |
| `coding_branch_integrate` | Fast-forward the default branch to one local branch's exact tip with a plain push (#1700) — never a merge, force or check bypass; required checks are read first. Needs `runner_node` and `expected_tip` from the preview; refuses `stale_tip`, `diverged`, failing/pending/unreadable checks, `push_rejected`. Reads the remote back and returns a receipt. `destructive` scope. | destructive | yes | `coding_branch_integrate` |
| `coding_branch_delete` | Delete one exact local or remote branch (#1700). Needs `runner_node` and `expected_tip`; refuses a moved tip, the default, protected or checked-out branches (linked worktrees included). Local delete is guarded by the old tip; reads back that it is gone and returns the recovery command. `destructive` scope. | destructive | yes | `coding_branch_delete` |
| `coding_stashes` | A repo's git stashes on the machine that holds its checkout (#1701). Each entry carries its immutable commit `sha` (the index shifts and is informational), date, message, base, branch, `refs/pags/*` pins, file count and `attribution` (`run` / `checkout-stash` from the stash's own message, else `unknown`). With `sha`: every changed path with `onDefault` marking content the default branch already holds, `uniqueFiles`, drift since the base and a diffstat; an unknown sha answers `found: false`. An offline or old machine is named with a `reason`. Applies and removes nothing. | — | | |
| `coding_stash_drop` | Drop one stash by its immutable SHA, never `stash@{n}` (#1701). Inspect it first with `coding_stashes`. The machine looks the entry up by SHA inside the call, drops exactly it, checks git dropped that SHA (a shifted list refuses `index_shifted` and the wrong entry is put back), reads the list back and returns a receipt with the `git stash store` recovery line; `refs/pags/*` pins are kept and reported; an already-gone SHA answers `alreadyGone`. Needs `runner_node` and `sha`. Never applies or pops. `destructive` scope. | destructive | yes | `coding_stash_drop` |
| `coding_run_abandon` | Abandon a coding run (#1709): the owner's decision that it is over. Closes every question the run still holds and marks it used, so a parked question stops waiting and a later answer is only recorded (`already_applied`), then asks the run to stop (a parked run whose workflow is gone is settled `cancelled`). Idempotent; never touches the repository. Owner only, no agent tool. | destructive | yes | `coding_run_abandon` |
| `coding_worktree_discard` | Discard ONE run's isolated checkout on the machine that holds it (#1709). Preview with `coding_branches` `preview: "discard_worktree"` + `session_id` (files that would go, the `head` to pass as `expected_head`). Removes only a worktree the machine verifies it manages; commits nothing; pins commits that exist only there on `refs/pags/discarded/<run>`; refuses a live engine (`session_live`) or a moved head (`stale_head`). Needs `runner_node`, `session_id`, `expected_head`. Owner only, no agent tool. | destructive | yes | `coding_worktree_discard` |
| `coding_worktree_publish` | Publish ONE run's isolated checkout for a run the owner ended by hand (#1717); a run that ends on its own already publishes. Same read-back and the repository's stored choice: isolated-direct pushes the run's commits to the target (plain, never forced, read back), isolated-pr pushes the run branch and opens a pull request. The worktree is removed only after the read-back; uncommitted files are never published; a repository with no stored isolated strategy is refused. Preview with `coding_branches` `preview: "publish_worktree"` + `session_id` (mode, target, commits, the `head` to pass as `expected_head`). Refuses a live engine (`session_live`) or a moved head (`stale_head`). Needs `runner_node`, `session_id`, `expected_head`. Owner only, no agent tool. | destructive | yes | `coding_worktree_publish` |
| `set_auto_stash` | Approve (or withdraw) runs stashing a dirty checkout by themselves when it blocks their pull-before-run fast-forward (#1324); the backup ref is written on the run's timeline. Per instance, `write` scope. |
| `runner_update_status` | The DURABLE outcome of the latest CLI update on one machine (#990) — what to call after `runner_update`, and what to read when its reply was slow, interrupted or answered `outcome: unknown`. `state` is `running` while in flight, then `scheduled`, `restarting`, `restarted`, `up_to_date`, `would_update`, `refused`, `unsupported`, `unreachable` or `failed`, with the versions, the agents held/re-attached/missing, and the machine's own reason | read | | |
| `actions_runner_setup` | Install or remove the GitHub Actions runner service on a coding agent's pinned machine; the registration token is minted server-side and never stored or returned (#1208, #1209) | runtime | yes | |
| `actions_runner_status` | The Actions runners configured on that machine (managed or hand-installed) and an install job's progress (#1208, #1209) | read | | |
| `actions_runner_recover` | Request safe recovery of one PAGS-managed Actions listener; returns a durable receipt, with the outcome in `actions_runner_status` (#1367) | runtime | yes | |
| `native_preflight` | Is the machine running this instance's runner ready for native desktop / Maestro control (#1057)? Permissions, Maestro, devices, stable error codes. Refused with NATIVE_NOT_ENABLED until the owner opts the machine in; drives and installs nothing | read | | |
| `get_machine_policy` | One stable physical machine's display name, owner-scoped Auto-update policy, versions and lifecycle state; existing machines resolve to OFF when no policy was saved | read | | |
| `set_machine_policy` | Name a machine (`display_name`, unique per account) and/or enable or disable its Auto-update; policy survives aliases and reconnects, and an idle runner rechecks it before installing | write | yes | |
| `get_instance_auto_resume` | Whether this instance continues runs that stopped on an empty Anthropic balance by itself once the key works again (true/false, or null = follow the account setting) (#1318) | read | | |
| `set_instance_auto_resume` | Opt one instance out of (or back into) automatic continuing of credit-stopped runs; `null` follows the account setting (#1318) | write | | |
| `get_machine_capabilities` | What one machine can do (#1312): OS, arch, resources, Node/Playwright versions, per-engine browser launch verdicts with reasons, iOS/Android/Docker and a bounded tool inventory; optional change history | read | | |
| `check_capability_requirements` | Would this machine satisfy a job's requirements (`webkit`, `node>=22`, `wrangler`, …)? The same check the start gate runs, naming each missing thing (#1312) | read | | |
| `get_machine_thresholds` | One machine's admission thresholds (#1275): the session limit and the CPU, memory and disk lines the runner admission gate judges it against, where each came from, and the gate's verdict now | read | | |
| `set_machine_thresholds` | Change a machine's admission thresholds (partial: a number sets, null returns a field to its default) — `maxSessions` replaces the cores/memory formula; shared by every agent on the machine | write | yes | |
| `reset_machine_thresholds` | Remove every threshold override on a machine (back to the defaults and the session formula) | write | yes | |
| `get_instance_email_worker` | A worker-backed (Cloudflare) mail connection's state, pin, identities, bridge health, write-consent mode and named blockers (#1277); `enrollment_id` adds a secure enrollment's progress. No credential | read | | |
| `begin_email_worker_enrollment` | Open a SECURE enrollment: returns a console link where the owner types the bridge secret (#1277); the tool takes and returns no secret | write | yes | |
| `complete_email_worker_enrollment` | Server consumes the owner-entered secret, tests the bridge and stores the connection (#1277); `not_entered`, `probe_failed` (auth, protocol, bridge_unavailable) are distinct | write | yes | |
| `test_email_worker_connection` | Test a stored connection with its stored credential; refreshes contract version, identities and health (#1277) | write | yes | |
| `set_instance_email_worker_account` | Pin an instance to one worker-backed mail connection, or clear the pin (#1277) | write | yes | |
| `approval_status` | Where a change held by the account approval gate stands (#1268): status, the exact diff, expiry, audit events and what it answered; without an id, recent requests. Cannot approve or deny | read | | |
| `get_approval_gate` | The account approval gate: enabled, gated actions, expiry, pending count and the available actions (#1268). No credential | read | | |
| `set_approval_gate` | Enable the gate, set its actions and expiry; weakening an enabled gate is itself held for the owner's approval (#1268) | write | yes | |
| `get_instance_gmail_identity` | An instance's Gmail identity (#1279): the pinned verified send-as sender, inbound recipient scope, the account's live aliases with Google's verification status, write-consent mode and named blockers. No credential | read | | |
| `set_instance_gmail_identity` | Pin the verified sender and inbound scope an instance's Gmail uses (an unverified alias is refused; a missing one refuses to send), or clear it (#1279). Takes and returns no credential | write | yes | |
| `set_email_worker_identities` | Approve sender identities and the reply identity on a connection; a routed-only alias is refused (#1277) | write | yes | |
| `get_instance_terminal_session` | Saved Tmux-tab terminal target for one instance | read | | |
| `set_instance_terminal_session` | Save or clear that target; does not operate a terminal | write | yes | |
| `runner_node_forget_preflight` | Every alias and blocker before a machine registration is forgotten | read | | |
| `forget_runner_node` | Remove a disconnected machine's registrations after a preflight | destructive | yes | `forget_runner_node` |

### Coding (gated to `surfaces: ["coding"]`)

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `system_status` | **Deprecated alias** of `coding_diagnostics` (#1243) — same schema and result, plus a note; removed after 2027-01-18 | — | | |
| `coding_diagnostics` | Same picture, for debugging offline/stuck sessions | — | | |
| `coding_repos_list` | Repos registered on the instance + their sessions | — | | |
| `coding_engine_get` | Which coding CLI the instance opens sessions with and which model it runs; plus the model the last measured engine turn actually ran (#792) | read | | |
| `coding_engine_set` | Choose the instance's coding CLI and optionally pin its model (`--model` in the preset's own command). Next session only; a running one keeps its engine (#792) | write | yes | |
| `coding_engine_reauth` | Sign a coding engine back in from any device: runs its subscription login on the runner (Claude paste-code, Codex device-code) and relays the URL, code and result; never an API key. Resumes a run parked on sign-in (#881) | runtime | yes | |
| `coding_engine_install` | Install a coding CLI on the runner's machine, remotely: Grok from xAI's own installer, Claude/Codex/Gemini from npm — a fixed command per engine, never yours. `start` / `status` (with what the machine now has: installed, version, login, Grok's vendor) / `cancel`; sign the CLI in afterwards with `coding_engine_reauth` (#1156) | runtime | | |
| `coding_repo_add` | Add a repo as BOTH its local checkout (`path`) and its GitHub identity (from the checkout's origin, or asserted with `github_repo`) in one call; refused with nothing stored when either half is missing. With `clone: true` + `github_repo`, a missing or empty `path` is first cloned on the connected machine with its own git credentials — https, or SSH when https is refused and the machine has a key (`clone_protocol` pins one). A long clone runs in the background: a 202 `{cloning: true}` stores nothing, and repeating the call joins the same clone and binds it when done; lost/slow confirmation returns `outcome: unknown`, `coding_repos_list` polling guidance, and the exact same-argument retry | write | | |
| `coding_repo_mirror` | Put a repo on every connected machine of a coding instance so it can be repinned or moved: machines without a usable checkout get a background clone (that machine's own git credentials) and a `cloning` checkout; the rest are verified. Read each repo's `checkouts` in `coding_repos_list` afterwards (#1142) | write | | |
| `coding_repo_remove` | Detach a repo from a coding instance — the counterpart to `coding_repo_add`; stops any active engine on it first, and deletes no code; lost confirmation returns `outcome: unknown`; poll coding_repos_list and coding_sessions_list | destructive | yes | `coding_repo_remove` |
| `retarget_repository_binding` | Move an idle binding to its repository's new GitHub name in place after a rename (#1012): same numeric GitHub id only, verified through the owner's GitHub App; keeps id, instructions, sessions and timeline; refuses live/queued work; the machine's origin must already name the destination (never changed here); `dry_run` answers `{ready, changes, blockers}`; retries are idempotent; a stale version answers 412 | write | yes | |
| `coding_sessions_list` | All sessions, active and ended | — | | |
| `coding_session_capture` | Live terminal output + run state (LIVE sessions only — an ended one answers with an empty pane). A pane over the response budget is paged NEWEST FIRST (#1018): the default reply ends at the latest output; `before` = `panePage.olderBefore` walks back, `offset` = `nextOffset` walks forward; `paneRepresentation` explains `paneChars` vs `panePage.of`; `capturedAt` + `source: "live"` date it | — | | |
| `coding_timeline` | What a run is doing, cursored by `since_seq` — objective, each instruction driven, pane tails, outcome. Works on a finished run too | read | | |
| `coding_loop_trace` | The same live timeline/tool-call/terminal-tail feed as `coding_timeline`, addressed by `run_id` from `coding_loop_start` | read | | |
| `coding_terminal` | The stored terminal snapshots UNCUT, one per call, `before` walking back — the finished-run pane `coding_session_capture` can no longer read and `coding_timeline` only tails | read | | |
| `coding_session_open` | Open a repo's conversation, CONTINUING the last one (#408's four-day window); says which one it got | runtime | | |
| `coding_session_message` | Say something to the CLI on the runner node; wakes a sleeping repo instead of refusing | runtime | | |
| `coding_session_restart` | Restart the CLI, same session id | runtime | | |
| `coding_session_end` | End the session, stopping the CLI; lost confirmation returns `outcome: unknown`; poll coding_sessions_list before retrying | runtime | | |
| `coding_session_fresh` | End and start clean (no `--resume`); lost confirmation returns `outcome: unknown`; poll coding_sessions_list before retrying | runtime | | |
| `coding_instance_deploy_status` | Latest GitHub Actions workflow runs for a coding instance's registered repo; optionally filter by commit SHA | read | | |

### Autonomous loops

All six are always registered — the `coding_loop_*` tools live in the coding module but
sit outside its surface gate.

All six drive the **same** thing: the server's durable `agent_loop_runs` record, started
through `POST /v1/instances/:id/loop`. The `coding_loop_*` trio used to be a second,
in-memory orchestrator that ran up to 50 `/chat` + `/loop-decide` round trips inline with
no budget pool; #502 rewired it onto the durable path, so it now returns a run id
immediately instead of a whole transcript.

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `start_instance_loop` | **Deprecated alias** of `coding_loop_start` (#1243) — same schema, scope and result, plus a note; removed after 2027-01-18 | runtime | yes | |
| `check_instance_loop` | **Deprecated alias** of `coding_loop_status` (#1243) — same schema and result, plus a note; removed after 2027-01-18 | read | | |
| `continue_instance_run` | Carry a STOPPED run's objective onto a fresh run, briefed on what it already landed. Only after an ending with no verdict; reuses its repo and step cap, opens its own budget; `note` adds the owner's later instruction to the objective (#806) | write | yes | |
| `preview_instance_run_continue` | What a continue would CARRY FORWARD, before spending on it: whether the briefing is this run's, another run's or none at all, the note the new run would get, and the step cap it would be given. A run that cannot be continued still answers, with the refusal (#806) | read | | |
| `get_instance_loop_limits` | The iteration floor and ceiling every run on this instance is clamped into, plus the account ceiling they sit under (#820), and the objective cap in force (`maxObjectiveChars`, default 8,000, #854) | read | | |
| `set_instance_loop_limits` | Set that floor and ceiling — they bind whatever `max_iterations` a caller passes; omit everything to clear. An inverted pair is refused, not repaired. `max_objective_chars` sets the instance's objective cap (100–20,000; 0 = default 8,000) and, alone, leaves the iteration bounds as they are | write | yes | |
| `get_instance_loop_presets` | The saved objectives the loop form offers, and whose list it is (`instance` / `agent` / `default`) (#613) | read | | |
| `set_instance_loop_presets` | Replace the instance's own presets — the whole list; `[]` goes back to inheriting. An out-of-limit list is refused, not trimmed | write | yes | |
| `stop_instance_loop` | **Deprecated alias** of `coding_loop_stop` (#1243) — same schema and result, plus a note; removed after 2027-01-18 | write | no ([why](#tools-with-no-dry-run)) | |
| `coding_loop_start` | Same run, started for a coding instance — durable `request_id` receipts distinguish provisioning, started, queued, not_started and unknown; reuse the same key after a lost reply, or POLL it by `request_id` alone (#1071): `coding_loop_status` with `request_id`, or this tool with only `instance_id` + `request_id`; a call with no `instance_id` starts nothing and says how to poll. Client approval is outside the server; poll `coding_loop_status` before retrying. `repo_id` (from `coding_repos_list`) targets one repo of a multi-repo instance; omitted there, it is refused with the registered repo_ids (a single-repo instance needs none). The run lock and `queue_if_busy` are per repo | runtime | yes | |
| `coding_loop_status` | Status of that run from the server's record (`request_id` polls ONE start — its state and what it became, or `not_received` (#1071); omit `run_id` to list runs and start receipts; `cursor` / `starts_cursor` continue each listing stably, `offset` / `starts_offset` are the weaker legacy forms) | read | | |
| `coding_loop_stop` | Cooperative stop; omit `run_id` to stop the newest running one | write | no ([why](#tools-with-no-dry-run)) | |
| `coding_loop_queue` | The objectives queued behind the current run (`coding_loop_start` with `queue_if_busy`), FIFO — the top one starts automatically when the active run ends. `status: "all"` + `cursor` pages every entry ever queued with what became of it — a keyset cursor, stable while entries arrive; `offset` is the weaker legacy form (#1017) | read | | |
| `coding_loop_queue_cancel` | Withdraw a queued objective before it starts; only a pending entry can be withdrawn | write | no ([why](#tools-with-no-dry-run)) | |
| `coding_loop_queue_reorder` | Change which queued objective starts next (`to: next/last`, `before`/`after` an entry) without stopping the run in flight (#1097) | write | yes | |
| `coding_loop_lifecycle` | One objective's lifecycle — requested → queued/deduplicated/not started → admitted/deferred/cancelled/admission failed → run → run finished — by `request_id`, `queue_entry_id` or `run_id`, oldest first with a stable `seq` cursor; each event names its actor (`owner`, verified uid + claimed client, or `platform`); a deduplicated request reaches the objective it joined; `coverage`/`coverage_gaps` say whether the recorded history is whole, separately from paging's `complete`. Read-only; replays nothing (#1017) | read | | |
| `coding_fleet_history` | Your coding history across EVERY instance (or one), newest first and cursor-paged: what the picker chose and passed over (with reasons), what was queued, admitted, refused or deferred, and which of that became a real run. Filter by `instance_id`, `repo`, `issue`, `outcome`, `kind`, `since`/`until`. `summary` counts the whole range (attempts vs real runs, admission failures with no run); `coverage` states what is not recorded (older than an instance's ledger, rows with no recorded issue, retention, deployment). Read-only (#1335) | read | | |

### Triggers

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `list_instance_triggers` | List webhook/cron/connector-sync triggers | read | | |
| `list_trigger_actions` | The action vocabulary judged against ONE agent (`available` + why not) | — | | |
| `preview_instance_trigger` | Check a draft trigger before creating it: next run times, and what would be ignored | — | | |
| `create_instance_trigger` | Create one | write | yes | |
| `set_instance_trigger` | Change one that exists: on/off, cadence, name, config (#980) | write | yes | |
| `run_instance_trigger` | Fire one now | runtime | yes | |
| `list_instance_trigger_events` | Event history for a trigger | read | | |
| `delete_instance_trigger` | Delete it, plus its history and sync ledger | destructive | yes | `delete_instance_trigger` |

### Connector tools and grants

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `list_instance_tools` | Every tool the instance could run — built-ins as well as connector tools — with this instance's verdict (`allowed`, `scope`, `mutates`, `reach`, `disabled`, `reason`, `tier`, `invocableBy`) + input schemas. Read `mutates` for "does this change anything" (not `scope`) and `reach` for "does this leave the platform" (never the connector name). Pages by wire size (#1225): while `page.hasMore`, call again with `cursor: page.nextCursor` | — | | |
| `set_instance_tool` | Switch one tool on or off for this instance | write | yes | |
| `call_instance_tool` | Invoke a connector tool directly (`tool` + `input`) | write | no ([why](#tools-with-no-dry-run)) | |
| `connector_status` | Is a file connector connected, and is this deployment configured for it? | — | | |
| `list_instance_drive_files` | Files inside a granted Google Drive folder; `grant_id` required, a folder outside the grant is refused (#613) | read | | |
| `import_instance_drive_file` | Copy ONE Drive file into the instance knowledge base. Adds, never syncs (#613) | write | yes | |
| `import_instance_workdrive_file` | The same for Zoho WorkDrive — takes `resource_id`, not `file_id` (#613) | write | yes | |
| `list_instance_connector_grants` | Folders granted to this instance — the grant *is* the permission | — | | |
| `list_connectors` | Every connector this deployment knows, resolved for your account (configured / connected) | — | | |
| `sync_github_installations` | Bind the GitHub App installations this account controls but has no binding to yet (e.g. an org installed after the last Connect GitHub), with the exact reason for each it could not bind; `owner` checks one account, `check_only` binds nothing; never names an org you are not part of (#1081) | write | — | ✓ |
| `list_instance_connectors` | What THIS agent may do with each connector, with the refusal sentence when it may not | — | | |
| `list_instance_connector_consents` | Stored write-consent modes (`ask` / `always`) for this instance; absence means off | — | | |
| `set_instance_connector_consent` | Grant or revoke a connector's WRITE consent on one instance | write | yes | |
| `list_mcp_presets` | First-party MCP servers this deployment knows, as prefilled URLs | — | | |
| `list_instance_mcp_grants` | Which remote MCP tools, on which endpoints, this agent may call | — | | |
| `set_instance_mcp_grant` | Grant or revoke one remote tool on one endpoint (`*` = every non-destructive one) | write | yes | |
| `test_instance_mcp_server` | Contact a remote MCP endpoint and report what this agent could actually call | runtime | yes | |
| `list_instance_mcp_input_requests` | Outbound MCP calls paused because the server asked the person for more | — | | |
| `answer_instance_mcp_input_request` | Answer (retrying the remote call) or cancel a paused ask | runtime | yes | |
| `list_instance_mcp_accounts` | Which of your accounts on one MCP endpoint this instance uses: `pinned`, what a call `resolves` to, and `blocked` when it would use none | — | | |
| `set_instance_mcp_account` | Pin the instance to one connected account on an endpoint, or clear the pin with an empty `account_id`; answers with the row read back | write | yes | |
| `grant_instance_connector_folder` | Grant a folder (folders only; files refused server-side) | write | yes | |
| `delete_instance_connector_grant` | Revoke a grant | destructive | yes | `delete_instance_connector_grant` |
| `list_http_profiles` | List your named HTTP credential profiles — metadata, origins, secret version, bindings; never a secret (#1123) | read | | |
| `get_http_profile` | Read one HTTP credential profile's metadata and bindings; never the secret (#1123) | read | | |
| `test_http_profile` | Storage-test a profile: secret present and decryptable, origins, bindings — no network, no part of the secret (#1123) | read | | |
| `create_http_profile` | Create a named HTTP credential profile; the secret is encrypted at rest and never returned again (#1123) | write | yes | |
| `update_http_profile` | Change a profile's name, description or allowed origins — never the secret (#1123) | write | yes | |
| `rotate_http_profile_secret` | Replace a profile's secret; every bound instance uses the new one, `secret.version` increments (#1123) | write | yes | |
| `delete_http_profile` | Delete a profile and every binding to it (#1123) | destructive | yes | `delete_http_profile` |
| `list_instance_http_bindings` | The HTTP credential profiles one instance may use, by binding name — never a secret (#1123) | read | | |
| `bind_http_profile` | Let an instance use one of your profiles under a binding name (#1123) | write | yes | |
| `unbind_http_profile` | Remove a binding; the profile is kept (#1123) | write | yes | |
| `calendar_connection_status` | Is Google Calendar connected and does the stored credential still work (checked live: ok / not_connected / revoked), how many calendar grants depend on it — never a credential (#1313) | read | | |
| `list_instance_calendar_grants` | One instance's granted Google calendars, with the stable grant ids (#1313) | read | | |
| `grant_instance_calendar` | Grant one instance ONE exact calendar, verified against Google with the owner's connection first; read-only reach, `primary` refused (#1313) | write | yes | |
| `revoke_instance_calendar_grant` | Revoke one instance's calendar grant by id (#1313) | destructive | yes | `revoke_instance_calendar_grant` |
| `discord_bot_status` | Is a Discord bot connected, does its token still work (checked live), which bot, how many grants depend on it — never the token (#1132) | read | | |
| `connect_discord_bot` | Connect or rotate the Discord bot token, verified with Discord first; a different bot revokes old grants; never returned (#1132) | write | yes | |
| `disconnect_discord_bot` | Remove the bot token and every Discord channel grant on every instance (#1132) | destructive | yes | `disconnect_discord_bot` |
| `list_discord_guilds` | The Discord servers the connected bot is in (#1132) | read | | |
| `list_discord_channels` | The text/announcement channels the bot can see in one server (#1132) | read | | |
| `list_instance_discord_grants` | One instance's granted Discord channels, with the stable grant ids its Discord tools take (#1132) | read | | |
| `grant_instance_discord_channel` | Grant one instance one channel, or with `guild_id` a whole server (every text channel the bot can see, new ones included, #1703), checked with the bot first; a re-grant returns the same id; `purpose: release_notes` grants release notes only, no Discord tools needed (#1132, #1218) | write | yes | |
| `revoke_instance_discord_grant` | Revoke one instance's channel grant by id (#1132) | destructive | yes | `revoke_instance_discord_grant` |
| `create_discord_channel` | Create a text channel or category with the owner's bot, optionally under a category by name; needs Manage Channels (#1625) | write | yes | |
| `update_discord_channel` | Rename a channel, change its topic or move it between categories; a rename updates the grants' names (#1625) | write | yes | |
| `delete_discord_channel` | Delete a channel and revoke every grant of it on all the owner's instances (#1625) | destructive | yes | `delete_discord_channel` |
| `list_discord_members` | Members of one server (id, username, display name, nickname), searched by name; needs the Server Members Intent (#1633) | read | | |
| `get_discord_channel_access` | Who can see a channel: its overwrites for @everyone, roles and members, with names (#1633) | read | | |
| `set_discord_channel_member_access` | Give one member access to a channel, or remove their own access; needs Manage Roles (#1633) | write | yes | |
| `sort_discord_category` | Sort a category's text channels by name (natural order); only positions change, voice channels are left alone; needs Manage Channels (#1702) | write | yes | |
| `get_instance_release_notes` | Who receives an instance's release notes: its own setting, the account default, and each granted Discord/Slack channel marked `selected` (#1217) | read | | |
| `set_instance_release_notes` | Turn an instance's release notes on/off (null = follow the account) and choose which granted channels receive them; an ungranted grant id is refused (#1217) | write | yes | |
| `send_test_release_note` | Post a test release note to one channel granted to the instance (#1217) | write | yes | |
| `list_release_note_deliveries` | Every queued release note, newest first (pages of ≤50 over 90 days): state, reason, destination name, permalink, workflow and deploy-job evidence, attempt history; never a credential (#1348) | read | | |
| `retry_release_note_delivery` | Re-queue a FAILED release note once the cause is fixed, after rechecking grant, bot, gate and same-SHA evidence; sent, uncertain, cancelled and expired rows are refused (#1348) | write | yes | |
| `reconcile_release_note_delivery` | Settle an uncertain send: mark it delivered with its permalink, abandon it, or (duplicate risk, confirmed) send once more (#1348) | destructive | yes | `reconcile_release_note_delivery` |
| `slack_bot_status` | Is a Slack bot connected, does its token still work (checked live), which workspace, how many grants depend on it — never the token (#1217) | read | | |
| `connect_slack_bot` | Connect or rotate the Slack bot token (xoxb-), verified with Slack first; another workspace's bot revokes old grants; never returned (#1217) | write | yes | |
| `disconnect_slack_bot` | Remove the Slack bot token and every Slack channel grant on every instance (#1217) | destructive | yes | `disconnect_slack_bot` |
| `list_slack_channels` | The public/private channels the Slack bot can see, with `isMember` (#1217) | read | | |
| `list_instance_slack_grants` | One instance's granted Slack channels, with their stable grant ids (#1217) | read | | |
| `grant_instance_slack_channel` | Grant one instance one Slack channel, checked with the bot first; a re-grant returns the same id (#1217) | write | yes | |
| `revoke_instance_slack_grant` | Revoke one instance's Slack channel grant by id (#1217) | destructive | yes | `revoke_instance_slack_grant` |
| `get_instance_connector_account` | Which of your accounts the instance uses per connector (e.g. Gmail): `pinned`, what a call `resolves` to, and `blocked` when it would use none | read | | |
| `set_instance_connector_account` | Pin the instance to one connected account; answers with the row read back. A blank `account_id` is refused — it never clears a pin | write | yes | |

### Secure input (one-time ephemeral secrets)

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `secure_input_request` | Request a secure input from the instance owner (e.g., auth code, OTP, password). Owner submits the plaintext via console UI; agent receives an opaque request ID and metadata only — never the secret. The plaintext is envelope-encrypted at rest and deleted immediately after one-shot consumption | write | yes | |
| `secure_input_status` | Check whether the owner has supplied the secure input — returns pending/ready/consumed/expired status, and once ready `length`, `empty` and `hasLeadingTrailingWhitespace` (metadata only, never the plaintext, #966) | read | | |
| `secure_input_inject` | Type a ready tmux secure input into the named session (`target`) and optionally press Enter (`submit`, default true) — VERIFIED on the pane. Answers `delivered` / `reason` / `consumedValue`; an unverified delivery is cleared, not submitted, and NOT consumed. Never returns the value (#966). Not for `sudo`: a masked prompt cannot be confirmed — use `secure_input_sudo` (#1131) | runtime | yes | |
| `secure_input_sudo` | Run the command a `sudo` secure input was created for (`secure_input_request` `destination_scope: "sudo"` + `command` argv) as root on the instance's machine, the owner's stored password delivered to sudo's stdin by the runner — NEVER typed into a pane. The owner approved that exact command in the console with the value; this takes no command of its own. `delivered:true` only when sudo exits 0 (then the value is spent); any failure — wrong password, a command sudo's policy refuses, a timeout, a runner unreachable or too old — returns `reason` (sudo's words, value cut out), `exitCode`, bounded output, leaves the request `ready` and is never retried automatically (#1131) | runtime | yes | |

### Agent-to-agent

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `list_supervision` | Agents a supervisor oversees | read | | |
| `create_supervision` | Put one agent in charge of another (loop/depth/fan-out checked) | write | yes | |
| `set_supervision_enabled` | Pause or resume a link — the reversible form of the delete below, keeping the label, the budget defaults and the owner's standing direction | write | | |
| `delete_supervision` | Remove a supervision link — silent afterwards: the supervisor stops reaching that subordinate rather than erroring | destructive | yes | `delete_supervision` |
| `list_connections` | Event connections leaving an instance | read | | |
| `create_connection` | Route an emitted fact to another agent (the pump) | write | yes | |
| `set_connection_enabled` | Pause or resume a connection, keeping its routing filter, target pipeline and delivery history | write | | |
| `list_connection_deliveries` | The pump's outbox: what delivered, what is queued for retry, what died (account-wide) | — | | |
| `replay_connection_delivery` | Re-arm one dead delivery so the consumer runs | runtime | yes | |
| `delete_connection` | Delete an edge for good — its filter and delivery history go with it | destructive | yes | `delete_connection` |

### Repo Chat (gated to `surfaces: ["repo"]`)

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `ingest_repo` | Index a GitHub repo into the instance's vector store (call again to add another, or same URL to re-index) | write | yes | |
| `ingest_repo_status` | Indexed repos + per-repo progress | — | | |
| `remove_repo` | Remove one repo, or all | write, or destructive when removing all | yes | `remove_all_repos` (only when removing all) |

### Apply (gated to `surfaces: ["apply"]`, except `update_profile`)

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `upload_resume` | Upload/replace the résumé, or re-parse the one on file | write | yes | |
| `apply_to_job` | Start a `JOB_APPLY` application (#1062: supported): the agent fills and SUBMITS at the job URL from the Profile and stored résumé; a refused start (no runner, no résumé, one already running) is an `Error:` | destructive | | |
| `get_profile` | Read the structured candidate Profile + Job Preferences | — | | |
| `get_apply_tips` | Learned per-ATS tips | — | | |
| `update_profile` | Update Profile fields (string fields only) — always registered | write | yes | |

### Observability and account reads

| Tool | Purpose | Scope | Dry | Confirm |
|---|---|---|---|---|
| `agent_trace` | The primary debug tool — time-ordered timeline of chat turns, apply steps, tool calls, failures | — | | |
| `list_errors` | Persisted platform failures (`scope: "all"` is admin-only); `instance_id` / `run_id` read one verified instance or run exactly (#1085); `request_id` the rows one API request wrote — its `X-Request-Id`, or a call's `apiRequestId` (#1135) | — | | |
| `error_summary` | The same failures GROUPED by signature — what is recurring, and for how long. The write-side collapse bucket is one hour, so a warning firing for days is ~24 rows a day in the flat feed | — | | |
| `telemetry_health` | Whether platform telemetry is reaching its stores: per sink (`error_log`, `agent_events`, `admin_audit_log`, `mcp_audit`) what the primary store refused and is spooled for replay (`pending`), what replay gave up on (`dead`), what was lost outright in the last 30 days, and the per-minute drain's last receipt. `complete` only when all are zero. Admin only (#1084). |
| `admin_mcp_audit` | Every account's MCP tool-call audit events (or one account's with `user`), newest first, with the same cursor, `tool` and `receipt` filters and `coverage` as `mcp_audit_log`. Admin only (#1090) | — | | |
| `admin_action_audit` | The admin-action audit log (who changed what, before/after `detail` redacted on read), walked newest-first by cursor across the whole log; filter by actor, action, target and time. Admin only (#1090) | — | | |
| `list_feedback` | What the owner said went wrong, anchored to the turn — pair the `trace_id` with `agent_trace` | — | | |
| `resolve_feedback` | Triage one row: status + the `issue_url` it became | write | yes | |
| `record_instance_feedback` | File what the owner said went wrong, in their words — marked as filed over MCP; the body is never editable (#613) | write | yes | |
| `delete_feedback` | Permanently delete one row ("delete my data") — `resolve_feedback` `dismissed` keeps it instead | destructive | yes | `delete_feedback` |
| `instance_activity` | Append-only instance activity log | — | | |
| `list_pipeline_runs` | Declarative-pipeline runs with counts | — | | |
| `get_instance_pipeline` | Read back a single stored pipeline definition (with validity) | — | | |
| `mcp_server_info` | Server version, MCP protocol metadata, and deterministic platform catalog revision/count and optional deployment metadata | — | | |
| `mcp_audit_log` | This account's MCP write/runtime/dry-run/denied events, newest first; `cursor` pages the whole 90-day ledger, `tool` filters, `receipt` finds the events for one event/run/queue/session id (#1016), `request_id` + `session_id` find what one MCP request did after a lost reply (#1038) | read | | |
| `whoami` | Which account you are connected as — id, login, sign-in provider, email (Google only), roles, createdAt, token expiry | — | | |
| `platform_health` | Read-only diagnostic (#198): per-component verdict — gateway, auth, state, runner, coding_loop, connectors.github — with live probe latency and this session's recent p50/p95/p99 per stage; works without a session; the same report is public at `/status` | — | | |
| `billing_status` | Free vs Pro, paywall enforcement | — | | |
| `usage_summary` | Token usage + estimated cost by agent/model/activity | — | | |
| `usage_drivers` | What drives spend — top instances, models, phases, objectives, days; retries, duplicates, cache share, estimated savings opportunities — or (`view: savings`) a baseline window against the current one, per objective (#1040) | — | | |
| `keys_status` | Which providers have a BYOK key — **names only** | — | | |
| `verify_provider_key` | Verify a stored `anthropic` or `cloudflare` key LIVE (#1343) — the console's Verify button: one four-token provider request. A pass returns `{ok:true}` and lifts an automatic-run pause on that key; a provider refusal returns the classified body (`error`, `failureClass`, `remedy`), not `API 400`. `write` scope; takes `dry_run`. | — | | |
| `email_status` | Gmail configured/connected | — | | |
| `get_budget_limits` | Effective daily AI-spend ceilings, which tier each came from, 24h consumption, and distance to limit | — | | |
| `set_budget_limits` | Patch per-account budget limits — the two daily ceilings plus the four per-tree/loop knobs and the daily spend alert (#1040); omitted fields keep their stored value, null clears an override; returns re-resolved effective limits | write | yes | |
| `inbox` | Everything waiting on you across every instance, with kind, urgency and the console route where it is answered; `complete:false` when a source failed (#1640) | — | | |
| `inbox_triage` | Mark one coder question or parked run New, Discussed or Deferred (optional defer-until) and as needing a computer; your own bookkeeping, answers and hides nothing (#1697) | write | yes | |
| `list_notifications` | The account notification feed, newest first, with `unreadCount` — what your agents and runs have been telling you (#613) | — | | |
| `mark_notification_read` | Mark one notification read by id; fails for an id that is not yours rather than reporting success | write | yes | |
| `mark_all_notifications_read` | Mark every unread notification read, account-wide | write | yes | |
| `get_account_preferences` | Account-wide timezone, notification mutes/instance scope, voice and translation defaults, plus the type and language vocabularies a write needs | — | | |
| `set_account_preferences` | Patch preferences by section — omitted sections keep their stored value; `notifications` replaces its section; an invalid timezone or unknown type is rejected | write | yes | |
| `get_account_operator_manual` | Read your account-level operator manual, shown first on every instance you run (#1238) | read | | |
| `set_account_operator_manual` | Replace your account-level operator manual (max 16000 chars); every instance shows it on its next read, no resync (#1238) | write | yes | |
| `apply_account_coding_default` | Apply the saved account coding default to reachable idle coder sessions; skips running, queued, busy, offline, already-default, and explicitly overridden coders, and any whose machine cannot run the default engine (engine-unavailable / runner-outdated) | runtime | yes | |

### Tools with no dry run

`dry_run` is how a caller — usually a model — finds out what a call would do without
doing it. Every mutating tool offers one except these four, and the reason in each case
is that a preview here would be *less* informative than something that already exists:

| Tool | Why not | Read this instead |
|---|---|---|
| `call_instance_tool` | A generic invoker. What the call does is decided by the connector registry in `workers/api`, which this Worker cannot see. Its preview could only echo your own `tool` and `input` back — a safety check that knows nothing about the side effect it is previewing. | `list_instance_tools` — the registry's own verdict (`allowed`, `scope`, `mutates`, `reach`, `disabled`, `reason`, `tier`, `invocableBy`) plus the input schema, as a read. |
| `stop_instance_loop` | Deprecated alias of `coding_loop_stop` (#1243), so its reasoning: fully described by `run_id`; stopping is the safe direction — cooperative, the in-flight step settles its own spend. | `coding_loop_status` — the objective, steps taken and stop reason for the run you are about to stop. |
| `coding_loop_stop` | The same cancel through the same route, under the coding name (#502) — so it inherits the same argument. | `coding_loop_status` — the run's step count, stop reason and budget pool. |
| `apply_to_job` | Its destructive scope is the caller's delegation for an autonomous third-party submission, so it has neither a fill-only branch nor a confirmation string. | `get_profile`, the stored résumé and `agent_trace` — what it will submit from. A fill without submitting is `POST /v1/instances/{id}/apply` with `dryRun: true`. |

All four carry that reasoning in a comment above their registration, and
`instance-tools/contract.test.ts` lists them, so the set moves only deliberately.

## Not exposed via MCP

See [`AGENTS.md`](./AGENTS.md#not-supported-via-mcp) for the verified list and why.

## Local development

```bash
pnpm --filter proagentstore-mcp dev        # wrangler dev
pnpm --filter proagentstore-mcp typecheck
pnpm --filter proagentstore-mcp deploy
npx vitest run workers/mcp                 # from the repo root
```

Deploys run from CI on push to `main` (see `.github/workflows/`), not from a laptop.

Application Runner full tool access is a separate opt-in from escalation and auto-submit: read `toolAccessDisclosure`, preview `settings.toolAccess: "full"` with `dry_run`, then send `confirm_full_browser_tools: "full_playwright_v1"`. Unsafe native code can access machine files, processes and network, bypass masking/domain/no-submit controls, and is not a sandbox. The API records owner/instance/time acceptance. Guarded mode clears acceptance and invalidates queued full-tool runs; active runs retain their frozen policy until stopped. See [the browser tool access contract](../../platform-docs/mcp.md#application-runner-browser-tool-access).
