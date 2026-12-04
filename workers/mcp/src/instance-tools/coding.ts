import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authedCall, authRequired, jsonText, text } from "../http.js";
import { authedAsyncCall } from "../async-outcome.js";
import { audit, dryRun, requirePermission } from "../safety.js";
import { repoCiSentence, runHealthSentence } from "../state-vocabulary.js";
import { type InstanceToolsCtx, findInstanceForAgent } from "./shared.js";
import { MAX_CONFIGURABLE_OBJECTIVE_CHARS, OBJECTIVE_CAP_NOTE } from "./composition.js";
import { loopRunsPage } from "./loop-runs-page.js";
import { pageText } from "../wire-budget.js";
import { registerAliasTarget, registerDeprecatedAlias } from "../deprecated-alias.js";

/** One timeline event read whole (#898), its text paged when it would not fit one response. */
export function pagedTimelineEntry(data: unknown, offset?: number): string {
	const d = data as { entry?: { content?: unknown } } | null;
	const content = d?.entry?.content;
	if (!d?.entry || typeof content !== "string") return JSON.stringify(data);
	const entry = d.entry;
	return pageText({ text: content, offset, build: (slice, meta) => (meta ? { ...d, entry: { ...entry, content: slice }, contentPage: meta } : d) }).text;
}

/** Coding tools — the surface-gated system_status plus the always-on Agent Loop tools. */
/** The poll for one start by its request id (#1071) — `GET …/loop/starts/:requestId`. */
const loopStartPollPath = (instanceId: string, requestId: string) => `/v1/instances/${encodeURIComponent(instanceId)}/loop/starts/${encodeURIComponent(requestId)}`;

/** What a `coding_loop_start` with no instance_id answers (#1071): a refusal that says how to collect a lost result. */
const STRIPPED_START = {
	error: "coding_loop_start was called without instance_id, so nothing was started. If you are collecting the result of an earlier start whose answer was lost, poll it: coding_loop_status with instance_id and that start's request_id (or coding_loop_start with instance_id and request_id only). Re-sending the full start with the SAME request_id is also safe — it joins, never double-starts.",
	startState: "not_started",
	reason: "missing_instance_id",
	poll: { tool: "coding_loop_status", input: { instance_id: "<instance>", request_id: "<the start's request_id>" } },
};

export function registerCodingTools(server: McpServer, ctx: InstanceToolsCtx): void {
	const { env, tokenFor, safetyFor, groups } = ctx;
	// Coding-only tools, gated to coding-surface agents. Otherwise a Repo-Chat/apply-only user sees a
	// coding tool that can't apply to their agent — the exact leak the registry closes. (`system_status`
	// lived here until #1243; it is now a deprecated alias of coding_diagnostics, in coding-tools.ts.)
	if (groups.has("coding")) {
		// ── The live feed (#581), which is also the finished-run audit (#527) ──
		//
		// Thirteen coding tools were registered and none of them read `coding_timeline`, the
		// append-only per-session record that the Pilot writes DURING a run. So the two questions
		// an owner most often has about an autonomous run — "what is it doing right now" and "what
		// did that run actually do" — were answerable only from the pane, and only by someone who
		// already knew a session id. #580 measured what that costs: a run whose engine died at step
		// 1 reported `running` for 4.35 hours and the truth existed nowhere else.
		//
		// ONE tool for both, because they differ only in whether you keep asking. `since_seq` makes
		// it a poll; omitting `session_id` resolves the newest active session, or — the half that
		// answers #527 — the most recently updated one when the run has already ended.
		//
		// Giving one tool both jobs is also what produced #674, and the fix is in the DEFAULT rather
		// than in a second tool. A page with no cursor used to be the OLDEST one; every instruction
		// in a run precedes every piece of output, so page 1 was `brain, brain, command` and the
		// owner reading it here concluded the engine's output was not recorded — while it sat one
		// page away, further away the more work the run had done. A caller who names no cursor now
		// gets the newest page, `before` walks back, and `since_seq` polls forward exactly as it did.
		// The two rejected alternatives (defaulting by session state; guaranteeing a `terminal` row
		// per page) are argued in `lib/coding-timeline.ts`'s header — the first has a race, because
		// the Pilot ends a session on every finished run and would re-point a live poll mid-loop.
		//
		// WHAT IT CARRIES, and what it still does not — stated here because the description is where
		// a model reads it. The first version of this comment said the tool was a NARRATIVE and "not
		// a structured tool-call log with arguments and results"; #581 AC7 closed that half, and the
		// reason it could be closed without a single new write is that the record was already there:
		// 883 of 914 production `terminal` rows carry the engine's own `⚙ <tool> <input>` /
		// `↳ <result>` framing, a mean of 12.05 calls per row, and this feed's 400-char tail was
		// cutting ~95% of them away. `engine-tool-calls.ts` parses them; a `terminal` event now
		// carries `toolCalls`.
		//
		// Whether a call SUCCEEDED was the half that record could not answer — the runner computed
		// `is_error` and wrote the result line without it. #597 welds the verdict onto the arrow, so
		// `ok` is now OBSERVED rather than derived (deriving it from the result text is the guess
		// `describeEngineAct` refuses on the same data, and stays refused). It is explicitly `null`
		// for a call still in flight and for every snapshot written by a runner predating the marker
		// — stated in the description, because a model told to check a key reads its ABSENCE as
		// fine, which is the inversion #594 named. A consequential act's verdict is still in
		// `agent_trace(source:"coding")`, which is also where an act is checked against the run that
		// made it.
		server.tool(
			"coding_timeline",
			"Read what a coding run is DOING, while it is still running — the objective it was given, each instruction sent to the engine, terminal snapshots and the outcome. Call it with no cursor and you get the NEWEST page (rows within a page always read oldest→newest), which is what you want when asking what a run just did or where it stopped. Poll it: pass the previous reply's `next_seq` as `since_seq` and you get only what is new, so nothing is re-delivered or skipped. Walk back through history with `before`: pass the previous reply's `oldest_seq`, and `has_more` says whether anything older still exists. Omit `session_id` and it picks the newest active session, or the most recent one if the run has ended — which is how you audit a finished run whose session coding_session_capture now answers with an empty pane. Read `run_state` with the events: no new events plus `thinking`/`responding` is a long step, no new events plus `idle` means an idle engine; `offline` means no confirmed PAGS connection, so local engine state is unknown. Terminal snapshots carry `toolCalls` — every tool the engine called in that snapshot with its argument and its result — de-duplicated against the previous snapshot, so a poll returns only calls you have not seen; a `toolCallGap` says continuity was lost and some calls are missing. The snapshot's own text is also returned as a 400-character TAIL with `chars` giving the true length (that is where an engine error prints, which is not a tool call); for the whole pane use coding_session_capture on a LIVE session and coding_terminal on one that has ENDED — coding_terminal reads the same stored snapshots this feed tails, uncut. Each call carries `ok`: true or false is the engine's own verdict, and null means NOT OBSERVED — the call had no result yet, or the snapshot was written by a runner older than the outcome marker, so treat null as unknown and never as success; for a consequential act's verdict use agent_trace(source:\"coding\"). A narrative row cut to fit a page says `truncated`; pass its `seq` to read it whole.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				instance_id: z.string().describe("Instance ID or slug"),
				session_id: z.string().optional().describe("A specific coding session. Omit for the newest active one, else the most recently updated."),
				since_seq: z.coerce.number().int().min(0).optional().describe("Exclusive `seq` cursor — returns only events NEWER than it, oldest-first. Pass the previous reply's `nextSeq` to poll a live run. Cannot be combined with `before`."),
				before: z.coerce.number().int().min(1).optional().describe("Exclusive `seq` cursor for walking BACK — returns the page of events OLDER than it. Pass the previous reply's `oldestSeq`. Cannot be combined with `since_seq`."),
				limit: z.coerce.number().int().min(1).max(200).optional().describe("Events per page (default 40). Not the payload bound: a page also stops at a byte budget, and `hasMore` says so — raising this cannot make one call return more bytes."),
				seq: z.coerce.number().int().min(1).optional().describe("Read ONE event whole, by the `seq` a page gave — the way to the rest of a row the page marks `truncated`. Returns `{entry, chars}`; a long one comes in parts with `contentPage.nextOffset`."),
				offset: z.coerce.number().int().min(0).optional().describe("With `seq`: where to resume a long event — the previous reply's `contentPage.nextOffset`."),
			},
			async ({ token, instance_id, session_id, since_seq, before, limit, seq, offset }) => {
				const sessionToken = tokenFor(token);
				if (!sessionToken) return authRequired();
				const denied = await requirePermission(safetyFor(token), "read", "coding_timeline", { instance_id, session_id });
				if (denied) return denied;
				const id = await resolveId(sessionToken, instance_id);
				const qs = new URLSearchParams();
				if (session_id) qs.set("session_id", session_id);
				if (seq !== undefined) {
					qs.set("seq", String(seq));
					return text(pagedTimelineEntry(await authedCall(`/v1/instances/${encodeURIComponent(id)}/coding/timeline?${qs.toString()}`, sessionToken, {}, env), offset));
				}
				if (since_seq !== undefined) qs.set("since", String(since_seq));
				if (before !== undefined) qs.set("before", String(before));
				if (limit !== undefined) qs.set("limit", String(limit));
				const path = `/v1/instances/${encodeURIComponent(id)}/coding/timeline${qs.toString() ? `?${qs.toString()}` : ""}`;
				// A page of terminal tails is machine-read data: this one measured 44,313 bytes
				// pretty-printed against 40,304 compact (#581). `jsonText` is compact for every tool
				// since #586 — the `{compact:true}` that used to be here is gone because the option
				// is gone, not because this tool stopped caring about the 4 KB.
				return jsonText(await authedCall(path, sessionToken, {}, env));
			},
		);

		server.tool(
			"coding_loop_trace",
			"Read the live trace for one autonomous coding loop run by `run_id` — the id returned by coding_loop_start. This is the run-first form of coding_timeline: it resolves the run's stored coding session, then returns the same cursorable timeline feed while the run is still in flight and after it ends. Poll it by passing the previous reply's `nextSeq` as `since_seq`; walk back with `before`. Events are ordered oldest→newest inside each page and include objective/progress rows, terminal tails, parsed `toolCalls` with tool name, argument summary, output/error summary and `ok` (`true`, `false`, or `null` when not observed), plus `run_state` so no-new-events can be distinguished from a long step, an idle engine, or an offline runner. Read-only and owner-scoped. It does not expose hidden model reasoning or full raw payloads by default; use coding_terminal for full stored pane snapshots. COORDINATOR DECISIONS (#1743): a page that holds `decision` / `decision_outcome` rows also returns `decisions[]` — each decision joined with its outcome by `decisionId`: the selected `action`, a platform `reasonCode`, the coordinator's own short `reason` (null when it gave none — never reconstructed), the `evidence` it had (each `included`, `not_in_prompt`, `absent` or `unknown`, with ids and sizes, never text), `state` (`running`, `ok`, `failed`, `unconfirmed`, `handed_off`, or `outcome_missing` — `unconfirmed` and `outcome_missing` are NOT success), `outcome` (delivery receipt, or the round's result, or a classified redacted error), `linkedCalls[]` (the MCP call that delivered an owner's answer — tool, outcome, duration, failure class — resolved from the audit by `requestId`; look the same id up with mcp_audit_log `request_id`) and `gaps[]`, which names what the record cannot say (the coordinator's own tool calls are not MCP calls, so they are not in the MCP audit). The Console's run timeline opens the same decision by the same id. No raw prompt, instruction text or private reasoning is stored.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				instance_id: z.string().describe("Instance ID or slug"),
				run_id: z.string().describe("The run id returned by coding_loop_start."),
				since_seq: z.coerce.number().int().min(0).optional().describe("Exclusive `seq` cursor — returns only events NEWER than it, oldest-first. Pass the previous reply's `nextSeq` to poll a live run. Cannot be combined with `before`."),
				before: z.coerce.number().int().min(1).optional().describe("Exclusive `seq` cursor for walking BACK — returns the page of events OLDER than it. Pass the previous reply's `oldestSeq`. Cannot be combined with `since_seq`."),
				limit: z.coerce.number().int().min(1).max(200).optional().describe("Events per page (default 40). Not the payload bound: a page also stops at a byte budget, and `hasMore` says so — raising this cannot make one call return more bytes."),
			},
			async ({ token, instance_id, run_id, since_seq, before, limit }) => {
				const sessionToken = tokenFor(token);
				if (!sessionToken) return authRequired();
				const denied = await requirePermission(safetyFor(token), "read", "coding_loop_trace", { instance_id, run_id });
				if (denied) return denied;
				const id = await resolveId(sessionToken, instance_id);
				const qs = new URLSearchParams({ run_id });
				if (since_seq !== undefined) qs.set("since", String(since_seq));
				if (before !== undefined) qs.set("before", String(before));
				if (limit !== undefined) qs.set("limit", String(limit));
				return jsonText(await authedCall(`/v1/instances/${encodeURIComponent(id)}/coding/timeline?${qs.toString()}`, sessionToken, {}, env));
			},
		);

		// ── The pane itself, whole, after the run has ended (#699) ──
		//
		// `coding_timeline` above serves a `terminal` row as a 400-character TAIL, and that is right
		// for a feed: a page holds forty events under `FEED_BYTE_BUDGET`, and forty 8,000-character
		// panes do not fit in one MCP reply — five of them alone overflow a 64 KiB host limit. But it
		// meant the engine's own prose, the analysis between the tool calls, was reachable at 5% of
		// what D1 holds. Measured live on 2026-08-18: an ended session with 8 snapshots stores 64,000
		// characters and MCP could reach 3,200.
		//
		// `coding_session_capture` is not the missing reader and correctly cannot be: the pane is a
		// runner buffer, so an ENDED session answers with an empty one — verified on the same session,
		// 65,076 characters live at 09:04 and `pane:""` eight minutes later, while its 16,000 stored
		// characters never moved. The full text was reachable for eight minutes through a route MCP
		// does not call, and afterwards through no MCP tool at all.
		//
		// So this is a THIRD read, not a flag on either of the other two. A `full_text: true` on
		// `coding_timeline` would swing one tool's reply by 20x on a boolean, which is the shape #578
		// measured as a defect on `list_instance_tools`' opt-in path. Two tools, two bounds.
		//
		// BOUNDED BY ROWS, and the default is 1. `FEED_BYTE_BUDGET` cannot be reused here because a
		// byte budget must be free to cut a row, and a snapshot cut mid-line is a different answer
		// rather than a smaller one. The arithmetic behind the 1: a stored `terminal` row is hard
		// capped at `TERMINAL_SNAPSHOT_CHARS` = 8,000 by `snapshotForStore` — which is where the
		// production mean of 8,068 comes from, and the 12,000 max the corpus in
		// `lib/coding-timeline.ts` records is from rows written before that cap. So one row is ~8 KB of
		// the 64 KiB a host allows, and even a pathological pane of nothing but control characters (six
		// bytes each once JSON-escapes them to \u001b) is 48,000 B and still fits. At `limit: 2` that
		// worst case does not, which is why the default is one rather than two. `max(4)` is
		// the ceiling a caller may ask for: four realistic panes are ~33 KB, and `hasMore` plus
		// `before` carry the rest at no risk of a reply the host refuses whole.
		server.tool(
			"coding_terminal",
			"Read a coding session's stored terminal snapshots whole — each is the last 8,000 characters of the pane when it was taken (a longer pane's snapshot says so on its first line), never cut further here. This is the tool for a run that has ENDED: coding_session_capture reads the live pane off the runner, so a finished session answers it with an empty pane, and coding_timeline serves the same snapshots as a 400-character tail (~5% of an 8,000-character pane) because a page of forty events cannot carry forty whole panes. Omit session_id and it resolves the same session coding_timeline would — the newest active one, or the most recently updated when the run has ended. One snapshot per call by default, newest first: pass the reply's `oldestSeq` back as `before` to walk into the history, and `hasMore` says whether anything older is left. Consecutive snapshots overlap heavily by design (each is the tail of the same scrolling pane), so read them newest-first and stop when you have what you need. For the run's narrative — objective, instructions, tool calls, outcome — read coding_timeline; this tool returns only the pane text.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				instance_id: z.string().describe("Instance ID or slug"),
				session_id: z.string().optional().describe("A specific coding session. Omit for the newest active one, else the most recently updated — the same rule coding_timeline uses."),
				before: z.coerce.number().int().min(1).optional().describe("Exclusive `seq` cursor for walking BACK through the stored snapshots. Pass the previous reply's `oldestSeq`."),
				limit: z.coerce.number().int().min(1).max(4).optional().describe("Snapshots per call (default 1). A snapshot is up to 8,000 characters and is never truncated, so this is the payload bound — 4 is the ceiling that still fits a calling host's 64 KiB limit."),
			},
			async ({ token, instance_id, session_id, before, limit }) => {
				const sessionToken = tokenFor(token);
				if (!sessionToken) return authRequired();
				const denied = await requirePermission(safetyFor(token), "read", "coding_terminal", { instance_id, session_id });
				if (denied) return denied;
				const id = await resolveId(sessionToken, instance_id);
				const qs = new URLSearchParams({ terminal: "1", limit: String(limit ?? 1) });
				if (session_id) qs.set("session_id", session_id);
				if (before !== undefined) qs.set("before", String(before));
				const path = `/v1/instances/${encodeURIComponent(id)}/coding/timeline?${qs.toString()}`;
				return jsonText(await authedCall(path, sessionToken, {}, env));
			},
		);
	}

	// ── Agent Loop tools ──
	//
	// These three drive the SERVER's durable loop (`POST /v1/instances/:id/loop` and the
	// `agent_loop_runs` row it creates) — the same runs `start_instance_loop` /
	// `check_instance_loop` / `stop_instance_loop` manage. They are not a separate mechanism.
	//
	// They used to be. `coding_loop_start` ran the entire loop INLINE in this Worker: a `/chat`
	// with the objective, then up to 49 more rounds of `/loop-decide` + `/chat`, all before the
	// tool returned. Neither of those endpoints touches the budget, so that was up to 50
	// unbudgeted BYOK Claude calls — no pool, no reservation, no account-ceiling check — on a
	// path that by definition has no human watching it (#502). #184 promised an admission check
	// at every autonomous entry point; this one never got it, and #374 had already closed the
	// identical escape for the browser Loop by routing it through `POST /loop`.
	//
	// Going through the durable path also buys, for free, everything the inline copy lacked: the
	// single-driver claim (#208) so two Loops cannot type into one engine, merge authority (#314),
	// a run row `stop_instance_loop`/`requestCancel` can actually act on, survival past this
	// request, and dispatch by the agent's DECLARED driver (#210) — so on a Coder this now drives
	// the Engine rather than talking to the chat about the repo.
	//
	// The return shape changed with it: start-and-poll, not a whole transcript. Holding an MCP
	// request open across 50 model calls was its own problem.

	const loopStart = registerAliasTarget(
		server,
		"coding_loop_start",
		"Give an agent an objective and let it work on it autonomously, on the server. Returns a start receipt and, once provisioned, a run id — poll status with coding_loop_status and live work events with coding_loop_trace; the run keeps going after this call returns and after you disconnect. Durable and budgeted: its spend is drawn from a pool and stop_instance_loop / coding_loop_stop can end it. What it drives depends on the agent — a coding agent's engine, otherwise its chat. Same runs as start_instance_loop. Start states are provisioning (this call was dispatched and is preparing the run), started, queued, not_started (an explicit refusal), or unknown (the response was lost). Use request_id to safely join the same request after a timeout or a LOST response. To collect a lost result, POLL it by request_id alone (#1071): coding_loop_status with instance_id and request_id returns that start's receipt and what it became, or startState not_received (it never arrived — retrying with the same request_id is safe); coding_loop_start with only instance_id and request_id does the same. While this call is still pending in your client, wait for its result: do not call again, and do not add an argument this schema does not list (e.g. _deferred_result_for) — request_id is the only join mechanism there is. With queue_if_busy, a start whose objective is about the same GitHub issue (e.g. 'issue #925') as an entry already queued, or the run already working, on that repo is not queued again: you get that existing entry (`queued:true, entry`) or run (`runId`) back with `duplicate_of` set to its id — so a retry with a new request_id cannot double-queue an issue. Queuing SEVERAL objectives behind one repo (#935): one call per objective, each with its own request_id — there is no batch form, and a start behind a busy repo is answered quickly with `queued:true`; then confirm the whole set with ONE coding_loop_status (no run_id): every request_id appears in its `starts` with its start state (the states above) and the entry or run it produced. coding_loop_queue alone can look empty while starts are still provisioning — it lists those under `inFlightStarts`. Interactive approval belongs to your MCP client, before this handler runs: the server cannot observe approval_pending or a client approval timeout, and no receipt does not prove that another call will not arrive. So: pass your OWN request_id on every start. If your client reports an approval timeout ('approval timed out … not executed'), this server never received the call — poll coding_loop_status (no run_id) and look for your request_id in `starts`: absent means not started, and retrying with the SAME request_id is always safe (it joins or replays, never double-starts); never retry with a new one. A start refused because the repo is busy (`reason: busy`) names what holds it: `activeRun` (with the `requestId` that started it and the `sessionId` it drives — coding_session_capture / coding_timeline read it) and `inFlightStarts` (accepted starts still provisioning). If one of those `requestId`s is yours, your earlier start landed — poll it instead of starting again. Which repo: pass repo_id (from coding_repos_list) to target one repo of a multi-repo instance. With one repo it may be omitted; with more than one and no repo_id the call is refused with the registered repo_ids rather than guessed, and a repo_id that is not on this instance is refused. One start per unit of work (#1253), on EVERY start (not only with queue_if_busy): the key is (instance, repo, issue), taken from `issue` when you pass it, else the objective's text. A start whose issue already has a run working, or an entry queued, in that repo is not started again: you get 200/202 with `duplicate_of` and `reason: duplicate`. A start for an issue that is CLOSED on GitHub (`reason: issue_closed`) or that a run finished `done` within 7 days (`reason: already_done`, with `run_id` and `finished_at`) is refused (409) — pass `force: true` with a `force_reason` to start it anyway (the reason is posted on the issue); `force` never overrides a run already in flight. Per-repo run lock: only one run may work on a repo at a time — starting a second is rejected with an error naming the repo (runs on OTHER repos of the same instance are unaffected); call coding_loop_status (no run_id) or check_instance_loop to see whether one is already running, and coding_loop_stop or stop_instance_loop to clear it first. Do NOT use a run for work a direct connector tool already does: filing or commenting on issues, reading issues or PRs, reading issue comments, and checking workflow-run / deploy status are all one-call operations via github_create_issue, github_comment_issue, github_update_issue, github_list_issues, github_read_issue, github_list_issue_comments, github_list_pulls, github_read_pull, and github_workflow_runs — call list_instance_tools to confirm which are available on this agent, then call_instance_tool to invoke one. An autonomous run is the right path for work that needs the code checkout: writing code, running tests, or any sequence of commands on the owner's machine. questions: decide lets the run answer a reversible decision question itself instead of parking (default ask; credentials, destructive acts, spend and needs-computer steps always still park).",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			// Optional in the SCHEMA only (#1071): a client re-issuing a lost start with its arguments stripped
			// was refused by schema validation as "missing required argument(s) ['instance_id']", which reads
			// as a new malformed call. The handler refuses it instead, saying how to poll the lost result.
			instance_id: z.string().optional().describe("Instance ID or slug. Required to start; a call without it starts nothing and answers how to poll an earlier start."),
			objective: z
				.string()
				.max(MAX_CONFIGURABLE_OBJECTIVE_CHARS)
				.optional()
				.describe(`What the agent should accomplish. Required unless repair_checkout is set — a repair run's objective is written by the platform, and anything you pass here rides along as a note. ${OBJECTIVE_CAP_NOTE}`),
			max_iterations: z.coerce.number().int().min(1).max(50).optional().describe("Maximum loop iterations (default 30 for coding agents). The server clamps this to your account's loop ceiling."),
			repo_id: z.string().optional().describe("Which of the instance's repos the run works on — an id from coding_repos_list. Optional when the instance has exactly one repo; REQUIRED when it has more than one (omitted, the call is refused with the list of registered repo_ids). A repo_id that is not on this instance is refused, never replaced by another repo. The per-repo run lock and queue_if_busy apply to THIS repo."),
			request_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/).optional().describe("Stable idempotency key for this start. Reuse it with the same arguments after a lost response; coding_loop_status lists the durable start receipt. A new objective needs a new key."),
			queue_if_busy: z.boolean().optional().describe("When the repo is already being worked on, QUEUE this objective instead of failing. Answers `{queued:true, entry}` instead of a run id, and the platform starts it automatically the moment the active run reaches a terminal state — done, failed or max iterations. Queued at the end by default (queue_position `next` puts it first); the queue is per repo and in board order — read it with coding_loop_queue, reorder with coding_loop_queue_reorder, withdraw with coding_loop_queue_cancel. Only the BUSY refusal queues: an agent with no repository, no runner, or an unusable checkout still fails immediately, because waiting fixes none of those. Off by default — without it, a busy instance is still an error."),
			queue_position: z.enum(["end", "next"]).optional().describe("With queue_if_busy (#1097): `end` (default) appends behind everything queued; `next` queues it at the TOP of the board's Waiting column, so it starts before every entry already queued, the moment its repo frees up — without stopping the run in flight."),
			issue: z.coerce.number().int().min(1).optional().describe("The GitHub issue (number, in this repo) this run works on (#895): the run is linked to that issue's board card, and the coding session names it. Omitted, the objective's own subject is used when it leads with one (\"Fix issue #12: …\"), recorded as inferred."),
			force: z.boolean().optional().describe("Start although the issue is closed or a run finished it `done` within 7 days (#1253). Requires force_reason. Never overrides a run already working that issue."),
			force_reason: z.string().max(500).optional().describe("Why this issue is being started again; posted as a comment on the issue. Required with force."),
			requires: z.array(z.string().min(1).max(60)).max(20).optional().describe("What the agent's machine must be able to do (#1312), e.g. [\"webkit\", \"node>=22\", \"wrangler\"] — checked against the machine's reported capabilities before the run starts; a machine that cannot meet them refuses the start (409, reason capability_missing) naming each missing thing. Check first with check_capability_requirements."),
			repair_checkout: z.boolean().optional().describe("Start a REPAIR run instead of a work run: when a run was blocked because the checkout is behind or has diverged (the block message ends by naming this flag), this lets the agent fix THAT itself — the platform writes the objective (get onto the branch, in sync with upstream, clean tree), the run is let through the pre-flight sync gate, and it may do nothing else: no ticket work, no pushes, and nothing is ever deleted — work in the way is parked on a `wip/` branch the report names. Coding agents only. Off by default."),
			questions: z.enum(["ask", "decide"]).optional().describe("What the run does with a question it would park on (#1385). `ask` (the default): it parks and a person answers, as before. `decide`: a REVERSIBLE decision question does not park the run; the platform takes the most reversible option itself, posts the decision and its alternatives on the linked issue, and the run continues. It still parks, always, for a credential or permission, a delete or other destructive act, spend over a limit (more iterations, billing), and anything that needs your computer (a sign-in, a menu, a captcha), or when every option asks you for something. Omitted: the instance default (set_instance_loop_limits questions), else `ask`. coding_loop_status shows the setting and every decision taken under it."),
			dry_run: z.boolean().optional().describe("Report the run that would be started, and the spend it would commit, without starting it."),
		},
		async ({ token, instance_id, objective, max_iterations, repo_id, request_id, queue_if_busy, queue_position, issue, force, force_reason, requires, repair_checkout, questions, dry_run }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			// A re-issue with its arguments stripped is a lost result being collected, not a new start (#1071).
			if (!instance_id?.trim()) return jsonText(STRIPPED_START);
			const maxIter = max_iterations; // undefined = the server picks the coding default (#1731)
			const maxIterText = maxIter === undefined ? "the default number of" : String(maxIter);
			const repoId = (repo_id ?? "").trim() || undefined;
			const repair = repair_checkout === true;
			// A request_id with nothing to start is a POLL of that start (#1071) — never "objective is required,
			// not_started", which told a caller whose start HAD landed that it had not.
			if (request_id && !repair && !(objective ?? "").trim()) {
				const denied = await requirePermission(safetyFor(token), "read", "coding_loop_start", { instance_id, request_id });
				if (denied) return denied;
				const polled = await authedCall(loopStartPollPath(await resolveId(sessionToken, instance_id), request_id), sessionToken, {}, env);
				return jsonText({ poll: true, ...(polled as object) });
			}
			// The one argument the schema cannot express: objective is required EXCEPT on a repair run.
			if (!repair && !(objective ?? "").trim()) return jsonText({ error: "objective is required (or set repair_checkout: true to start a repair run, whose objective the platform writes)", startState: "not_started" });
			// An autonomous run spends the instance's own model budget — runtime-scoped, gated by
			// MCP_READ_ONLY, and audited (was ungated).
			//
			// The gate runs BEFORE the instance is resolved (#328). Resolution is itself a
			// network call, so doing it first meant a caller the scope check was about to
			// refuse still made the server fetch on their behalf — and a dry run could not
			// honour its one promise of touching nothing.
			const denied = await requirePermission(safetyFor(token), "runtime", "coding_loop_start", { instance_id, max_iterations: maxIter });
			if (denied) return denied;
			if (dry_run) {
				// `max_iterations` is a spend commitment, and a model that defaults it to 50 has
				// no other way to find that out before the run starts.
				return dryRun(safetyFor(token), "coding_loop_start", "start an autonomous server-side run", { instance_id, max_iterations: maxIter }, {
					endpoint: `/v1/instances/${instance_id}/loop`,
					method: "POST",
					effect: repair
						? `${instance_id} would run a REPAIR run: bring its checkout onto its branch and in sync with upstream without discarding anything, for up to ${maxIterText} steps, and do no other work.`
						: `${instance_id} would work on this objective by itself, for up to ${maxIterText} steps, and keep going after this call returns.${queue_if_busy ? ` If the repo is busy it would be QUEUED instead${queue_position === "next" ? ", at the top, ahead of every queued entry," : ""} and started when the active run ends.` : ""}`,
					objective: objective ?? null,
					objectiveBytes: new TextEncoder().encode(objective ?? "").length,
					repoId: repoId ?? null,
					repairCheckout: repair || undefined,
					...(questions ? { questions } : {}),
					spend: `Each step spends the instance's own BYOK budget, drawn from a pool opened for the run. coding_loop_stop is the way to end it early.`,
					note: `instance_id is resolved against my_instances on the real call; this dry run does not resolve it, so a slug that does not exist still fails then. The same goes for repo_id: it is checked against the instance's repos on the real call, and omitting it on a multi-repo instance is refused then.`,
				});
			}
			const id = await resolveId(sessionToken, instance_id);
			const requestId = request_id ?? crypto.randomUUID();
			const data = await authedAsyncCall(
				`/v1/instances/${encodeURIComponent(id)}/loop`,
				sessionToken,
				{
					method: "POST",
					// `requireRepoChoice` (#877): this caller can name the repo, so on a multi-repo instance an
					// omitted repo_id is refused with the list rather than resolved to whichever was touched last.
					body: JSON.stringify({ requestId, objective: (objective ?? "").trim() || undefined, maxIterations: maxIter, repoId, requireRepoChoice: true, queueIfBusy: queue_if_busy === true, ...(questions ? { questions } : {}), ...(queue_position ? { queuePosition: queue_position } : {}), repairCheckout: repair, ...(issue ? { issue } : {}), ...(force ? { force: true, forceReason: force_reason } : {}), ...(requires?.length ? { requires } : {}) }),
				},
				env,
				{ tool: "coding_loop_start", possibleOutcomes: ["provisioning", "started", "queued", "not_started"], poll: { tool: "coding_loop_status", input: { instance_id: id, request_id: requestId } }, retry: { tool: "coding_loop_start", input: { instance_id: id, request_id: requestId, objective, max_iterations, repo_id, queue_if_busy, queue_position, issue, repair_checkout } } },
			);
			if ((data as { outcome?: string }).outcome === "unknown") return jsonText({ ...(data as object), requestId, startState: "unknown" });
			if ((data as { startState?: string }).startState === "provisioning") return jsonText(data);
			// `authedCall` RETURNS a non-2xx as `{error}` rather than throwing, so reporting
			// without looking is how a refusal gets formatted as a started run.
			if ((data as { error?: string }).error) return jsonText(data);
			// A queued objective is recorded as QUEUED, not as a completed start (#788). The audit
			// trail is what answers "what did this token cause"; writing `runId: null` under
			// `action: "completed"` would say a run began and immediately lose the entry id that is
			// the only handle on the thing that actually happened.
			const queued = (data as { queued?: boolean; entry?: { id?: string } }).queued === true;
			await audit(safetyFor(token), {
				tool: "coding_loop_start",
				action: queued ? "queued" : "completed",
				input: { instance_id: id, repoId: repoId ?? null, objectiveBytes: new TextEncoder().encode(objective ?? "").length, maxIterations: maxIter ?? null, queueIfBusy: queue_if_busy === true, repairCheckout: repair, ...(questions ? { questions } : {}) },
				result: queued
					? { queueEntryId: (data as { entry?: { id?: string } }).entry?.id ?? null }
					: { runId: (data as { runId?: string }).runId ?? null, budgetId: (data as { budgetId?: string }).budgetId ?? null },
			});
			return jsonText(data);
		},
	);

	const loopStatus = registerAliasTarget(
		server,
		"coding_loop_status",
		// Same caveat as `check_instance_loop`, and for the same measured reason (#580) — the two
		// tools call the SAME endpoint, so a warning on only one of them is a warning a caller can
		// miss by picking the other name. Read that registration's comment for why `health` is
		// quoted rather than re-derived, and for the inference this wording must not re-introduce.
		//
		// That "same caveat" was a comment, and a comment cannot keep two strings equal: both were
		// hand-written, and when `RunHealth` gained `ended` (#588) BOTH went stale, independently.
		// The vocabulary is now rendered from one constant into both, so there is one thing to
		// change and the test fails if either stops carrying it.
		`Check an autonomous run on an instance: status, the step it is on, why it stopped, and the budget pool it draws from. A \`stopReason\` of \`provider_credit\` means the selected Anthropic API key has no balance — never a machine or Claude CLI subscription. Read the run detail for that key's last four characters, then top it up at console.anthropic.com/settings/billing; do not retry, it will fail identically until then. After the top-up the platform continues such runs by itself once the key works again (#1318) — paced, once per stopped run, for runs stopped within 7 days, skipping paused or opted-out instances and runs the owner has since superseded — so a run you see here with \`autoResume.state\` \`resumed\` already has a successor (\`autoResume.successorRunId\`), \`deferred\` is waiting on a busy repo or a machine that is away, and \`gave_up\` carries the reason and is yours to continue. A \`stopReason\` of \`provider_credentials\` means the AI provider refused the key (401/403); the run detail carries the provider's error type and request id. The platform re-checks the key itself (5m, 15m, 1h, then every 6h) and continues the run the same way once a check passes (#1326) — do not retry by hand; if it stays refused, the key or the provider account needs fixing. Omit run_id to list durable start receipts (starts) and the instance's recent runs — most of them will be CLOSED, because this listing has no status filter. Use this (without run_id) to check the per-repo run lock before calling coding_loop_start: if a run is already in \`running\` status the next start will be rejected; call coding_loop_stop to clear it first. Reads the server's run record, so it is correct across reconnects and across clients. Read \`health\` first. ${runHealthSentence()} ${repoCiSentence()} Do not derive one from \`lastAliveAt\` (the orchestrator's heartbeat) and \`lastProgressAt\` (the last actual advance), because a fresh heartbeat beside a stale advance is equally a long engine turn, a park and a stall. And none of it speaks for the ENGINE: for that read coding_loop_trace by run_id, coding_timeline by session, or coding_session_capture for a live pane. \`parked\` (#1242) says where a parked run's set-aside work is: the machine (\`machineId\`, \`node\`) and checkout it parked in — it resumes there and nowhere else, waiting while that machine is away — the commit (\`snapshot\`, on \`ref\`), and whether a copy reached origin (\`pushedToOrigin\`). \`questions\` is the run's setting (\`ask\` or \`decide\`, #1385); \`decisions\` lists, oldest first, each question a \`decide\` run took itself (the option it chose, the alternatives, why) or that \`decide\` did not apply to (the guardrail that kept it parked).`,
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			run_id: z.string().optional().describe("A run id from coding_loop_start. Omit to list recent runs."),
			offset: z.coerce.number().int().min(0).optional().describe("Listing only, LEGACY: runs by position; a run started between reads shifts it. Prefer `cursor`."),
			starts_offset: z.coerce.number().int().min(0).optional().describe("Listing only, LEGACY: start receipts by position. A receipt written between two reads shifts this and repeats one — prefer `starts_cursor`."),
			cursor: z.string().min(1).max(256).optional().describe("Listing only: the previous reply's `page.nextCursor`. Continues the runs strictly after the last one returned, so runs started or deleted meanwhile neither repeat nor skip one. Preferred over `offset`, which they shift."),
			starts_cursor: z.string().min(1).max(256).optional().describe("Listing only: the previous reply's `startsNextCursor`. Start receipts come back newest first, 20 at a time, with `startsTotal`, `startsNextCursor` and `startsComplete`; each receipt carries `current` (what became of it now) and `attribution`."),
			request_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/).optional().describe("POLL ONE START (#1071): the request_id you passed to coding_loop_start. Answers `{found:true, start}` — its startState (provisioning, started, queued, not_started, unknown), `current` (what it became now: the run or queue entry) and `result` — or `{found:false, startState:\"not_received\"}`: that start never reached the server, and retrying coding_loop_start with the SAME request_id is safe. Use this, not a re-sent start, to collect a result your client lost."),
		},
		async ({ token, instance_id, run_id, offset, starts_offset, cursor, starts_cursor, request_id }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "coding_loop_status", { instance_id, run_id });
			if (denied) return denied;
			const id = await resolveId(sessionToken, instance_id);
			if (request_id) return jsonText(await authedCall(loopStartPollPath(id, request_id), sessionToken, {}, env));
			if (run_id) return jsonText(await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop/${encodeURIComponent(run_id)}`, sessionToken, {}, env));
			const qs = new URLSearchParams({ include_starts: "true", offset: String(offset ?? 0), starts_offset: String(starts_offset ?? 0), ...(cursor ? { cursor } : {}), ...(starts_cursor ? { starts_cursor } : {}) });
			return text(loopRunsPage(await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop?${qs}`, sessionToken, {}, env)));
		},
	);

	// NO `dry_run`, for the same reason `stop_instance_loop` has none (#328): the answer is fully
	// determined by the run id, and the question worth asking first — "which run is that?" — is
	// answered better by `coding_loop_status`, a READ tool. Stopping is also the safe direction:
	// it is cooperative, the in-flight step settles its own spend, and a mistaken stop ends a run
	// early rather than committing anything.
	const loopStop = registerAliasTarget(
		server,
		"coding_loop_stop",
		"Ask an autonomous run on an instance to stop. Cooperative: the step in flight finishes and settles its spend. Omit run_id to stop the instance's most recent running run — call coding_loop_status first if you want to see which that is.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			run_id: z.string().optional().describe("The run to stop. Omit to stop the most recent running one."),
		},
		async ({ token, instance_id, run_id }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "write", "coding_loop_stop", { instance_id, run_id });
			if (denied) return denied;
			const id = await resolveId(sessionToken, instance_id);

			let target = run_id;
			if (!target) {
				const listed = (await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop`, sessionToken, {}, env)) as {
					runs?: Array<{ runId: string; status: string }>;
					error?: string;
				};
				if (listed.error) return jsonText(listed);
				// `listLoopRuns` orders by started_at DESC, so the first running row is the newest.
				target = listed.runs?.find((r) => r.status === "running")?.runId;
				if (!target) return text("No running loop on this instance.");
			}

			const data = await authedCall(
				`/v1/instances/${encodeURIComponent(id)}/loop/${encodeURIComponent(target)}/cancel`,
				sessionToken,
				{ method: "POST" },
				env,
			);
			if ((data as { error?: string }).error) return jsonText(data);
			await audit(safetyFor(token), { tool: "coding_loop_stop", action: "completed", input: { instance_id: id, run_id: target }, result: { ok: true } });
			return jsonText({ ...(data as object), runId: target });
		},
	);

	// The three names #1241 found calling these same routes (#1243): deprecated aliases with the
	// survivors' schema and handler, so an old caller keeps working and the ledger shows who still is.
	registerDeprecatedAlias(server, "start_instance_loop", loopStart);
	registerDeprecatedAlias(server, "check_instance_loop", loopStatus);
	registerDeprecatedAlias(server, "stop_instance_loop", loopStop);

	// ── The queue behind the lock (#788) ──
	//
	// `coding_loop_start`'s `queue_if_busy` can park an objective; these two are what make that
	// safe to use. The issue asks for a queue that is "visible via a list/check call so the caller
	// can see what's queued and cancel before it starts", and a queue you can add to and never
	// read is worse than the 409 it replaces: the 409 at least told you nothing had happened.
	//
	// Read, withdraw — and, since #1097, reorder. The #788 argument against a reorder verb was that
	// FIFO made the order something a caller could rely on rather than check. #1097 found the cost: an
	// urgent fix filed last ran last, and the only way ahead was stopping in-flight work. The order is
	// now the BOARD's (each entry is a Waiting card), still reliable — `coding_loop_queue` returns it
	// with `next` marked, and both drains start exactly that — and append stays the default.

	server.tool(
		"coding_loop_queue",
		"List the objectives queued behind an instance's current run — the ones added with coding_loop_start's `queue_if_busy`. In START order (#1097): each entry is a card in the board's Waiting column, ordered by where the owner placed it (`position`; null = never placed, after the placed ones, oldest first) — so append is the default and coding_loop_queue_reorder changes it. `next: true` marks the entry that starts, automatically, the moment its repo's active run reaches a terminal state (one per repo; a repo-agnostic entry goes to whichever repo frees first). Each entry carries its `id` (pass it to coding_loop_queue_cancel or coding_loop_queue_reorder), its card `jobKey`, the objective, `maxIterations`, `repoId` (null means whichever repo frees up first) and when it was queued. Pending entries ONLY — once an entry starts it becomes a run, and coding_loop_status by its `runId` is where its account continues. Beside `entries` (#935): `activeRun` — the run the queue is waiting behind (`runId`, `objective`, `startedAt`), null when none — and `inFlightStarts`, starts accepted in the last five minutes that are still provisioning and so have not reached the queue yet (`requestId`, `objective`, `ageMs`). A fan-out of queue_if_busy starts therefore never reads as an empty queue while they are still landing. `blockedOnAnswer` (#1228) lists runs parked on a question with their checkout released (`runId`, `objective`, `question`, `taskId`, `answered`, `parkedSince`): they hold no repo slot, so the queue runs past them, and each resumes on the next free cycle once `answered` is true. Empty `entries` + an `activeRun` means nothing is lined up behind it; all three empty means the queue has drained and nothing is on its way.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			repo_id: z.string().optional().describe("Narrow to the entries eligible for ONE repo — its own plus the repo-agnostic ones, which is exactly what that repo's next drain will take. Omit for everything pending on the instance."),
			status: z.enum(["pending", "all"]).optional().describe("`pending` (default): only what is still waiting. `all`: every entry ever queued, any status, newest first, paged with `cursor`/`nextCursor` — what became of each (started → `runId`, cancelled, failed admission)."),
			cursor: z.string().min(1).max(256).optional().describe("With status `all`: the previous page's `nextCursor`. Stable while entries are queued or removed between reads."),
			offset: z.coerce.number().int().min(0).optional().describe("With status `all`, LEGACY: by position — an entry queued between reads shifts it. Prefer `cursor`."),
		},
		async ({ token, instance_id, repo_id, status, offset, cursor }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "coding_loop_queue", { instance_id, repo_id });
			if (denied) return denied;
			const id = await resolveId(sessionToken, instance_id);
			const qs = status === "all" ? `?status=all${cursor ? `&cursor=${encodeURIComponent(cursor)}` : `&offset=${offset ?? 0}`}` : repo_id ? `?repo_id=${encodeURIComponent(repo_id)}` : "";
			return jsonText(await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop/queue${qs}`, sessionToken, {}, env));
		},
	);

	// NO `dry_run`, for the same reason `coding_loop_stop` has none: the answer is fully determined
	// by the entry id, the question worth asking first is answered by `coding_loop_queue` (a READ),
	// and withdrawing is the safe direction — it stops work starting rather than committing any.
	server.tool(
		"coding_loop_queue_cancel",
		"Withdraw a queued objective before it starts. Takes the `id` from coding_loop_queue. Only a PENDING entry can be withdrawn: an entry the platform has already begun starting answers 409 and names the state it reached, because at that point a run exists and coding_loop_stop is what ends it. Cancelling one entry does not touch the rest of the queue or the run currently in flight.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			entry_id: z.string().describe("The queue entry id from coding_loop_queue. Not a run id."),
		},
		async ({ token, instance_id, entry_id }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "write", "coding_loop_queue_cancel", { instance_id, entry_id });
			if (denied) return denied;
			const id = await resolveId(sessionToken, instance_id);
			const data = await authedCall(
				`/v1/instances/${encodeURIComponent(id)}/loop/queue/${encodeURIComponent(entry_id)}`,
				sessionToken,
				{ method: "DELETE" },
				env,
			);
			if ((data as { error?: string }).error) return jsonText(data);
			await audit(safetyFor(token), { tool: "coding_loop_queue_cancel", action: "completed", input: { instance_id: id, entry_id }, result: { ok: true } });
			return jsonText({ ...(data as object), entryId: entry_id });
		},
	);

	// #1097: what starts next. A thin alias over reorder_board_item — each pending entry IS a Waiting card
	// (`objective:<id>`) — for a caller that holds an entry id from coding_loop_queue. `write`, not
	// `runtime`: it spends nothing and starts nothing; it changes which queued entry the drain takes first.
	server.tool(
		"coding_loop_queue_reorder",
		"Change which queued objective starts next, without stopping the run in flight. Takes the `id` from coding_loop_queue and where to put it — `to: next` (ahead of every queued entry), `to: last` (behind every queued entry), or `before` / `after` another entry's id; exactly one. The queue is the board's Waiting column, so this is the same order instance_board shows and reorder_board_item sets; both drains start exactly that order. Answers with the queue in its new order, `next` marked. Only a PENDING entry can be moved: one that already started is a run.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			entry_id: z.string().describe("The queue entry id (objq-…) from coding_loop_queue. Not a run id."),
			to: z.enum(["next", "last"]).optional().describe("`next`: start it before every other queued entry. `last`: after every other queued entry."),
			before: z.string().optional().describe("Place it immediately before this other entry id."),
			after: z.string().optional().describe("Place it immediately after this other entry id."),
			dry_run: z.boolean().optional().describe("Describe the move without making it."),
		},
		async ({ token, instance_id, entry_id, to, before, after, dry_run }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const input = { instance_id, entry_id, to, before, after };
			const denied = await requirePermission(safetyFor(token), "write", "coding_loop_queue_reorder", input);
			if (denied) return denied;
			if (dry_run) {
				return dryRun(safetyFor(token), "coding_loop_queue_reorder", "reorder the objective queue", input, {
					endpoint: `/v1/instances/${instance_id}/board/order`,
					method: "POST",
					effect: `Queue entry ${entry_id} would be moved ${to === "next" ? "to the front of the queue" : to === "last" ? "to the back of the queue" : before ? `before ${before}` : `after ${after}`}. The run in flight is not touched.`,
				});
			}
			if ([to, before, after].filter((v) => v !== undefined && v !== "").length !== 1) return jsonText({ error: "give exactly one of to, before or after" });
			const id = await resolveId(sessionToken, instance_id);
			const card = (entry: string) => `objective:${entry}`;
			let place: Record<string, string>;
			if (to === "next") place = { to: "top" };
			else if (before) place = { before: card(before) };
			else if (after) place = { after: card(after) };
			else {
				// "last" means behind every queued entry NOW — after the last one, which gives the
				// entries ahead of it their places. `bottom` would only mean "never placed", which an
				// entry queued later would still follow.
				const queue = (await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop/queue`, sessionToken, {}, env)) as { error?: string; entries?: Array<{ id: string }> };
				if (queue.error) return jsonText(queue);
				const others = (queue.entries ?? []).filter((e) => e.id !== entry_id);
				place = others.length ? { after: card(others[others.length - 1].id) } : { to: "bottom" };
			}
			const moved = (await authedCall(`/v1/instances/${encodeURIComponent(id)}/board/order`, sessionToken, { method: "POST", body: JSON.stringify({ jobKey: card(entry_id), ...place }) }, env)) as { error?: string };
			if (moved.error) return jsonText(moved);
			await audit(safetyFor(token), { tool: "coding_loop_queue_reorder", action: "completed", input: { ...input, instance_id: id }, result: { ok: true } });
			return jsonText(await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop/queue`, sessionToken, {}, env));
		},
	);

	// #1017: the history the pending-only queue and a receipt's settled state cannot give. Read-only:
	// it replays, requeues or repairs nothing — an audit determines what happened without acting on it.
	server.tool(
		"coding_loop_lifecycle",
		"Read the lifecycle of queued and started objectives on an instance: requested → queued / deduplicated / not started → admitted, deferred, cancelled or admission failed → run → run finished. Oldest first, with a stable `seq` cursor: pass `nextCursor` as `cursor` to continue; `complete` says whether more events remain — it is PAGING, not a claim the history is whole: `coverage` (`complete` / `incomplete` / `unknown`) compares the objective's receipt, queue entry and run with its recorded events, and `coverage_gaps` names each transition that happened but was not recorded. Give ONE of request_id (a coding_loop_start request key), queue_entry_id or run_id and you get that objective's whole history through the stored links — nothing else. Each event names its actor: `owner` (the verified account; `clientClaimed` is the client it SAID it was, a claim, not proof) or `platform` (a queue drain, a run ending). History starts at the release that added it — an older objective has no events here, but coding_loop_status's receipt `current` and coding_loop_queue status `all` still say what became of it. Read-only: it never replays or requeues work.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().describe("Instance ID or slug"),
			request_id: z.string().optional().describe("A start request key — reconstructs that objective's history"),
			queue_entry_id: z.string().optional().describe("A queue entry id (objq-…) — reconstructs that objective's history"),
			run_id: z.string().optional().describe("A run id — reconstructs the history of the objective it came from"),
			cursor: z.coerce.number().int().min(0).optional().describe("The previous page's `nextCursor`"),
			limit: z.coerce.number().int().min(1).max(100).optional().describe("Events per page (default 50, max 100)"),
		},
		async ({ token, instance_id, request_id, queue_entry_id, run_id, cursor, limit }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "coding_loop_lifecycle", { instance_id, request_id, queue_entry_id, run_id });
			if (denied) return denied;
			const id = await resolveId(sessionToken, instance_id);
			const qs = new URLSearchParams();
			if (request_id) qs.set("request_id", request_id);
			if (queue_entry_id) qs.set("queue_entry_id", queue_entry_id);
			if (run_id) qs.set("run_id", run_id);
			if (cursor !== undefined) qs.set("cursor", String(cursor));
			if (limit !== undefined) qs.set("limit", String(limit));
			const q = qs.toString();
			return jsonText(await authedCall(`/v1/instances/${encodeURIComponent(id)}/loop/lifecycle${q ? `?${q}` : ""}`, sessionToken, {}, env));
		},
	);

	// #1335: the same question across EVERY instance — what the picker chose and passed over, what was queued, admitted, refused or
	// deferred, and which of that became a real run. Read-only, like the lifecycle it extends.
	server.tool(
		"coding_fleet_history",
		"Read the owner's coding history across EVERY instance (or one): what the auto-pickup picker chose and the issues it passed over with their reasons, what was queued, admitted, refused, deferred or cancelled, and which of that became a real run. Newest first, filterable by instance_id, repo, issue, outcome, kind and a since/until window; pass `nextCursor` as `cursor` to continue (stable: rows added while you page never shift or repeat a page). `kind` is `attempt` (a queue entry — a try, which may never become a run; an admission failure with no run is an attempt, not a run), `run` (started with no queue entry), `picker` (a picker decision with no entry: passed over, nothing eligible, capped, gated, busy) or `request` (a duplicate or refused start request). Each item carries its correlation handles (request, queue entry, run, session), machine, who acted (`owner` verified, `platform`, or `unknown` legacy), the queue and run facts, and the picker decision behind it. `summary` counts the WHOLE requested range, not the page: attempts, real runs, admission failures with no run, and totals by outcome and instance. `coverage` says what is NOT recorded — work older than an instance's lifecycle ledger, rows with no recorded issue that an issue filter cannot match, when per-candidate skip reasons began, retention, and that deployment is not recorded per run (`deployment` is always null = unobserved); `complete` is only PAGING. Use coding_loop_lifecycle with an item's request_id, queue_entry_id or run_id for that objective's transition history. Read-only: it never replays, requeues or repairs work.",
		{
			token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
			instance_id: z.string().optional().describe("Instance ID or slug — narrows to one instance. Omit for every instance you own."),
			repo: z.string().optional().describe("GitHub repository, written as the owner, a slash, then the repo name (for example acme/app)"),
			issue: z.coerce.number().int().min(1).optional().describe("GitHub issue number. Rows with no recorded issue cannot match; coverage counts them."),
			since: z.string().optional().describe("Start of the window (inclusive): an ISO date or a millisecond epoch"),
			until: z.string().optional().describe("End of the window (inclusive): an ISO date or a millisecond epoch"),
			outcome: z.string().optional().describe("One of: running, completed, failed, needs_human, cancelled (a run); queued, deferred, claimed, queue_cancelled, admission_failed (an attempt with no run); started, none_eligible, skipped_failed, capped, skipped_gate, skipped_busy, error, passed_over (the picker); duplicate, not_started, outcome_unknown (a request)"),
			kind: z.enum(["attempt", "run", "picker", "request"]).optional().describe("Only this kind of item"),
			cursor: z.string().optional().describe("The previous page's `nextCursor`, exactly as returned"),
			limit: z.coerce.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)"),
			summary: z.boolean().optional().describe("false skips the summary and coverage on follow-up pages (default true)"),
		},
		async ({ token, instance_id, repo, issue, since, until, outcome, kind, cursor, limit, summary }) => {
			const sessionToken = tokenFor(token);
			if (!sessionToken) return authRequired();
			const denied = await requirePermission(safetyFor(token), "read", "coding_fleet_history", { instance_id, repo, issue, outcome, kind });
			if (denied) return denied;
			const qs = new URLSearchParams();
			if (instance_id) qs.set("instance_id", await resolveId(sessionToken, instance_id));
			for (const [k, v] of Object.entries({ repo, issue, since, until, outcome, kind, cursor, limit, summary })) if (v !== undefined) qs.set(k, String(v));
			const q = qs.toString();
			return jsonText(await authedCall(`/v1/instances/my/coding-history${q ? `?${q}` : ""}`, sessionToken, {}, env));
		},
	);

	/** Slug or id → the instance id the API routes expect. */
	async function resolveId(sessionToken: string, instanceId: string): Promise<string> {
		const inst = await findInstanceForAgent(env, sessionToken, instanceId);
		return inst?.id || instanceId;
	}
}
