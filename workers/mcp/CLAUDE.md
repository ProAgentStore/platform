# CLAUDE.md — `workers/mcp`

Guidance for a Claude session working **in this directory**. For calling the deployed
server, read [`AGENTS.md`](./AGENTS.md). For the tool table, read [`README.md`](./README.md).

## Delivery mode

**Straight to `main`. No branches, no pull requests.** Declared 2026-08-16.

**No branches. No pull requests. Ever.**
Commit directly to `main`. Do not run `git checkout -b`, `git switch -c`, or `gh pr create`. If you
find yourself on a non-`main` branch, stop and report it. (Declared 2026-08-16.)

## What this worker is

`proagentstore-mcp` — the ProAgentStore MCP server. A Cloudflare Worker whose entry
point is a `@cloudflare/workers-oauth-provider` instance wrapping a Durable Object
(`PagsMcp`, an `McpAgent`) that registers the tools and proxies them to
`api.proagentstore.online`.

It is a **separate deployable** from `workers/api`. It cannot import from the API
worker; anything shared is deliberately copied (see the `columnFor` comment in
`src/instance-tools/shared.ts`). If you change one copy, change the others.

The worker holds almost no logic of its own. Nearly every tool is
`requirePermission → optional dry_run → authedCall(<API route>) → jsonText`. If a tool
behaves wrongly, the bug is usually in `workers/api`, not here.

## Connection

| | |
|---|---|
| Endpoint | `https://mcp.proagentstore.online/mcp` (Streamable HTTP) |
| Health | `https://mcp.proagentstore.online/health` — size probe; `/status` (HTML) and `/status.json` are the per-component health + latency report (#198), same measurement as the `platform_health` tool |
| Route | `mcp.proagentstore.online/*`, zone `proagentstore.online` (`wrangler.toml`) |
| Registry | `server.json` at the repo root; also `/.well-known/mcp-server.json` on the store |
| Quick add | `claude mcp add --transport http proagentstore https://mcp.proagentstore.online/mcp` |
| Pinned (#783) | `https://mcp.proagentstore.online/mcp/i/<instance_id>` — one instance's own tools under their real names, no `instance_id` argument, plus `chat`/`guide`/`messages`; nothing platform-wide. `src/pinned.ts`. |
| Type-pinned (#771) | `https://mcp.proagentstore.online/mcp/t/<agent_slug>` — an agent type's declared tools under their real names, each with an `instance_id` argument, plus `call_instance_tool`; calls refuse an instance of another type. `src/type-pinned.ts`. |

## Auth and safety

| Concern | Where | Contract |
|---|---|---|
| OAuth 2.1 + PKCE | `src/oauth-provider.ts`, `src/oauth-discovery.ts`, plus the library | `apiRoute: "/mcp"`. `authorizeEndpoint /authorize`, `tokenEndpoint /token`, DCR at `/register`. `allowPlainPKCE: false` and `/authorize` hard-rejects a missing `code_challenge`. Access tokens live ONE HOUR (#1749); staying connected is the grant's renewal window — 30, 90 (default) or 180 days, chosen on the consent page and applied by `src/oauth-token-exchange.ts` — renewed with rotating, client-bound refresh tokens, and each token carries a freshly minted short PAGS session. See `docs/mcp-connection-retention.md`. The library's discovery documents are adjusted before they leave (#1732, #1733): the origin protected resource is `https://<host>/mcp`, authorization metadata advertises only `none`, and `/oauth/callback` redirects with `iss` set to the origin. Path-specific resource documents are unchanged. |
| Consent → identity | `src/oauth-provider.ts` | `/authorize` renders GitHub/Google buttons, stashes the parsed `AuthRequest` in KV under a nonce, and sets a `pags_authnonce` cookie. `/oauth/callback` requires the cookie to match (browser binding, blocks login-CSRF), exchanges a single-use `?code=` at `POST /v1/auth/mcp/exchange` server-to-server (the raw session never appears in a URL), validates it against `/v1/auth/me`, then `completeAuthorization`. |
| Grant props | `src/oauth-provider.ts` → `src/index.ts` | `props = { authToken, mcpScopes, mcpSubject }`. `PagsMcp.init()` reads them into `userToken` / `scopes` / `subject`. `userId` is colon-stripped for the library; the real uid stays in `mcpSubject`. |
| Session verification | `src/session.ts` | `verifyMcpSession` — HMAC-SHA256 over `data.sig`, `exp` checked. Needs `SESSION_SIGNING_KEY` to match the API worker's. |
| Scopes | `src/safety.ts` | `MCP_SCOPES = read write runtime destructive`. `DEFAULT_SCOPES = read write runtime` — `destructive` is **never** a default. `parseScopes` falls back to the default set when it finds no valid PAGS scope (so `openid email profile` yields the default, not nothing). |
| Read-only mode | `src/safety.ts` | `requirePermission` denies any non-`read` scope when `ctx.readOnly` or `env.MCP_READ_ONLY === "1"`. Set the var in `wrangler.toml` `[vars]` to force it server-wide. |
| Confirmation | `src/safety.ts` | `requireConfirmation(ctx, tool, confirm, expected)` — exact `===`. By convention `expected` is the tool's own name; `remove_repo` is the exception (`remove_all_repos`, and only when removing all). |
| Dry run | `src/safety.ts` | `dryRun(ctx, tool, action, input, wouldDo)` returns `{dryRun:true, tool, action, wouldDo}` and audits `action:"dry_run"`. Always place it **after** the permission check and **before** the confirmation. A dry run must not touch the network — `contract.test.ts` fails any handler that does. |
| Call outcome | `src/call-audit.ts`, `src/registration.ts` | ONE metadata-only event per tool call (#1089), opened at the SDK's `tools/call` boundary (so schema-validation failures are seen) and closed after the SDK answers. `action` is the outcome — `completed`, `dry_run`, `denied`, `failed` (returned error), `error` (thrown), `invalid_input`, `unknown` — with `failureClass`, `reason` (fixed vocabulary, an error's `name`, an API status; never a message, body or argument value), `explanation`, `gate`, `durationMs`, `receiptOf: "tool_call"`. A handler's own `audit()` during the call is ABSORBED into it (`SafetyContext.callAudit`), so a mutation leaves one row, not two. Successful read-only calls are not written; their failures, denials and a fail-open suspension check are. A call with no resolvable subject is filed under `subject: "unattributed"` in `audit_all:` only. |
| Audit | `src/safety.ts` | `audit()` writes the event to `OAUTH_KV`'s time-ordered ledger with a 90-day TTL. No-ops without `OAUTH_KV` or a subject. Best-effort: it never throws — a failed write is logged (`mcp.audit_failed`), never surfaced in place of the action's result, since every write tool audits AFTER its write landed (#885). A per-call `token` argument still HAS a subject: `safety()` attaches `resolveSubject`, which `audit()`/`listAuditEvents()` await, and `index.ts`'s `resolveTokenSubject` verifies the session HMAC (memoised, one entry, `exp`-honouring) to get its `uid` (#702). Before that, `token` set `subject: undefined` and a scripted caller wrote NO row from any tool, mutating or not. Each event is written under TWO time-INVERTED keys (`audit-ledger.ts`, #1016) — `audit_idx:{subject}:…` and the admin sweep's `audit_all:…` — so KV's lexicographic order is newest-first and `listAuditEvents` pages with KV's own cursor at any volume. The old `audit:{subject}:{ISO}:{uuid}` keys sorted oldest-first and capped the reader at 1000 events (#704); the API Worker's cron backfills them. Cap 200 per page. |
| Redaction | `src/safety.ts` | `redact()` runs on every audited event: key-name match (`token|secret|password|credential|authorization|api_key|…`) plus a value-shape regex (`sk-…`, `gh[pousr]_…`, `xox…`, `AIza…`, JWT, `Bearer …`). Strings truncate at 500 chars, recursion at depth 8. |

`src/safety.ts` is the module other OFO stores are being told to vendor. Keep it
dependency-light (it imports only `./http.js`, `./clip-marked.js` and `./audit-ledger.js`; `http.js` in
turn imports only `./latency.js` and `./call-audit.js`, which import nothing but `node:async_hooks`) and keep
`safety.test.ts` passing.

## Code layout

```
src/
├── index.ts              PagsMcp (McpAgent DO) + 21 tool registrations + OAuthProvider export
├── oauth-provider.ts     /authorize, /authorize/continue, /oauth/callback, /health, root
├── session.ts            verifyMcpSession (HMAC session → uid)
├── registration.ts       the one seam every `server.tool(...)` call passes through
├── pinned.ts             the /mcp/i/<id> session (#783): URL → ctx.props, and a registrar whose
│                         names are the instance's policy rows (data — never a literal, so the
│                         counts below describe the platform-wide surface only)
├── type-pinned.ts        the /mcp/t/<agentSlug> session (#771): the type's declared tools via
│                         pinned.ts's registrar, each with `instance_id`, plus call_instance_tool
├── json-schema-zod.ts    the connectors' JSON Schema subset → zod shape, so a pinned tool
│                         publishes its real field names
├── tool-metadata.ts      annotations, titles, output schemas (advisory, never a check)
├── instance-tool-guidance.ts  the nested-tool routing sentences (#774) that BOTH
│                         `SERVER_INSTRUCTIONS` and `PLATFORM_GUIDE` render — one copy, two channels
├── label-guidance.ts     the GitHub label vocabulary + list format `platform_guide` carries (#1245) — a COPY
│                         of workers/api/src/lib/label-vocabulary.ts, held equal by label-guidance.test.ts
├── safety.ts             scopes, requirePermission, requireConfirmation, dryRun, audit, redact
├── call-audit.ts         the one outcome event every tool call closes with (#1089)
├── request-isolation.ts  refuses a POST whose JSON-RPC id is in flight elsewhere in the session (#1111)
├── audit-ledger.ts       the audit ledger's time-inverted key layout + page reader (#1016)
├── http.ts               McpEnv, text/jsonText/authRequired, apiCall, authedCall
├── storage-tools.ts      15 tools — collections, records, agent files, KB search, activity
├── coding-tools.ts       14 tools — the coding surface: open/capture/message/restart/end a
│                         repo's conversation, repos, overseer, diagnostics, deploy status (#683)
├── coding-engine-tools.ts 2 tools — which coding CLI an instance runs and which model (#792);
│                         registered from inside coding-tools.ts, so behind the same gate
├── repo-tools.ts         GitHub helpers + starter templates (no tool registrations)
└── instance-tools/
    ├── index.ts          builds the ctx, calls the fifteen group registrars
    ├── shared.ts         TokenResolver/SafetyResolver, trigger config, board grouping
    │   ── ungated: every subscriber gets these ──
    ├── base.ts           13 tools — the connector-tool gate, describe/subscribe/pause/resume/disable/enable/list-disabled/cancel, chat
    ├── machine-control.ts 18 tools — stable-machine policy read/write, the native-control preflight (#1057), plus force_runner_attach (#856), runner_update (#859) and its durable outcome, runner_update_status (#990), runner_restart (#1032), and the GitHub Actions runner on an agent's pinned machine: actions_runner_setup / actions_runner_status / actions_runner_recover (#1208, #1209, #1367)
    ├── branch-tools.ts   8 tools — a repo's branches and stashes on the machine that holds its checkout (#1700, #1701) and the owner's two endings for a run (#1709: coding_run_abandon, coding_worktree_discard) and the publish of a run they ended by hand (#1717: coding_worktree_publish): coding_branches (inventory, compare, preview), coding_branch_integrate, coding_branch_delete, coding_stashes (inventory, inspect by SHA), coding_stash_drop
    ├── runtime.ts        23 tools — the `pags up` runtime, its task queue, terminal state, safe
│                     node forget, and a run's detail
│                     view: one ticket, its deletion, the needs_input answer and the live
│                     takeover controls (#613)
    ├── browser-verification.ts 12 tools — the owner's browser-screenshot switch, get/set (#1064), a declared local browser turned on per instance (settings), which machines are eligible now, the durable takeovers: list, get, request, transition (#1031), and the browser verification of Gmail job leads: its queue and receipts, and verify now (#1030), and owner-selected job URL intake (#1056)
    ├── knowledge.ts      13 tools — documents (incl. in-place edit + URL ingest, #613), owner-scoped files, vectors, memory
    ├── observability.ts  16 tools — messages, activity, errors (flat + grouped), telemetry delivery health (#1084), the admin-only cross-owner MCP audit and admin-action audit (#1090), trace, pipeline runs, feedback (incl. file + delete, #613), single-turn deletion
    ├── board.ts          15 tools — the board, its columns, card placement, each card's ordered action log (#1108) — board order is run order (#1097), the per-ticket thread (#150), card→ticket promotion (#757), GitHub issue link/unlink/sync (#895)
├── agent-tasks.ts    4 tools — the agent's OWN standing tasks: DO state rendered into its
│                     prompt, deliberately not the board above (#613)
├── agent-authoring.ts 15 tools — an agent TEMPLATE read and written as its OWNER: the row
│                     `agent_info`'s public projection cannot serve (drafts, visibility, config),
│                     capabilities, seed state and memory, creator chat, versions, deletion and
│                     the builder plan/execute pair (#613)
    ├── settings.ts       23 tools — settings, name, instructions, operator manual, model, translation, state,
│                     the per-instance notification policy + its vocabulary (#992),
│                     voice settings (read / customise / use-my-defaults, #613), behaviour schema
    ├── triggers.ts       8 tools — webhook / cron / connector-sync triggers, plus the action
│                     vocabulary and the draft preview the console's form is built from (#613),
│                     and the in-place change of one (#980: enable/disable, move a cadence)
    ├── composition.ts   18 tools — supervision (#183), connections (#182) with the delivery outbox,
│                     replay and delete that complete them (#613), loops, loop presets
    ├── account.ts        23 tools — the Needs you inbox (#1640) and its triage (#1697), whoami, platform_health (#198), billing, usage, keys, email, profile, budget limits,
│                     notifications, account preferences (#613), creator and subscriber dashboards
    ├── connectors.ts    14 tools — connector status, folder grants, browsing and importing a
    │                             granted folder's files, which account an instance uses
│                     (#736), the catalogue, this agent's verdict, write consent (#613), and the GitHub App
│                     installation sync with a reason for every org it could not bind (#1081)
    ├── stats.ts          5 tools — declarative stats cards (creator schema + subscriber override) and source vocabulary
    ├── mcp-connections.ts 8 tools — PAGS as an MCP CLIENT: presets, per-(endpoint,tool) grants,
│                     the connection test, the paused-elicitation inbox (#613), and per-instance
│                     account pinning on a multi-account endpoint (#1267)
├── guide.ts          1 tool — the per-instance connection guide (#772)
├── http-profiles.ts  10 tools — named HTTP credential profiles (create/update/rotate/delete/test; metadata only, never a secret) + per-instance bindings (#1123)
├── approvals.ts   3 tools — the account approval gate (#1268): where a held change stands, the gate's settings, and set_approval_gate (weakening an enabled gate is itself held). No tool can approve or deny — that is the owner's act at the console or push link
├── gmail-identity.ts   2 tools — an instance's verified Gmail send-as sender and inbound recipient scope: read the pin, live aliases and named blockers; set/clear it with dry_run (#1279). No tool takes or returns a credential
├── email-worker.ts   6 tools — an instance's worker-backed (Cloudflare) mail: state with named blockers, SECURE enrollment (the owner types the bridge secret in the console; no tool carries one), connection test, pin and sender/reply-identity approval (#1277)
├── discord.ts        15 tools — the native Discord bot: status, connect/rotate (verified with Discord, never returned), disconnect, guilds, channels, per-instance channel grants list/grant/revoke (#1132), channel create/update/delete by the owner's bot (#1625), members, channel access and one member's access grant/remove (#1633), and sorting a category's channels by name (#1702)
├── release-notes.ts  13 tools — who receives an instance's release notes (get/set), a test note to one granted channel, the delivery trail and its retry/reconcile (#1348), and the Slack bot: status, connect/rotate (verified with Slack, never returned), disconnect, channels, and per-instance channel grants list/grant/revoke (#1217)
├── coder-brain.ts    5 tools — the coder brain switch and knobs (#1025, #1027), its questions (#1025), triage reports (#1027) and brain-free auto-pickup (#1233)
    ├── applications.ts  27 tools — the job-application queue across Scout → Tailor → Runner (#958):
    │                     list/get/trace, and the typed decisions (triage, tailor, fill, review, retry,
    │                     resume, cancel) through the console's own action route, the Runner's
    │                     submission policy (#953), uploaded-source selection/readiness (#1004), and LIVE run visibility (#971) — a Runner's fill
    │                     runs, one run as it stands now, its supervisor checkpoints, and a Tailor's
    │                     run (the counterpart of coding_session_capture/coding_timeline), plus bounded
    │                     browser handoff and read-only uncertain-attempt reconciliation (#1013), and the owner's audited
    │                     "nothing was submitted" assertion that allows one retry (#1073)
    ├── recent.ts         4 tools — the instances this account drove most recently, with run health (#787),
    │                     the whole account's activity, and the tag-filtered fleet snapshot + tags (#961)
    │   ── surface-gated ──
    ├── apply.ts          4 tools, gated to surfaces:["apply"]
    ├── repo.ts           3 tools, gated to surfaces:["repo"]
    └── coding.ts         coding_timeline + coding_loop_trace + coding_terminal (gated to
                          surfaces:["coding"]) + 7 loop tools (3 run + 4 objective queue: list, cancel, reorder (#1097), lifecycle)
                          + 3 deprecated aliases of the run tools: start/check/stop_instance_loop (#1243, src/deprecated-alias.ts)
```

**445 tool registrations** (`.tool(` in the files above): 21 in `index.ts`, 1 in
`tools/server-info.ts`, 14 in
`coding-tools.ts`, 2 in `coding-engine-tools.ts`, 2 in `coding-reauth-tools.ts` and 1 in `coding-retarget-tools.ts` — all nineteen behind the `groups.has("coding")` gate — 14 in
`storage-tools.ts`, and 388 across `instance-tools/`. 416 are always registered; 29 are
surface-gated (apply=4, repo=3, coding=22).

These counts add up to the headline: 21 + 1 + 14 + 2 + 2 + 1 + 15 + 380 = 437. They said 88 until #602, which made the paragraph sum to 132 — a total the
same sentence contradicted two clauses earlier; and they said 31 + 13 + 93 = 140 under a
headline of 141 until #696 re-counted them; and said 21 + 12 + 13 + 100 = 146 until #739
added two always-on settings tools; and said 21 + 12 + 13 + 103 = 149 until #772 added
the always-on `get_instance_connection_guide` in its own `instance-tools/guide.ts`; and said
21 + 12 + 13 + 104 = 150 until #787 added the always-on `recent_instances` in
`instance-tools/recent.ts`; and said 21 + 12 + 13 + 105 = 151 until #788 added the two
always-on objective-queue tools (`coding_loop_queue`, `coding_loop_queue_cancel`) beside the
three loop tools in `instance-tools/coding.ts`; and said 21 + 13 + 13 + 107 = 154 until #613
added five always-on notification and account-preference tools to `instance-tools/account.ts`;
and said 21 + 13 + 13 + 112 = 159 until #613's knowledge-writes group added `update_instance_record`
to `storage-tools.ts` and `update_instance_knowledge` + `ingest_instance_knowledge_url` to
`instance-tools/knowledge.ts`; and said 21 + 13 + 14 + 114 = 162 until #613's loop-presets group
added `get_instance_loop_presets` + `set_instance_loop_presets` to `instance-tools/composition.ts`; and said
21 + 13 + 14 + 116 = 164 until #613's product-feedback group added `record_instance_feedback` +
`delete_feedback` to `instance-tools/observability.ts`; and said 21 + 13 + 14 + 118 = 166 until #736
added `get_instance_connector_account` + `set_instance_connector_account` to
`instance-tools/connectors.ts`; and said 21 + 1 + 13 + 2 + 1 + 1 + 15 + 313 = 367 until #1267
added `list_instance_mcp_accounts` + `set_instance_mcp_account` to
`instance-tools/mcp-connections.ts`. The per-file rows in the tree above are
machine-checked against `.tool(` counts; this prose sum is not, so it is the half that rots.

`base.ts` was 1871 lines and 67 of the 86 instance tools THEN REGISTERED until #305 — the
file a tool landed in when nobody decided where it went, and the largest in the repo. That
86 is history and is not the current count (99); it is kept because it is what makes the
1871 lines legible. The nine ungated groups above are that file split along the
registration boundaries it already had; the blocks moved verbatim.

Tests sit beside their modules: `index.test.ts`, `index-auth.test.ts`,
`instance-tools.test.ts`, `instance-tools/contract.test.ts`, `oauth-provider.test.ts`,
`repo-tools.test.ts`, `safety.test.ts`, `storage-tools.test.ts`, and `pinned.test.ts` +
`json-schema-zod.test.ts` for the pinned surface, which the platform-wide guards
(`TOOL_RISK` completeness, `MCP_TOOL_COUNT`, the README table, `SURFACE_LOCK`) deliberately
do not see — its names are an instance's data.

`instance-tools/contract.test.ts` is the one to know about. It holds every tool registered
under `instance-tools/` — 112 of them — to a table of **group, scope, confirmation string,
dry-run behaviour and input fields** —
and every value in that table is DERIVED by driving the registered handler (call it holding
only `read`, then holding everything but `read`, and read the required scope out of the
refusal), not declared. So it catches the failure mode this surface is actually prone to: a
tool that keeps working while quietly losing its gate. If you add or move a tool, that test
tells you exactly what you changed about it.

## Adding a tool

1. Pick the file by group — the layout above says what each one is for. There is no
   default file any more: `base.ts` is the lifecycle group, not the overflow bin (#305).
   If nothing fits, add a group and register it from `instance-tools/index.ts`.
2. Signature: `server.tool(name, description, zodShape, handler)`. `name` is
   `snake_case`. The description is what a calling model reads — say what it does, what
   it does *not* do, and which tool to call first. That call is NOT the SDK's `tool()`:
   `registration.ts` replaces the registrar, so every call site is translated into a
   `registerTool(name, config, cb)` — the only path that can carry a `title`, `annotations`
   or an `outputSchema`, because the SDK froze the tuple overload at protocol 2025-03-26
   (#561). Keep using the tuple; add per-tool metadata in the pipeline, not at the call site.
3. Every authenticated tool takes
   `token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in.")`
   and starts with `const sessionToken = tokenFor(token); if (!sessionToken) return authRequired();`.
4. Then, in this order: `requirePermission` → `if (dry_run) return dryRun(...)` →
   `requireConfirmation` (destructive only) → `authedCall` →
   `audit(..., {action:"completed"})` → `jsonText`. Dry run comes BEFORE confirmation on
   purpose and in every tool: asking what a destructive call *would* do must not itself
   require the confirmation token. (This step used to claim the opposite order; #305's
   contract test drives every tool with `dry_run:true` and no `confirm`, and none of them
   refuses.) **`jsonText` is compact and takes no formatting option (#586)** — the reader is
   a host with a byte ceiling, not a person, and the indented default cost ~22% of every
   result and defeated two byte guards in one day. Do not hand-roll
   `JSON.stringify(v, null, 2)` either: `conformance.test.ts` calls all 150 tools through a
   real client and fails any result whose text is indented JSON, however it was produced.
5. A mutating tool takes `dry_run` unless you can say why a preview is meaningless for
   it, in a comment above the registration (#328). The caller is usually a model: without
   `dry_run` the only way to learn what a call would do is to perform it. Two tools are
   exempt, both because a better preview already exists as a READ tool —
   `call_instance_tool` (`list_instance_tools` reads the registry verdict this Worker
   cannot see) and `coding_loop_stop` (`coding_loop_status` names the run; `stop_instance_loop` is its deprecated alias, #1243). Every
   `destructive` tool takes BOTH `dry_run` and `confirm`; `delete_supervision` was the
   last one that took neither, and `contract.test.ts` now asserts the set is empty.
6. Choose the scope honestly. `write` widens what exists; `runtime` spends or drives
   something; `destructive` deletes, overwrites, or commits an irreversible external
   action. `call_instance_tool` is `write` even for reads because it is a generic
   invoker. Whatever you choose, `instance-tools/contract.test.ts` will read it back out
   of the handler and fail until it is written down.
7. If it is agent-specific, wrap it in `if (groups.has("<surface>"))` — otherwise a user
   who has no such agent sees a tool that can never apply to them.
8. Update the table in `README.md` (its Scope / Dry / Confirm columns are what an agent
   reads) and, if it changes the contract, `AGENTS.md` and `platform-docs/mcp.md`.

## Gotchas

- **Register once.** `McpAgent.onStart()` calls `init()` on every DO start but
  `this.server` outlives it. Registering the same tool twice throws
  `Tool ... is already registered`, which cancels the MCP stream and hangs clients until
  they time out. `this.toolsRegistered` guards it — do not remove it, and do not
  register tools outside `init()`.
- **Never return a bare 200 on a non-`/mcp` path.** MCP's HTTP transport opens a
  long-lived stream with a GET, so a 200 with a short body reads as "stream opened, then
  dropped" and a spec-correct client redials about once a second, forever. Unknown paths
  404; `/` answers a protocol client with a JSON-RPC 405 pointing at `/mcp`. The flood is
  invisible to every guard we have — see the comment in `oauth-provider.ts`.
- **`apiCall` never lets a non-2xx pass as success.** It returns
  `{error: "API <status>", ...}`, so a tool cannot format a failure as a result — but only
  if you *look*. Because it RETURNS rather than throws, discarding the result is a silent
  success claim, and `remove_repo` did exactly that (#325): a failed clear answered
  "Removed all repositories." and wrote `action:"completed"` to the audit log while up to
  20 repos' vectors survived. Bind the result and check `.error` before you report, the
  way `coding_session_message` does.
- **No `isError`.** Nothing in this worker sets it; failures are text starting `Error: `
  or JSON carrying an `error` key. If you add structured error signalling, update
  `AGENTS.md` rule 3 in the same change. The SDK *will* set it for you in one case, which
  is why the pipeline exists: a tool that declares an `outputSchema` and returns no
  `structuredContent` has its call rejected, so `registration.ts` attaches `{error: <the
  refusal text>}` to any such result — otherwise "you are not signed in" would come back as
  a protocol error instead of an answer.
- **An `outputSchema` is a contract, not a hint (#561).** "Servers MUST provide structured
  results that conform to this schema", enforced in `validateToolOutput`. Two tools declare
  one — `list_agents` and `my_instances`, whose payload IS the id the next call needs — and
  both answer with `structuredContent` on every path. Do not add a third without reading
  the API handler that produces the shape: the response belongs to `workers/api`, which
  this worker cannot import, so the schema is a copy and a wrong copy fails a working call.
  Every field stays optional so a field added over there cannot break a call here.
- **Models send JSON strings for object params.** `create_agent` / `update_agent` accept
  `z.union([z.record(z.unknown()), z.string()])` and parse a string, because rejecting it
  turns a working call into a retry loop. Do the same for any new object-shaped argument.
- **`userGroups()` gets ONE retry, then THROWS (#759, #803).** No token → empty set
  immediately, which is correct and costs nothing. A failed lookup is retried once after
  200ms; a second failure throws out of `init()`. The retry covers both a thrown fetch AND
  the `{error}` object `apiCall` returns for a non-2xx — the second was the reachable one,
  and the original `catch` could not see it. The throw is what closed the LATCH: `init()`
  resolves the roster BEFORE `toolsRegistered = true` and before the pipeline is installed,
  so a refused `initialize` leaves nothing registered and the next request starts over
  (partyserver resets its status when `onStart` throws). Before #803 two failures registered
  the always-on set without the gated groups and kept it until DO eviction, with no error
  anywhere. Keep that order: latch → pipeline → registrations, all after the one network
  call, because none of them is re-runnable. So "my tool disappeared" is now an auth or
  subscription fact, not a registration bug.
- **`/health`'s `tools` count comes from `src/tool-count.ts`.** It answered a hardcoded
  `41` for months while 124 were registered — and `oauth-provider.test.ts` asserted the
  41, so the test locked the wrong number in rather than catching it. `index.test.ts` now
  holds `MCP_TOOL_COUNT` / `MCP_TOOL_ALWAYS_ON` to a REAL registration run, and
  `scripts/docs-drift.mjs` holds every prose claim to the constants. Adding a tool fails
  the test until the constant moves. `tools/list` is still the authoritative surface for a
  given connection, because 29 tools are surface-gated.

## Bindings and secrets

`wrangler.toml`:

| Kind | Name | Purpose |
|---|---|---|
| var | `API_BASE` | `https://api.proagentstore.online` |
| var | `AUTH_START` | `…/v1/auth/github/start`; `startEndpointFor` rewrites the provider segment |
| var | `GITHUB_ORG` | `ProAgentStore` |
| var | `MCP_READ_ONLY` | Unset by default. `"1"` forces server-wide read-only. |
| KV | `OAUTH_KV` | OAuth tokens/grants, `authreq:` nonces, `audit_idx:`/`audit_all:` ledger (legacy `audit:` until it expires) |
| DO | `MCP_OBJECT` → `PagsMcp` | SQLite-backed, migration tag `v1` |
| secret | `SESSION_SIGNING_KEY` | Must match the API worker's |
| secret | `GITHUB_TOKEN` | Org PAT for repo scaffold/read/write tools |

Secrets are **not** in Doppler (no such project). Names live in `~/dev/ops/inventory.yaml`; values are SOPS-encrypted in `~/dev/ops/secrets.enc.yaml` once rotated; Worker runtime secrets go in via `wrangler secret put`. Never commit a value.

## Commands

```bash
pnpm --filter proagentstore-mcp dev
pnpm --filter proagentstore-mcp typecheck
npx vitest run workers/mcp      # from the repo root
pnpm --filter proagentstore-mcp deploy
```

Deploys run from CI, not from a laptop. `.github/workflows/deploy-mcp.yml` fires on any
push to `main` touching `workers/mcp/**`: install → `pnpm --filter proagentstore-mcp
typecheck` → `wrangler deploy` → a `/health` smoke test (5 retries).
`.github/workflows/publish-mcp-registry.yml` republishes `server.json` to the MCP
registry when that file changes, via `mcp-publisher` with GitHub OIDC.

The version is **one constant** — `MCP_SERVER_VERSION` in `src/server-version.ts` (#573).
`index.ts` imports it for `serverInfo.version`, so that half cannot diverge. **Three other
files restate it by hand — four statements in total** — and `pnpm docs:drift`'s
wire-surface arm fails when any of the four disagree, including when someone re-types the
literal back into the `McpServer` constructor:

| Statement | Why it cannot import the constant |
|---|---|
| `src/server-version.ts` | the constant itself |
| `server.json` | JSON, consumed by an external publisher |
| `store/.well-known/mcp-server.json` | JSON, served from `workers/host` |
| `platform-docs/mcp.md` | prose |

The third is the one to remember, and this doc said "the three" until #602 — omitting the
served `/.well-known/` copy, which is **the exact statement #573's own first pass missed**.
`scripts/lib/wire-surface.mjs:285` exists solely because of that miss. A doc that drops it
again re-teaches the original bug, so if you add a fifth statement, add a row here.

So bump the CONSTANT and let the other three follow it — never the other way round. That constant's own comment
carries the rule for when a bump is due (the served surface changed: tool names, input
schemas, annotations, output schemas or `instructions` — not a reworded description).

You will not have to remember. `src/surface-lock.ts` records a hash of the published
surface per version, and `conformance.test.ts` recomputes it from a real `tools/list`; a
surface change fails the build with the computed hash to paste and the bump named as the
fix. Regenerate by running that test, never by hand-editing a hash — and add a NEW entry
rather than editing the one for a version already published to the MCP registry. That last
part is enforced, not advised: `scripts/check-surface-lock.mjs --require-history` (a CI
gate) reads the file's git history and fails when a recorded entry changes or disappears.
