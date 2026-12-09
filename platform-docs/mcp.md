---
description: "Connect MCP clients to ProAgentStore, choose account or instance endpoints, and understand authentication, tools, and consent."
---

# ProAgentStore MCP

ProAgentStore is MCP-first. Agents should operate account state through the official MCP server instead of scraping the UI or calling private APIs directly.

Remote MCP endpoint:

```text
https://mcp.proagentstore.online/mcp
```

Human and AI docs:

```text
https://proagentstore.online/docs/mcp/
https://proagentstore.online/llms.txt
https://proagentstore.online/.well-known/mcp-server.json
```

In-repo references, kept next to the code they describe:

- [`workers/mcp/README.md`](https://github.com/ProAgentStore/platform/blob/main/workers/mcp/README.md)
  — every tool, by category, with its scope, `dry_run` support, and `confirm` value.
- [`workers/mcp/AGENTS.md`](https://github.com/ProAgentStore/platform/blob/main/workers/mcp/AGENTS.md)
  — the behavioural contract for a calling agent: rules, workflow recipes, and what is
  deliberately not available.
- [`workers/mcp/CLAUDE.md`](https://github.com/ProAgentStore/platform/blob/main/workers/mcp/CLAUDE.md)
  — for work inside the worker itself: bindings, code layout, how to add a tool.

## Use It Now

Codex:

```bash
codex mcp add proagentstore --url https://mcp.proagentstore.online/mcp
codex mcp list
# If the server shows "Not logged in":
codex mcp login proagentstore
```

Claude Code:

```bash
claude mcp add --transport http proagentstore https://mcp.proagentstore.online/mcp
claude mcp list
```

Generic MCP client:

```bash
npx mcp-remote https://mcp.proagentstore.online/mcp
```

First-party local `npx` proxy:

```bash
npx @proagentstore/cli mcp
```

## Project Config

Use `.mcp.json` for MCP clients that support project-local config:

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

Use `.codex/config.toml` for Codex project-local config in trusted repos:

```toml
[mcp_servers.proagentstore]
url = "https://mcp.proagentstore.online/mcp"
tool_timeout_sec = 120
default_tools_approval_mode = "prompt"
```

For stdio-only MCP clients, use the published CLI as the local proxy:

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

## Pinned To One Instance

When a client will drive one instance for the whole life of the connection, connect it to
that instance's own URL:

```
https://mcp.proagentstore.online/mcp/i/<instance_id>
```

Same OAuth and token lifetime as `/mcp`; a different `tools/list`. A pinned session publishes
the instance's **own** tools under their real names, with their real field names as the input
schema and **no `instance_id` argument** — `github_read_issue {repo, number}` instead of
`call_instance_tool {instance_id, tool, input}` — plus three fixed tools:

| Tool | What it does |
|---|---|
| `chat` | Send a message to the pinned instance and get its reply (`runtime`; takes `dry_run`). |
| `guide` | The instance's connection guide, plus the tools this session did *not* register and why. |
| `messages` | Recent messages, paged with `before` / `limit` like `instance_messages`. |

None of the platform-wide tools are registered on a pinned session; a client that wants them
connects to `/mcp` as before. Only tools the instance may run **and** that
`call_instance_tool` could reach are registered — chat-only tools are listed by `guide` instead.
Annotations follow each tool's own policy row (`readOnlyHint` is true exactly when the tool
does not mutate). The pin is a routing hint, never a grant: an instance that is not yours
registers a single tool, `pinned_instance_unavailable`, and every call still passes the API's
owner check and the live tool policy, so a tool the owner switches off is refused whatever
the session still lists. Get the id from `my_instances` on `/mcp`.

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

## Agent Rules

```md
Use ProAgentStore only through the configured MCP server.

Do not use the web UI.
Do not call REST/GraphQL/private APIs directly.
First inspect available MCP tools/resources.
Prefer read-only tools unless the task explicitly requires changes.
Confirm before destructive actions.
```

## What `initialize` Answers

- `serverInfo.version`: `0.1.237`

That is the same value the published MCP-registry manifest (`server.json`) carries, and both
are read from one constant — `MCP_SERVER_VERSION` in `workers/mcp/src/server-version.ts` —
because two hand-typed literals had never agreed. It moves when the **served surface**
changes: the set of registered tool names, a tool's input schema, its annotations, which
tools declare an `outputSchema`, or the `instructions` below. It deliberately does not move
for a reworded tool description or a change inside a handler. The constant's own comment is
the full rule, and `pnpm docs:drift` fails if these three statements of it disagree.

Alongside `serverInfo`, the server returns an `instructions` string. MCP sends it once, at
`initialize`, and a host presents it to the model beside every tool's own description — so it
is where guidance that applies **across** tools belongs, rather than being repeated into 135
descriptions.

ProAgentStore's says six things, in this order, because the first 512 characters are the
part a host is most likely to keep:

1. **Get an id first.** Almost every tool acts on one agent instance. `my_instances` lists
   the ones you already run; `list_agents` is the public catalogue and `subscribe_agent`
   creates an instance from it.
2. **Use the exact input schema.** Argument names are `snake_case`; opaque ids, task ids,
   session ids, job keys, node names and cursors are copied from previous tool results.
3. **Check instance tools before driving the terminal.** An instance's own connector tools
   are one level down: `list_instance_tools` names them (GitHub, HTTP, search connectors,
   memory, files, knowledge) and `call_instance_tool` invokes one. Check there before
   reaching for `coding_session_message`.
4. **Debug with `agent_trace` first**, then `instance_messages` or `list_errors` for detail;
   `usage_summary` reports spend.
5. **The annotations are accurate**, a state-changing tool takes `dry_run`, and the
   `confirm` + `destructive`-scope refusals below are real and cannot be argued past.
6. **Pin when you already know the instance.** `/mcp/i/<instance_id>` publishes only that
   instance's own tools, with no `instance_id` argument, plus `chat`, `guide` and `messages`.
   For several instances of one agent type, `/mcp/t/<agent_slug>` publishes the type's tools,
   each with an `instance_id` argument.

Parameter schemas are exact. Use the `snake_case` names from `tools/list`; do not translate
them to camelCase or wrap arguments in extra objects. IDs, session IDs, task IDs, job keys,
runner nodes, cursors, and confirmation strings are opaque values copied from previous tool
results. JSON booleans are booleans (`true` / `false`), not strings. For `call_instance_tool`,
first call `list_instance_tools { instance_id, allowed_only: true, schemas: true }`, then pass
`tool` as the exact nested name and `input` as exactly that nested schema's argument object.

The string itself is `SERVER_INSTRUCTIONS` in `workers/mcp/src/tool-metadata.ts`, and it is
served verbatim — alongside `PLATFORM_GUIDE` — at `GET https://mcp.proagentstore.online/surface`
(no auth; also readable from `/console/tools`). A client that ignores it loses nothing but
the ordering; nothing here is enforcement.

## Auth

Two authentication paths resolve to the same ProAgentStore session:

- **OAuth 2.1 + PKCE** (default). The client discovers `/authorize` and `/token`, and may
  register dynamically at `/register`. PKCE `S256` is mandatory — a request without a
  `code_challenge` is rejected, and plain PKCE is disabled. The consent page delegates to
  ProAgentStore's own GitHub or Google sign-in, and the callback is bound to the browser
  that started the flow. Access tokens live 24 hours.
- **A per-call `token` argument**. Every authenticated tool accepts an optional PAGS
  session token. This bypasses the OAuth grant, so it carries no scope set — the default
  grant applies. It **is** audited: the token is a signed session, and the audit subject is
  the `uid` inside it, so a scripted mutation appears in `mcp_audit_log` exactly as an OAuth
  one does. (Until #702 it did not: supplying `token` erased the subject and the call wrote
  no row at all, mutating or not.) Prefer OAuth unless you are scripting.

## Auth Scopes And Safety

OAuth connections can be scoped to:

- `read`
- `write`
- `runtime`
- `destructive`

If a client does not request a ProAgentStore-specific scope, or only requests standard OAuth/OIDC scopes such as `openid email profile`, ProAgentStore grants the default set `read write runtime`. **`destructive` is never granted by default**, so delete- and overwrite-style tools cannot run on a plain browser sign-in. Use `read` only for inspection agents. Set `MCP_READ_ONLY=1` on the MCP worker to force server-wide read-only mode — every non-`read` scope assertion is then denied regardless of the grant.

Mutating tools support `dry_run: true` where useful. It returns the call that would have been made (`{dryRun, tool, action, wouldDo}`), is audited, and changes nothing. The dry-run branch runs after the permission check, so a dry run of a tool you lack scope for still denies.

Destructive or overwrite-style tools require an exact `confirm` value. By convention the value is the tool's own name; `remove_repo` is the exception:

- `write_agent_file`: `confirm: "write_agent_file"`
- `batch_write_agent_files`: `confirm: "batch_write_agent_files"`
- `unregister_instance_runtime`: `confirm: "unregister_instance_runtime"`
- `forget_runner_node`: `confirm: "forget_runner_node"`
- `purge_web_extract_capture`: `confirm: "purge_web_extract_capture"`
- `cancel_instance_task`: `confirm: "cancel_instance_task"`
- `delete_instance_task`: `confirm: "delete_instance_task"`
- `delete_connection`: `confirm: "delete_connection"`
- `delete_agent_task`: `confirm: "delete_agent_task"`
- `cancel_instance`: `confirm: "cancel_instance"`
- `delete_instance_knowledge`: `confirm: "delete_instance_knowledge"`
- `delete_instance_memory`: `confirm: "delete_instance_memory"`
- `delete_instance_file`: `confirm: "delete_instance_file"`
- `delete_instance_trigger`: `confirm: "delete_instance_trigger"`
- `clear_instance_messages`: `confirm: "clear_instance_messages"`
- `delete_instance_message`: `confirm: "delete_instance_message"`
- `resync_instance_personality`: `confirm: "resync_instance_personality"`
- `coding_repo_remove`: `confirm: "coding_repo_remove"`
- `delete_instance_connector_grant`: `confirm: "delete_instance_connector_grant"`
- `delete_http_profile`: `confirm: "delete_http_profile"`
- `disconnect_discord_bot`: `confirm: "disconnect_discord_bot"`
- `revoke_instance_discord_grant`: `confirm: "revoke_instance_discord_grant"`
- `delete_discord_channel`: `confirm: "delete_discord_channel"`
- `revoke_instance_calendar_grant`: `confirm: "revoke_instance_calendar_grant"`
- `disconnect_slack_bot`: `confirm: "disconnect_slack_bot"`
- `revoke_instance_slack_grant`: `confirm: "revoke_instance_slack_grant"`
- `reconcile_release_note_delivery`: `confirm: "reconcile_release_note_delivery"`
- `delete_supervision`: `confirm: "delete_supervision"`
- `delete_feedback`: `confirm: "delete_feedback"`
- `delete_agent`: `confirm: "delete_agent"`
- `delete_agent_knowledge`: `confirm: "delete_agent_knowledge"`
- `set_agent_capabilities`: `confirm: "set_agent_capabilities"`
- `set_agent_state`: `confirm: "set_agent_state"`
- `chat_with_my_agent`: `confirm: "chat_with_my_agent"`
- `create_agent_version`: `confirm: "create_agent_version"`
- `rollback_agent_version`: `confirm: "rollback_agent_version"`
- `execute_agent_builder_plan`: `confirm: "execute_agent_builder_plan"`
- `runner_restart`: `confirm: "runner_restart"`, and only with `force: true` (#1032)
- `coding_branch_integrate`: `confirm: "coding_branch_integrate"` (#1700)
- `coding_branch_delete`: `confirm: "coding_branch_delete"` (#1700)
- `coding_stash_drop`: `confirm: "coding_stash_drop"` (#1701)
- `coding_run_abandon`: `confirm: "coding_run_abandon"` (#1709)
- `coding_worktree_discard`: `confirm: "coding_worktree_discard"` (#1709)
- `coding_worktree_publish`: `confirm: "coding_worktree_publish"` (#1717)
- `migrate_legacy_applications`: `confirm: "migrate_legacy_applications"`, only for a real run (`dry_run: false`, destructive scope). The dry run is the default and changes nothing (#1772).
- `remove_repo`: `confirm: "remove_all_repos"`, and only when removing **all** indexed repos

### Application Runner escalation

`get_application_runner_settings` returns the effective `escalationLevel`, local browser
`model` and `reasoningEffort`. `set_application_runner_settings` patches those same fields
inside `settings`; omitted fields stay unchanged. For example, preview
`{ instance_id, settings: { escalationLevel: "balanced" }, dry_run: true }`, then send the
same change without `dry_run`. Read the settings back to verify the saved policy.

- `conservative` (default): ask the owner about model-assessed minor and major judgments.
- `balanced`: delegate minor judgments and ask about major judgments.
- `autonomous`: delegate both levels. Unknown personal facts remain unresolved.

The model assesses meaning and risk using current page evidence and authorized owner
sources. These levels do not change submission authorization, Stop, credential-origin or
source permissions. Settings are frozen for each run; balanced and autonomous require
CLI 0.4.220 or newer. Changing the local browser model does not change the cloud supervisor.

### Application Runner browser tool access

Read `get_application_runner_settings` before changing access: its `toolAccessDisclosure`
contains the current risk revision and text. `toolAccess: "guarded"` is the default.
`toolAccess: "full"` exposes the installed Playwright MCP tool set, including unsafe code
that can access machine files, network and processes. It is **not a sandbox**. Full tools
may bypass website restrictions, screenshot masking and no-submit intent, and can perform
unintended real actions through signed-in accounts. Stop cannot undo completed actions.

Preview with `{ instance_id, settings: { toolAccess: "full" }, dry_run: true }`. After the
owner explicitly accepts the disclosure, save with
`{ instance_id, settings: { toolAccess: "full" }, confirm_full_browser_tools: "full_playwright_v1" }`.
The API records the acceptance revision, owner, instance and time in the read-only
`toolAccessAcceptance`; callers cannot forge that record. Read the saved settings back.
Full access requires CLI 0.4.221 or newer and is frozen with its acceptance in each run.

This acceptance is independent of the Jobs app's auto-submit rule; changing
browser tool access never enables standing auto-submit. Nevertheless, auto-submit off or
fill-only instructions cannot guarantee no real actions when full tools are enabled.
To disable full tools, save `{ settings: { toolAccess: "guarded" } }` with the instance ID.
This clears acceptance and invalidates queued full-tool runs. Active runs keep their frozen
access until stopped; enabling full tools again requires new acceptance.

### Tool annotations

`tools/list` publishes an `annotations` object on every tool. It is the one safety signal a
host reads **before** it calls anything — scopes, `dry_run` and `confirm` all speak at call
time, and by then the host has already decided whether to ask the user.

| Hint | Published | What it means here |
|---|---|---|
| `readOnlyHint` | declared | `true` on a tool that only reads. `false` on everything else. |
| `destructiveHint` | declared | `true` on a tool that may perform a destructive update — every `runtime` and `destructive` tool. `false` on reads and on additive writes. |
| `idempotentHint` | omitted | ProAgentStore has no notion of idempotency to report, so any value would be a guess. |
| `openWorldHint` | omitted | There is no per-tool record of which tools reach an external system. |

The two published hints are **derived, not hand-maintained per tool**.
`workers/mcp/src/tool-metadata.ts` classifies every tool `read` / `write` / `runtime` /
`destructive` in one table, and `annotationsFor()` maps that classification onto the two
hints. The classification is then derived **back out of the handlers** by `index.test.ts`,
which drives all 452 tools under two different scope sets and reads the required scope out
of each refusal — so a tool announced read-only that enforces a write gate fails the build
rather than reaching a host. `conformance.test.ts` asserts the same thing against a real
`tools/list` response.

Both spec defaults for the omitted pair (`idempotentHint` false, `openWorldHint` true) err
on the cautious side, so leaving them out costs a host nothing. Declaring a guess would cost
it exactly what the annotations are for.

Use `mcp_audit_log` to inspect recent MCP write, runtime, dry-run, denied, and destructive tool events for the authenticated account. Every event records the JSON-RPC `requestId` and the `mcpSessionId` of the call that wrote it, so a client whose reply was lost can pass `request_id` + `session_id` to find out what that call did (#1038). Every event also records the `apiRequestId` — the `X-Request-Id` its platform API calls carried — and `api_request_id` finds the call by it (#1743): the id a coordinator decision's linked call in `coding_loop_trace` names. It is a different id from the JSON-RPC `request_id`, and the two filters never answer for each other. Writes that cannot confirm their outcome in time answer `outcome: "unknown"` with a `poll` tool to settle it, never a failure they may not have had. Audit events are redacted before storage — both by key name (`token`, `secret`, `password`, `credential`, `api_key`, …) and by value shape (`sk-…`, `ghp_…`, `xox…`, `AIza…`, JWTs, bearer headers) — and expire after 90 days.

**It pages, newest first, over the whole retained ledger (#1016).** A call returns `{events, nextCursor, coverage, semantics}`. Pass `nextCursor` back as `cursor` for the next-older page; `nextCursor: null` is the end of the 90-day ledger. Events order by time, then by event `id` within one millisecond, so pages never repeat or skip an event. `tool` filters to one exact tool name; a filtered page may be short, or empty, while `nextCursor` still continues. `coverage.complete: false` means events recorded before the time-ordered ledger existed are still being indexed — the newest events are complete, older pages may be missing those. A failed read answers `Error: …`, never a short page. `receipt` correlates: it keeps only events that ARE that event id or carry it as a whole value in `input`/`result` — the `runId`, `queueEntryId`, `session_id` or task id a call returned or acted on — exactly, never as a substring, and like `tool` it is applied per page. `GET /v1/mcp-audit` takes the same `cursor`, `tool` and `receipt` and returns the same shape.

**It is a call ledger, not a transcript.** An event records what a call carried — argument key names, byte counts, status — and the id of the record that holds the content (`traceId`, `session_id`, `runId`), never the content itself: no message text, no file contents, no argument values, no response body. Any string longer than an identifier is stored as a byte count under a `…Bytes` key. That applies to refused and dry-run calls exactly as it does to completed ones; until #701 those two paths stored the caller's whole payload verbatim, so the log kept the file it declined to write and four bytes for the one it wrote. To read what was actually sent, follow the id: `traceId` joins an audited `chat_with_instance` to its rows in `GET /v1/instances/:id/messages` and to the `chat.in`/`chat.out` pair in `agent_trace`, which also carry `origin: "mcp"` so an MCP turn is distinguishable from a console one. The rule and its reasoning are ADR 0004.

The same events are readable over HTTP at `GET /v1/mcp-audit` (`?limit=`, max 200; `?tool=`), scoped to the calling account and needing no MCP connection — which matters precisely when the MCP connection is the thing that broke. The console surfaces it under **Profile → MCP activity**.

## Server And Tool Catalog Diagnostics

Call `mcp_server_info {}` to identify the connected MCP server and its advertised version,
latest supported MCP protocol version, and tool catalog. This read-only tool reads local server metadata and
makes no platform API request. It is available on platform, pinned-instance, and agent-type
connections.

The JSON response includes `server_name`, `server_version`, `mcp_protocol_version`,
`tool_count`, `build_commit`, `schema_revision`, and `deployed_at`. `schema_revision` is the
deterministic SHA-256 fingerprint of the versioned platform tool schemas, annotations, and
server instructions. `tool_count` reports the full platform catalog; use this connection's
`tools/list` for its actual exposed tools, including subscription gating and pinned surfaces.
`build_commit` and `deployed_at` are `"unknown"` when deployment metadata is unavailable. The schema
revision describes the catalog contract; the server version identifies the application release.
Compare these fields with a cached catalog before refreshing stale schemas.

Public `GET /health` includes the same identity fields alongside `ok`, `service`, and
the legacy `tools` count. Deployment records the Git commit and UTC timestamp in Worker
bindings, then checks the live version, count, schema revision and commit against the
checked-out build. This identifies the deployment even when a host omits the diagnostic
tool; it does not establish which tools an authenticated connection receives.

### Missing Tools After Reconnect

A new chat or a working account call does not establish that a host refreshed its tool
metadata. Compare the exact endpoint (`/mcp`, `/mcp/i/<id>`, or `/mcp/t/<slug>`), connected
account, and actual `tools/list` first. Smaller lists can be correct: subscriptions gate
console-surface tools and pinned endpoints expose their own subsets.

`mcp_server_info` is published on all endpoints. `coding_engine_reauth` is published on
`/mcp` when the account has an instance with the `coding` console surface; invocation
still requires runtime permission. If the diagnostic itself is missing from the host's
catalog, call the older `platform_guide` tool: its live result includes the current server
version and schema revision. Compare that with discovery and public server metadata;
do not label a catalog stale solely because its count is below the full catalog total.

For ChatGPT developer-mode connections, explicitly refresh the connection's tool metadata,
confirm that the advertised tools changed, then test in a new conversation. Published
plugins have a separate update review path. See OpenAI's
[connection refresh procedure](https://developers.openai.com/plugins/deploy/connect-chatgpt).
A server cannot inspect or force refresh an external host's imported catalog. If current
server discovery and the host's advertised tools disagree after refresh, preserve both
inventories, endpoint, version, schema revision and timestamp for host support.

Investigation evidence and remaining limits for #905 are recorded in
[`mcp-discovery-905.md`](mcp-discovery-905.md).

## Result And Error Shape

Every tool returns a text content block. `browser_run_screenshot` additionally returns an
MCP image block with the actual retained pixels; its text block carries screenshot metadata.
Two tools **also** return `structuredContent`,
because they declare an `outputSchema` — MCP pairs the two, and the pinned SDK enforces the
pair, so a declared schema is a binding contract rather than a hint:

- `list_agents`: `structuredContent: {"agents": […]}`
- `my_instances`: `structuredContent: {"instances": […]}`

The payload is an **object with a named key, not a bare array** — `my_instances` returned a
bare array before this was declared, and that is a consumer-visible change. The same JSON
stays in the text block, so a client that reads only `content` is unaffected. Every field
inside is optional and the objects passthrough, so a field added or renamed in the platform
API cannot fail a call: the schema says what a caller may rely on finding, not everything it
will receive.

Only these two declare a schema, and the restraint is deliberate. Their whole content is the
identifier the next call needs (`agent_info`, `subscribe_agent`, and every instance tool take
it). A tool that returns a one-line acknowledgement gains nothing from a schema and takes on
the obligation anyway — and the obligation is real: a tool that declares a schema and returns
no structured result has its call **rejected**, so a schema that drifts from what the platform
API returns does not degrade an answer, it removes one.

A refusal on a schema-carrying tool — not signed in, denied scope, a suspended operator —
comes back as `structuredContent: {"error": "…"}`, so it is still an answer rather than a
protocol error.

This server does **not** set `isError`. A failure is one of:

- text beginning `Error: ` — authentication required, a denied scope, a missing
  confirmation, or an upstream error message;
- JSON text carrying an `error` key — any non-2xx from the platform API is converted to
  `{"error": "API <status>", …}` rather than being allowed to pass as a result.

Check for both. A permission denial is a configuration fact, not a transient failure:
retrying returns the identical message and writes another audit row.

### Every mutation identifies its own call (#1111)

A tool that can change something (anything not annotated `readOnlyHint: true`) appends one
more text block after its result, and the same facts under
`_meta["proagentstore.online/receipt"]`:

```
---MCP-RECEIPT---
tool: rename_instance
requestId: 7
mcpSessionId: 9f3c…
target: instance_id=…
---END-RECEIPT---
```

Compare `tool`, `requestId` and `target` with the call you made before trusting the answer.
The first content block is unchanged, so a client parsing `content[0].text` as JSON is
unaffected. Read-only results carry no receipt.

### Never reuse a request id while it is in flight

Replies are routed by JSON-RPC request id within an MCP session, so two in-flight requests
sharing an id would receive each other's results. This happened in production on
2026-10-16: one client sent every call as id `0` on a single session (#1111). The server now
**refuses** a request whose id is still in flight on another request in the same session:
it answers with JSON-RPC error `-32600` ("Request id … is already in use by another request
in flight in this MCP session, so this request was not run") and does not run it. Send
every request with a new id. A batch that carries the same id twice is refused whole, for the
same reason: two replies with one id cannot be told apart. Reusing an id after its request has
completed is not refused.

### A first call that blames your parameters did not come from this server

Some clients report a first call on a fresh session as one of:

> `'mcp_…_coding_loop_start' has not been loaded yet. You do not have the correct parameter
> names for this tool. … You tried parameters: [instance_id, objective, max_iterations] —
> these may be incorrect.`

> `tool 'ProAgentStore:coding_loop_status' is not registered. This may indicate a tool name
> hallucination or a stale tool schema.`

**Retry the call unchanged, and do not rename anything.** Neither sentence is sent by this
server. Both are written by the client out of its own tool registry — `ProAgentStore:name`
is a client-side namespacing format, and this server emits no message anywhere that names a
caller's parameters as possibly incorrect. The parameters in that first message are usually
the schema's own, correct, and the same call succeeds a second later once the client has
finished processing `tools/list`.

Tool registration here cannot race a call. It happens inside the Durable Object's
`blockConcurrencyWhile` start, so every request is held until the surface is registered —
there is no window in which a call arrives at a half-registered server.

The failures this server *does* report about a session are separate, and say so plainly:

- `Bad Request: Mcp-Session-Id header is required`
- `Invalid session id. McpAgent must be addressed with a valid session id.`
- `Session not found`

Those three mean the session is gone — a redeploy ends the Durable Object holding it — and
the fix is to run `initialize` again, not to change the call. Anything else is one of the
two honest failure shapes above.

One more refusal is possible at `initialize` itself: if the platform API cannot answer which
agents the account runs (the lookup that decides which agent-specific tools you get), the
server fails that `initialize` rather than publishing a `tools/list` that silently omits the
coding, apply and repo groups. Run `initialize` again; the lookup is repeated from scratch.

## Correct Runtime Flows

Public trial preview:

```text
list_agents -> chat_with_agent
```

Private instance runtime:

```text
list_agents -> subscribe_agent -> my_instances -> add_instance_knowledge -> chat_with_instance -> instance_messages
```

Private instance triggers:

```text
my_instances -> list_instance_triggers -> create_instance_trigger -> run_instance_trigger -> list_instance_trigger_events
```

Use `create_instance_trigger` with action `sync_connector` and config
`provider` plus `grant_id` to schedule Google Drive or Zoho WorkDrive folder
syncs for an already-granted folder.

Browser-capable instance runtime:

```text
subscribe_agent -> register_instance_runtime -> instance_runtime_status -> run_instance_task -> approve_instance_task -> instance_task_events
```

Repo Chat — index a repository, then ask about the code:

```text
subscribe_agent -> ingest_repo -> ingest_repo_status (poll to done) -> chat_with_instance
```

Debug a wrong answer:

```text
agent_trace -> vector_stats -> search_instance_knowledge -> list_errors
```

`agent_trace` first: it interleaves chat turns, tool calls, apply steps, and failures in
time order, which separates "never retrieved the fact" from "retrieved it and reasoned
badly" from "the tool call failed".

Review what another agent did, and question it:

```text
instance_board -> ticket_thread (what was already asked) -> ask_ticket
```

`ask_ticket` is how one agent reviews another's work. The answer is built from THAT
ticket's record alone — its reasoning, its declared action, its logged activity — by a
model call with no tools, so the same question on two tickets gets two answers and an
unrecorded detail comes back as "that isn't recorded" rather than a plausible
reconstruction. Report that verbatim; a confabulated answer here is worse than no thread,
because it is read as the audit trail.

It explains, it never acts. Neither tool can start, change, approve or run anything, so
the approval gate keeps no free-text bypass — running a ticket's declared work is still
`approve_instance_task` / `run_instance_task`.

Safely attempt a destructive operation:

```text
<tool> with dry_run: true -> inspect wouldDo -> <tool> with the exact confirm value -> mcp_audit_log
```

More recipes, with real argument names, are in
[`workers/mcp/AGENTS.md`](https://github.com/ProAgentStore/platform/blob/main/workers/mcp/AGENTS.md).

## Tool Surface

The server registers **452 tools**. 423 are always present. The remaining 29 are gated to
the console surfaces of the connected user's own subscribed agents, so the surface is
per-connection:

| Surface | Gated tools |
|---|---|
| `apply` | `upload_resume`, `apply_to_job`, `get_profile`, `get_apply_tips` |
| `repo` | `ingest_repo`, `ingest_repo_status`, `remove_repo` |
| `coding` | `system_status`, `coding_diagnostics`, `coding_repos_list`, `coding_engine_get`, `coding_engine_set`, `coding_engine_reauth`, `coding_engine_install`, `coding_repo_add`, `coding_repo_mirror`, `coding_repo_remove`, `retarget_repository_binding`, `coding_sessions_list`, `coding_session_open`, `coding_session_capture`, `coding_session_message`, `coding_session_restart`, `coding_session_end`, `coding_session_fresh`, `coding_timeline`, `coding_loop_trace`, `coding_terminal`, `coding_instance_deploy_status` |

A Repo Chat user therefore never sees `apply_to_job`. Call `tools/list` and read what is
actually there rather than assuming a tool exists; the surface is versioned and will
change. The full table — every tool with its scope, `dry_run` support, and `confirm`
value — is in
[`workers/mcp/README.md`](https://github.com/ProAgentStore/platform/blob/main/workers/mcp/README.md).

`apply_to_job` starts a `JOB_APPLY` application — a supported browser-work path (#1062) — and
always submits for real, so it needs the `destructive` scope. A refused start (no runner, no
résumé, an application already running) comes back as `Error: …`, never as started. The
other path is the Jobs queue: the Application Tailor and Runner take their work from the Jobs app on a
schedule trigger (their runs are listed by `jobs_pipeline_runs`). The old `triage_application`,
`generate_application_materials`, `request_application_review` and `start_application_fill` tools answer with a pointer to Jobs (#1772). Grants, schedules and the leases are described in [Jobs pipeline](jobs-pipeline.md).

## Capabilities

Read:

- agents
- private instances
- messages
- knowledge
- deployment status
- analytics
- runtime status
- task events
- MCP audit log

Write:

- create/update agents
- scaffold repositories
- write agent files
- subscribe to agents
- add instance knowledge
- register runtimes
- create, approve, and cancel runtime tasks

## Not Supported

Deliberate exclusions. There is no tool for any of these — an agent that knows this stops
looking and tells the user which console screen to use instead.

<!-- BEGIN generated: mcp-exclusions (scripts/check-mcp-parity.mjs --write) -->

<!-- Generated from EXCLUSIONS in scripts/check-mcp-parity.mjs. Do not edit by hand: the
     check regenerates this block and fails when it drifts. -->

| Not available via MCP | Why | Enforced by |
|---|---|---|
| The Needs you nav badge count (#1640) | A number for the console's nav badge, polled by the layout. The MCP `inbox` tool returns the same waiting set with `counts.total` and the per-kind counts beside the items, so a second tool for the bare number would add nothing. | `check-mcp-parity.mjs` |
| Deciding or withdrawing an account approval (#1268) | Approving or denying a change the account approval gate is holding is the OWNER's act, at the console or from the push link. An MCP tool for it would let the agent that asked for a change approve its own request with the owner's token, which is exactly what the gate exists to prevent; the API also refuses an approve or deny that arrives with MCP's client marker. MCP follows a held change with `approval_status` and changes the gate's settings with `set_approval_gate` (weakening an enabled gate is itself held). | `check-mcp-parity.mjs` |
| The fleet telemetry feed (#1259) | A live chart feed for the console's Fleet page: every machine's points in one response, polled about every 30 seconds. MCP keeps the same data per machine and in an agent-sized shape (`list_runner_nodes` for the fleet's latest readings, `runner_resource_history` for one machine's series, paged to the wire budget); a 12,000-point multi-machine payload is not something to hand a model. | `check-mcp-parity.mjs` |
| Approving a machine's device sign-in (`pags login --device`) | Approving mints a full account session for another machine (#1157). That decision belongs to the person signed in on the console, looking at which machine asked and from where — never to an agent holding an MCP token, which could otherwise sign in any machine that showed it a code. | `check-mcp-parity.mjs` |
| The credentials vault — site logins, passwords, PINs, recovery codes | Secrets. Console → Knowledge → Credentials. | `check-mcp-parity.mjs` |
| API-key **values** | `keys_status` returns provider names only. There is no reveal tool and no route that returns a stored key, and no tool writes a provider key slot — a key sent through a tool call is a secret in a transcript. The two deliberate exceptions take a credential IN and never return it: `create_http_profile` / `rotate_http_profile_secret` (#1123) and `connect_discord_bot`, which Discord verifies before storing (#1132). Gmail refresh tokens are never revealable at all. | `check-mcp-parity.mjs` |
| Credentials for an outbound MCP server | Same rule as the vault, on the newer surface: the console stores the bearer or OAuth secret an instance uses to reach someone else's MCP server, and it is never read back or written over MCP. `list_instance_tools` reports whether a connection HAS one. | `check-mcp-parity.mjs` |
| Browser sign-in and account-link redirects | An OAuth start returns a URL for a human to open in a browser with cookies. A headless caller cannot complete one, so returning the URL would be an invitation to a dead end. Slack's "Add to Slack" start (#1217) is the same; over MCP the Slack bot connects with `connect_slack_bot` instead. | `check-mcp-parity.mjs` |
| PAS remote sign-in requests (#1005) | The request page exists to hand the OWNER to ProAppStore's own approval page in their own browser, where they sign in and consent. Giving its approval link to a model tool would invite an agent to drive another store's sign-in, which the design forbids; the request is relayed by the owner's machine with the `pags` CLI, not by an agent. | `check-mcp-parity.mjs` |
| Web Push subscription plumbing | A push subscription is a browser object (a VAPID key and an endpoint minted by the user's own browser). There is nothing for a server-side caller to subscribe WITH. | `check-mcp-parity.mjs` |
| Permission writes on instance state | `get_instance_state` is read-only for the permission block; toggles stay in the console. The one carve-out is `set_instance_model`, which writes the `model` field and nothing else. | — |
| Stripe checkout and the customer portal | Browser redirects — a redirect URL is useless to a headless caller. `billing_status` reads; nothing writes. | — |
| Binary routes — voice-audio, R2 multipart upload parts, non-text files | `read_instance_file` reads original private UTF-8 text with bounded downloads and hash-bound pages; it refuses binary files. Browser screenshots use an MCP image block. Voice streams, multipart byte parts and arbitrary binary-file downloads remain outside the text file reader. | — |
| Arbitrary shell execution, or a generic API proxy | No shell tool, no open proxy. `call_instance_tool` reaches only the connector tools an instance declares and its owner has left enabled. | — |
| The MCP audit log over HTTP | MCP already reads these events, through `mcp_audit_log`. `GET /v1/mcp-audit` (#704) is the console's path to the SAME KV, and its whole reason to exist is that it needs no MCP connection — when the MCP connection is what broke, a tool that wraps it answers nothing. A second tool over the same bytes would add a surface, not a capability. | `check-mcp-parity.mjs` |
| Writing a supervisor's DIRECTION | `PUT /v1/instances/:id/supervision/:sid/direction` is the only path that stamps `setBy: "user"`, and that is a security boundary rather than a detail of the URL: a direction is durable and reaches the supervisor's prompt on every later turn, so something able to write its own would turn one prompt injection — in a repo file, an issue body, a remote MCP resource — into a standing instruction. Provenance may only move agent → owner: the agent proposes through its own `set_direction` (recorded as `setBy: "agent"`, surfaced as `proposedDirection`) and the OWNER confirms by re-sending the text in the console. A tool here would be the injection path that route exists to close. `list_supervision` reads the direction and the proposal; nothing writes either. | — |
| Under-message translation and durable system-message injection | `translate` is an under-message UI gloss: it invokes AI and persists a cache solely to render translated transcript text. `system-message` is console-only status persistence, but its arbitrary content becomes durable `role:system` history forwarded into later model prompts. MCP exposes the translation configuration and reads cached glosses with messages, but exposes neither renderer-only work nor a prompt/provenance injection channel. #613 owner guidance (2026-09-20). | `check-mcp-parity.mjs` |
| User deletion | Not modelled. | — |
| Another user's data | Every instance route is owner-scoped server-side. `list_errors` with `scope: "all"` is the only cross-user read and is admin-only. | — |
| Secure input submission — owner-facing UI only (#906, #908) | The console UI lets the owner submit secret values for agent requests. The agent requests secure input via `secure_input_request` MCP tool and reads status via `secure_input_status`. Only the console UI calls these endpoints to fetch and submit values. | `check-mcp-parity.mjs` |
| Permission-recovery decisions and continuation (#1009) | The exact Permissions & Connections control is an explicit owner-facing consent decision. MCP may create a verified `get_console_link(permission_request_id)` handoff, but must not approve, deny, inspect a pending call's arguments, or resume it: an agent-controlled MCP client is not the owner standing at that control, and Ask retains its independent per-call board approval. | `check-mcp-parity.mjs` |

A row with no enforcer is a statement about the surface rather than a rule about routes —
there is no console call for the check to compare it against. The rows that name the check
are compared, every run, to what the console actually calls.

<!-- END generated: mcp-exclusions -->

**Not everything missing from MCP is on that list.** The console and this server are two clients
of one API, so a capability the console has is structurally available here; where it is absent it
is either the decision above or an accident. `scripts/check-mcp-parity.mjs` measures both, states
how many console capabilities are reachable, and fails when a new one appears in neither list. The
gaps it records today are exactly that — recorded, not accepted.

## Health And Latency

Added after the 2026-09-24 incident (proappstore-online/platform#198), when `whoami` took
12 s and four unrelated core calls crossed 20 s at once. Measured the same day from an
APAC client: TCP and TLS stayed normal while time-to-first-byte spiked to 4–16 s on
requests that touch no auth, no database and no connector — this worker's own landing
text, `/health`, the API worker's `/health`, and a sibling store's MCP landing page — while
an edge endpoint with no Worker behind it and `api.github.com` stayed flat from the same
colo, and Cloudflare had an open "Network Performance Degradation — Asia-Pacific" incident.
That is the edge or the Worker's start, not a slow dependency. Nothing on this server could
say so at the time; now it can.

### Stages

Every hop is timed under a named stage and written to Workers Logs as one JSON line,
`{"kind":"mcp.latency","stage":…,"name":…,"ms":…,"ok":…,"traceId":…}`:

| Stage | What is timed | Budget |
|---|---|---|
| `gateway` | the whole request as this worker saw it (edge → response start) | 1 000 ms |
| `auth` | verifying the session / OAuth identity | 500 ms |
| `state` | hydrating the account — the roster read at Durable Object start | 2 000 ms |
| `tool` | one tool handler, end to end (the stage the incident's numbers were quoted in) | 5 000 ms |
| `api` | one call to `api.proagentstore.online`, named by path without query | 3 000 ms |
| `connector` | an external system reached on the caller's behalf (GitHub, …) | 8 000 ms |

Every response carries `X-Trace-Id` (minted, or echoed from a client-supplied header) and
`Server-Timing: gateway;dur=<ms>`, so `curl -v` shows the worker's own view of a request.
Budgets and alert rules live in `workers/mcp/src/latency.ts`.

### Alert thresholds

- A stage whose **p95 stays over its budget for 5 minutes** is an incident, not a blip.
- A **transport failure rate over 2%** (thrown fetch, aborted stream, 5xx) is an incident.
- Fewer than 5 samples is `unknown`, never `ok` — an empty ring must not read as healthy.

Fleet-wide p50/p95/p99 per stage are a Workers Logs query over `kind = "mcp.latency"`
grouped by `stage` (and `name` for a per-tool view); timeout rate is the share of `tool`
samples with `ok = false`, transport failures the share of `gateway` samples with `ok = false`.

### The diagnostic tool and the status page

`platform_health` (read-only, no scope gate, works without a session) and
`GET https://mcp.proagentstore.online/status` (HTML) / `/status.json` render one report:
a verdict per component — `gateway`, `auth`, `state`, `runner`, `coding_loop`,
`connectors.github` — each `ok`, `degraded`, `down`, `unauthenticated` or `unknown`, the
live probe's own milliseconds where a probe exists (auth: local verify; state: the API's
`/health`; GitHub: its public status feed), the caller's recent p50/p95/p99 per stage
against its budget, a `traceId` and a `timestamp`. Nothing in it names a tenant, an
instance or a secret.

Read it first when several unrelated tools are slow: a slow `gateway` with fast `state` and
`connectors` is the edge or the Worker's start; a slow `state` is the API. The recent
figures are per isolate — one session's Durable Object over MCP, the edge worker on
`/status` — a recent-latency view, not a fleet metric.

### Timeouts and idempotency for mutating calls

A Worker does not stop when the client gives up: a `tools/call` whose client timed out or
aborted the stream **keeps running server-side to completion**. So a mutating call that
timed out may still have happened. What to do:

- Every mutating tool answers the same question twice the same way: re-read before
  re-issuing. `coding_loop_start` is guarded by the per-repo run lock — a second start while
  a run is `running` on that repo is rejected, so the recovery is `coding_loop_status` (no
  `run_id`) to see whether the first start landed, not a retry. On an instance with more than
  one repo, pass `repo_id` (from `coding_repos_list`): omitted, the start is refused with the
  registered repo_ids rather than guessed, and a `repo_id` from another instance is refused.
  The lock and `queue_if_busy` then apply to that repo alone. An engine that is not signed in on
  the machine is refused before the first turn with `stopReason: engine_auth` (`needsReauth: true`,
  and a recorded `runId`). Do not retry it: sign the engine in with `coding_engine_reauth`, then
  continue that run. `subscribe_agent`, `add_ticket` and the
  other creators return the id they made; list first, create once.
- Prefer `dry_run: true` on a call you are about to retry — it shows what the retry would
  do without doing it.
- Quote the response's `X-Trace-Id` (or the tool result's `traceId` from `platform_health`)
  when reporting: it joins the client's view to the `mcp.request` and `mcp.latency` lines.

## Security

- OAuth/browser sign-in is the default auth path.
- OAuth scopes are enforced server-side for write, runtime, and destructive tools.
- Tools are purpose-specific; there is no generic shell or arbitrary API proxy tool.
- Mutating tools support dry-run previews where useful.
- Destructive and repository overwrite tools require explicit confirmation.
- MCP audit events are stored for every authenticated caller — an OAuth session or a
  per-call `token` argument alike — redacted by key name and by value shape, and expire
  after 90 days. Read tools are not recorded; the log covers write, runtime, dry-run,
  denied and destructive calls.
- Browser actions are task-based and can require explicit approval.
- Private instance runtime uses caller-owned AI credentials.
- Connector tools are gated twice: the instance must declare the tool, and its owner must
  not have switched it off. `list_instance_tools` returns that verdict per tool, so it is
  also how you audit what an agent can reach. It covers the agent's **built-in** tools
  (memory, tasks, board, `fetch_url`, knowledge, files, collections) as well as its
  connector tools, each carrying `tier` and `invocableBy` — a built-in reports
  `["chat"]`, meaning the agent runs it in conversation and `call_instance_tool` cannot
  reach it. To audit what an agent can REACH, read `reach` — `platform` (never leaves
  ProAgentStore), `machine` (the owner's computer) or `internet` (anywhere else). Do
  **not** filter on `connector` for this: it is wrong in both directions and was measured
  so (#584) — `fetch_url` names no connector and reaches the internet, while every
  `supervision` tool names one and never leaves the platform.
- Prefer read-only tools unless the user explicitly requests changes.

The scope, read-only, confirmation, dry-run, audit, and redaction logic all live in one
module — `workers/mcp/src/safety.ts` — which is the reference implementation other OFO
stores vendor.

### Coding start receipts

`coding_loop_start` accepts a stable `request_id`. Once dispatched, its durable receipt
reports `provisioning`, `started`, `queued`, `not_started`, or `unknown`. Slow provisioning
returns within 15 seconds and continues on the server. Reusing the same key and arguments
joins that attempt; changed arguments are refused. `coding_loop_status` lists start receipts
beside runs, including run or queue ids once known. A lost reply does not justify a new key.

Interactive approval occurs in the MCP client before dispatch. The platform cannot observe
`approval_pending` or a client approval timeout; a receipt's `approval: "dispatched"` states
only that the request reached the handler. No receipt does not prove a delayed dispatch
cannot arrive. Unresolved receipts older than five minutes report `unknown` and require
reconciliation rather than automatic re-execution.

### Recovering an unresponsive runner

`coding_diagnostics` separates `relayConnected` (the relay holds a socket) from
`healthCheck` (the runner answered `/health`). `runnerStatus: "unresponsive"` with
a connected relay does not establish that the process is frozen: a stale socket
or a blocked health responder can produce the same result.

Try `force_runner_attach` for the affected instance first, targeting its pinned
machine or an explicit `runner_node` from `instance_runner_node`. This explicit
recovery probes and clears stale sockets and asks a responding runner belonging
to the owner on that machine to reattach the agent. It can recover remotely even
when no socket was evicted. `attached: true` is the relay TRANSPORT only (#1032):
the answer also carries `health`, the `/health` probe run through that socket right
after, and only `health.state: "ok"` means the agent can work.
`instance_runtime_status` and `coding_diagnostics` report the same four facts apart
in `statusView`: heartbeat, relay attachment, RPC health and execution eligibility.

Attached with failing health is a wedged runner behind a live socket, which attaching
again cannot fix. `runner_restart` restarts that machine's runner remotely, on the CLI
it has. The machine's relay client answers it, so it reaches a runner whose `/health`
does not. It refuses while work runs, or when the machine cannot show itself idle;
`force` (with `confirm: "runner_restart"`) restarts anyway and loses that work. Like
`runner_update` it is durable and single-flight per machine: read it with
`runner_update_status`. If no runner socket on the target machine can answer, or a CLI
older than 0.4.114 answers `unsupported`, restart `pags up` on that machine. A
disconnected relay needs `pags up` started or reconnected; recovery can still be
remote if another agent's runner on the same machine responds. `runner_update`
also needs a responding carrier and is not a substitute for stale-slot recovery.
Diagnostics remain read-only: they do not evict sockets or force attachment
automatically.

### Async mutation confirmation

`set_instance_runner_node`, `force_runner_attach`, `runner_update`, and
`coding_repo_add` preserve their confirmed replies, including in-flight/partial
outcomes. If the API reply is interrupted or cannot be confirmed within 20 seconds,
they return JSON `{outcome: "unknown", tool, possibleOutcomes, poll, detail}`.
The additional `confirmation.reason` identifies `deadline-exceeded`,
`gateway-error`, or `transport-error`; `confirmation.httpStatus` preserves a
received HTTP status when available. The detail names the polling tool.
This is uncertainty, not proof of failure or success. Explicit API refusals remain
errors. Poll the supplied tool and arguments: `instance_runner_node` for pin/attach,
`list_runner_nodes` for updates, and `coding_repos_list` for repository bindings.
A repository-add response also supplies `retry` with the exact original arguments;
if no binding appears, use those arguments to join the same background clone.
A clone dispatch whose reply is lost reports `outcome: "unknown"`, `cloning: null`,
and `unconfirmed: true`; it never claims the machine rejected or accepted it.
Pin and attach confirmation replies omit eviction/detachment counts that could not
be observed. Their confirmed partial replies return within 15 seconds while the
operation continues.
Do not change clone arguments or automatically repeat updates after a lost reply.
A complete loss of the MCP connection can prevent even this response arriving;
the same polling guidance applies.

## Held changes: `approval_pending` (#1268)

When the account's [approval gate](approval-gate.md) is on, a mutating tool call for a gated action is **not applied**. The tool
returns the API's answer unchanged:

```json
{ "status": "approval_pending", "approval_id": "…", "action": "repo_add", "expires_at": "…", "poll": "/v1/approvals/…", "message": "Nothing has changed. …" }
```

Do not retry it — an identical retry returns the same `approval_id`. Follow it with `approval_status` (`pending`, `approved`,
`applied`, `denied`, `cancelled`, `expired`, `failed`; a `failed` one says why, for example that the target changed since the
request). The tool audit records such a call as `held_for_approval`, not `completed`. There is deliberately no MCP tool to approve
or deny: the owner decides in the console or from the push link.

### Browser-run diagnostics (#1487)

Use `browser_run_calls` and `browser_run_state` with the owning instance, subject kind
(`runtime_task`, `local_browser_run`, or `local_apply_run`) and exact run ID. Call logs
identify agent calls versus internal probes, timestamps, targets, outcomes and bounded
errors. Follow pagination and inspect coverage, dropped-data and unavailable-state fields;
an unavailable runner is not evidence that no browser calls occurred. State observations
identify the active page, tab inventory and modal state when supported.

`browser_run_screenshots` lists saved frames and `browser_run_screenshot` returns the
actual image. These read tools never repeat an action, answer a website question, resume
a run or submit an application. Existing capture/redaction settings still govern what is
recorded. Older runners may not provide native diagnostics; that limitation is returned
explicitly rather than represented as an empty successful log.

### Reading original private instance files

`read_instance_file` reads the original stored UTF-8 text, including generated Markdown that has never been extracted or indexed. Supply the exact `instance_id` and `file_id` from `list_instance_files`. It uses the existing owner-checked Files API, accepts no external URL or local path, and performs no extraction or writes.

The original download is bounded to 1MiB. Text pages contain at most 6,000 UTF-16 code units; `page.nextOffset` preserves Unicode surrogate pairs. Continue with that offset and the first page's `sha256` as `expected_sha256`; changed bytes are refused before content is returned. Supplying an expected hash on the first page also verifies a selected application bundle. Binary, invalid UTF-8, oversized, mismatched and unavailable files return explicit errors.

`sha256` is computed from the complete downloaded original bytes. `provenance` separately reports the registered hash and the version/ETag from the metadata snapshot; missing registered hashes remain explicitly unverified. Pages describe their actual boundaries and do not silently truncate files.

### Ended application answers and execution evidence (0.1.208)

(Retired in 0.1.236, #1772: `resume_application` now answers with a pointer to the Jobs app, where the owner answers a run's question as a decision. What follows describes the record those runs still keep.) For an ended blocked application with recorded questions, `resume_application` saved answers against the exact application/run/state version and returns `outcome: answers_saved`, `resumed: false`. It does not restart that run. The next separately authorized retry receives the latest saved answers; earlier corrections are superseded. Dry-run reads current state and distinguishes this save-only action from resuming a live paused run. Domain approval remains a live-pause action.

Application results and progress retain structured `executionEvidence`: bounded native tool-request totals and non-dispatched requests, image payloads delivered to the acting engine, blocking and optional question counts, browser state and concurrent stop causes. Full native mode reports field/attachment totals as unmeasured, not zero completed fields. Neither native response success nor image delivery proves website acceptance or model understanding. CLI 0.4.222 adds this evidence and a run-bound current account-identity snapshot alongside historical tailoring sources.

### Lookup diagnostics and optional capture

Use `web_extract_diagnostics` to inspect one owned task's manifest, ordered steps and linked
actual model/usage receipts. Follow `nextCursor` until `hasMore` is false; both steps and usage
are paged, with explicit missing, redacted, capped, expired, purged and recording-gap states.
`get_web_extract_capture` reads the default-off policy. `set_web_extract_capture` enables it only
with the owner-accepted `web_extract_diagnostics_v1` disclosure; enable affects future tasks, while
disable revokes further active-task writes. `web_extract_artifact` reads private sanitized payload
chunks by task/digest. `purge_web_extract_capture` deletes that task's payloads with its exact
confirmation. These are owner routes; app-grant credentials remain outcome-only. Payloads last
seven days (2 MiB/task, 20 MiB/account), metadata fourteen; sanitization can make replay impossible.
No read launches a browser/inference, and no hidden reasoning or credentials are captured.
