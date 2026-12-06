import { withProviderEnv } from "./oauth-retention.js";
import { MCP_TOKEN_OPTIONS } from "./oauth-token-exchange.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import type { Connection, ConnectionContext } from "agents";
import { refuseReusedRequestIds } from "./request-isolation.js";
import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import { buildAgentListing } from "./agent-listing.js";
import { apiCall, authedCall, authRequired, chatReplyText, INVALID_JSON, type McpEnv, jsonResult, jsonText, parseJsonArg, text } from "./http.js";
import { registerCodingSessionTools } from "./coding-tools.js";
import { registerInstanceTools } from "./instance-tools/index.js";
import { AUDIT_WINDOW_ARGS, auditWindow } from "./instance-tools/shared.js";
import { registerStorageTools } from "./storage-tools.js";
import { withOauthDiscovery } from "./oauth-discovery.js";
import { loginHandler } from "./oauth-provider.js";
import { APP_GRANT_SCOPE, splitByGrantKind, withFasClient } from "./oauth-app-grant.js";
import { isUnknownOutcome } from "./async-outcome.js";
import { currentCallCorrelation } from "./call-context.js";
import { keepSseAlive } from "./sse-keepalive.js";
import { currentCallAudit } from "./call-audit.js";
import { installRegistrationPipeline, type RegistrationTarget } from "./registration.js";
import { PLATFORM_GUIDE } from "./platform-guide.js";
import { timed, withRequestTiming } from "./latency.js";
import { MCP_SERVER_VERSION } from "./server-version.js";
import { registerServerInfoTool } from "./tools/server-info.js";
import { newTokenSubjectCache, tokenSubjectResolver } from "./audit-subject.js";
import { annotationsFor, annotationsForRisk, outputSchemaFor, SERVER_INSTRUCTIONS, TOOL_RISK } from "./tool-metadata.js";
import { newTouchThrottle, recordInstanceTouch, touchedInstance } from "./recent-instances.js";
import { loadPinnedSurface, pinnedRiskFor, registerPinnedTools, withPinnedInstance } from "./pinned.js";
import { loadTypeSurface, registerTypeTools, typeRiskFor, withPinnedType } from "./type-pinned.js";
import {
	AGENT_ID,
	agentTemplateFiles,
	createRepo,
	deployStatus,
	getRepoFile,
	listRepoFiles,
	agentOwnershipError,
	putRepoFile,
	putRepoFileConfirmed,
	putRepoFilesConfirmed,
	repoNameFor,
	triggerDeploy,
	type AgentSummary,
} from "./repo-tools.js";
import {
	audit,
	dryRun,
	listAuditEvents,
	MCP_SCOPES,
	type SafetyContext,
	requireConfirmation,
	requirePermission,
	type McpScope,
} from "./safety.js";
import { suspensionBlock } from "./suspension.js";
import { fitFetchedPage } from "./wire-budget.js";

type Props = {
	authToken?: string;
	mcpScopes?: string[] | null;
	mcpSubject?: string;
	/** Set by `withPinnedInstance` for a `/mcp/i/<id>` session (#783) — never by the OAuth grant. */
	pinnedInstance?: string;
	/** Set by `withPinnedType` for a `/mcp/t/<agentSlug>` session (#771) — never by the OAuth grant. */
	pinnedType?: string;
};
type Env = McpEnv;

/** Per-tool metadata for a pinned surface (#783, #771): annotations from each name's risk class — the names are data, outside `TOOL_RISK`. */
const riskMetadata = (risk: (name: string) => McpScope | undefined) => (name: string): Record<string, unknown> => {
	const annotations = name === "mcp_server_info" ? annotationsFor(name) : annotationsForRisk(risk(name));
	return annotations ? { annotations } : {};
};

/** Per-tool metadata for the platform-wide surface: annotations + output schema, keyed by name. */
function platformMetadata(name: string): Record<string, unknown> {
	const annotations = annotationsFor(name);
	const outputSchema = outputSchemaFor(name);
	return { ...(annotations ? { annotations } : {}), ...(outputSchema ? { outputSchema } : {}) };
}

/**
 * How long to wait before the one retry {@link PagsMcp.userGroups} gets (#759).
 *
 * One retry, not a loop. The failure being covered is a transient blip on a single lookup at DO
 * start; anything that survives a second attempt 200ms later is not transient, and a longer
 * backoff would hold every new connection's `tools/list` behind it. 200ms is short enough that a
 * client waiting on `initialize` does not notice and long enough to miss a same-instant blip.
 */
const USER_GROUPS_RETRY_MS = 200;

export class PagsMcp extends McpAgent<Env, unknown, Props> {
	server = new McpServer({ name: "ProAgentStore", version: MCP_SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
	/**
	 * The session this connection authenticates to the API with, read from the CURRENT props every time (#1749). The library hands the agent fresh props on
	 * every request (`updateProps`), and each OAuth access token now carries its own short-lived session; a copy taken once at start would keep sending the
	 * first one after the client has renewed, and fail about an hour in.
	 */
	private get userToken(): string | null {
		return this.props?.authToken || null;
	}
	private scopes: string[] | null = null;
	private subject: string | undefined;
	private toolsRegistered = false;
	private token(provided?: string): string | null {
		return provided || this.userToken;
	}

	/** Survives across `safety()` calls, which is where the memo has to live: one tool call
	 *  builds a context more than once, and each one audits (#702). */
	private tokenSubjectCache = newTokenSubjectCache();
	/** When this session last recorded each instance it touched (#787) — see `recent-instances.ts`. */
	private touchThrottle = newTouchThrottle();

	/**
	 * A POST whose JSON-RPC id is still in flight on another connection of this session is refused
	 * before it is dispatched (#1111): the transport routes a reply by that id to the first connection
	 * holding it, so two in-flight requests sharing an id receive each other's results. See
	 * `request-isolation.ts`. Synchronous up to `super.onConnect`, which records this connection's ids
	 * before yielding — so two POSTs arriving together cannot both pass the check.
	 */
	override onConnect(conn: Connection, ctx: ConnectionContext): Promise<void> {
		if (refuseReusedRequestIds(ctx.request, this.getConnections(), conn).length) return Promise.resolve();
		return super.onConnect(conn, ctx);
	}

	private safety(provided?: string): SafetyContext {
		return {
			env: this.env,
			correlation: currentCallCorrelation, callAudit: currentCallAudit, // the open call's record absorbs handler audits (#1089)
			subject: provided ? undefined : this.subject,
			scopes: provided ? null : this.scopes,
			// A per-call `token` is an IDENTITY, not an anonymiser: it resolves to an audit
			// subject so a scripted mutation stops being invisible (#702). `scopes` stays null
			// (→ DEFAULT_SCOPES) — this is a coverage fix, not an authorization change.
			...(provided
				? { resolveSubject: tokenSubjectResolver(this.env.SESSION_SIGNING_KEY, provided, this.tokenSubjectCache) }
				: {}),
		};
	}
	/**
	 * Route EVERY registration through the shared pipeline (`registration.ts`), once,
	 * before any registration happens: it carries the operator-suspension gate (#273) and
	 * the tool metadata this server publishes (#561).
	 */
	private installRegistrationPipeline(metadata: (name: string) => Record<string, unknown> = platformMetadata, pinned?: string, risk: (name: string) => McpScope | undefined = (n) => TOOL_RISK[n]): void {
		installRegistrationPipeline(this.server as unknown as RegistrationTarget, {
			gate: (name, provided) => suspensionBlock(this.env, this.token(provided), name),
			metadata,
			// Which instance the call was about, for `recent_instances` (#787): the `instance_id`
			// argument on the platform-wide surface, the pinned instance on a `/mcp/i/<id>` session.
			touch: (name, input, provided) => recordInstanceTouch(this.safety(provided), name, touchedInstance(input, pinned), this.touchThrottle),
			safety: (provided) => this.safety(provided), readOnly: (name) => risk(name) === "read", // one outcome event per call (#1089)
		});
	}

	/**
	 * A session pinned to ONE instance (#783): its own tools plus chat/guide/messages and the
	 * server diagnostic. Instance-tool annotations come from each policy row's
	 * `mutates` rather than `TOOL_RISK`, because the names are data. Everything else — the
	 * suspension gate, the safety layer, the audit — is the same pipeline. See `pinned.ts`.
	 */
	private async initPinned(instanceId: string): Promise<void> {
		const surface = await loadPinnedSurface(this.env, this.userToken, instanceId);
		this.installRegistrationPipeline(riskMetadata(pinnedRiskFor(surface)), instanceId, pinnedRiskFor(surface));
		registerServerInfoTool(this.server, this.env);
		registerPinnedTools(this.server, { env: this.env, tokenFor: (p) => this.token(p), safetyFor: (p) => this.safety(p) }, surface);
	}
	/** A session pinned to one AGENT TYPE (#771): its declared tools, each with `instance_id`. See `type-pinned.ts`. */
	private async initTypePinned(agentType: string): Promise<void> {
		const surface = await loadTypeSurface(this.env, this.userToken, agentType);
		this.installRegistrationPipeline(riskMetadata(typeRiskFor(surface)), undefined, typeRiskFor(surface));
		registerServerInfoTool(this.server, this.env);
		registerTypeTools(this.server, { env: this.env, tokenFor: (p) => this.token(p), safetyFor: (p) => this.safety(p) }, surface);
	}

	/**
	 * The console-surface groups (apply / coding / repo …) across the connected
	 * user's subscribed agents. Agent-specific tools are gated to these, so a user
	 * only sees tools for the agents they actually have (a Repo Chat user never
	 * sees apply_to_job). Empty when unauthenticated → only core tools show.
	 *
	 * ── Why this retries (#759)
	 *
	 * An empty set here is not a small failure. Tools are registered ONCE per Durable Object (and at
	 * the time of #759, `init()` latched `toolsRegistered = true` before this even ran), so a lookup
	 * that comes back empty removes every surface-gated tool — the entire `coding`, `apply` and `repo`
	 * groups — from `tools/list` for the whole life of that DO. The user sees the always-on tools
	 * working normally while their coding tools have simply vanished, with nothing anywhere saying why.
	 *
	 * ── The failure the old shape could not see
	 *
	 * `apiCall` RETURNS a non-2xx as `{error: "API 500", …}` rather than throwing (http.ts) — the same
	 * trap `coding_repos_list` and `coding_loop_start` both name at their own call sites. So the
	 * `catch` below was only ever reachable for a NETWORK-level throw: a 500 from the API fell straight
	 * through to `data.instances === undefined`, an empty list, and a silently latched empty set. That
	 * is the likeliest shape of the transient failure this retry is for, and a retry placed inside the
	 * try/catch alone would not have fired for it. Both paths retry.
	 *
	 * ── What is NOT retried
	 *
	 * No token: an unauthenticated connection legitimately has no groups, and retrying would add
	 * 200ms to every anonymous `initialize` to re-derive a certainty.
	 *
	 * ── Why a second failure THROWS rather than returning empty (#803)
	 *
	 * "Resolved to no groups" and "could not resolve" are different answers, and only the first is
	 * an empty set. Returning empty for both is what latched a truncated surface: `init()` could not
	 * tell a blip from a user with no surfaced agents, registered without the gated groups, and the
	 * latch kept it that way until the DO was evicted — silently, since nothing was thrown, logged or
	 * recorded, and an identical retry does not recover it. So after the bounded retry this throws.
	 * `init()` calls it BEFORE the latch and before anything is registered, so the throw fails that
	 * one `initialize` honestly and leaves the DO able to try again on the next request: partyserver
	 * resets its status when `onStart` throws and re-runs it on the next fetch. The no-token path is
	 * untouched — an anonymous connection resolving to no groups is a certainty, not a failure.
	 */
	private async userGroups(): Promise<Set<string>> {
		const groups = new Set<string>();
		if (!this.userToken) return groups;
		let lastError = "no response";
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				// A paused instance still determines its available MCP surfaces; otherwise pausing the
				// only coding instance would remove the tools needed to inspect or resume it (#826).
				const data = (await authedCall("/v1/instances/my/instances?includePaused=1", this.userToken, {}, this.env)) as
					| Array<{ capabilities?: { surfaces?: string[] } }>
					| { instances?: Array<{ capabilities?: { surfaces?: string[] } }>; error?: string };
				// The error object `apiCall` returns instead of throwing. Checked BEFORE the list is
				// read, because `{error}` has no `instances` and would otherwise read as "no agents".
				if (!Array.isArray(data) && data?.error) {
					lastError = data.error;
					if (attempt === 0) await new Promise((r) => setTimeout(r, USER_GROUPS_RETRY_MS));
					continue;
				}
				const list = Array.isArray(data) ? data : (data?.instances ?? []);
				for (const inst of list) for (const s of inst.capabilities?.surfaces ?? []) groups.add(s);
				return groups;
			} catch (e) {
				// A network-level throw. Same treatment as the error object above: one more try.
				lastError = e instanceof Error ? e.message : String(e);
				if (attempt === 0) await new Promise((r) => setTimeout(r, USER_GROUPS_RETRY_MS));
			}
		}
		throw new Error(
			`mcp: the account's agent roster could not be read after 2 attempts (${lastError}); ` +
				"refusing to publish a tool surface missing every gated group — retry initialize (#803)",
		);
	}

	async init() {
		// Refresh per-request auth from props on every start.
		this.scopes = this.props?.mcpScopes || null;
		this.subject = this.props?.mcpSubject;

		// McpAgent.onStart() calls init() on every DO start, but `this.server`
		// persists for the life of the instance. Registering tools twice on the
		// same server throws "Tool ... is already registered", which cancels the
		// MCP stream and makes clients hang until they time out. Register once.
		if (this.toolsRegistered) return;

		// A `/mcp/i/<id>` session registers ONLY that instance's surface (#783) — nothing below.
		// Latched BEFORE its lookup, unlike the platform-wide path: a pinned surface that cannot be
		// read registers one tool that says so (`pinned.ts`), and "not your instance" is a permanent
		// answer that must not refuse `initialize` forever.
		if (this.props?.pinnedInstance) {
			this.toolsRegistered = true;
			return this.initPinned(this.props.pinnedInstance);
		}
		// Same for a `/mcp/t/<agentSlug>` session (#771): that type's surface and the server diagnostic.
		if (this.props?.pinnedType) {
			this.toolsRegistered = true;
			return this.initTypePinned(this.props.pinnedType);
		}

		// Which agent-specific tool groups this user gets — scoped to their agents. Resolved BEFORE
		// the latch and before the pipeline is installed (#803): this is the only network call
		// registration depends on, and it throws when the roster cannot be read. Nothing is latched or
		// registered at that point, so the failed `initialize` is retried from scratch on the next
		// request instead of a surface missing every gated group being served for the DO's lifetime.
		const groups = await timed("state", "user-groups", () => this.userGroups());

		// Latched HERE, not after the registrations: everything below is synchronous and
		// deterministic, and the one thing a re-run could do is register a tool twice — the hang the
		// latch exists to prevent. The pipeline install is also not re-runnable (it wraps `tool`).
		this.toolsRegistered = true;

		// Must precede every registration below — it wraps the registrar itself.
		this.installRegistrationPipeline();
		registerServerInfoTool(this.server, this.env);

		this.server.tool(
			"list_agents",
			"Browse the public ProAgentStore catalogue: list all published agents anyone can subscribe to — to find or discover an agent. Not yours: the instances you subscribe to are my_instances, the agents you created are my_agents.",
			{},
			async () => {
				const data = (await apiCall("/v1/agents", {}, this.env)) as { agents?: unknown[]; error?: string };
				// apiCall represents a non-2xx response as `{error: ...}`. Do not turn that
				// into a valid-looking empty catalogue: callers would conclude there are no
				// subscribable agents when the catalogue is unavailable (#830).
				if (data.error) return jsonResult({ error: data.error });
				// `{agents: […]}` rather than the bare array it used to answer with: this tool
				// declares an outputSchema, and `structuredContent` must be an object (#561).
				// The text block carries the same JSON, as the spec asks.
				return jsonResult({ agents: data.agents ?? [] });
			},
		);

		this.server.tool(
			"agent_info",
			"Get an agent's PUBLIC catalogue entry — the same projection a visitor to the store sees. It therefore 404s an unpublished agent and omits `visibility`, `status`, `cron_schedule` and `owner_id`. To read an agent YOU own, including a draft and everything update_agent stored, use my_agent instead.",
			{ agent_id: z.string().describe("Agent ID or slug") },
			async ({ agent_id }) => {
				const data = await apiCall(`/v1/public/agents/${agent_id}`, {}, this.env);
				// Hand-rolled `JSON.stringify(data, null, 2)` until #586 — a copy of the old
				// `jsonText` default that would have survived changing that default. `jsonText`
				// is the one serialiser, and it is compact.
				return jsonText(data);
			},
		);

		this.server.tool(
			"chat_with_agent",
			"Send a message to a PUBLISHED agent in public trial mode: a capped preview with no private state and none of your credentials. Required: agent_id (id or slug from list_agents) and message; pass the returned session_id to continue the same trial. To talk to an agent you subscribe to use chat_with_instance; to test your own template as its creator, chat_with_my_agent. Example: {\"agent_id\":\"repo-chat\",\"message\":\"What can you do?\"}",
			{
				agent_id: z.string().describe("Published agent ID or slug from list_agents/agent_info. This is not a private instance_id."),
				message: z.string().describe("User message for the public trial chat. For durable private work, use chat_with_instance instead."),
				session_id: z.string().optional().describe("Trial chat session_id returned by a previous chat_with_agent call. Omit to start a new trial session."),
			},
			async ({ agent_id, message, session_id }) => {
				const data = (await apiCall(`/v1/public/agents/${agent_id}/try`, {
					method: "POST",
					body: JSON.stringify({ message, sessionId: session_id }),
				}, this.env)) as {
					message?: { content: string };
					sessionId?: string;
					error?: string;
					truncated?: boolean;
					notice?: string;
				};
				return {
					content: [
						{
							type: "text" as const,
							text: `${chatReplyText(data)}\n\nSession: ${data.sessionId || "none"}`,
						},
					],
				};
			},
		);

		this.server.tool(
			"my_agents",
			"List my agents as their CREATOR — the agent templates you authored and own, not the instances you subscribe to (those are my_instances). `total` and `roster` name EVERY owned agent and are never shortened, so answer \"how many agents do I have\" and \"which ones\" from those. `agents` is a PAGE carrying each agent's full record — including `config`, which is 61% of this response's bytes and is not readable through any other tool (agent_info reads the PUBLIC record, which omits config and does not exist for a draft). Read `page.hasMore` and call again with `offset: page.nextOffset` for the rest.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				offset: z.coerce.number().int().min(0).optional().describe("Skip this many agents' full records. Pass `page.nextOffset` from the previous reply; omit for the first page. The roster is complete on every page regardless."),
				limit: z.coerce.number().int().min(1).optional().describe("Cap the full records returned. The reply is budgeted to fit a host's wire limit regardless, so a large limit is silently reduced rather than refused — `page.count` says what you got."),
			},
			async ({ token, offset, limit }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return authRequired();
				const data = (await authedCall(
					"/v1/agents/my/agents",
					sessionToken,
					{},
					this.env,
				)) as { agents?: AgentSummary[]; error?: string };
				if (data.error) return text(`Error: ${data.error}`);
				const agents = data.agents || [];
				if (agents.length === 0) return text("No owned agents yet.");
				// 41 agents were 66,013 bytes over a 64 KiB host limit; `config` was 60.9% of it and
				// has no other reader, so the collection is paged rather than the field dropped.
				// See `agent-listing.ts` for the attribution and the capability check behind that.
				return text(buildAgentListing({ agents, offset, limit }).text);
			},
		);

		this.server.tool(
			"mcp_audit_log",
			"Read this account's MCP tool-call audit events, newest first: one event per call and how it ended (`action`: completed, dry_run, denied, failed, error, invalid_input, unknown — with failureClass, reason and explanation when it did not complete). Successful read-only calls are not recorded. Filter by tool, action, since/until, receipt, or request_id + session_id. Returns {events, nextCursor, coverage}: pass nextCursor back as cursor for the next-older page; receipt finds the events for one run/queue/session/event id; request_id + session_id find what ONE MCP request did (every event records the JSON-RPC id and mcp-session-id of the call that wrote it), which is how to settle a write whose reply was lost; nextCursor null is the end of the 90-day ledger. coverage.complete false means older legacy events are still being indexed (coverage.migrationComplete false) or recent events have not yet reached both indexes (coverage.delivery: pending, dead, lost). An event is a receipt for the TOOL CALL, not for the work it started.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				limit: z.coerce.number().int().min(1).max(200).optional(),
				cursor: z.string().min(1).max(2048).optional().describe("nextCursor from the previous page. Omit for the newest page."),
				tool: z.string().min(1).max(100).optional().describe("Only events for this exact tool name. A filtered page may hold fewer than limit events; keep following nextCursor."),
				receipt: z.string().min(1).max(200).optional().describe("Only events that ARE this event id or carry it as a whole value in input/result (a runId, queueEntryId, session_id, task id the call returned or acted on). Exact match; applied per page, so keep following nextCursor."),
				request_id: z.coerce.string().min(1).max(200).optional().describe("Only events written by the MCP request with this JSON-RPC id (7 and \"7\" are the same). Ids restart in every session, so pair it with session_id. Exact match; applied per page."),
				api_request_id: z.string().min(1).max(200).optional().describe("Only events whose platform API calls carried this correlation id — an event's `apiRequestId`, and the `requestId` a coordinator decision's linked call in coding_loop_trace names (#1743). Distinct from request_id, which is the JSON-RPC id. Exact match; applied per page, scoped to your own ledger."),
				session_id: z.string().min(1).max(200).optional().describe("Only events written in this MCP session (the mcp-session-id header of the connection). Exact match; applied per page."),
				...AUDIT_WINDOW_ARGS,
			},
			async ({ token, limit, cursor, tool, receipt, request_id, api_request_id, session_id, action, since, until }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return authRequired();
				const denied = await requirePermission(this.safety(token), "read", "mcp_audit_log", { limit, cursor, tool, receipt });
				if (denied) return denied;
				const window = auditWindow(since, until);
				if (!window) return text("Error: since/until must be ISO 8601 or epoch milliseconds.");
				try {
					// Fitted to the wire by asking the ledger for fewer events from the same cursor (#1090).
					const page = await fitFetchedPage({
						limit: limit || 50,
						key: "events",
						fetch: async (n) => (await listAuditEvents(this.safety(token), { limit: n, cursor, tool, receipt, requestId: request_id, apiRequestId: api_request_id, mcpSessionId: session_id, action, since: window.since, until: window.until })) ?? { unavailable: true },
					});
					return page.startsWith('{"unavailable"') ? text("Error: the MCP audit ledger is unavailable on this connection (no audit store or no authenticated subject).") : text(page);
				} catch (e) {
					// Never a short page passed off as the history: the read failed, and the caller is told so.
					return text(`Error: reading the MCP audit ledger failed — no events returned. ${e instanceof Error ? e.message : String(e)}`);
				}
			},
		);

		this.server.tool(
			"get_agent_board_config",
			"Read the column layout of the creator's own console kanban board, the board that sorts your agent templates by status and visibility. Use update_agent_board_config to change it; an instance's work board is get_instance_board_config. No required arguments. Example: {}. Returns the saved config `{summary, columns:[{id, title, color, empty, statuses, visibilities, excludeStatuses, excludeVisibilities, catchAll}]}`, or `null` when you have never saved one.",
			{ token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in.") },
			async ({ token }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return authRequired();
				const data = (await authedCall(
					"/v1/auth/me",
					sessionToken,
					{},
					this.env,
				)) as { boardConfig?: unknown; error?: string };
				if (data.error) return text(`Error: ${data.error}`);
				return jsonText(data.boardConfig || null);
			},
		);

		this.server.tool(
			"update_agent_board_config",
			"Replace the column layout of the creator's own console kanban board, which sorts your agent templates into columns by status and visibility, matched in column order. Read the current layout with get_agent_board_config first; an instance's work board is set_instance_board_config. Required: `config` with 1 to 8 `columns`, each needing `id` and `title`. The whole config is replaced. Takes `dry_run`. Example: {\"config\":{\"columns\":[{\"id\":\"live\",\"title\":\"Live\",\"visibilities\":[\"published\"]},{\"id\":\"rest\",\"title\":\"Other\",\"catchAll\":true}]}}. Returns `Updated agent board config.` or an error.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				config: z.object({
					summary: z.string().optional(),
					columns: z.array(z.object({
						id: z.string(),
						title: z.string(),
						color: z.string().optional(),
						empty: z.string().optional(),
						statuses: z.array(z.string()).optional(),
						visibilities: z.array(z.string()).optional(),
						excludeStatuses: z.array(z.string()).optional(),
						excludeVisibilities: z.array(z.string()).optional(),
						catchAll: z.boolean().optional(),
					})).min(1).max(8),
				}),
				dry_run: z.boolean().optional(),
			},
			async ({ token, config, dry_run }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return authRequired();
				const denied = await requirePermission(this.safety(token), "write", "update_agent_board_config", { config });
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "update_agent_board_config", "update board config", { config }, { board_config: config });
				}
				const data = (await authedCall(
					"/v1/auth/me",
					sessionToken,
					{ method: "PUT", body: JSON.stringify({ board_config: config }) },
					this.env,
				)) as { success?: boolean; error?: string };
				if (data.success) await audit(this.safety(token), { tool: "update_agent_board_config", action: "completed", input: { config } });
				return data.success
					? text("Updated agent board config.")
					: text(`Error: ${data.error || "update failed"}`);
			},
		);

		registerInstanceTools(
			this.server,
			this.env,
			(provided) => this.token(provided),
			(provided) => this.safety(provided),
			groups,
		);

		registerStorageTools(
			this.server,
			this.env,
			(provided) => this.token(provided),
			(provided) => this.safety(provided),
		);

		this.server.tool(
			"create_agent",
			"Create a new agent on ProAgentStore. `capabilities` and `settings_schema` declare what the agent IS — surfaces, runtime, workflow, its tools[] allowlist and its subscriber settings — so a fully-formed agent is one call. Without them you get a plain chat agent that then needs update_agent.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				slug: AGENT_ID,
				name: z.string(),
				description: z.string().optional(),
				category: z.string().optional(),
				model: z.string().optional(),
				personality: z.string().optional(),
				goal: z.string().optional(),
				capabilities: z
					.union([z.record(z.unknown()), z.string()])
					.optional()
					.describe(
						"Declarative capabilities, validated server-side: surfaces[], runtime (browser|coding|local_browser|null), workflow, browserMode (headed|headless|null), browserEngine (chrome|msedge|chromium|firefox|webkit|null), browserProfilePolicy (persistent|ephemeral|null), each inherited by instances unless overridden, localBrowser (the local CLI browser research block for runtime local_browser), tools[] allowlist (e.g. delegate_goal/list_subordinates for a supervisor, or the coding runtime for a repo agent). Object, or a JSON string of the same.",
					),
				settings_schema: z
					.union([z.array(z.unknown()), z.string()])
					.optional()
					.describe("Typed per-subscriber settings (select/text/number/toggle, max 12). Array, or a JSON string of the same."),
				dry_run: z.boolean().optional(),
			},
			async ({
				token,
				slug,
				name,
				description,
				category,
				model,
				personality,
				goal,
				capabilities,
				settings_schema,
				dry_run,
			}) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				// A JSON string is accepted (see parseJsonArg), a malformed one refused: undefined
				// capabilities is silently the plain chat agent this tool's description promises
				// you avoid, created and reported as `Created: <id>`.
				const caps = parseJsonArg(capabilities);
				if (caps === INVALID_JSON) return text("Error: capabilities must be a JSON object or valid JSON string.");
				const schema = parseJsonArg(settings_schema);
				if (schema === INVALID_JSON) return text("Error: settings_schema must be a JSON array or valid JSON string.");
				const input = { slug, name, description, category, model, personality, goal, capabilities: caps, settingsSchema: schema };
				const denied = await requirePermission(this.safety(token), "write", "create_agent", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "create_agent", "create agent", input, {
						endpoint: "/v1/agents",
						method: "POST",
						body: input,
					});
				}
				const data = (await authedCall("/v1/agents", sessionToken, {
					method: "POST",
					body: JSON.stringify({
						slug,
						name,
						description,
						category,
						model,
						personality,
						goal,
						// Undefined keys are dropped by JSON.stringify, so an omitted field stays
						// omitted rather than blanking a server-side default.
						capabilities: caps,
						settingsSchema: schema,
					}),
				}, this.env)) as { id?: string; error?: string };
				if (data.id) await audit(this.safety(token), { tool: "create_agent", action: "completed", input, result: { id: data.id } });
				return {
					content: [
						{
							type: "text" as const,
							text: data.id
								? `Created: ${data.id}\nhttps://proagentstore.online/agents/${slug}/`
								: `Error: ${data.error}`,
						},
					],
				};
			},
		);

		this.server.tool(
			"scaffold_agent",
			"Create a ProAgentStore agent and scaffold its GitHub repo from a starter template. Requires PAGS token plus GITHUB_TOKEN configured on the MCP worker.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				slug: AGENT_ID,
				name: z.string(),
				description: z.string(),
				category: z.string().optional(),
				model: z.string().optional(),
				template: z.enum(["worker", "cron", "api"]).optional(),
				personality: z.string().optional(),
				goal: z.string().optional(),
				auto_deploy: z.boolean().optional().describe("Trigger the deploy workflow after scaffolding. Defaults to true."),
				dry_run: z.boolean().optional(),
			},
			async ({
				token,
				slug,
				name,
				description,
				category,
				model,
				template,
				personality,
				goal,
				auto_deploy,
				dry_run,
			}) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const repo = repoNameFor(slug);
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				const selectedTemplate = template || "worker";
				// A brain model, like everything the API now stores for a template (#863).
				const selectedModel = model || "@cf/meta/llama-4-scout-17b-16e-instruct";
				const input = {
					slug,
					name,
					description,
					category,
					model: selectedModel,
					template: selectedTemplate,
					personality,
					goal,
					auto_deploy: auto_deploy !== false,
				};
				const denied = await requirePermission(this.safety(token), "write", "scaffold_agent", input);
				if (denied) return denied;
				if (dry_run) {
					const files = Array.from(agentTemplateFiles({
						slug,
						name,
						description,
						category: category || "general",
						model: selectedModel,
						template: selectedTemplate,
					}).keys());
					return dryRun(this.safety(token), "scaffold_agent", "create agent and scaffold repository", input, {
						agent: { slug, name, description, category, model: selectedModel },
						repo: `https://github.com/${org}/${repo}`,
						files,
						autoDeploy: auto_deploy !== false,
					});
				}
				const created = (await authedCall("/v1/agents", sessionToken, {
					method: "POST",
					body: JSON.stringify({
						slug,
						name,
						description,
						category,
						model: selectedModel,
						personality,
						goal,
					}),
				}, this.env)) as { id?: string; error?: string };
				if (!created.id) return text(`Agent create failed: ${created.error || "unknown error"}`);

				const steps: string[] = [`+ Agent registered: ${created.id}`];
				steps.push(await createRepo(this.env, org, repo, description));
				if (!this.env.GITHUB_TOKEN) {
					steps.push("! Repo scaffold skipped: GITHUB_TOKEN is not configured");
				} else {
					const files = agentTemplateFiles({
						slug,
						name,
						description,
						category: category || "general",
						model: selectedModel,
						template: selectedTemplate,
					});
					for (const [path, content] of files) {
						steps.push(
							await putRepoFile(
								this.env,
								org,
								repo,
								path,
								content,
								`scaffold ${slug} via MCP`,
							),
						);
					}
					if (auto_deploy !== false) {
						steps.push(await triggerDeploy(this.env, org, repo));
					} else {
						steps.push("~ Auto deploy skipped by request");
					}
				}

				await audit(this.safety(token), { tool: "scaffold_agent", action: "completed", input, result: { agentId: created.id, repo } });
				return text(
					[
						`Scaffolded **${name}** (${slug})`,
						`Store: https://proagentstore.online/agents/${slug}/`,
						`Repo: https://github.com/${org}/${repo}`,
						`Worker: https://${slug}.proagentstore.online`,
						"",
						...steps,
					].join("\n"),
				);
			},
		);

		this.server.tool(
			"update_agent",
			"Update an agent's settings. `capabilities` declares the agent's power fields as data (#141): surfaces, runtime (browser|coding|local_browser|null), workflow, localBrowser (the local CLI browser research block, for runtime local_browser), and the tools[] allowlist (e.g. browser_navigate/browser_snapshot/browser_act to make it a browser agent). Patch-merged + validated server-side.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string(),
				name: z.string().optional(),
				description: z.string().optional(),
				visibility: z.string().optional(),
				model: z.string().optional(),
				capabilities: z
					.union([
						z.object({
							surfaces: z.array(z.string()).optional(),
							// CANONICAL SOURCE: `KNOWN_RUNTIMES` in workers/api/src/lib/agent-capabilities.ts.
							// `local_browser` was missing here (#951) while set_agent_capabilities had it, so
							// update_agent refused it at the client before the API — which accepts it — ever saw it.
							runtime: z.enum(["browser", "coding", "local_browser", "local_artifact", "local_apply", "local_native"]).nullable().optional(),
							// Declared or zod strips it: an object schema drops unknown keys, so a localBrowser
							// block sent through update_agent never reached the API's validator (#951).
							localBrowser: z.record(z.unknown()).nullable().optional(),
							browserMode: z.enum(["headed", "headless"]).nullable().optional(),
							browserEngine: z.enum(["chrome", "msedge", "chromium", "firefox", "webkit"]).nullable().optional(),
							browserProfilePolicy: z.enum(["persistent", "ephemeral"]).nullable().optional(),
							// CANONICAL SOURCE: `workers/api/src/lib/agent-workflows.ts` `AGENT_WORKFLOWS`.
							// A transport-side mirror (the API re-validates), kept honest by the drift
							// test in `agent-workflows.test.ts` — this list carried INSURANCE_QUOTES,
							// which no `[[workflows]]` binding backs, for as long as three others did.
							workflow: z.enum(["JOB_APPLY", "CODING_SESSION", "BROWSER_TASK"]).nullable().optional(),
							tools: z.array(z.string()).optional(),
						}),
						// Some MCP clients stringify nested object args — accept a JSON string too
						// (parsed below). The API route re-validates it, so this is just transport.
						z.string(),
					])
					.optional()
					.describe("Declarative capabilities (surfaces/runtime/workflow/tools); only the keys you send change. Object, or a JSON string of the same."),
				dry_run: z.boolean().optional(),
			},
			async ({ token, agent_id, dry_run, ...updates }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const body: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(updates)) {
					if (v) body[k] = v;
				}
				// Coerce a stringified capabilities object (MCP-client quirk) back to an object;
				// the API's sanitizeDeclaredCapabilities validates it regardless.
				const caps = parseJsonArg(body.capabilities);
				if (caps === INVALID_JSON) return text("Error: capabilities must be a JSON object or valid JSON string.");
				if (caps !== undefined) body.capabilities = caps;
				const input = { agent_id, ...body };
				const denied = await requirePermission(this.safety(token), "write", "update_agent", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "update_agent", "update agent settings", input, {
						endpoint: `/v1/agents/${agent_id}`,
						method: "PUT",
						body,
					});
				}
				const data = (await authedCall(`/v1/agents/${agent_id}`, sessionToken, {
					method: "PUT",
					body: JSON.stringify(body),
				}, this.env)) as { success?: boolean; error?: string };
				if (data.success) await audit(this.safety(token), { tool: "update_agent", action: "completed", input });
				return {
					content: [
						{
							type: "text" as const,
							text: data.success ? "Updated" : `Error: ${data.error}`,
						},
					],
				};
			},
		);

		this.server.tool(
			"list_agent_repo_files",
			"List the files and folders at one path in the GitHub repo of an agent you own. Use it before read_agent_file or write_agent_file to find paths; for files uploaded into the agent's storage use list_agent_files instead. Required: `agent_id`; optional `path` (a folder, default the repo root). Example: {\"agent_id\":\"my-agent\",\"path\":\"src\"}. Returns one line per entry: `d <path>` for a folder, `f <path> (<size>B)` for a file. It lists one level, not recursively.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
				path: z.string().optional(),
			},
			async ({ token, agent_id, path }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				return text(await listRepoFiles(this.env, org, repoNameFor(agent_id), path));
			},
		);

		this.server.tool(
			"read_agent_file",
			"Read one file from the GitHub repo of an agent you own. Find paths with list_agent_repo_files; change the file with write_agent_file or batch_write_agent_files. For a file uploaded into the agent's storage, use list_agent_files. Required: `agent_id`, `path` (relative to the repo root). Example: {\"agent_id\":\"my-agent\",\"path\":\"src/index.ts\"}. Returns the file's text content. A folder or a file too large for GitHub's contents API returns an error instead of content.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
				path: z.string().describe("File path relative to repo root"),
			},
			async ({ token, agent_id, path }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				const file = await getRepoFile(this.env, org, repoNameFor(agent_id), path);
				if (file.error) return text(`Error reading ${path}: ${file.error}`);
				return text(file.content || "");
			},
		);

		this.server.tool(
			"write_agent_file",
			"Create or overwrite one file in the GitHub repo of an agent you own, as a commit to it. For several files use batch_write_agent_files; to check the current content first use read_agent_file. Required: `agent_id`, `path`, `content` (the full new file), and `confirm` equal to `write_agent_file`; optional `message` (commit message). Takes `dry_run`. Example: {\"agent_id\":\"my-agent\",\"path\":\"README.md\",\"content\":\"# My agent\\n\",\"confirm\":\"write_agent_file\"}. Returns `Created <path>` or `Updated <path>`, or `outcome: unknown` when GitHub did not answer in time: check with read_agent_file before retrying. A push to main may start the deploy; see agent_deploy_status.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
				path: z.string().describe("File path relative to repo root"),
				content: z.string().describe("Full file content"),
				message: z.string().optional().describe("Commit message"),
				confirm: z.string().optional().describe('Must be "write_agent_file" to create or overwrite repository content.'),
				dry_run: z.boolean().optional(),
			},
			async ({ token, agent_id, path, content, message, confirm, dry_run }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const input = { agent_id, path, content, message };
				const denied = await requirePermission(this.safety(token), "write", "write_agent_file", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "write_agent_file", "create or overwrite repository file", input, {
						repo: repoNameFor(agent_id),
						path,
						bytes: new TextEncoder().encode(content).length,
						message,
					});
				}
				const unconfirmed = await requireConfirmation(this.safety(token), "write_agent_file", confirm, "write_agent_file", input);
				if (unconfirmed) return unconfirmed;
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				const result = await putRepoFileConfirmed(this.env, org, agent_id, path, content, message);
				const unknown = isUnknownOutcome(result); // the commit may have landed (#1038)
				await audit(this.safety(token), { tool: "write_agent_file", action: unknown ? "unknown" : "completed", input: { agent_id, path, message }, result: unknown ? { outcome: "unknown" } : result });
				return unknown ? jsonText(result) : text(result);
			},
		);

		this.server.tool(
			"batch_write_agent_files",
			"Create or overwrite several files in the GitHub repo of an agent you own, one commit per file, in the order given. For a single file use write_agent_file. Required: `agent_id`, `files` (array of `{path, content}`), and `confirm` equal to `batch_write_agent_files`; optional `message` (commit message). Takes `dry_run`. Example: {\"agent_id\":\"my-agent\",\"files\":[{\"path\":\"src/index.ts\",\"content\":\"export default {};\\n\"}],\"confirm\":\"batch_write_agent_files\"}. Returns one line per file (`Created`, `Updated`, or `! <path>: <error>`), or `outcome: unknown` with the files already confirmed: check the rest with list_agent_repo_files before retrying.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
				files: z.array(
					z.object({
						path: z.string(),
						content: z.string(),
					}),
				),
				message: z.string().optional().describe("Commit message"),
				confirm: z.string().optional().describe('Must be "batch_write_agent_files" to create or overwrite repository content.'),
				dry_run: z.boolean().optional(),
			},
			async ({ token, agent_id, files, message, confirm, dry_run }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const input = {
					agent_id,
					files: files.map((file) => ({
						path: file.path,
						bytes: new TextEncoder().encode(file.content).length,
					})),
					message,
				};
				const denied = await requirePermission(this.safety(token), "write", "batch_write_agent_files", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "batch_write_agent_files", "create or overwrite repository files", input, {
						repo: repoNameFor(agent_id),
						files: input.files,
						message,
					});
				}
				const unconfirmed = await requireConfirmation(this.safety(token), "batch_write_agent_files", confirm, "batch_write_agent_files", input);
				if (unconfirmed) return unconfirmed;
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				const { lines, unknown } = await putRepoFilesConfirmed(this.env, org, agent_id, files, message);
				await audit(this.safety(token), { tool: "batch_write_agent_files", action: unknown ? "unknown" : "completed", input, result: unknown ? { outcome: "unknown", confirmed: lines } : lines });
				return unknown ? jsonText({ ...unknown, confirmed: lines }) : text(lines.join("\n"));
			},
		);

		this.server.tool(
			"agent_deploy_status",
			"Check the latest GitHub Actions workflow runs for the repo of an agent you own. Use it after write_agent_file, batch_write_agent_files or trigger_agent_deploy to see whether the deploy passed. Required: `agent_id`. Example: {\"agent_id\":\"my-agent\"}. Returns up to the 5 most recent runs, one per line: conclusion or status, workflow name, short commit SHA, last-updated time and the run URL; or `No workflow runs found` when the repo has none.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
			},
			async ({ token, agent_id }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const input = { agent_id };
				const denied = await requirePermission(this.safety(token), "read", "agent_deploy_status", input);
				if (denied) return denied;
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				return text(await deployStatus(this.env, org, repoNameFor(agent_id)));
			},
		);

		this.server.tool(
			"trigger_agent_deploy",
			"Start the `deploy.yml` GitHub Actions workflow on `main` for the repo of an agent you own, without a new commit. A push to main from write_agent_file usually deploys already; use this to redeploy. Required: `agent_id`. Takes `dry_run`. Example: {\"agent_id\":\"my-agent\"}. Returns `Deploy triggered` followed by the latest runs (the same list agent_deploy_status gives), a note that the workflow is still indexing or already queued, or the GitHub error. Poll agent_deploy_status for the result.",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string().describe("Agent ID or slug"),
				dry_run: z.boolean().optional(),
			},
			async ({ token, agent_id, dry_run }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const input = { agent_id };
				const denied = await requirePermission(this.safety(token), "runtime", "trigger_agent_deploy", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "trigger_agent_deploy", "trigger GitHub Actions deploy workflow", input, {
						repo: repoNameFor(agent_id),
						workflow: "deploy.yml",
						ref: "main",
					});
				}
				const ownershipError = await agentOwnershipError(this.env, sessionToken, agent_id); if (ownershipError) return ownershipError;
				const org = this.env.GITHUB_ORG || "ProAgentStore";
				const result = await triggerDeploy(this.env, org, repoNameFor(agent_id));
				await audit(this.safety(token), { tool: "trigger_agent_deploy", action: "completed", input, result });
				return text(result);
			},
		);

		this.server.tool(
			"add_knowledge",
			"Add a document to an agent TEMPLATE's knowledge base. New subscribers' instances are seeded from the template, so this is creator content — to add a document to just one of your subscribed instances use add_instance_knowledge. Required: agent_id, title, content; optional source. Takes dry_run. Returns the new document's id. Example: {\"agent_id\":\"my-agent\",\"title\":\"Refund policy\",\"content\":\"Refunds are accepted within 30 days.\"}",
			{
				token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."),
				agent_id: z.string(),
				title: z.string(),
				content: z.string(),
				source: z.string().optional(),
				dry_run: z.boolean().optional(),
			},
			async ({ token, agent_id, title, content, source, dry_run }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const input = { agent_id, title, content, source };
				const denied = await requirePermission(this.safety(token), "write", "add_knowledge", input);
				if (denied) return denied;
				if (dry_run) {
					return dryRun(this.safety(token), "add_knowledge", "add agent knowledge document", input, {
						endpoint: `/v1/agents/${agent_id}/knowledge`,
						title,
						source: source || "paste",
						bytes: new TextEncoder().encode(content).length,
					});
				}
				const data = (await authedCall(
					`/v1/agents/${agent_id}/knowledge`,
					sessionToken,
					{
						method: "POST",
						body: JSON.stringify({ title, content, source: source || "paste" }),
					},
					this.env,
				)) as { id?: string; error?: string };
				if (data.id) await audit(this.safety(token), { tool: "add_knowledge", action: "completed", input: { agent_id, title, source }, result: { id: data.id } });
				return {
					content: [
						{
							type: "text" as const,
							text: data.id ? `Added: ${title}` : `Error: ${data.error}`,
						},
					],
				};
			},
		);

		this.server.tool(
			"list_knowledge",
			"List the documents in an agent TEMPLATE's knowledge base — the creator's copy that new subscribers are seeded from. Required: agent_id. For one of your subscribed instances use list_instance_knowledge; to search by meaning, search_agent_knowledge.",
			{ token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."), agent_id: z.string() },
			async ({ token, agent_id }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const data = (await authedCall(
					`/v1/agents/${agent_id}/knowledge`,
					sessionToken,
					{},
					this.env,
				)) as { documents?: unknown[]; error?: string };
				if (data.error) return jsonText(data);
				return jsonText(data.documents || []);
			},
		);

		this.server.tool(
			"agent_analytics",
			"Get usage analytics for an agent template you own (admins may read any). For your token and cost spend use usage_summary; for the event log use agent_activity. Required: `agent_id` (ID or slug). Example: {\"agent_id\":\"my-agent\"}. Returns `{subscribers, totalExecutions, totalChats, dailyUsage:[{day, count}], recentExecutions:[{id, model, kind, created_at}], funnel:{views, trials, subscribes}}`: `subscribers` counts active instances, `totalExecutions` counts AI model calls, `dailyUsage` covers the last 30 days and `recentExecutions` the last 10 calls.",
			{ token: z.string().optional().describe("PAGS session token. Omit when connected with browser sign-in."), agent_id: z.string() },
			async ({ token, agent_id }) => {
				const sessionToken = this.token(token);
				if (!sessionToken) return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
				const data = await authedCall(
					`/v1/agents/${agent_id}/analytics`,
					sessionToken,
					{},
					this.env,
				);
				return jsonText(data);
			},
		);

		// ── Coding session tools: opening, watching and driving the CLI on the user's machine ──
		// Only for users who have a coding agent (e.g. Coder). Their registrations live in
		// coding-tools.ts — index.ts was one line under its size ratchet when #696 added the
		// eleventh, and the ratchet asks for a split rather than a raise.
		if (groups.has("coding")) {
			registerCodingSessionTools(this.server, this.env, (provided) => this.token(provided), (provided) => this.safety(provided));
		}

		this.server.tool(
			"platform_guide",
			"Read the ProAgentStore platform guide: what the platform is, the tool families and the tool to start each with (subscriber runtime, an instance's own tools, coding, observability), the live server version and tool counts, and the public URLs. Call it first in a new session when you do not yet know which tool to use. No arguments. To run an instance's own tools see list_instance_tools; for writing agent code, sdk_reference.",
			{},
			async () => {
				return { content: [{ type: "text" as const, text: PLATFORM_GUIDE }] };
			},
		);

		this.server.tool(
			"sdk_reference",
			"Read short code examples for BUILDING on ProAgentStore: the @proagentstore/sdk client (e.g. initPro({ agentId, token }) then agent.chat('Hello!'), agent.memory.set, agent.tasks.create), the embeddable chat widget's script tag and the webhook ingest endpoint. It is for code you write — to drive an instance from here use my_instances, chat_with_instance and the instance tools. No arguments.",
			{},
			async () => {
				return { content: [{ type: "text" as const, text: SDK_REFERENCE }] };
			},
		);
	}
}

const SDK_REFERENCE = `# SDK: import { initPro } from '@proagentstore/sdk'
const agent = initPro({ agentId: '...', token: '...' })
await agent.chat('Hello!')
await agent.memory.set('key', 'type', 'content')
await agent.tasks.create('title', 'description')
# Widget: <script src="https://proagentstore.online/widget.js" data-agent="slug"></script>
# Webhook: POST /v1/public/webhook/INSTANCE_ID/ingest with {title, content}`;

/**
 * Environment as seen by OAuth handlers — the library injects `OAUTH_PROVIDER`
 * (the helper API) into env before invoking the default handler.
 */
type ProviderEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

/**
 * The worker entry is the Cloudflare OAuth provider.
 *
 * - `apiRoute: "/mcp"` — requests under /mcp require a valid access token. The
 *   provider validates the token, decrypts the stored grant `props`, sets them on
 *   `ctx.props`, then forwards to the MCP transport (`PagsMcp.serve`). PagsMcp keeps
 *   reading `this.props.authToken` / `mcpScopes` / `mcpSubject` unchanged.
 * - `defaultHandler: loginHandler` — serves /authorize consent + login delegation,
 *   /oauth/callback, /health, and the human-readable root text.
 * - `/token` and `/register` (DCR) plus the `.well-known/*` metadata and the
 *   401 WWW-Authenticate challenge are implemented by the library.
 *   `withOauthDiscovery` then corrects the two documents a client compares
 *   with ProAppStore (#1732, #1733): the origin resource is `…/mcp`, and the
 *   authorization server advertises public clients and RFC 9207 `iss`.
 *
 * Token storage uses the `OAUTH_KV` binding (already configured).
 */
// Wrapped so every request is a `gateway` latency sample and carries `X-Trace-Id` (#198).
export default withRequestTiming(withOauthDiscovery(withFasClient(withProviderEnv(new OAuthProvider<ProviderEnv>({
	// `/v1/instances/` and `/v1/app-grants/` are the outside-app grant surface (#1752): tokens issued to the FreeAppStore backend reach only that, and never `/mcp`; MCP tokens never reach it.
	apiRoute: ["/mcp", "/v1/instances/", "/v1/app-grants/"],
	// `/mcp/i/<instanceId>` (#783) and `/mcp/t/<agentSlug>` (#771) reach the same transport, pinned via `ctx.props`.
	// Every SSE stream it answers is pinged while open, so a long tool call or an idle GET stream is
	// never a silent connection for something in between to cut (#1038, `sse-keepalive.ts`).
	apiHandler: splitByGrantKind(keepSseAlive(withPinnedType(withPinnedInstance(PagsMcp.serve("/mcp") as ExportedHandler<ProviderEnv> & {
		fetch: NonNullable<ExportedHandler<ProviderEnv>["fetch"]>;
	}))) as ExportedHandler<ProviderEnv> & {
		fetch: NonNullable<ExportedHandler<ProviderEnv>["fetch"]>;
	}) as ExportedHandler<ProviderEnv> & { fetch: NonNullable<ExportedHandler<ProviderEnv>["fetch"]> },
	defaultHandler: loginHandler as ExportedHandler<ProviderEnv>,
	authorizeEndpoint: "/authorize",
	tokenEndpoint: "/token",
	clientRegistrationEndpoint: "/register",
	scopesSupported: [...MCP_SCOPES, APP_GRANT_SCOPE],
	// OAuth 2.1: only S256 PKCE, matching the previous hand-rolled server.
	allowPlainPKCE: false,
	// Short access tokens (#1749): one hour. Staying connected is the grant's renewal window — the owner's 30/90/180 days, 90 by default — renewed with
	// rotating, client-bound refresh tokens, so no bearer token lives for days (supersedes #1353's 30-day access token). `mcpTokenExchange` sets each
	// grant's own refresh lifetime from the retention chosen at authorization and re-mints the session embedded in every token (`oauth-retention.ts`).
	...MCP_TOKEN_OPTIONS,
})))));
