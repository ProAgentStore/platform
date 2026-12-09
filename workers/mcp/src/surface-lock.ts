/**
 * The published surface, hashed, keyed by the version that published it (#573 AC2).
 *
 * ── What this closes
 *
 * #573 made `serverInfo.version` and `server.json` read from one constant, so the four
 * statements of the version can no longer disagree. What it did NOT do is make that number
 * move. Four statements agreeing at `0.1.1` is the correct resting state and is also exactly
 * what the repo looked like through #561's four commits, which between them annotated all
 * 135 tools, added a server `instructions` string and changed `my_instances` from a bare
 * array to `{"instances":[…]}` — a consumer-visible shape change — while every version
 * statement sat still.
 *
 * A caching host is the reason this matters. Hosts cache the tool list; the ProAgentStore
 * connector in ChatGPT served the pre-`b2b0ac4` unannotated list until someone refreshed it
 * by hand. (Standard host behaviour, and stated as such: that a bump would specifically have
 * made OpenAI's client re-fetch was never tested against it.)
 *
 * ── DECISION 1 — what is IN the fingerprint
 *
 * **Everything a client receives, except `description`.** Not a list of fields, deliberately:
 * a list would drift from what the SDK actually publishes, and this whole ticket is about two
 * hand-maintained restatements of one fact. The hash is taken over the real `tools/list`
 * objects with `description` deleted, plus `SERVER_INSTRUCTIONS`. A field the MCP SDK starts
 * publishing tomorrow is inside the fingerprint the day it appears, with nobody remembering
 * to add it. In practice that covers the tool NAME set, `inputSchema`, `annotations`,
 * `outputSchema` and `title` — which is what `MCP_SERVER_VERSION`'s own docstring already
 * says the surface is, and the two must not be allowed to disagree.
 *
 * `description` is excluded, and this is a decision rather than an oversight: a description
 * is prose a model reads, not a contract a client builds against. #565 rewrote
 * `usage_summary`'s description hours before this landed and correctly did not bump the
 * version. Making every wording fix a version bump trains people to skip the bump, which
 * costs more than it buys.
 *
 * ── DECISION 2 — what happens on a mismatch
 *
 * It FAILS, and says "the surface moved; bump `MCP_SERVER_VERSION` and add its entry here".
 * It does not bump anything itself. An auto-bump changes the number without anyone deciding
 * it changed, which is how a version stops meaning what it claims to mean — and this file
 * exists because a version stopped meaning anything.
 *
 * ── What this DOES and DOES NOT guarantee
 *
 * It makes a surface change impossible to ship SILENTLY: the build goes red and the failure
 * names the version bump as the fix. On its own it did NOT prove the version moved, because
 * the entries below could be edited in place instead of appended to — and that was not a
 * theoretical hole. Measured on 2026-08-15 (#576): one sentence appended to
 * `SERVER_INSTRUCTIONS` plus an in-place rewrite of the `0.1.2` entry passed all twelve
 * other CI gates, because nothing else in the repo compares `SERVER_INSTRUCTIONS` to
 * anything.
 *
 * `scripts/check-surface-lock.mjs --require-history` closes it: the map is APPEND-ONLY, and
 * an entry that changes or disappears after being recorded fails CI. That is why the lock is
 * keyed BY VERSION rather than being a bare hash — the shape is what makes the invariant
 * expressible. Adding a version is free; rewriting one is a claim about an artefact already
 * published to the MCP registry, and is refused.
 *
 * ── Regenerating
 *
 * Do not hand-edit a hash. Run `pnpm vitest run workers/mcp/src/conformance.test.ts` — the
 * failure prints the computed value. Then bump `MCP_SERVER_VERSION` and add a NEW entry.
 */
export const SURFACE_LOCK: Record<string, string> = {
	// The surface as published at 0.1.1 — 135 tools, `readOnlyHint`/`destructiveHint`
	// throughout, `outputSchema` on `list_agents` and `my_instances`, and the server
	// `instructions` added by 951ef59. Recorded, not chosen: it is what the code served.
	//
	// Kept now that 0.1.2 supersedes it. Only the CURRENT version's entry is compared, so a
	// past entry does nothing mechanically — it is here so that changing one is a visible act
	// rather than a one-line "update the fingerprint".
	"0.1.1": "sha256:e48a4a9e57dfd0c14043ed08d1698ee48fae5748eb4e4b96112c6be39b323f89",
	// 0.1.2 (#574): `create_instance_task` and the other write tools gained an argument
	// saying where the result is readable, which is an `inputSchema` change and therefore a
	// surface change. That bump was made BY HAND, correctly, hours before this ratchet
	// landed — and this entry is the first thing the ratchet ever demanded, since rebasing
	// onto it failed with "surface-lock.ts has no entry for MCP_SERVER_VERSION 0.1.2".
	"0.1.2": "sha256:fa4b1a42a18b7b0bc9f52f81d4443b6a934a898bf0e1fcd1dcaf9d0d610405bb",
	// 0.1.3 (#581/#527): `coding_timeline` registered, the first MCP reader of the
	// `coding_timeline` table — a NAME added to the surface-gated coding group, which is the
	// first bullet of `MCP_SERVER_VERSION`'s own list. The three description changes that came
	// with it (`check_instance_loop` and `coding_loop_status` no longer implying they speak for
	// the engine, #580 AC3; `coding_session_capture` saying an ended session's empty pane is not
	// evidence of an idle run) are NOT what moved this hash — descriptions are excluded from the
	// fingerprint on purpose. Appended, never edited in place: 0.1.2 is published.
	"0.1.3": "sha256:f3cc58b5e73ffe3c9a6457a21ea247b971cba7af9fa7ba6c122f89f6ef86e682",
	// 0.1.4 (#578): `list_instance_tools`'s `schemas` argument reworded — it claimed schemas were
	// "the bulk of the response", measured at 18% against 38% for the descriptions of rows the
	// agent cannot run. A `.describe()` on a PARAMETER lands inside `inputSchema`, which IS in the
	// fingerprint, unlike the tool's own description; this entry exists because the lock caught
	// exactly that distinction. 0.1.3 is live in the registry as `isLatest` — appended, not edited.
	"0.1.4": "sha256:7963715848df074622b41a352f96714b1c90e573466d9e56f725f7df94b36dcf",
	// 0.1.5 (#595): `vector_stats` and `my_agents` each gained `offset` and `limit`. Both were
	// measured over a calling host's 64 KiB limit in production AFTER #586's compaction —
	// 151,700 B and 66,013 B — so the collections they return are now paged, and an argument
	// added to a tool lands in `inputSchema`, which IS in the fingerprint. The result SHAPES also
	// changed (both now lead with the totals and carry a `page`), which is a consumer-visible
	// change the fingerprint cannot see: it hashes what a host is TOLD about a tool, not what the
	// tool answers. That is the same gap #561 fell through when `my_instances` became
	// `{"instances":[…]}` under a frozen version, and it is why the bump is justified twice over
	// here. Appended, never edited: 0.1.4 is published.
	"0.1.5": "sha256:cf3a8e35a95a152601e5cea1fed4bcae56b15bcffd87651d8b499a6048d72951",
	// 0.1.6 (#614): `agent_trace` gained `offset`, and `instance_board` gained `offset` and
	// `limit`. Both were measured over a calling host's 64 KiB limit in production — 163,437 B and
	// 128,692 B, the two #595 recorded as KNOWN_OVER and could not fix because their files were
	// held open — so the collections they return are now paged, and an argument added to a tool
	// lands in `inputSchema`, which IS in the fingerprint.
	//
	// `agent_trace` is the one that matters: the server's own `instructions` string tells a client
	// to "call agent_trace first" when debugging an agent, so at 2.5x the ceiling the documented
	// first step of debugging was the one call a conforming host could not make.
	//
	// Both result SHAPES also changed — each now leads with the totals it must never reduce
	// (`count`; `jobCount` + `columns`) and carries a `page`. The fingerprint cannot see that: it
	// hashes what a host is TOLD about a tool, not what the tool answers. Same gap #561 fell
	// through when `my_instances` became `{"instances":[…]}` under a frozen version, so the bump
	// is justified twice over here as it was for 0.1.5. Appended, never edited: 0.1.5 is published.
	"0.1.6": "sha256:bdf6eb2efd98c4df362bbc6762537ca8b687dc9a03ce21a519326a73c21b9e98",
	// 0.1.7 (#672): `whoami` registered — a new tool NAME in the always-on `account` group,
	// the first bullet of `MCP_SERVER_VERSION`'s list, so the served surface grew by one and
	// this hash moves. It reads the new `GET /v1/auth/me/account` and is annotated `read`
	// (`readOnlyHint: true`), matching its ungated gate. Appended, never edited: 0.1.6 is published.
	"0.1.7": "sha256:5a0bca0af76e29fa7ac6dcd673d76a8ba7a32dc9c6d506f3aa7b2e30c99eade8",
	// 0.1.8 (#674/#671): two surface changes in one bump, because they ship in one commit.
	//
	//   · `coding_timeline` gained `before`, the backward cursor. An argument lands in
	//     `inputSchema`, which IS in the fingerprint. The change that PROMPTED it is invisible to
	//     this hash and is the more consequential one: a call with no cursor now returns the NEWEST
	//     page rather than the oldest. That is a result-shape change of the kind #561 fell through
	//     under a frozen version — `has_more` still means "there is more", but in the other
	//     direction — so the bump is justified twice over here, as it was for 0.1.5 and 0.1.6.
	//   · Three tool NAMES registered in the always-on `runtime` group — `list_runner_nodes`,
	//     `instance_runner_node`, `set_instance_runner_node` — which is the first bullet of
	//     `MCP_SERVER_VERSION`'s list. 137 tools to 140, 118 always-on to 121.
	//
	// Appended, never edited in place: 0.1.7 is published.
	"0.1.8": "sha256:599bfad95dd9c388d3c10719eb91037881c8d69601784c406180d42f571331d2",
	// 0.1.9 (PAS #137): one new tool NAME in the always-on `board` group, `update_board_ticket`.
	// A board ticket could be filed and moved but never edited, so correcting one word meant
	// filing a replacement and cancelling the original, leaving a dead card behind.
	//
	// The set of registered tool names is the first bullet of server-version.ts's bump list, and
	// it is the one a caching host is most exposed to: a host holding the 0.1.8 list does not know
	// this tool exists, and unlike a widened `inputSchema` there is no degraded call it can still
	// make. Appended, never edited: 0.1.8 is published.
	"0.1.9": "sha256:48d7f82fa78bef415b3b87c61d7e9860c18f65901aec20c74f892ad23d77ff04",
	// 0.1.10 (#681): `agent_deploy_status` gained a `token` argument — the audit found it was
	// the sole GitHub-backed tool taking no token and running no `ownsAgent()` check, reaching
	// GitHub with the worker's own credential for any repo name in the org. Adding the token
	// lands in `inputSchema`, which IS in the fingerprint, so this hash moves. The paired
	// `ownsAgent()` + `requirePermission("read", …)` guards are handler internals — a change to
	// WHEN a call is refused, not WHAT is published — and do not themselves move the surface.
	// The nine `storage-tools.ts` `.describe()` additions shipped in the same change are on the
	// tools' own token params but are DESCRIPTIONS, excluded from the fingerprint on purpose.
	// (Originally authored as 0.1.8 pre-rebase; 0.1.8 and 0.1.9 landed first, so this is 0.1.10.)
	// Appended, never edited: 0.1.9 is published.
	"0.1.10": "sha256:5ad96d5d35a9dbc8a3b30a64d756789ea8838321655c8178803edb9754387b6d",
	// 0.1.11 (#696): one new tool NAME in the surface-gated `coding` group,
	// `coding_session_open`, plus a reworded `session_id` PARAMETER on `coding_session_message`
	// — a `.describe()` on an argument lands inside `inputSchema`, which IS in the fingerprint,
	// unlike a tool's own description.
	//
	// The name is the half a caching host cannot work around: #408's four-day conversation
	// continuity was reachable only from the console, because the sole MCP opener
	// (`coding_session_fresh`) hardcodes the flag that turns it off. A host holding the 0.1.10
	// list does not know the opener exists, and there is no degraded call it can make instead.
	// (Authored as 0.1.10 pre-rebase; #681 landed that number first — the same collision the
	// entry above records, and the reason this map is append-only rather than renumbered.)
	// Appended, never edited: 0.1.10 is published.
	"0.1.11": "sha256:5b9c234f3e8b6f35ee19c890c3fb1b18e9e31f523692817e3cc9f45d3a27022a",
	// 0.1.12 (#699): one new tool NAME in the surface-gated `coding` group, `coding_terminal` —
	// the first bullet of `MCP_SERVER_VERSION`'s list, so 142 registrations become 143 and 20
	// surface-gated become 21. `MCP_TOOL_ALWAYS_ON` does not move: the registration sits inside
	// the same `groups.has("coding")` gate as `coding_timeline`.
	//
	// It is the name a caching host cannot work around, and this one has no degraded substitute at
	// all: a finished run's terminal text was reachable through `?terminal=1` on a route MCP never
	// called, while the only MCP reader served a 400-character tail — 3,200 of 64,000 stored
	// characters on the session measured on 2026-08-18, i.e. 5%. A host holding the 0.1.11 list
	// does not know this tool exists and its alternatives are the tail and an empty pane.
	//
	// The two description changes that ship with it — `coding_timeline` and
	// `coding_session_capture` naming it for the finished-session case — are NOT what moved this
	// hash; descriptions are excluded from the fingerprint on purpose. Appended, never edited in
	// place: 0.1.11 is published.
	"0.1.12": "sha256:5c7324bc914e95114c5aada181c29a1c6b3effe8f85ad90ec9529c2807e3fff8",
	// 0.1.13 (#667): two new tool NAMES in the always-on `composition` group,
	// `set_supervision_enabled` and `set_connection_enabled` — the first bullet of
	// `MCP_SERVER_VERSION`'s list, so 143 registrations become 145 and 122 always-on become 124.
	// `MCP_TOOL_GATED` does not move: composition is registered ungated, like base.
	//
	// They are the pause `agent_connections.enabled` (#644) and `agent_supervision.enabled` (#664)
	// each got a writer and a `PATCH …/{id} {enabled}` route for and no tool. A host holding the
	// 0.1.12 list does not know they exist, and unlike a widened `inputSchema` there is no degraded
	// call it can make instead — the only substitute on that surface is `delete_supervision`, which
	// is the destructive act the pause exists to avoid: it throws away the subordinate's standing
	// direction, or the connection's routing filter and target pipeline, and orphans the outbox
	// rows that say what is stuck. A stale list therefore does not merely omit the tool; it leaves
	// the caller with a worse one that looks like the answer.
	//
	// Appended, never edited in place: 0.1.12 is published.
	"0.1.13": "sha256:442ab86457e43cdf6e11ecf72d7280a68f402ebaf0439607b1cb10a11a815ee2",
	// 0.1.14 (#743): a sentence added to `SERVER_INSTRUCTIONS`, which is the one non-tool input to
	// this hash and the only reason this bump exists. No tool name, `inputSchema`, annotation or
	// `outputSchema` moved.
	//
	// What it says is the routing rule this surface never carried: an instance's OWN connector
	// tools are one level down, so `list_instance_tools` + `call_instance_tool` comes BEFORE
	// `coding_session_message`. Measured 2026-08-23 — an external client asked to triage a repo's
	// issues, told its user it had "no GitHub connector", drove the owner's CLI to run
	// `gh issue list`, read a truncated pane, and advised configuring a connector that was already
	// declared, consented and callable on that instance. `grep -c "call_instance_tool\|
	// list_instance_tools"` over `platform-guide.ts` returned 0, and `SERVER_INSTRUCTIONS` named
	// neither: the pattern was undiscoverable from the two documents whose job is to describe this
	// platform to a model.
	//
	// A result SHAPE also changed, which this hash cannot see and which is therefore recorded here
	// rather than left to be found: `coding_repos_list` answers `{repos: […]}` instead of a bare
	// array, with an optional `hint` beside it. Same change `my_instances` made under a frozen
	// version in #561 — the gap 0.1.5 and 0.1.6 also had to name — so the bump is justified twice
	// over, as it was for those two.
	//
	// The description changes shipping with this (`coding_session_message` saying it is the
	// fallback) are NOT what moved the hash; descriptions are excluded from the fingerprint on
	// purpose, per DECISION 1 above. Appended, never edited in place: 0.1.13 is published.
	"0.1.14": "sha256:586017fa55be526d398c55945cedee7cff0db4ce6d6cd083ccdd940dd59d526d",
	// 0.1.15 (#716): `subscribe_agent` gained an `idempotency_key` argument — a caller-supplied
	// dedup guard that lets a retry after a lost-response error return the existing instance
	// instead of creating a duplicate. An argument added to a tool lands in `inputSchema`, which
	// IS in the fingerprint. No tool name, annotation or `outputSchema` moved.
	// Appended, never edited in place: 0.1.14 is published.
	"0.1.15": "sha256:f2a8fae67c5502cceaca8459699f5c90f92277d1b3bb1f797f5531319b107e1d",
	// 0.1.16 (#762): `upload_agent_file` gained `content_base64` — an optional standard-base64
	// argument that lets any tool or connector put binary bytes (a Word form, an image, a PDF)
	// directly into the agent file store. `content` is now optional (one of the two must be
	// provided); an argument added or made optional lands in `inputSchema`, which IS in the
	// fingerprint. No tool name, annotation, or outputSchema moved. The symmetric change to the
	// agent-DO `upload_file` tool declaration is handler-only: its `ToolDef` is consumed inside
	// the DO and not exposed through the MCP surface.
	// Appended, never edited in place: 0.1.15 is published.
	"0.1.16": "sha256:a68aca8589a0e2dae8d8bc88281afc74bd2d1426d1b53e621d3d56a8ee34677a",
	// 0.1.17 (#683): one new tool NAME in the surface-gated `coding` group,
	// `coding_instance_deploy_status` — the first bullet of `MCP_SERVER_VERSION`'s bump list.
	// 145 registrations become 146, 21 surface-gated become 22 (coding: 14 → 15).
	// `MCP_TOOL_ALWAYS_ON` does not move: this registration sits inside the same
	// `groups.has("coding")` gate as the other coding tools.
	//
	// The new tool reads GitHub Actions workflow runs for a coding instance's registered repo
	// (any `owner/repo`, not only a ProAgentStore agent repo). It is `read`-scoped and
	// uses the worker's `GITHUB_TOKEN` — same credential as `agent_deploy_status`, but
	// without assuming the repo is in the `GITHUB_ORG` org or that the workflow is `deploy.yml`.
	//
	// Appended, never edited in place: 0.1.16 is published.
	"0.1.17": "sha256:cd24991cf9659bb8f09af6b4ad3ef47b8f2d4e72352b6fffb18fc12d063d78f9",
	// 0.1.18 (#739): two new tool NAMES registered unconditionally (always-on):
	// `get_instance_operator_manual` (read) and `set_instance_operator_manual` (write).
	// 146 registrations become 148; `MCP_TOOL_ALWAYS_ON` moves 124 → 126;
	// `MCP_TOOL_GATED` (derived) stays at 22 — neither tool is surface-gated.
	//
	// These are the MCP half of the caller-facing operator manual (#739 Slice 1). The agent
	// also gets a BASE-tier `read_operator_manual` tool (not on this surface) and a bounded
	// injected notice in `agent-think.ts`, both in the same commit.
	//
	// Appended, never edited in place: 0.1.17 is published.
	"0.1.18": "sha256:ab5fcce1033ec9a84e31d42ec01915e6f72d57720b40ce2b03e04605708decc5",
	// 0.1.19 (#767): one new tool NAME in the surface-gated `coding` group,
	// `coding_loop_trace` — the run-id-addressable reader for the same coding timeline feed
	// `coding_timeline` already exposes by session. The API now accepts `run_id` on
	// `GET /v1/instances/:id/coding/timeline`, so MCP can hand a caller the live
	// timeline/tool-call/terminal-tail events for the `runId` returned by `coding_loop_start`
	// without first making it discover the session id.
	//
	// It is read-scoped and gated to `surfaces:["coding"]`; 148 registrations become 149, and
	// the surface-gated count moves 22 → 23. `MCP_TOOL_ALWAYS_ON` does not move.
	//
	// Appended, never edited in place: 0.1.18 is published.
	"0.1.19": "sha256:e1b7b7da1444269800746126ac2a3c76853e1b4756d14b60866b2cf0bae4f81b",
	// 0.1.20 (#769): SERVER_INSTRUCTIONS now tells MCP callers to read the exact
	// tools/list input schemas and copy opaque ids exactly. Runtime tools,
	// call_instance_tool and chat_with_agent parameter descriptions were strengthened
	// to prevent first-call parameter errors. Argument descriptions live in inputSchema,
	// so this is a served surface change. No tool names or counts changed.
	//
	// Appended, never edited in place: 0.1.19 is published.
	"0.1.20": "sha256:d9f550de7233837e5ae90de5b508ac67e58ad2feff5b74a90358a120c4fa5aa9",
	// 0.1.21 (#772): one new tool NAME registered unconditionally (always-on),
	// `get_instance_connection_guide` (read). 149 registrations become 150;
	// `MCP_TOOL_ALWAYS_ON` moves 126 → 127; `MCP_TOOL_GATED` (derived) stays at 23 —
	// the tool is not surface-gated, because the discovery problem it solves belongs to
	// every agent type rather than to the ones with a console surface.
	//
	// It renders the per-instance connection guide: the instance id, its agent type, its
	// registered repos, the tools it actually exposes with their exact field names, and a
	// worked `call_instance_tool` example built from a real input schema. The facts are the
	// ones `list_instance_tools` already returns — read through the SAME
	// `instanceToolPolicy` + `projectToolListing` pair `GET /v1/instances/:id/tools` uses, so
	// the guide cannot become a second answer to "what may this instance run". Nothing is
	// stored: the document is rendered per call, per #739 Decision 4.
	//
	// Appended, never edited in place: 0.1.20 is published.
	"0.1.21": "sha256:8ed85ef12e0efb94a154f4c562eaffa2350c5c7cdf193979c3320709c879efbd",
	// 0.1.22 (#783): the pinned session. No platform-wide tool name, schema or annotation
	// moved and `MCP_TOOL_COUNT` stays at 150; what moved is `SERVER_INSTRUCTIONS`, which now
	// ends with one sentence telling a caller that `/mcp/i/<instance_id>` publishes only that
	// instance's own tools (no `instance_id` argument) plus chat/guide/messages. The
	// instructions are inside the fingerprint by DECISION 1, so this is a served-surface
	// change and the version moves. The pinned surface itself is not in this hash: its names
	// are an instance's policy rows, held to their own contract in `pinned.test.ts`.
	//
	// Appended, never edited in place: 0.1.21 is published.
	"0.1.22": "sha256:0565f1ca5211d6b338a2268514c0ab56d4d761d019982473a0c384b98a3a497d",
	// 0.1.23 (#787): one new tool NAME registered unconditionally (always-on), `recent_instances`
	// (read) — the first bullet of `MCP_SERVER_VERSION`'s bump list. 150 registrations become
	// 151; `MCP_TOOL_ALWAYS_ON` moves 127 → 128; `MCP_TOOL_GATED` (derived) stays at 23.
	// `SERVER_INSTRUCTIONS` also moved: its id-first sentence now names the new tool beside
	// `my_instances`, and the instructions are inside the fingerprint by DECISION 1.
	//
	// It is the name a caching host cannot work around, and the one this ticket exists for: a
	// fresh conversation asking "what was I working on?" had only `my_instances` (the whole
	// roster, ordered by the instance's own activity) and `coding_loop_status` (one instance,
	// id required). The recency signal did not exist — read tools audit nothing — so the same
	// change records it, from the registration pipeline, which is why no `inputSchema` moved:
	// the recording is a property of the seam, not an argument on any tool.
	//
	// Appended, never edited in place: 0.1.22 is published.
	"0.1.23": "sha256:a468f949178aaa27b85a5edfcf40bf4b5dd637ec74c6f3ad94f165dac7da6890",
	// 0.1.24 (#788): queued follow-up objectives. THREE things a client receives moved, and all
	// three are the first bullets of `MCP_SERVER_VERSION`'s own list:
	//
	//   * two new tool NAMES, both always-on beside `coding_loop_start` rather than surface-gated
	//     (the Agent Loop tools have never been gated — the queue belongs to the same verb):
	//     `coding_loop_queue` (read) and `coding_loop_queue_cancel` (write). 151 registrations
	//     become 153; `MCP_TOOL_ALWAYS_ON` moves 128 → 130; `MCP_TOOL_GATED` (derived) stays at 23.
	//   * an `inputSchema` change on `coding_loop_start`: the `queue_if_busy` argument, which turns
	//     a busy repo from an outright refusal into a queued objective the platform starts when the
	//     active run reaches a terminal state.
	//   * the annotations for the two new names, from `tool-metadata.ts`.
	//
	// `SERVER_INSTRUCTIONS` did NOT move. The queue is reached through `coding_loop_start`, which
	// the instructions already name, and adding a sentence for every tool is how that string stops
	// being read.
	//
	// Appended, never edited in place: 0.1.23 is published.
	"0.1.24": "sha256:8c3f4657df1d24196df6b1fc937e95babd811c42fac0911c3c346262ca3f7960",
	// 0.1.25 (#692): one new tool NAME, `coding_repo_remove` — the first bullet of
	// `MCP_SERVER_VERSION`'s bump list. SURFACE-GATED, not always-on: it lives in
	// `coding-tools.ts` behind `groups.has("coding")` beside `coding_repo_add`, so 153
	// registrations become 154, `MCP_TOOL_GATED` (derived) moves 23 → 24, and
	// `MCP_TOOL_ALWAYS_ON` stays at 130.
	//
	// It closes an asymmetry rather than adding a capability: the surface could ATTACH a repo to a
	// coding instance (`coding_repo_add`) and had no way to detach one, so a binding created by
	// automation could only be removed by a human in the console. The endpoint it calls,
	// `DELETE /v1/instances/:id/coding/repos/:repoId`, has existed all along — its only caller was
	// `agents/coder/web`, which is why the MCP parity guard never saw the gap (that guard inventories
	// `store/console/src`).
	//
	// Annotated `destructive` (`destructiveHint: true`), with a `confirm` string and a `dry_run`,
	// because removing the binding asks the runner to end any active engine on that repo.
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.24 is published.
	"0.1.25": "sha256:ec2538db46e034243a5f9b0474d7c99e55e14680b30beaa7910044dd25a0ef89",
	// 0.1.26 (#804): an `inputSchema` change on `coding_loop_start`, and no new name — 154
	// registrations, `MCP_TOOL_ALWAYS_ON` 130, `MCP_TOOL_GATED` 24, all unchanged.
	//
	//   * `repair_checkout` (boolean, optional): start a REPAIR run — the sync gate (#801) lets it
	//     through, the platform writes its objective (get onto the branch, in sync with upstream,
	//     clean tree, nothing deleted), and it may do no other work. It is the way out of a block
	//     that needs no hands on the machine, and every block message for a behind/diverged
	//     checkout now ends by naming it.
	//   * `objective` becomes OPTIONAL in the schema, because a repair run's objective is the
	//     platform's. The handler still refuses a work run without one; the schema cannot say
	//     "required unless", so the `.describe()` does.
	//
	// `SERVER_INSTRUCTIONS` did NOT move: the flag is reached through `coding_loop_start`, which
	// the instructions already name.
	//
	// Appended, never edited in place: 0.1.25 is published.
	"0.1.26": "sha256:6bf384ce80d5a273d0ba907e65169d5b7e5a4aaaafb389ad35ca6b62b6dab083",
	// 0.1.27 (#774): `SERVER_INSTRUCTIONS` only — the last bullet of `MCP_SERVER_VERSION`'s bump list.
	// No tool name, schema or annotation moved: 154 registrations, `MCP_TOOL_ALWAYS_ON` 130,
	// `MCP_TOOL_GATED` 24, all unchanged.
	//
	// Two sentences after the #743 one (both from `instance-tool-guidance.ts`, which `PLATFORM_GUIDE`
	// also renders):
	//   * NESTED_TOOL_SEQUENCE — `list_instance_tools` with `schemas:true`, then `call_instance_tool`
	//     with the field names that schema declares, only for a row whose `invocableBy` lists it.
	//     #743 named the pattern; an orchestrator still guessed `issue_number` for `number`.
	//   * DIRECT_BEFORE_RUN — a job needing no code change is one such call, not a `coding_loop_start`.
	//
	// `my_instances` still sits in the first sentence, inside the 512-character cut.
	//
	// Appended, never edited in place: 0.1.26 is published.
	"0.1.27": "sha256:17fa7a94d3f9fbfb33177a8d02f1c1a89b8187abc4428d7f841ab61c91f3787d",
	// 0.1.28 (#613, the notifications and account-preferences group): five new tool NAMES, all
	// ALWAYS-ON in `instance-tools/account.ts` — 154 registrations become 159, `MCP_TOOL_ALWAYS_ON`
	// 130 → 135, `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_notifications` (read) — GET /v1/notifications, `unread_only` + `limit`.
	//   * `mark_notification_read` (write, dry_run) — POST /v1/notifications/:id/read. The route now
	//     answers 404 for an id that matched nothing instead of `{success:true}`.
	//   * `mark_all_notifications_read` (write, dry_run) — POST /v1/notifications/read-all.
	//   * `get_account_preferences` (read) — GET /v1/preferences.
	//   * `set_account_preferences` (write, dry_run) — PUT /v1/preferences, sending only the sections
	//     supplied: `timezone`, `notifications`, `voice`, `translation`.
	//
	// Closes that group's `KNOWN_GAPS` entry (5 routes; parity 85 → 90 reachable, 71 → 66 gaps).
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.27 is published.
	"0.1.28": "sha256:5104784d5f734fd2efb24f0bbe701d60ef2c4999213adb4faa0d916cb57ecaea",
	// 0.1.29 (#613, the knowledge-writes group): three new tool NAMES, all ALWAYS-ON — 159
	// registrations become 162, `MCP_TOOL_ALWAYS_ON` 135 → 138, `MCP_TOOL_GATED` stays 24.
	//
	//   * `update_instance_knowledge` (write, dry_run) — PUT /v1/instances/:id/knowledge/:docId in
	//     `instance-tools/knowledge.ts`; sends only `title` / `content` as supplied, keeps the id.
	//   * `ingest_instance_knowledge_url` (write, dry_run) — POST /v1/instances/:id/knowledge/ingest-url
	//     in the same file; the DO fetches (SSRF-guarded), the dry run fetches nothing.
	//   * `update_instance_record` (write, dry_run) — PUT /v1/instances/:id/collections/:name/records/:id
	//     in `storage-tools.ts`, beside `insert_instance_record`; `data` is merged, never a replace.
	//
	// Closes that group's `KNOWN_GAPS` entry (3 routes; parity 90 → 93 reachable, 66 → 63 gaps).
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.28 is published.
	"0.1.29": "sha256:471c265d4651b476b45ffaf857c92dfe18eaaf8209bf83e1d044515ab77f0944",
	// 0.1.30 (#613, the loop-presets group): two new tool NAMES, both ALWAYS-ON — 162
	// registrations become 164, `MCP_TOOL_ALWAYS_ON` 138 → 140, `MCP_TOOL_GATED` stays 24.
	//
	//   * `get_instance_loop_presets` (read) — GET /v1/instances/:id/loop-presets in
	//     `instance-tools/composition.ts`, beside `start_instance_loop`.
	//   * `set_instance_loop_presets` (write, dry_run) — PUT to the same route; replaces the list,
	//     `[]` clears the instance's own; a list the route would trim or drop is refused first.
	//
	// Closes that group's `KNOWN_GAPS` entry (2 routes; parity 93 → 95 reachable, 63 → 61 gaps).
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.29 is published.
	"0.1.30": "sha256:47d1cafcfb5baa6e3377e75fd43cb31c30352d58ec98becb4d1a89a712389a18",
	// 0.1.31 (#613, the product-feedback group): two new tool NAMES, both ALWAYS-ON — 164
	// registrations become 166, `MCP_TOOL_ALWAYS_ON` 140 → 142, `MCP_TOOL_GATED` stays 24.
	//
	//   * `record_instance_feedback` (write, dry_run) — POST /v1/feedback in
	//     `instance-tools/observability.ts`, beside `list_feedback`; `author: "user"` under a
	//     description requiring the owner's words, every row stamped `context.via = "mcp"`.
	//   * `delete_feedback` (destructive, dry_run + confirm) — DELETE /v1/feedback/:id.
	//
	// Closes that group's `KNOWN_GAPS` entry (2 routes; parity 95 → 97 reachable, 61 → 59 gaps),
	// and with it the entry's stale claim that `list_feedback` did not exist.
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.30 is published.
	"0.1.31": "sha256:e38a1fa93e8eb15e4c1b010692e6166c5cd9d505102076b05f4b3f0c43c9823e",
	// 0.1.32 (#736 item b, which account an instance uses): two new tool NAMES, both ALWAYS-ON —
	// 166 registrations become 168, `MCP_TOOL_ALWAYS_ON` 142 → 144, `MCP_TOOL_GATED` stays 24.
	//
	//   * `get_instance_connector_account` (read) — GET /v1/instances/:id/connector-accounts in
	//     `instance-tools/connectors.ts`, optionally narrowed to one connector.
	//   * `set_instance_connector_account` (write, dry_run) — PUT to the same route; refuses a blank
	//     `account_id` (the route reads it as clear) and answers with the connector's row read back.
	//
	// Closes that route's `KNOWN_GAPS` entry. `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.31 is published.
	"0.1.32": "sha256:b025eca1789666c42c0b2f002b548a0cb511c14b1f8edbb775324af7fe19bddd",
	// 0.1.33 (#613, the voice-settings group): three new tool NAMES, all ALWAYS-ON — 168
	// registrations become 171, `MCP_TOOL_ALWAYS_ON` 144 → 147, `MCP_TOOL_GATED` stays 24.
	//
	//   * `get_instance_voice_settings` (read) — GET /v1/instances/:id/voice-settings in
	//     `instance-tools/settings.ts`, beside `get_translation_config`; returns the RESOLVED
	//     block plus `hasOverride`, not the stored override.
	//   * `set_instance_voice_settings` (write, dry_run) — PUT to the same route. It READS first
	//     and sends the current settings back merged, because that PUT is not a patch: the route
	//     sanitizes the body against `overrideVoiceBase`, which supplies the ACCOUNT value for
	//     every unnamed field, so a bare patch would reset the rest of the agent's override.
	//     `vocabulary` is deliberately NOT echoed — it unions across scopes (#373), so echoing
	//     the resolved value would snapshot the account's words into this agent permanently.
	//   * `clear_instance_voice_settings` (write, dry_run) — DELETE to the same route: the
	//     console's "Use my defaults". The account preferences underneath are untouched.
	//
	// Closes that group's `KNOWN_GAPS` entry (3 routes; parity 99 → 102 reachable, 57 → 54 gaps).
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.32 is published.
	"0.1.33": "sha256:f679765019a0f34a55c9a8d0234f58d055eb7700b459b1c636ac4200c4d8ca96",
	// 0.1.34 (#613, a run's detail view and its handoffs): seven new tool NAMES, all ALWAYS-ON —
	// 171 registrations become 178, `MCP_TOOL_ALWAYS_ON` 147 → 154, `MCP_TOOL_GATED` stays 24.
	// All seven are in `instance-tools/runtime.ts`, which is where the `runtime` scope lives.
	//
	//   * `get_instance_task` (read) — GET /v1/instances/:id/tasks/:taskId.
	//   * `delete_instance_task` (destructive, dry_run + confirm) — DELETE the same route.
	//   * `answer_instance_input` (runtime, dry_run) — POST /v1/instances/:id/input, the
	//     needs_input handoff; the route reads `taskId`, not `task_id`.
	//   * `resume_instance_takeover` / `end_instance_takeover` (runtime, dry_run) — POST
	//     /v1/instances/:id/takeover/:taskId/{resume,end}.
	//   * `send_instance_takeover_input` (runtime, dry_run) — POST …/takeover/:taskId/input, one
	//     CDP mouse/key event, aimed by page pixel coordinate.
	//   * `start_instance_browser_task` (destructive annotation, dry_run) — POST
	//     /v1/instances/:id/browse. `commit` is the INVERSE of the route's `dryRun`, and gates the
	//     scope per call: a rehearsal is `runtime`, a run allowed to commit is `destructive` —
	//     the same split `apply_to_job` makes with `submit`.
	//
	// Closes that group's `KNOWN_GAPS` entry. The eighth route in the group,
	// `POST /tasks/:taskId/resume`, was NOT wrapped: the API has never registered it, and the
	// console called it only as a dead `.catch` fallback — removed in the same commit, so the
	// capability leaves the inventory rather than becoming an exclusion for a route that does
	// not exist. Parity 99 → 109 reachable of 166 (the denominator drops with it), 57 → 46 gaps.
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.33 is published.
	"0.1.34": "sha256:081d4b4b6b475b00c1736f3107e434bdce6aab2cd6b7e3984de2257aa4fba79b",
	// 0.1.35 (#613, trigger and connector metadata): five new tool NAMES, all ALWAYS-ON — 178
	// registrations become 183, `MCP_TOOL_ALWAYS_ON` 154 → 159, `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_connectors` (read) — GET /v1/connectors, the account-level catalogue.
	//   * `list_instance_connectors` (read) — GET /v1/instances/:id/connectors, this agent's
	//     verdict on each, carrying the same refusal sentence the grant routes use.
	//   * `set_instance_connector_consent` (write, dry_run) — PUT …/connectors/:connector/consent.
	//     All three in `instance-tools/connectors.ts`.
	//   * `list_trigger_actions` (read) — GET /v1/triggers/actions, which REQUIRES `instanceId`.
	//   * `preview_instance_trigger` (read) — POST /v1/triggers/preview. Annotated read although
	//     the route is a POST: the verb carries a draft config and the route computes without
	//     writing. Both in `instance-tools/triggers.ts`, beside `create_instance_trigger`, which
	//     was the blind write this pair exists to stop being necessary.
	//
	// Closes that group's `KNOWN_GAPS` entry (5 routes; parity 109 → 114 reachable of 166,
	// 46 → 41 gaps across 8 groups). `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.34 is published.
	"0.1.35": "sha256:4bb1e1d1782c17dfaf23d2232084330a771440ac356a899976ca87d4fd62963c",
	// 0.1.36 (#613, outbound MCP connections — PAGS as an MCP CLIENT): six new tool NAMES, all
	// ALWAYS-ON, in a NEW registrar `instance-tools/mcp-connections.ts` (group `mcpConnections`
	// in the contract table) — 183 registrations become 189, `MCP_TOOL_ALWAYS_ON` 159 → 165,
	// `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_mcp_presets` (read) — GET /v1/mcp/presets.
	//   * `list_instance_mcp_grants` (read) — GET /v1/instances/:id/mcp/consent.
	//   * `set_instance_mcp_grant` (write, dry_run) — PUT the same route; one (endpoint, tool)
	//     pair, and granting also switches on the connector-level MCP write consent, as the route
	//     does for the console.
	//   * `test_instance_mcp_server` (runtime, dry_run) — POST /v1/instances/:id/mcp/test.
	//   * `list_instance_mcp_input_requests` (read) — GET …/mcp/input-requests.
	//   * `answer_instance_mcp_input_request` (runtime, dry_run) — POST …/mcp/input-requests/:id.
	//
	// The last two are `runtime` and not `write` because each reaches a THIRD PARTY: the test
	// contacts the endpoint, and answering retries the paused remote call with the owner's
	// values. `runtime` is the scope that means "this spends or drives something outside the
	// platform", and neither belongs in a read-only session.
	//
	// SIX tools for a five-route group: the sixth, POST …/mcp/input-requests/:requestId, is the
	// ANSWER half of the elicitation loop the group's own description names. It is missing from
	// the parity inventory because `scripts/lib/api-calls.mjs` silently drops the console's
	// multi-line call shape (verified against McpInputRequests.tsx:78) — a measurement defect
	// recorded on #613, not a reason to ship a tool that can list a paused ask and never resolve it.
	//
	// Closes that group's `KNOWN_GAPS` entry (5 routes; parity 114 → 119 reachable of 166,
	// 41 → 36 gaps across 7 groups). `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.35 is published.
	"0.1.36": "sha256:c61a8ba0de559e33f7097df56d3a743d51c30500aaf060f6737e37c70ad1c618",
	// 0.1.37 (#613, teamwork plumbing — the pump's FAILURE path): three new tool NAMES, all
	// ALWAYS-ON, in `instance-tools/composition.ts` beside the connection family they complete —
	// 189 registrations become 192, `MCP_TOOL_ALWAYS_ON` 165 → 168, `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_connection_deliveries` (read) — GET /v1/instances/:id/connections/deliveries.
	//     Account-wide, filterable by `status`; the rows are the only trace a broken chain leaves.
	//   * `replay_connection_delivery` (runtime, dry_run) — POST …/deliveries/:did/replay.
	//     `runtime`, not `write`: re-arming makes the CONSUMER run.
	//   * `delete_connection` (destructive, dry_run + confirm) — DELETE …/connections/:cid. The
	//     reversible form of the same intent is `set_connection_enabled`, which stays `write`.
	//
	// Closes that group's `KNOWN_GAPS` entry. The group's fourth route,
	// `GET …/supervision/:sid/direction`, was NEVER REAL: `scripts/lib/api-calls.mjs` defaulted an
	// unreadable `method:` to GET, so the console's `method: text === null ? "DELETE" : "PUT"`
	// was recorded as a GET against a route the API does not serve. The extractor now declines to
	// measure a computed method instead of inventing one, and writing a supervisor's DIRECTION is
	// recorded in `EXCLUSIONS` as a statement — that route is the only path that stamps
	// `setBy:"user"`, which is the boundary that keeps one prompt injection from becoming a
	// standing instruction. Parity 119 → 122 reachable of 165 (the denominator drops with the
	// phantom), 41 → 32 gaps across 6 groups.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.36 is published.
	"0.1.37": "sha256:0a54ea7c44d237315a96cc05a124715bc415182478340b66d849a553d1baf13f",
	// 0.1.38 (#613, standing agent tasks): four new tool NAMES, all ALWAYS-ON, in a NEW registrar
	// `instance-tools/agent-tasks.ts` (group `agentTasks`) — 192 registrations become 196,
	// `MCP_TOOL_ALWAYS_ON` 168 → 172, `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_agent_tasks` (read) — GET /v1/instances/:id/agent-tasks, with the store's
	//     `limits` (max, injected-per-prompt, staleDays).
	//   * `create_agent_task` (write, dry_run) — POST the same route.
	//   * `update_agent_task` (write, dry_run) — PUT …/agent-tasks/:taskId, named fields only.
	//   * `delete_agent_task` (destructive, dry_run + confirm) — DELETE the same route.
	//
	// A SEPARATE registrar from `board.ts` on purpose: `/agent-tasks` is not `/tasks`, and the
	// API paid for that distinction in its route naming. A board ticket is a unit of work a
	// runner finishes; a task here is a standing instruction rendered into the prompt every
	// turn. Keeping them in one group would put `delete_agent_task` and `delete_instance_task`
	// side by side in the contract table as if they were variants of one thing.
	//
	// FOUR tools for a three-route group: the read is missing from the parity inventory, not
	// from the console — `scripts/lib/api-calls.mjs` still drops a call whose path sits on its
	// own line (TasksSection.tsx:45), the defect reported on the voice-settings and outbound-MCP
	// groups. Shipping create/update/delete without the list would have meant editing tasks
	// whose ids nothing could read.
	//
	// Closes that group's `KNOWN_GAPS` entry (3 routes; parity 122 → 125 reachable of 165,
	// 32 → 29 gaps across 5 groups). `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.37 is published.
	"0.1.38": "sha256:f774e627cf44e400a8e56348ac77296fb5099bcb45fd3f671f8742d7f7e29956",
	// 0.1.39 (#806, continue a stopped run): one new tool NAME, ALWAYS-ON — 196 registrations
	// become 197, `MCP_TOOL_ALWAYS_ON` 172 → 173, `MCP_TOOL_GATED` stays 24.
	//
	//   * `continue_instance_run` (annotated `runtime`, asserts `write`, dry_run) — POST
	//     /v1/instances/:id/loop/:runId/continue in `instance-tools/composition.ts`, beside
	//     `start_instance_loop`, whose two classes split the same way for the same reason: the
	//     annotation says this spends something out there, the gate is the one a default grant
	//     holds. A caller able to START a run must be able to continue one, or the narrower scope
	//     would be a distinction the route itself does not make.
	//
	// NOT part of #613's parity sweep: the route is new in the same change, and shipping the
	// console button without the tool would have ADDED a gap to the ratchet #613 is driving to
	// zero.
	//
	// The `dry_run` preview names the SPEND twice over, because the word "continue" invites the
	// wrong model: this opens a NEW budget and does not reanimate the stopped run's.
	// `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.38 is published.
	"0.1.39": "sha256:aa427b83ad091801d567616620814e37f95b9be48dde4a6f19f459c138113360",
	// 0.1.40 (#820, per-instance iteration bounds): two new tool NAMES, both ALWAYS-ON — 197
	// registrations become 199, `MCP_TOOL_ALWAYS_ON` 173 → 175, `MCP_TOOL_GATED` stays 24.
	//
	//   * `get_instance_loop_limits` (read) — GET /v1/instances/:id/loop-limits in
	//     `instance-tools/composition.ts`, beside the loop presets pair. Answers with the account
	//     ceiling alongside the bounds, because a floor cannot be judged without it.
	//   * `set_instance_loop_limits` (write, dry_run) — PUT to the same route; omitting both bounds
	//     clears the configuration, and an inverted pair is refused here rather than repaired,
	//     since the route is total by design and would answer 200 for bounds it had normalised.
	//
	// NOT part of #613's parity sweep: the route is new in the same change, so shipping the bounds
	// without the tools would have ADDED a gap to the ratchet #613 is driving to zero.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.39 is published.
	"0.1.40": "sha256:287bc6f14e3720b6882012337e9a907a77165df9ae01c335a38edd12a210f00a",
	// 0.1.41 (#613, the file-connector group): three new tool NAMES, all ALWAYS-ON — 199
	// registrations become 202, `MCP_TOOL_ALWAYS_ON` 175 → 178, `MCP_TOOL_GATED` stays 24.
	//
	//   * `list_instance_drive_files` (read) — GET /v1/drive/instances/:id/files in
	//     `instance-tools/connectors.ts`, beside the grant tools whose `grant_id` it requires.
	//   * `import_instance_drive_file` (write, dry_run) — POST /v1/drive/instances/:id/import.
	//   * `import_instance_workdrive_file` (write, dry_run) — POST /v1/workdrive/instances/:id/import.
	//
	// THREE tools and not one switching on `provider`, unlike every other tool in that file. The
	// two import routes are not symmetrical — Drive takes `fileId` and answers `driveFile`/
	// `webViewLink`, WorkDrive takes `resourceId` and answers `workdriveFile`/`permalink` — so a
	// single tool would have to silently re-key the caller's file argument, and sending Drive's
	// key to WorkDrive is a 400 the caller cannot see coming. Browsing is asymmetrical too:
	// WorkDrive's folder listing is a different route that is ALREADY reachable, which is why
	// only Drive gets a list tool.
	//
	// Closes that group's `KNOWN_GAPS` entry (3 routes; parity 126 → 129 reachable of 166,
	// 29 → 26 gaps across 4 groups). `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.40 is published.
	"0.1.41": "sha256:f13c4e1be1626575c4a83a5bc3f624d2db0a3b55801a919b5882057c5016124a",
	// 0.1.42 (#815 slice 1): one new tool NAME, ALWAYS-ON — 202 registrations become 203,
	// `MCP_TOOL_ALWAYS_ON` 178 → 179, `MCP_TOOL_GATED` stays 24.
	//
	//   * `account_activity` (read) — GET /v1/instances/my/activity in `instance-tools/recent.ts`,
	//     beside `recent_instances`. The whole account's health in TWO queries, where its
	//     neighbour fans out one `/loop` per instance and is capped for it.
	//
	// NOT `instance_activity`: that name belongs to the per-instance append-only LOG in
	// `observability.ts`, a different question about a different scope. The collision was caught by
	// the compiler rather than by review, which is the argument for the duplicate-key table.
	//
	// Shipped WITH the route in one commit, deliberately: a console-reachable route with no tool
	// would have forced the first NEW `KNOWN_GAPS` entry since #613 began driving that list to
	// zero. `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.41 is published.
	"0.1.42": "sha256:8f14999af7cea973bcb13f56ce403df7e767d72f1825e33291670ec958881532",
	// 0.1.43 (#823 slice 1): one new tool NAME, ALWAYS-ON — 203 registrations become 204,
	// `MCP_TOOL_ALWAYS_ON` 179 → 180, `MCP_TOOL_GATED` stays 24.
	//
	//   * `error_summary` (read) — GET /v1/errors/summary in `instance-tools/observability.ts`,
	//     beside `list_errors`. The same rows GROUPED by signature, because the write-side
	//     collapse bucket is capped at one hour: a warning firing for three days is ~72 rows in
	//     the flat feed and reads as 72 fresh incidents.
	//
	// Shipped WITH the route and the console page in one commit, for the reason 0.1.42 gives: a
	// console-reachable route with no tool would open a new `KNOWN_GAPS` entry against a list
	// #613 is driving to zero. `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.42 is published.
	"0.1.43": "sha256:e236f2744b3526d5de51d722be80e8f319a619730419d90c4cbb46b9f0f006dc",
	// 0.1.44 (#823 slices 2+3): NO new tool — 204 registrations, `MCP_TOOL_ALWAYS_ON` 180 and
	// `MCP_TOOL_GATED` 24 all unchanged. One INPUT SCHEMA moved, which is a surface change even
	// though the tool list did not:
	//
	//   * `error_summary` gains `instance_id` — one agent's failures. The instance rides in the
	//     error's free-form `context` rather than a column, so the filter matches either retained
	//     sample and is a LOWER BOUND; the description says so, because a filter that silently
	//     under-reports is worse than none.
	//
	// The same read also gained a `facets` object per signature (instances, repos, failureClasses,
	// resumed/ended). That is a RESULT shape, not an inputSchema or an outputSchema, so it does not
	// enter the fingerprint — recorded here because a reader comparing the two versions will see it
	// in the diff and should not conclude the hash missed it.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.43 is published.
	"0.1.44": "sha256:326b6f2ffec617d137b56aff521c8dbe3811fa260634561251f45f2722593804",
	// 0.1.45 (#806 item 2, review before you continue): one new tool NAME, ALWAYS-ON — 204
	// registrations become 205, `MCP_TOOL_ALWAYS_ON` 180 → 181, `MCP_TOOL_GATED` stays 24.
	//
	//   * `preview_instance_run_continue` (READ, no dry_run) — GET
	//     /v1/instances/:id/loop/:runId/continue-preview in `instance-tools/composition.ts`, beside
	//     `continue_instance_run`. It answers what a continue would CARRY FORWARD, which is not the
	//     question that tool's `dry_run` answers ("would this be refused, and how big would it be").
	//
	// `read` and not `runtime`, even though it sits beside a tool annotated `runtime`: it starts
	// nothing and opens no budget, and classing a review surface with the action it describes would
	// make reading before acting cost the scope of acting.
	//
	// Shipped WITH the route and the console disclosure in one commit, for the reason 0.1.42 and
	// 0.1.43 give: a console-reachable route with no tool opens a new `KNOWN_GAPS` entry against a
	// list #613 is driving to zero. `SERVER_INSTRUCTIONS` did not move.
	//
	// Appended, never edited in place: 0.1.44 is published.
	"0.1.45": "sha256:f73a9644daba4819571a19cd2c8d6e2fe8c91cda392f1b9dd1750925f9561f61",
	// 0.1.46 (#613, agent-template authoring — the READ half): six new tool NAMES, ALL ALWAYS-ON —
	// 205 registrations become 211, `MCP_TOOL_ALWAYS_ON` 181 → 187, `MCP_TOOL_GATED` stays 24.
	// New registrar `instance-tools/agent-authoring.ts`, so `contract.test.ts` gains the group
	// `agentAuthoring`.
	//
	//   * `my_agent` (read) — GET /v1/agents/:id WITH the owner's bearer.
	//   * `get_agent_capabilities` (read) — GET /v1/agents/:id/capabilities.
	//   * `get_agent_state` (read) — GET /v1/agents/:id/state.
	//   * `get_agent_memory` (read) — GET /v1/agents/:id/memory.
	//   * `agent_messages` (read) — GET /v1/agents/:id/messages, with `limit`/`before`.
	//   * `export_agent` (read) — GET /v1/agents/:id/export.
	//
	// The one worth reading twice is `my_agent`. `agent_info` calls `/v1/public/agents/:id`, the
	// CATALOGUE projection, so before this a creator's own DRAFT did not exist over MCP — the tool
	// 404d it exactly as it does for a stranger — and `visibility`, `status`, `cron_schedule` and
	// `owner_id` were unreachable even on a published agent. That is a wrong answer rather than a
	// missing one, which is why this half of the group went first.
	//
	// All six are READS and none is gated beyond auth: every route refuses a non-owner server-side.
	// `/:id` is the exception and degrades to the published view rather than refusing, because it
	// must still answer an anonymous caller — said in the tool's own description.
	//
	// The WRITE half of the group (delete, versions/rollback, PUT state + capabilities, chat,
	// agent-builder) is deliberately NOT here: it needs `confirm` gates and a dry-run story, and
	// mixing it in would have put a destructive surface behind a slice justified as read-only.
	//
	// `agent_info`'s DESCRIPTION was reworded to point at `my_agent`. Descriptions are excluded
	// from this fingerprint, so that change does not move the hash — recorded here because a reader
	// comparing the two versions will see it in the diff and should not conclude the hash missed it.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.45 is published.
	"0.1.46": "sha256:fef569e0acd5e38b5c960555685aaddf4041c03ea04d771d5754cadafaac620d",
	// 0.1.47 (#825, pause/resume an instance): two new tool NAMES, both ALWAYS-ON — 211
	// registrations become 213, `MCP_TOOL_ALWAYS_ON` 187 → 189, `MCP_TOOL_GATED` stays 24. Both in
	// `instance-tools/base.ts`, the lifecycle group, registered BEFORE `cancel_instance` so a reader
	// meeting the destructive control has already met the reversible one.
	//
	//   * `pause_instance` (write, dry_run) — POST /v1/instances/:id/pause.
	//   * `resume_instance` (write, dry_run) — POST /v1/instances/:id/resume.
	//
	// `write`, NOT `destructive`, and the reasoning is `set_instance_connector_consent`'s: nothing is
	// deleted and nothing is unsubscribed, and classing the OFF switch as destructive would put
	// RESUME behind a scope the caller may not hold — the wrong failure mode for a safety toggle.
	// Not `read` either; switching an agent off is a real change. The closest existing analogues are
	// `stop_instance_loop` and `set_connection_enabled`, both `write`.
	//
	// `agent_instances.status = 'paused'` had been in the schema's declared domain since
	// 0002_instances.sql with NO writer, recorded in `lib/status-domain.ts` as a missing capability
	// rather than dead vocabulary. Its entry named the four pieces required together — a writer, a
	// resume path, a console control and the run-admission gate — and that table now marks the value
	// `app`, which is what forced all four to land in one change.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.46 is published.
	"0.1.47": "sha256:6a87a86a34668cbb16c1ae7469c7b1a90159bbd0e36e393e0b5a018ce7c60edd",
	// 0.1.48 (#806, a continue carries the owner's note): no new tool NAME — 213 registrations,
	// 189 always-on and 24 gated all stand. One inputSchema moved:
	//
	//   * `continue_instance_run` gains optional `note` — what the owner knows now that the stopped
	//     run did not. The API appends it to the new run's objective (labelled as the owner's later
	//     addition) rather than delivering it as a one-round hint, so it holds for the whole run and
	//     a further continue inherits it. Optional, so every existing caller is unaffected.
	//
	// `preview_instance_run_continue`'s RESULT gains `briefing.learned` (the stopped Pilot's own
	// notes, #822). It declares no outputSchema, so that is not part of this fingerprint — recorded
	// here because it is the half of this change a caller will actually notice. Both tools'
	// DESCRIPTIONS were reworded for it; descriptions are excluded from the hash.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.47 is published.
	"0.1.48": "sha256:db11b200d9aed39745d4ce5754f23b4de0c1d07bd4628010082d3d7f8984f33e",
	// 0.1.49 (#792, choose the coding engine and model): two new tool NAMES, both GATED to the
	// `coding` surface — 213 registrations become 215, `MCP_TOOL_GATED` 24 → 26, always-on stays 189.
	//
	//   * `coding_engine_get` (read) — GET /v1/instances/:id/coding/engine-choice.
	//   * `coding_engine_set` (write, dry_run) — PUT the same route.
	//
	// `write`, not `runtime`: the set starts nothing and spends nothing. It edits which command the
	// NEXT session launches — `defaultEngineId`, and the model as `--model` in the preset's own
	// command — which is the state the console's CLI engines panel already writes. No new setting,
	// for the reason migration 0126 records.
	//
	// One existing inputSchema moved with them: `coding_session_fresh.engine_id` no longer describes
	// itself as "(default: claude)", because it no longer is — the handler sent that constant, so the
	// one tool that starts an engine clean ignored the engine the owner had just chosen (#549's
	// defect, surviving one tool over). Omitted now means the instance's own default.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.48 is published.
	"0.1.49": "sha256:b5008db008bf75cf5b6299e9621ef7cf23ab2a12557fc69be9fe7c7f11c0138d",
	// 0.1.50 (#192, recent_instances never omits a working instance): ONE existing inputSchema
	// moved — `recent_instances` gains `limit` (integer ≥ 1, optional; default 5, clamped to 20 and
	// the clamp reported as `requestedLimit`). No tool name, annotation or outputSchema changed;
	// 215 registrations, `MCP_TOOL_GATED` 26, always-on 189, all unchanged.
	//
	// The reason the schema moved: a status client passed `limit: 20` and received five entries,
	// none of them the instance with the live coding run, and nothing in the answer said it had
	// been cut. The list was ordered by the caller's own MCP touches alone, so a run the
	// supervisor delegated — never named on this session — could not reach the top five. The
	// handler now reads `/my/activity` beside the touch record, lists every WORKING instance first
	// (`reason: active-run`, touched or not), then recency, and always returns `limit`, `total`,
	// `truncated` and `working`. Those are response fields, not outputSchema (none is declared),
	// so the hash moved for the input alone; the description was reworded and is excluded.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.49 is published.
	"0.1.50": "sha256:86b91bf07a3f21dd98423fdd490952df725b62cc2508d3b70774568c1a8fb23d",
	// 0.1.51 (proappstore-online/platform#198, health diagnostics): ONE new tool NAME, always-on,
	// in the `account` group — 215 registrations become 216, always-on 189 → 190, gated 26 unchanged.
	//
	//   * `platform_health` (read, no scope gate — like `whoami`, it must answer an
	//     unauthenticated caller asking whether the platform is slow) — one verdict per component
	//     (gateway, auth, state, runner, coding_loop, connectors.github), live probe latency where a
	//     probe exists, and this session's recent p50/p95/p99 per stage against its budget.
	//
	// What moved beside it and is NOT in this fingerprint: every response now carries
	// `X-Trace-Id` and `Server-Timing`, every tool call / API hop / DO start is a structured
	// `mcp.latency` log line, and `/status` + `/status.json` render the same report publicly.
	// No existing tool's inputSchema, annotations or outputSchema changed.
	//
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.50 is published.
	"0.1.51": "sha256:f0ac19bf3242ac87fe1666430a1133aa32b0858cf695990dc83ab18b55d03ae5",
	// 0.1.52 (#826, hide paused instances from default listings): ONE existing inputSchema
	// moved — `my_instances` gains optional boolean `include_paused`; clients can explicitly
	// request paused, still-owned instances while the default roster stays focused on active work.
	// No tool name, annotation, outputSchema, or SERVER_INSTRUCTIONS changed.
	"0.1.52": "sha256:d028f92c5a783860c019ffa7f5e652a813826a3a53417d270dab071b8b6d5f87",
	// 0.1.53 (#613, agent-template authoring — the write half): nine new always-on names close
	// the last nine routes in this cohesive creator slice — template delete + knowledge delete,
	// capabilities/state writes, creator test chat, create/rollback version, and builder plan /
	// execute. Planning is read-only; the eight mutations are destructive-scoped, exact-confirmed
	// and dry-runnable because they alter a shared template or create durable scaffold material.
	// 216 registrations become 225, always-on 190 → 199; the 26 gated tools are unchanged.
	"0.1.53": "sha256:17719ff0a61775cf50a9d672f04a69b946cd78fb9ada1be65f80e5e6b52f3576",
	// 0.1.54 (#613/#722, connector write-consent parity): one new always-on READ tool — 225
	// registrations become 226, `MCP_TOOL_ALWAYS_ON` 199 → 200 and the 26 gated tools stay put.
	//
	//   * `list_instance_connector_consents` reads the rows from
	//     GET /v1/instances/:id/connectors/consent, including their actual `ask` / `always` mode.
	//
	// The existing `set_instance_connector_consent` schema also gained explicit `mode` (`off` /
	// `ask` / `always`), because a reader that reports a per-call gate without a writer that can
	// set it leaves the only non-default state console-only. Its legacy `enabled` path remains for
	// compatibility and still cannot widen a stored `ask` grant. The setter stays `write` plus
	// `dry_run`: consent is reversible and revoking it must not require destructive scope.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.53 is published.
	"0.1.54": "sha256:2c2625fc3738c33cdb586343aabebbb9d795a4d75afaf1fdf07814be9d34f07e",
	// 0.1.55 (#613, assorted console parity): five new always-on names — 226 registrations
	// become 231, always-on 200 → 205, with the 26 surface-gated tools unchanged.
	//
	//   * `get_creator_dashboard` / `get_usage_dashboard` (read) expose the owner-scoped
	//     aggregates the console dashboard already reads.
	//   * `list_stats_sources` and `get_instance_behaviour_schema` (read) expose the served,
	//     closed vocabularies their corresponding configuration tools already require.
	//   * `delete_instance_message` is destructive, confirmed and dry-runnable: it removes one
	//     whole conversational turn and any attached voice audio.
	//
	// The two remaining routes in this group deliberately remain console-only: translation is the
	// UI's paid AI gloss cache, and an arbitrary system message becomes durable role:system prompt
	// history. `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place.
	"0.1.55": "sha256:31beae70fd2aa2b65037747c308a2c0bd9e0ee7246455f8afb7a34bc4fb7b9ea",
	// 0.1.56 (#496 AC2 / #613): one new always-on destructive tool — 231 registrations become
	// 232, always-on 205 → 206, with the 26 surface-gated tools unchanged.
	//
	// `resync_instance_personality` sends the console's owner-scoped resync route. It replaces only
	// the instance personality from the current template seed; guardrails, goal, welcomeMessage,
	// model and all user data remain untouched. Because it overwrites durable prompt identity, it
	// requires destructive scope, an exact confirmation and supports a no-network dry run. The audit
	// records the instance id and changed flag, never either personality string.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.55 is published.
	"0.1.56": "sha256:ea3b52ec2177852ace04f1dff9da9b161358e30b693ba37ffdc5f488872b84ff",
	// 0.1.57 (#613, the final machines-and-terminals routes): four new always-on names — 232
	// registrations become 236, always-on 206 → 210, with the 26 surface-gated tools unchanged.
	//
	// `get_instance_terminal_session` / `set_instance_terminal_session` read and write the same
	// saved Tmux-tab selection as the console; the write is platform state only and has dry_run.
	// `runner_node_forget_preflight` is a read-gated server verdict that names every alias, pin and
	// live coding session before `forget_runner_node` can delete a registration. The delete requires
	// destructive scope plus its own exact confirmation, supports a no-network dry run, preserves
	// API refusal blockers, and audits denied as distinct from completed. Appended: 0.1.56 is live.
	"0.1.57": "sha256:e630b78e7fe2fffaa65f4b5c997c10d24aadf7ac656262ab0e2de1ea0b3acc3e",
	// 0.1.58 (#849): no new tool — `coding_repo_add`'s inputSchema moved. `path` is now only the
	// checkout folder and an optional `github_repo` asserts its GitHub identity; the call stores both
	// halves together or refuses by name, so an MCP-made coding repo can no longer be half a binding.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.57 is published.
	"0.1.58": "sha256:c16b86c269085797022cb8ee1b70530941239ab9ec779e6842fa7fac2e8c4193",
	// 0.1.59 (#854): no new tool — three inputSchemas moved. `coding_loop_start` and
	// `start_instance_loop` declare `objective.max(20000)`, the widest cap an instance can set, and
	// `set_instance_loop_limits` takes `max_objective_chars` (the per-instance cap; default 8,000).
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.58 is published.
	"0.1.59": "sha256:55e0ec46bd497fb2c95cf7319b7d07261a41ddd52dd154d1ee84acb02f846ae7",
	// 0.1.60 (#856): one new always-on `runtime` tool — 236 registrations become 237, always-on
	// 210 → 211, gated unchanged. `force_runner_attach` is the remote `pags up --force` for one agent:
	// clears a stale socket from its relay slot and asks the machine's connected runner to take it.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.59 is published.
	"0.1.60": "sha256:6109bbb6cdb9d5f6c23950a798ab6e1943b163694b6c55176ca65e047f1caff1",
	// 0.1.61 (#857): no new tool — `coding_repo_add`'s inputSchema gains an opt-in `clone` boolean:
	// with `github_repo`, a missing or empty `path` is cloned on the connected machine and then bound.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.60 is published.
	"0.1.61": "sha256:48dd0e1e59f5fb69a88f721af569702ebbc58008900c0596828a537e809b48a7",
	// 0.1.62 (#858): no new tool — `coding_repo_add` gains `clone_protocol` (auto | https | ssh). Clones
	// now run in the background on the machine; a still-running one answers 202 and nothing is stored.
	// `SERVER_INSTRUCTIONS` did not move. Appended, never edited in place: 0.1.61 is published.
	"0.1.62": "sha256:969da61e7a36e4f6ce62bd95d7e313caee086a20fa894d9bc7b4c1f43c29f2cd",
	// 0.1.63 (#859): one new always-on `runtime` tool — 237 registrations become 238, always-on 211 → 212,
	// gated unchanged. `runner_update` updates a machine's `pags` CLI and restarts it in place, waiting
	// for busy engines and re-attaching every agent it held. Appended, never edited in place: 0.1.62 is published.
	"0.1.63": "sha256:004f208b2f3bc77968ead4a1fd074d8068a3a22c4ef797b80df1eb102919f541",
	// 0.1.64 (#757): one new always-on `write` tool — 238 → 239, always-on 212 → 213. `promote_board_item`
	// makes a board card a first-class ticket (idempotent). Appended, never edited in place: 0.1.63 is published.
	"0.1.64": "sha256:08c906cafd8a3dbef3a772b923ecdd08fe803dd8acc1873b64cd86d5e840c41f",
	// 0.1.65 (#868): one new always-on `runtime`-group read tool — 239 → 240, always-on 213 → 214.
	// `runner_setup` reads a coding agent's local runner setup checklist. Appended, never edited in
	// place: 0.1.64 is published.
	"0.1.65": "sha256:097b9940015957392f21bd51a56c04f56f06004d90208dad70ffa4fb48c76520",
	// 0.1.66 (#879): no new tool — `set_account_preferences`'s inputSchema gains the optional
	// `coding` section, so MCP callers can set or clear the account-wide default coding engine that
	// coder instances inherit when they do not have their own explicit engine. Appended, never edited
	// in place: 0.1.65 is published.
	"0.1.66": "sha256:eec90b7ef29b61e0c750c587a757e7aa30b421691b421fcd9748e9230a8b7d18",
	// 0.1.67 (#879): one new always-on account tool — 240 → 241, always-on 214 → 215.
	// `apply_account_coding_default` applies the saved account coding CLI default to reachable
	// idle coder sessions, skipping active, busy, offline, already-default, and explicitly pinned
	// coders. Appended, never edited in place: 0.1.66 is published.
	"0.1.67": "sha256:89fbe37ecb5ba768b0d82ef3e6acc487afd412f3be4fe1ec882554fe47fc9b2f",
	// 0.1.68 (#881): one new `runtime` tool, GATED to the `coding` surface — 241 → 242, always-on
	// stays 215, gated 26 → 27. `coding_engine_reauth` runs a coding engine's subscription login on
	// the runner (Claude paste-code, Codex device-code) and relays it to any device; never an API key.
	// Appended, never edited in place: 0.1.67 is published.
	"0.1.68": "sha256:995a34408374a3d1c7c6765c78902319885a3474b5af31145d9f6134884eea9a",
	// 0.1.69 (#877): no new tool — `coding_loop_start`'s inputSchema gains the optional `repo_id`, so a
	// run on a multi-repo instance can be targeted at one repo; omitted there, it is refused with the
	// registered repo_ids rather than guessed. Appended, never edited in place: 0.1.68 is published.
	"0.1.69": "sha256:76953d5b3f254c69b42d8967ec0ba236a90597ffe4cd64f647abfc5b0cc67c0d",
	// 0.1.70 (#886): coding_loop_start gains a durable request_id for safe start reconciliation.
	"0.1.70": "sha256:f51158bd49cb82d29501a6f2b64fe9f25d2d8420c1d0e1b18b0a69af632466a2",
	// 0.1.71 (#904): add always-on read-only mcp_server_info diagnostic metadata.
	"0.1.71": "sha256:d3ab795e8a2dd97d55dcd2adfdda9a9689a72d60cd041f92e372e74bfabcf5fc",
	// 0.1.72 (#906): three new always-on tools in `instance-tools/` for secure input / one-time secret
	// handoff. `secure_input_request` (write), `secure_input_status` (read), `secure_input_inject`
	// (runtime). 243 registrations become 246, `MCP_TOOL_ALWAYS_ON` 216 → 219, gated stays 27. The three
	// tools gate access to a one-shot opaque secret handoff: owner supplies plaintext via console UI
	// (encrypted at rest), agent gets request ID and status only, and injects to destination (env|file|
	// stdin|tmux) without exposing plaintext to model/traces/logs. Appended, never edited in place:
	// 0.1.71 is published.
	"0.1.72": "sha256:895bbd99dd645517fb675e13f542ba5099e635f1ebad54b41a9c0a75c41863a9",
	// 0.1.73 (#938): one new always-on read tool, `get_console_link`, in `instance-tools/console-link.ts` —
	// a console URL for an instance, run, task, secret request or tab, built by the API from the
	// builders the console's route table is tested against. 246 registrations become 247,
	// `MCP_TOOL_ALWAYS_ON` 219 → 220, gated stays 27. Appended, never edited in place: 0.1.72 is published.
	"0.1.73": "sha256:8afe0421b4ca463536de037bb3b345683d49d949218f92501439064442de97c3",
	// 0.1.74 (#942): `coding_overseer` removed with the legacy Coder's cross-repo Overseer route it
	// called (replaced by `coder-lead` + supervision, 0063). 247 registrations become 246, gated
	// 27 → 26, always-on stays 220. Appended, never edited in place: 0.1.73 is published.
	"0.1.74": "sha256:8f579da36cf7c04e39ff9e866578668f746f4857559332465c673013b798d5c3",
	// 0.1.75 (#945): four always-on tools in `instance-tools/local-browser.ts` for local CLI browser
	// research — `local_browser_preflight`, `get_instance_local_browser_settings`,
	// `list_local_browser_runs` (read) and `set_instance_local_browser_settings` (write, dry-run).
	// 246 registrations become 250, `MCP_TOOL_ALWAYS_ON` 220 → 224, gated stays 26. Starting a run
	// joins with the runner half (#944). Appended, never edited in place: 0.1.74 is published.
	"0.1.75": "sha256:40e3abcba700b8aa714d348f4891dd1dbd3ada4445b09e93267e94be7972f832",
	// 0.1.76 (#944): `start_local_browser_run` and `resume_local_browser_run` (runtime, dry-run) and
	// `cancel_local_browser_run` (write) — a run is now executed by the runner and pulled by PAGS.
	// 250 registrations become 253, `MCP_TOOL_ALWAYS_ON` 224 → 227, gated stays 26. Appended, never
	// edited in place: 0.1.75 is published.
	"0.1.76": "sha256:c5ed2421f0af0ea594eadf2551ac386f5feb09b53f99f8d71b5af9b6300cd3e3",
	// 0.1.77 (#946): `get_local_browser_consent` (read), `set_local_browser_consent` and
	// `review_local_browser_finding` (write, dry-run); `set_agent_capabilities` gains `local_browser`
	// and the `local_browser` runtime. 253 registrations become 256, `MCP_TOOL_ALWAYS_ON` 227 → 230,
	// gated stays 26. Appended, never edited in place: 0.1.76 is published.
	"0.1.77": "sha256:42cba6782bfb2e4f0c255d99d1b147d4ff55173537b0124e020a1c82bb3e10f1",
	// 0.1.78 (#927): SERVER_INSTRUCTIONS gains a last sentence — a call the client reports as still in
	// progress is still running: wait for it, never re-call to resume or join it, never invent an
	// unlisted argument (an agent sent `_deferred_result_for`). No tool, schema or annotation changed.
	// Appended, never edited in place: 0.1.77 is published.
	"0.1.78": "sha256:c4cbe838aa5934f649aff3e0e7362b78119bf6190190337bf5c4fca748042f05",
	// 0.1.79 (#951): update_agent's capabilities.runtime gains `local_browser` (set_agent_capabilities
	// had it since 0.1.77) and the object declares `localBrowser`, which zod otherwise stripped. No
	// tool added or removed. Appended, never edited in place: 0.1.78 is published.
	"0.1.79": "sha256:cddc6a5eeb6d200081a517ed9c1588bb756f13e36170f9744d90715d522f1173",
	// 0.1.80 (#898): paging instead of silent truncation. `offset` on call_instance_tool (and its
	// type-pinned twin), coding_loop_status, check_instance_loop, list_runner_nodes, instance_activity
	// (+`limit`), list_errors, list_notifications, instance_task_events, list_instance_triggers,
	// query_records, query_instance_records and coding_session_capture; `seq` + `offset` on
	// coding_timeline (one event whole). No tool added or removed. Appended, never edited in place:
	// 0.1.79 is published.
	"0.1.80": "sha256:2aab2234c1b065b3bcc8659def32e41b11aae848a6a4b42909924d3e451f5478",
	// 0.1.81 (#924): `runner_resource_history` (read) — a machine's two-tier resource history. 256
	// registrations become 257, `MCP_TOOL_ALWAYS_ON` 230 → 231, gated stays 26. Appended, never
	// edited in place: 0.1.80 is published.
	"0.1.81": "sha256:50848db5b1442999f69ff269bab939f989f90b08a9d5e2251686a4777e2d8884",
	// 0.1.82 (#955): `triage_job_lead` (write) is the only explicit Job Search Scout
	// lifecycle boundary. It can emit the durable application handoff after an owner selects
	// Apply. 257 registrations become 258, `MCP_TOOL_ALWAYS_ON` 231 → 232, gated stays 26.
	// Appended, never edited in place: 0.1.81 is published.
	"0.1.82": "sha256:7745996d1686a1638160a30185b76292d54b1bf3a6e2936dbd9f08d709c6afc0",
	// 0.1.83 (#961): `fleet_snapshot` (read) — every tagged instance's derived status in one call —
	// and `set_instance_tags` (write). 258 registrations become 260, `MCP_TOOL_ALWAYS_ON` 232 → 234,
	// gated stays 26. Appended, never edited in place: 0.1.82 is published.
	"0.1.83": "sha256:40cad1d50ff90b1317699437a357a9e95542b60dcc0706b6b9377c7e8b0706a3",
	// 0.1.84 (#962): `create_instance_trigger` and `preview_instance_trigger` accept action
	// `run_local_browser` and `config.objective`. No tool added. Appended: 0.1.83 is published.
	"0.1.84": "sha256:67b01d0594e608395de78429b352d2ccde26134db81f0a0dfebddc680508982c",
	// 0.1.85 (#955): `triage_job_lead` gains compare-and-set `expected_status` / `expected_version`. Appended.
	"0.1.85": "sha256:c1db461d825feb86b878643c3ae65a6a9686c7f13f736c3a819eae168b2c2c03",
	// 0.1.86 (#956): runtime `local_artifact` (update_agent / create_agent) and the
	// `generate_application_materials` trigger + connection action. No tool added. Appended.
	"0.1.86": "sha256:6790f6c6e1969a4add028b4e9f19b2f978572160234a6228cdcf7354f302b6fb",
	// 0.1.87 (#957): runtime `local_apply` (update_agent / create_agent) and the
	// `start_application_fill` trigger + connection action. No tool added. Appended.
	"0.1.87": "sha256:e1e0fc00ec0a13113521c2bd5c594649a426cc9d7974c4c1510b8e9cf7f6b773",
	// 0.1.88 (#958): the Applications control surface — list_applications, get_application,
	// application_trace, triage_application, generate_application_materials, start_application_fill,
	// request_application_review, retry_application, resume_application, cancel_application. Appended.
	"0.1.88": "sha256:2fe796a89445fe5d98b0ad479cff7052dd6de694844a7af684518fab16765933",
	// 0.1.89 (#953): `list_applications` filters (company, role, source, url, since, until), the
	// `mark_not_interested` action on `triage_application`, and get/set_application_runner_settings. Appended.
	"0.1.89": "sha256:5278c796081b56c1ca928ba68cd1a1cbab179a554bb212407fa8acaac6371afd",
	// 0.1.90 (#895): issue-backed board — `link_board_item_issue`, `unlink_board_item_issue`,
	// `sync_board_issues` (write), `instance_board` gains `repo`, `coding_loop_start` gains `issue`.
	// 272 registrations become 275, `MCP_TOOL_ALWAYS_ON` 246 → 249, gated stays 26. Appended.
	"0.1.90": "sha256:6775cf6b124c6e91326a4599c9a764d1db4411f2d94830d5cd54973c04efdc19",
	// 0.1.91 (#966): `secure_input_inject` gains `target` + `submit` and answers a verified delivery
	// verdict; `secure_input_request` gains `target`. No tool added. Appended.
	"0.1.91": "sha256:157cf2d765d2f212fb55bf5b36c7d01b279859d2146348886cfeeb4f618b0753",
	// 0.1.92: `apply_to_job` is a submit-only, destructive operation. Its preview controls
	// were removed so the published input schema changed. Appended.
	"0.1.92": "sha256:5f5dd90009e5c6d2f64a29512b38a1590312d794ca8449295261853e8d65c9c4",
	// 0.1.93 (#970): `subscribe_agent` takes an agent template the caller OWNS, not only a
	// published one, and its `agent_id` argument description says so. An argument description
	// lives in inputSchema, so — unlike a tool's own description — it IS the served surface, the
	// same reason 0.1.20 moved. No tool added; counts unchanged. Appended.
	"0.1.93": "sha256:6222ad49194c8b862b81cf90b0270ab3846cbfa8b4f1be0af246539b90fbb335",
	// 0.1.94 (#971): live run visibility for the apply pipeline — four READ tools, the counterpart
	// of `coding_session_capture`/`coding_timeline` for a Tailor or Runner: `application_runs`,
	// `application_run`, `application_run_supervision`, `tailoring_run`. Nothing reached
	// `/application-runs/*` or the Tailor's `/applications/:id` before, so a run's policy, pause,
	// submit-gate verdicts, event trace and supervisor checkpoints were HTTP-only. 275
	// registrations become 279, `MCP_TOOL_ALWAYS_ON` 249 → 253, gated stays 26. Appended.
	"0.1.94": "sha256:07574ebdb0a6c6e5d85d3e34927b66f51ab60acef1e12fe971c6884ee2cc3487",
	// 0.1.95 (#973): one new tool NAME — `approve_application`, the owner's per-application
	// submission authorization, posting the SAME `approve_and_proceed` action the board's button
	// sends. `destructive` + confirmed (`confirm: "approve_application"`), because it authorizes a
	// submission to an employer that cannot be recalled — the rule `apply_to_job` is classed by.
	// 279 registrations become 280, `MCP_TOOL_ALWAYS_ON` 253 → 254, gated stays 26. Appended.
	"0.1.95": "sha256:ec0d49982a6a3716735cc356a87132d180961d1a42bc9e2468605512cdd9b371",
	// 0.1.96 (#980): one new tool NAME — `set_instance_trigger`, which changes a trigger that
	// already exists (switch it on or off, move its cadence, rewrite its config). The console's own
	// scan-schedule controls send exactly that PUT, so without it MCP could create and delete a
	// Job Search Scout's schedule but not pause it — the parity gap `check-mcp-parity` caught.
	// Also two reworded READ descriptions (`get_instance_local_browser_settings` now documents the
	// `schedule` block, `list_local_browser_runs` the per-scan `telemetry`), which do not themselves
	// move the surface; the new name does.
	"0.1.96": "sha256:ace716733cc8e6eb65366b1f7b361ff709feb1fad827538212a969374d03ab2a",
	// #990: + runner_update_status — the durable outcome of a machine's CLI update, which a
	// timed-out `runner_update` reply could not report (its poll hint now names this tool).
	"0.1.97": "sha256:183715ae5851ad306c3b1bf84d94694172fb55fe05de5cbff04b10da4e457b46",
	// #991: one new ARGUMENT on `set_account_preferences` — `attention.pushOff`, the per-event
	// channel control for the generic owner-attention policy (`lib/owner-attention.ts`). No new
	// tool name; a parameter is part of `inputSchema`, so the surface moved. The matching read is
	// `get_account_preferences`, which now also serves the `attentionEvents` vocabulary.
	"0.1.98": "sha256:b9594c21db0a90358af41c043e42404574c87dc49ff489ef399a1a833388c674",
	// #992: three new tool NAMES for the notification policy — `get_instance_notification_policy`
	// (one instance's rules plus the RESOLVED effective state per channel and the level that
	// decided it), `get_notification_vocabulary` (the types, events, channels and severities a
	// rule may name) and `set_instance_notification_policy` (replace that instance's rules, or
	// `allOff`). 282 registrations become 285, `MCP_TOOL_ALWAYS_ON` 256 → 259, gated stays 26.
	"0.1.99": "sha256:4faab5ec61a297690faee496f79bb2abca1efb0b7e5bfc4de37a0e3ead410e9d",
	"0.1.100": "sha256:e2adb1bffb398b3baba8a0838b5d0ad2c5fb9c5c4cbf952617ba19c02fa2e4d7", // #995: four Gmail Job Search Scout source tools, all bound to its private lead collection.
	"0.1.101": "sha256:a3a96500607d1feafca0dca98dface31ad9361c7683d3b48ed9fe7ccfc655288", // #1002: describe_instance is an always-on read projection whose allowlist excludes runtime tokens, credentials, config and traces.
	// #859 follow-up: stable-physical-machine Auto-update policy read/write for MCP. The reader
	// returns detail/policy/status; the writer is an owner-scoped, dry-runnable `write` toggle.
	"0.1.102": "sha256:991179219f9ad3885ce5d656ba33e55697ae3337964482834e351ba8930d1eff",
	// #1003: `get_console_link` gains the literal `target: "files-upload"` input for an
	// owner-scoped, capability-checked Knowledge → Files link. No tool was added; an inputSchema
	// changed, so clients need a new surface revision. Appended: 0.1.102 is published.
	"0.1.103": "sha256:acb1face50551a48e764cd6ac219da7bab5e0eca9fb9f992275418a9318be55a",
	// #1004: four owner-scoped Application Tailor source controls — two reads for exact selected
	// Files/readiness and two dry-runnable writes for select/clear. They expose provenance and
	// fail-closed blockers, but never document bytes or dispatch tailoring. 292 registrations
	// become 296, always-on 266 → 270, gated remains 26. Appended.
	"0.1.104": "sha256:612a093c7c61d688db4a0398149691be57209e5428d9123274923645fdbcad09",
	// #1004 follow-up: `upload_instance_file` is the owner-scoped binary transport to the
	// existing instance Files API. It accepts bytes only as standard base64, does not fetch URLs,
	// and returns FileMeta provenance rather than bytes. 296 registrations become 297, always-on
	// 270 → 271, gated remains 26. Appended because 0.1.104 is published.
	"0.1.105": "sha256:a766d44b3ec5aee25df46e0df7d20e0e3cd7879dfb44090e7e449b5417d063d3",
	// #1009: `get_console_link` gains an owner-scoped verified Permissions & Connections deep link; its input schema moves the surface to 0.1.106.
	"0.1.106": "sha256:f0bfa90be9565db899e641d0c0d15395373a14c07aed61a20aece3ae3772ab4d",
	"0.1.107": "sha256:343f1ed70ff1da1bd4ae007c038085fdb2de6a83d99b70b810a335dc96476e46", // #1010: owner-scoped review-only material transfer; new always-on schema.
	"0.1.108": "sha256:65b8869cb1c5eb398535cc1513497428d1a5b858f37934f70af7fd31b33afec1",
	// #1012: one new coding-surface write, `retarget_repository_binding` — moves an idle binding to its
	// repository's new GitHub name in place (same numeric id only) and refuses live or queued work.
	"0.1.109": "sha256:e3488d8d796b145f0b0bd3aaddf81909367f617a0c754cc468a8ff479011c7c5",
	// #1017: coding_loop_lifecycle (new read), coding_loop_status `starts_offset`, coding_loop_queue `status` + `offset`.
	"0.1.110": "sha256:6049477956e2336824e28406b12bccb93f2fbf36aa0ae5d71faa41f56c3dd844",
	// #1018: coding_session_capture gains `before` (newest-first paging); `offset` now reads forward from a position.
	"0.1.111": "sha256:d268ea52776037d5e40607f24926775c2577ebb3f1e301ccf47db67f8cda2eb5",
	// #1016: mcp_audit_log gains `cursor` + `tool` and answers {events, nextCursor, coverage} from the time-ordered ledger.
	"0.1.112": "sha256:396aa9ddf3f54ca301d14a2874e4c2e96c2d600a13475358c844e0f0ce133dfa",
	// #1017: keyset `cursor` on coding_loop_status / check_instance_loop / coding_loop_queue, plus `starts_cursor`.
	"0.1.113": "sha256:6543158a69ac22a62d5a63c9c9b4bbe2317e97a5337f3db5c3f5fd2a0404b898",
	// #1016: mcp_audit_log gains `receipt` — exact correlation by event/run/queue/session id.
	"0.1.114": "sha256:fd85ec9dac10fa1235776ce8030ce815d85bdfd3ad83a1efe669e0b57cb566e1",
	// #1009: list_instance_permission_requests — a read-only inspection of an instance's recovery requests.
	"0.1.115": "sha256:b445f0921d2bea792a85f9225eb4ed1e430c0dc6149ab6fbdd2bcd24e795256d",
	// #1027: set_coder_brain (the brain + product-owner triage switch) and po_triage_reports (read).
	"0.1.116": "sha256:cb3f884929ef355f03ca508ce81ed614ea02316f444cd0022cff7b135748d033",
	// #1028: fleet_snapshot's `status` filter gains `paused`.
	"0.1.117": "sha256:3e690e79c80551a33f31ecc250205cc34362f6ccb6249ba5e00ab3a534adbde4",
	// #1025: set_coder_brain gains the brain's knobs; coder_questions (read).
	"0.1.118": "sha256:52317fec2315d582a0fdcb49e7a80cc4fa6dd978688afe789023a50cddaa94fb",
	// #1038: mcp_audit_log gains request_id + session_id (find what one MCP request did after a lost reply).
	"0.1.119": "sha256:96390595c60b1576428c6caf0b595c5a5bf0cdcebafc60b1e185ed7d0b666daa",
	// #1032: runner_restart (runtime); force_runner_attach reports transport + post-attach health.
	"0.1.120": "sha256:98d81f5d01edeb88e6db4ffd54551a50c412632d49db18f9a6524dfec4660da2",
	// #1031: get/set_instance_browser_verification (read/write) and list_eligible_browser_runtimes (read).
	"0.1.121": "sha256:c38a2254bad1d57b90d7378ea586a7a5d6f2c4892b28902ac5077c94a3c9c3c1",
	// #1031: browser_takeover_list/get (read), browser_takeover_request (write), browser_takeover_transition (runtime).
	"0.1.122": "sha256:81a8a7c4627b851255e19fb24c3fc03ece541c2e1880b5441b428f1c3dda7508",
	// #1030: job_lead_browser_verifications (read) and verify_job_lead_now (runtime).
	"0.1.123": "sha256:0510ff6f23d1a5949b97e0c3e759636291359218004d6729a13aceb91fda72c1",
	// #1039: set_application_runner_settings takes `confirm` (auto_submit_real_submissions) to enable auto-submit.
	"0.1.124": "sha256:78ce02d39068ccc6b7fb4abf09ae34afa3b8a504bc9801d87d4f196362bfba06",
	"0.1.125": "sha256:a0a82d90bf114a8400cbb58dc5b910cc6569048443a928b1e67cbd029f216f3c",
	// #1040: usage_drivers (read); set_budget_limits gains spend_alert_micros.
	"0.1.126": "sha256:49f14b588a9603e60f2dd06bbe65d472aabf6dcb98fb2f1e370d6efd0e1c2164",
	"0.1.127": "sha256:ead552eb6a4b7abf7f40005e7f44bcdb6c1781428a6ccea41d484e383589ecc4",
	"0.1.128": "sha256:911e1a902debf28ca70163009faf975ab6bae1e0c75c00a7fb79bb86960898da",
	// #1061: set_coder_brain gains `po_dry_run` — a created triage trigger is live unless asked.
	"0.1.129": "sha256:b887e4df07a328540ef6920473a6f069f2b1066656b08fae65c5dd7ca8ffeb32",
	// #1057 slice 1: one always-on read tool `native_preflight` (321 → 322, always-on 294 → 295), and
	// `local_native` joins the `runtime` enum of create_agent / update_agent.
	"0.1.130": "sha256:ce711149309ec24790a33acf9f4024d9165ca8843addf696dc2039322e0bf819",
	// #1066: retry_application gains optional `answers` — retry_tailoring saves them for later Tailor runs.
	"0.1.131": "sha256:90132172e68c42656e6975d12d85ce9b1d1de0a11a60de21daa8d0f5e8d853dd",
	// #1064: get_browser_screenshots / set_browser_screenshots (322 → 324, always-on 295 → 297).
	"0.1.132": "sha256:010ac079b39f067e3dbbc9def7a6e18bb71f49f05ecfb2963e08b2ce0f190bf0",
	// #1073: assert_application_not_submitted — the owner's audited assertion that an uncertain submit sent nothing.
	"0.1.133": "sha256:dc22a33bdc1205cbcbe394516b53c7eb673b2f92210b0f2cc09138109a2b8aad",
	// #1081: sync_github_installations — bind GitHub App installations added after the last Connect, with a reason for each refusal.
	"0.1.134": "sha256:9d79398581be82d3d8871446edaf4a305706a734eb93df09a438a862d62697ed",
	// #1084: telemetry_health (read, admin-only) — per-sink telemetry delivery: pending, dead, lost, last drain.
	"0.1.135": "sha256:24d8264e1b82fcb7414c7f1e2afc737518803d80c8cbe3a57d7bd30d28473185",
	// #1085: list_errors gains instance_id + run_id; error_summary gains run_id — exact reads on the verified columns.
	"0.1.136": "sha256:19765442c730799a44f2d8754de215f8b18fcda0cae3ffc4ec7d0e190d08ae0b",
	// #1090: list_errors gains level/build/since/until + a keyset cursor walk; agent_trace a cursor walk past its 1000-event window with since/until and admin scope=all; error_summary scope/build/offset; admin_mcp_audit and admin_action_audit (read, admin-only).
	"0.1.137": "sha256:68d44cb4290a8e642a07093e300427ee45d625c84144712027b9ddbeee57f759",
	// #1065: set_instance_local_browser_settings gains brief (the owner's saved search brief) and brief_from_memory (copy one user-set memory entry).
	"0.1.138": "sha256:7d29864b89637151efcd41884ac40157e80ed122a8738ce2eebcf50e31e0eedc",
	// #1106: set_application_runner_settings gains signInEmail (the SEEK account address for the email-code sign-in).
	"0.1.139": "sha256:f1fe8078a5b11cdf91634711dfba44779709c622987cd1fb635c98423905a6bf",
	// #1097: reorder_board_item and coding_loop_queue_reorder; coding_loop_start gains queue_position.
	"0.1.140": "sha256:8f415f001de06fdde4d30bb86d562e83ef8d8f97d4d9601de5bc448cd02a90c4",
	// #1090: mcp_audit_log gains action + since/until; admin_mcp_audit gains action, since/until, request_id and session_id.
	"0.1.141": "sha256:078f960fac5f539e31fd8f148e4c8dafeef3fb9fb7e0b0ec6d30ad7ab8f269ef",
	// #1108: task_action_log — one board card's ordered action log, any task type, cursor-paged.
	"0.1.142": "sha256:42711350f7067747740ec59782c048b8cb7928a2d03726914ee9d1fd4c9da073",
	// #1107: application_trace gains cursor + limit (paged, oldest first, wire-budgeted).
	"0.1.143": "sha256:76f35804be318bbaa5fc74ef343a2b8b8d7827bda15d61b270d19348e95cbcaa",
	// #1109: get_instance_operator_manual gains context_offset (the generated `context` is paged when it would not fit).
	"0.1.144": "sha256:b85546933951009b9816349cad5747b19301501e4e2597eddc28d64cfbef06e2",
	// #1123: ten HTTP credential profile + binding tools (list/get/test/create/update/rotate/delete, list/bind/unbind bindings).
	"0.1.145": "sha256:7d2bb71e86f66f3369b65cacb81433192af6fb17bec1ef7e79c44157ce11d1b8",
	// #1071: coding_loop_status gains request_id (poll one start); coding_loop_start's instance_id becomes optional in the schema.
	"0.1.146": "sha256:a348f455e0edc1c92a9541743d4e5caa7943db13bfb20858c90d97881d78b77c",
	// #1124: create_http_profile + update_http_profile gain strategy and strategy_config.
	"0.1.147": "sha256:e60c23680a3d06b4d0320a80d584deeeb787f21b82b458b14318cea2341bf98b",
	// #1125: the http-profile allowed_origins field describes the enforced allowlist (https, `https://*.domain`, default deny).
	"0.1.148": "sha256:3fff9ff022ca8f3a404b9c88ab275816bec3792e3013e9fc099860b8411cc50f",
	// #1132: eight native Discord bot tools — status, connect/rotate, disconnect, guilds, channels, and per-instance channel grants (list/grant/revoke).
	"0.1.149": "sha256:f1286ab71b5d78f0d77c90387902394247c95957f5878d745d0e56a541e644a7",
	// #1137: fleet_snapshot gains include_paused (paused instances are left out of `instances` by default).
	"0.1.150": "sha256:096b938b80b7953e58e5f0651b834394dd9faf3611240b3b2a602faaaf8c8ba0",
	// #1135: list_errors gains request_id (the rows one API request wrote — its X-Request-Id, or a tool call's apiRequestId).
	"0.1.151": "sha256:188e096d1f1634d01968e517ccac0167b881ee0851dd6f42fceb54a452712ca3",
	// #1140: secure_input_inject gains hidden_prompt (a password prompt, verified by its outcome after Enter); target also takes a terminal target (tmux:main, kitty:3).
	"0.1.152": "sha256:a93e53a7074bfb4cca41500ba5bf6a5712b49dfe6c952e6ff5b5408a5cbb9597",
	// #1156: coding_engine_reauth's client_type gains grok (xAI's Grok CLI device-code sign-in, `grok login --device-auth`).
	"0.1.153": "sha256:1dcf299105a77144018d0998f5508d7a679fb96cb44a4d97c40c8020e04149cf",
	// #1217: ten release-notes + Slack tools (get/set_instance_release_notes, send_test_release_note, slack_bot_status, connect/disconnect_slack_bot, list_slack_channels, list/grant/revoke instance Slack grants); set_account_preferences gains releaseNotes.
	"0.1.154": "sha256:98cb272545371237c3ac7accb2994078782d5127256088764410be94507ef285",
	// #1208/#1209: actions_runner_setup (install/remove the GitHub Actions runner service on an agent's pinned machine) and actions_runner_status.
	"0.1.155": "sha256:1b9b3d9de5d29aeb9cea48ea26a52c255e919a57cc1fa7d27df3c5248b94f220",
	// #1233: set_auto_pickup (brain-free auto-pickup: on/off, priority + exclude labels, daily cap, iterations) and get_auto_pickup (read).
	"0.1.156": "sha256:bdca0061b64725cf263adcdaa990708b1a21d6535be9ba5bb1e349ab20e87b5e",
	// #1237: get_agent_operator_manual + set_agent_operator_manual (a template manual every instance inherits).
	"0.1.157": "sha256:3d3cd7c3fa753c13fd7cd8edcdc3cc6fc4c0b683adfcbae70be8a2f25cfcfa53",
	// #1241: admin_mcp_audit gains summarize (per-tool counts by outcome, from ledger key metadata).
	"0.1.158": "sha256:263b9fdd18d8056a7cc422b163b8b6f0fea7a5c40554f37a9a5ed4356c83f8d2",
	// #1247: gmail_scout_scan_log (one scan's per-email decisions, paged).
	"0.1.159": "sha256:b9bbbcca088c3103db60a58b9bbc28ff979d842aca2f23b0cb591e8605d90675",
	// #1250: set_machine_policy takes display_name (auto_update optional); runner tools name machines.
	"0.1.160": "sha256:48a33cc789d9012459fed4e72aeb0c9f4bc00efb3f4b75cd89cea25d72c65d37",
	// #1243: start/check/stop_instance_loop and system_status become deprecated aliases of coding_loop_start/status/stop and coding_diagnostics — the survivors' input schemas (and scope) under the old names.
	"0.1.161": "sha256:4c7d77c70319bf8c0f0fbd1d719a41e38034637fe62b662a1e279acb4cde34e7",
	// #1243: SERVER_INSTRUCTIONS gains the common-task sentence pointing at platform_guide's quick start.
	"0.1.162": "sha256:21778844425116f2c9c30f9849509002f6a9c27cf8058a566f4e19ce80eb8551",
	// #1225: list_instance_tools gains cursor, and pages by wire size (page = {total, count, hasMore, nextCursor}).
	"0.1.163": "sha256:e12d1fc93f772b0c739037f08cffd896b72c32a101e5542252d7be749eeab6c4",
	// #1218: grant_instance_discord_channel gains purpose (agent | release_notes) — a release-notes grant needs no Discord tools.
	"0.1.164": "sha256:05bd61185451a9815fa4305eb9a8243d8b63b0b631f841919ffd2a6c4327615e",
	// #1253: coding_loop_start gains force + force_reason (closed / recently-done issues are refused without them).
	"0.1.165": "sha256:58290a13620f5bf8a4ab5e792c0793ee0d551362d66a159506cc5e1142e95e77",
	// #1267: list_instance_mcp_accounts + set_instance_mcp_account (per-instance account pinning on a multi-account MCP endpoint).
	"0.1.166": "sha256:a1e098dc9a82d90ffd9818e27cdd924ca24087465f296a48d6590ce4963d06ee",
	// #1265: set_machine_policy gains cleanup_mode, cleanup_overrides and cleanup_now (per-machine runner post-run cleanup: gentle | harsh).
	"0.1.167": "sha256:18a52264db674e5eb0cb66146eeccdde27e811ffab09c07afcad516d84dbf048",
	// #1275: get_machine_thresholds, set_machine_thresholds, reset_machine_thresholds (per-machine admission thresholds and session limit).
	"0.1.168": "sha256:ff7a608fa4dba213c814e29cfea661717a0d87112f23d2c12a6e34d66d0e63d8",
	// #1277: get_instance_email_worker, begin/complete_email_worker_enrollment, test_email_worker_connection, set_instance_email_worker_account, set_email_worker_identities (worker-backed mail management; no tool carries a secret). 0.1.169 is reserved by the concurrent #1279 connector-oauth work.
	"0.1.170": "sha256:e4ffa62293e5bc1f3aa2e84e4df0a32651326ecc1efe71748cc5063c8acaa061",
	// #1279: get_instance_gmail_identity, set_instance_gmail_identity (the verified Gmail send-as sender and inbound recipient scope; no tool carries a credential). 0.1.171 is left for the Gmail OAuth-handoff work owned elsewhere.
	"0.1.172": "sha256:23d9ec63628418f394fd4b32d156307c4d07fdc9a93d42d36216b088175aa94b",
	"0.1.173": "sha256:0b1330bd8db6460060bc39933c74eae36cd5cea86c4ba28ffee4698344eef9c6", // #1268: approval_status, get/set_approval_gate (the per-account approval gate; no tool can approve or deny a held change).
	"0.1.174": "sha256:b773061288e5545286bf6312095fbb10bea9eb12dfa3dc881798f7712ac436f0", // set_auto_pickup.max_per_day now permits 1–100 starts per 24 hours (was 1–50).
	"0.1.175": "sha256:0b781a80fa97eb014cda92d736ba911b2c3a53136199a5743e9befc35eb653ed", // #1313: calendar_connection_status, list/grant/revoke_instance_calendar_grant (the read-only Google Calendar connector's owner side).
	"0.1.176": "sha256:5d8876dce73c7119450bad6827ef5931a9d1008dd0a6dd062854407bab40f430", // #1316: set_coder_brain.pilot_model adds a separate Pilot policy alongside the published Calendar surface.
	"0.1.177": "sha256:9fe0aadca58aef8f09bdb7d96300f94681bea8078eb61a670265ce972e2de9fd", // #1312: get_machine_capabilities, check_capability_requirements; coding_loop_start / start_instance_loop gain requires.
	"0.1.178": "sha256:a243461e2324f0925ea54de46c3b044744b1d80d940f5184f309b9914ad66821", // #1318: get/set_instance_auto_resume; coding.autoResumeOnCredit on set_account_preferences; check_instance_loop text.
	"0.1.179": "sha256:e15a66eee9e101da3697d8f6d9722d6729b15c6e7b1db1a02c4c68c04413f201", // set_instance_release_notes.requiredWorkflows configures the exact-SHA production release gate.
	"0.1.180": "sha256:8003ca2a382b091d28bdd7a93a09ba13f1453651af07f3bb1c8bf689e00497d7", // #1346: set_instance_release_notes.requiredWorkflows items gain jobName/stepName (the production_deploy item's job and step proof).
	"0.1.181": "sha256:2285924831b5140ec310340d4f8c919e4fae15126e63ec554d4c816d453b647f", // #1348: list_release_note_deliveries, retry_release_note_delivery, reconcile_release_note_delivery (the owner-visible delivery trail and its two safe recoveries).
	"0.1.182": "sha256:385d3eb521b86afe24bd5410112d2a986f69711ec394fc4ef778807c39b6f8c2", // #1142: coding_repo_mirror (a repo on every connected machine); coding_repos_list repos carry per-machine `checkouts`.
	"0.1.183": "sha256:797e6d6422acd860da5890f58d7bb7b34d6fa013bf2ff10d61bb7ef93e3fb056", // #1150: runner_update gains retry_rolled_back (clear the rolled-back mark on the latest release and install it on trial again).
	"0.1.184": "sha256:eadcdb6a2d1fd407a671f8058083f5319a7fa741f7f659bf55727a1ccdbf329b", // #1156: coding_engine_install (install a coding CLI on the runner's machine; Grok from xAI's own installer).
	"0.1.185": "sha256:623be1d3431c32addc6b6dd50379b32c12602d61c13764edf07bea1fbb88ee00", // #1238: get_account_operator_manual + set_account_operator_manual (an account-level operator manual every instance of the owner reads first); get_instance_operator_manual returns `account` and `sections.account`.
	"0.1.186": "sha256:c5849187353fdff1f73a191743863c3985c9611f8886033b5f8c49448ca839d4", // #1324: stash_checkout, discard_checkout, set_auto_stash (stash or back-up-and-discard a checkout's local changes on the machine that holds it, then fast-forward; approve runs stashing a dirty checkout themselves).
	"0.1.187": "sha256:9659ba1dfcae122f6fa13eb1986a910e352f110a7fc3c1404b98e67e6b71574b", // #1343: verify_provider_key (the console's key Verify over MCP: one four-token request against the stored Anthropic or Cloudflare key; a refusal returns the classified body).
	"0.1.188": "sha256:b7e5e309e9c1e3f14765953ddda6de8a331e735a644666c0f3aec067b9c2f97e", // #1316: Pilot schema describes Sonnet-only coding; Haiku is permitted only for non-coding ticket work.
	"0.1.189": "sha256:db901f99baade254896d4a383f0ae519d5141e4469c07ffd864d37e5ccb10906", // #1367/#1209: scoped Actions recovery control and explicit macOS system service opt-in.
	"0.1.190": "sha256:f1733fbfa9327ce3e3607573c2d99284ac007030b2a8e7cfe3f76102ca4fb89e", // #1230: set_application_runner_settings gains accountCreation (create a site account when none exists; default off).
	"0.1.191": "sha256:c802a7052575641d3df8898f53ebdfa53f8e8591f18f93a523efb41b8a72c251", // #1335: coding_fleet_history (read) - the owner's coding history across every instance: picker decisions, attempts vs real runs, correlation, full-range summary and coverage.
	"0.1.192": "sha256:f2ee7f16afa3cb1b590a1cc1e47cb77d1f6a2a0a009dd9fb7a5b736deac9fef3", // #1383: disable_instance (optional reason), enable_instance and list_disabled_instances; include_paused on account_activity, recent_instances and list_runner_nodes.
	"0.1.193": "sha256:14118af3cc33e2a48ae016f473caa2fee0cfec06583502eeba06618059a13812", // #1385: coding_loop_start (and its alias start_instance_loop) and set_instance_loop_limits gain `questions` ("ask" | "decide").
	"0.1.194": "sha256:20b9a30842fd927301e7113709c9f8082dcfe929fe4f8a4828a9944ef71e9ea4", // #1131: secure_input_sudo (runtime) runs the owner-approved command of a `sudo` secure input with the password on sudo's stdin, never typed; secure_input_request gains destination_scope "sudo" and its `command` argv.
	"0.1.195": "sha256:4f9ed9e41375331c0e765733263ff77a61fd9b515c11411c60c73696b8d5ab4a", // #1391: set_instance_loop_limits gains `provider_retry` (attempts, base_ms, max_ms, jitter) - how a run retries an AI provider that failed transiently.
	"0.1.196": "sha256:2e31cd60125ee2373cc5023e99eb5283c3810fb279e8495854e41245055e2bbc", // #1392: set_instance_loop_limits `provider_retry` gains `fallback_model` - an opt-in model to try once when the retries are spent.
	"0.1.197": "sha256:0af101db5107b60fba894357382f5f12d31ea23e022eb625798921abfc3b2507", // #1429: per-instance browser visibility tools and template browserMode declaration.
	"0.1.198": "sha256:ea5fe2cb8005ebddcf17b7ef232364369402a30e90b63fb97dc8685d9f559d35", // #1431: browser engine/profile settings, actual session evidence, creator capability fields.
	"0.1.199": "sha256:43dcde8193b4554d38ada05159ee106ec729b5262e05a4c7a63d2b2273f038f6", // #1433: screenshot capture and form blur become independently patchable.
	"0.1.200": "sha256:9e9f61e4dd3f004146ae2435753d8cf7adfe89ab2e76ddafca12204e84c0c486", // #1480/#1478: per-agent website modes, remembered owner questions, and bounded per-run domain grants.
	"0.1.201": "sha256:4e2daeb34459d66a8c4842e2ebc1722385b69985eed85fd95d68bfb97c385c8f", // #1487: owner-scoped browser calls, retained/current tab state, paged screenshots and image retrieval.
	"0.1.202": "sha256:4e2daeb34459d66a8c4842e2ebc1722385b69985eed85fd95d68bfb97c385c8f", // #1487: edge-compatible screenshot fetch; published tool schemas unchanged.
	"0.1.203": "sha256:5a13a80a41a0ef9f56007351d84342723a10a20bd90fee8980e22506465f8e4c", // #1504: bounded original private instance text reader with hash-bound paging.
	"0.1.204": "sha256:c61e47862a48db07296a98ecabbe5efa2a249e79452b0eaf2f00fb4221eb526b", // #1511: per-instance local browser model and reasoning configuration.
	"0.1.205": "sha256:5c7a55c05a72068a39df143fef5b427d4c6fba1d1dfa5aa32faabc8446c77cf1", // Per-instance Application Runner escalation level; submission authorization remains separate.
	"0.1.206": "sha256:e68325aca97eaa27d51645def93fcb49d646a4d604ab21e4adb3e928489641ba", // #1532: full Application Runner Playwright access with separate versioned risk acceptance.
	"0.1.207": "sha256:e68325aca97eaa27d51645def93fcb49d646a4d604ab21e4adb3e928489641ba", // #1540: state-aware resume dry-run and save-only ended answers; schemas unchanged.
	"0.1.208": "sha256:5efc97ec8135390de3f04f4281357b1c81f946d38bfeaaf82c94fc7c95d89376", // Per-instance browser command timeout and explicit owner pause handoff.
	"0.1.209": "sha256:98ad9b751e90548575d355e585525b49436a9e221a89867f630a9f13873ddc1e", // fleet_snapshot distinguishes waiting/queued from actively working.
	"0.1.210": "sha256:fcd6ef26a9fb9d44df8fb8642df36ca22a0ddb514a04ad10fc8d8c0e772c2220", // #1566: owner-scoped Application Tailor engine and settings read/patch tools.
	"0.1.211": "sha256:f7ffb4820648fe081abb055bc95c954e3d5e8cdb415cf58d88b99d305e20a864", // #1569: exact Application Runner owner-handoff resume.
	"0.1.212": "sha256:ebd56f188f369bc6bf91447b72d76e58dc1d8799407f13279dce881b83ef748b", // Correct the legacy accountCreation argument's capability claim; its executor was retired in #1422.
	"0.1.213": "sha256:b53ef8eb6086d1a94586e7b553701ae9041d4c3c75b59ecdc791d89c57280fb3", // create_instance_trigger accepts start_loop and run_po_triage, the actions list_trigger_actions already reported (#1581).
	"0.1.214": "sha256:64f273031437613ef56a51d9469d003c0c0b3adde2d512e9ef59848e987897ce", // #1610: repair_job_leads and rekey_job_applications, the one-off job identity repairs, dry run by default and confirm-gated.
	"0.1.215": "sha256:7d281b6d09380163faaab49b41034be42813ffee88a9299fd982cd378e0a7285", // #1608: create_instance_trigger accepts find_original_posting (the Original Finder connection action); no tool added.
	"0.1.216": "sha256:2c4367f822b9856e3ac33397b3108c228f24686721f9cd76269a07b084daf1e1", // #1611: repair_job_leads takes scope=infrastructure_failures, which reopens leads closed only by an engine usage limit or an overloaded runner.
	"0.1.217": "sha256:b9332a60139bc2f1bb038000aff061f8c4438089a13044ea8c67ff0fdb3ccf3e", // #1600: get_console_link section argument lists every console tab (adds research, applications, permissions); no tool added.
	"0.1.218": "sha256:57e235a9af83d2c4de8d2c49e443ed4e6e0e8cf8ed124cb13b28b0057cd0c416", // #1614: get_console_link takes an optional subtab (with section settings) naming the Settings sub-tab; no tool added.
	"0.1.219": "sha256:d93a04b542cc4d221d5ea2d06e363e2a2c3c9fd8495c5198c64dd091cc750f5a", // #1591: get_console_link section argument lists the Scans tab (Gmail Job Search Scouts only); no tool added.
	"0.1.220": "sha256:1b564940c971d7a1bceae8c9663973bbdf40c7635403cb210f279464522a1c06", // #1619: set_application_runner_settings accountCreation now describes the owner's account registration / password reset authorization; no tool added.
	"0.1.221": "sha256:1da2c66302423a3a027866c5abcc3c8d353e185f2467639a6477e9ddd71f29b3", // #1625: create_discord_channel, update_discord_channel and delete_discord_channel let the owner's bot manage Discord channels.
	"0.1.222": "sha256:ac80797d904e3db6bb8f9d05c470efb22a1076bfd9a99beacf19abb71c32c1c4", // #1633: list_discord_members, get_discord_channel_access and set_discord_channel_member_access let the owner's bot find members and give one access to a channel.
	"0.1.223": "sha256:9a5ba2b5e1cb5b1d5aa7feee5beb014a99db2f22d9e9d7456af16f57a2b71d38", // #1612: get_console_link target mcp-connection + endpoint
	"0.1.224": "sha256:7cb2d1a189b976c6e326600c7988e04f0a5a23b9848e1c27d33f769e49925f04", // #1640: inbox reads everything waiting on the owner across every instance (read-only, always on).
	"0.1.225": "sha256:150ea8884da5a790af360f4c127c7d43a3fa52ef07ea1546ad0b526814bf403c", // #1702: sort_discord_category lets the owner's bot sort a category's channels by name.
	"0.1.226": "sha256:37f02ec64c7b630eab366e397bc5519704349602b163bd960f378fa0ab2539f6", // #1697: inbox_triage lets the owner mark a coder question or parked run New/Discussed/Deferred and needs-computer; inbox gains triage and needs_computer filters.
	"0.1.227": "sha256:a3fcf666d1e5218a829a673a56326ed451103449a0b24d60721eddf54a5741b0", // #1700: coding_branches, coding_branch_integrate and coding_branch_delete: branch inventory, preview, fast-forward integration and exact-tip deletion on the machine that holds the checkout.
	"0.1.228": "sha256:ec71749eefbdf147f35c39206b129f7956d4ef3a17c4e5b0a8786564ae6c4d22", // #1701: coding_stashes and coding_stash_drop list, inspect and drop a repo's stashes by immutable SHA on the machine that holds the checkout.
	"0.1.229": "sha256:cbadc50d9c3900e6731bda937aa44828316417140e4e172a33a1f65cb1383c62", // #1692: get_instance_instructions takes repo_id and reads the effective Repo Coder playbook (template + instance + repo layers, with provenance).
	"0.1.230": "sha256:e21532474838e64e984b9df69197c0577bdea6f99e2f98f3b6eea6531009c434", // #1712: coding_engine_set takes fallback_id and coding_engine_get returns each engine's fallbackId.
	"0.1.231": "sha256:89977226790604aaab6c8888cf6328843b055580fe9146f0928d012ccf3c913c", // #1709: coding_run_abandon and coding_worktree_discard (owner-only, destructive): end a run and clear what could resume it; remove one run's isolated checkout; coding_branches gains preview discard_worktree + session_id.
	"0.1.232": "sha256:eb572f705e2aa4afb7f1005b43f7ddfcd186af745cc0ed6bd4f704144ff333c3", // #1703: grant_instance_discord_channel takes guild_id (a whole-server grant, new channels included) beside channel_id.
	"0.1.233": "sha256:5e4deaf079a2ee1198a487a59d346ce79be8486794ee99449d0cd74b744e2a57", // #1717: coding_worktree_publish (owner-only, destructive): publish the isolated worktree of a run the owner ended by hand; coding_branches gains preview publish_worktree.
	"0.1.234": "sha256:6a9dfa2ff37d8479c3f1df51400fdb090a4ed7baf6c12e38e10494d9a449a3f0", // #1731: coding_loop_start max_iterations defaults to 30 for coding agents (no client-side 10); get_instance_loop_limits describes effectiveDefault/resolvedDefault.
	"0.1.235": "sha256:9a44f7db48cef5b2f7a20e7188ed8dc00b31f52a8a7bb635b36e9f7c131c0803", // #1743: mcp_audit_log takes api_request_id, the audit lookup by the API correlation id a coordinator decision's linked call names; request_id (the JSON-RPC id) is unchanged.
	"0.1.236": "sha256:a57e237d673e1f793e2fc7be35fa87144891e475b7aee3569fa248470be04a16", // #1772: the application tools are retired to pointers at the Jobs app; jobs_pipeline_runs and migrate_legacy_applications added; set_application_runner_settings loses its auto-submit confirm.
	"0.1.237": "sha256:9015cc88422596ccecd48f7a9c62c0807c9d33c81834a5e734665c147e34eb31", // #1773: five owner-only lookup diagnostic/capture tools on the #1772 retired-application surface.
};
