import type { InstanceRetirement } from "./retirement";
import type { ScanSchedule, ScanTelemetry } from "./scanSchedule";
import type { AccountReleaseNotes, ApplicationExecutionProjection } from "../../../../workers/api/src/agent-types";
export type { ApplicationHandoffResponse, ApplicationReconciliationHandoffResponse, ApplicationReconciliationResponse, GithubInstallationCheckReason, GithubInstallationSyncResponse } from "../../../../workers/api/src/agent-types";
// Release notes + the Slack bot (#1217): the Worker's own types, imported rather than copied.
export type { AccountReleaseNotes, InstanceReleaseNotesResponse, ReleaseDeliveriesResponse, ReleaseDelivery, ReleaseDeliveryActionResponse, ReleaseDeliveryAttempt, ReleaseDeliveryState, ReleaseGateState, ReleaseNoteTestResponse, SlackBotConnectResponse, SlackBotStatusResponse, SlackChannelListResponse, SlackGrantResponse, SlackOauthStartResponse } from "../../../../workers/api/src/agent-types";

export interface Agent {
	id: string;
	slug: string;
	name: string;
	description: string;
	category: string;
	model: string;
	visibility: "draft" | "published" | "unlisted";
	status: "active" | "inactive" | "error";
	icon_bg?: string;
	created_at: string;
	updated_at: string;
	/**
	 * The agent's stored config, as it arrives: a JSON **string** (#617).
	 *
	 * This was declared as `{ capabilities?: {…} }`, an object it has never been on the wire.
	 * `GET /v1/agents/my/agents` is `SELECT * FROM agents` (`routes/agents.ts:137`) and the column
	 * is `config TEXT NOT NULL DEFAULT '{}'` (`migrations/0001_init.sql`), so D1 hands back the raw
	 * text; `GET /v1/agents/:id` does not select the column at all (`routes/agents.ts:267`). Nothing
	 * read it, which is the only reason `agent.config?.capabilities?.surfaces` never shipped as a
	 * silent `undefined` — the declaration was an invitation to write exactly that.
	 *
	 * Parse it before use. Capabilities for RENDERING come from `Instance.capabilities`, which the
	 * server resolves; do not re-derive them here.
	 */
	config?: string;
}

/**
 * What a trigger DOES — the console's single copy of `TRIGGER_ACTIONS`
 * (`workers/api/src/lib/trigger-types.ts:34`), served on every trigger by `routes/triggers.ts:63`.
 *
 * Declared here because the console had TWO copies and they disagreed (#617): `TriggersSection`
 * carried all seven, `IndexingTab` carried four. One home means the next action added to the
 * Worker is added once here, and `types.test.ts` fails to compile if this drifts from the
 * Worker's union in either direction.
 */
export type TriggerAction =
	| "create_task"
	| "add_knowledge"
	| "sync_connector"
	| "run_pipeline"
	| "insert_record"
	| "run_browse"
	| "run_local_browser"
	| "generate_application_materials"
	| "start_application_fill"
	| "find_original_posting"
	| "log_event" | "start_loop" | "run_po_triage";

export interface CustomSurface {
	id: string;
	label: string;
	icon?: string;
	/** ESM bundle exporting mount(ctx). Loaded by DynamicSurface. */
	bundleUrl: string;
	/**
	 * May this surface replace the page header while it is active? Same capability the built-in
	 * registry declares with `ownsHeader` — a published surface is not a second-class citizen.
	 */
	ownsHeader?: boolean;
}

export interface Instance {
	id: string;
	agent_id: string;
	slug: string;
	name: string;
	/**
	 * The agent's own name — sent ONLY when the instance has a display name, in which case `name`
	 * is that display name (`routes/instances.ts` `/my/instances`). Absent means `name` already IS
	 * the agent's name. Read both through `agentLabel` (lib/instanceList.ts), never this alone.
	 */
	agentName?: string;
	description?: string;
	icon?: string;
	icon_bg?: string;
	category?: string;
	status: string;
	created_at: string;
	/**
	 * When the OWNER last used this instance — chat, task create, apply start, session open. It is
	 * NOT when the instance was last doing something: a run working unattended never moves it
	 * (#815). `lib/instanceActivity.ts` combines it with the run's own heartbeat for that.
	 */
	lastActivityAt?: string | null;
	/** Present only when this agent's WORKFLOW is retired (#979) — see lib/retirement.ts. */
	retirement?: InstanceRetirement;
	/**
	 * `"gmail"` only for a Gmail Job Search Scout, decided by the server's own rule — the instance's or
	 * its agent's `source_mode`, the same check its mailbox routes gate on (#1115). Absent otherwise.
	 */
	sourceMode?: "gmail";
	/** `true` only for an Original Finder: the target of a `job.lead.original_missing` connection, by the server's rule (#1616). */
	originalFinder?: boolean;
	capabilities?: {
		surfaces: string[];
		runtime?: string;
		workflow?: string;
		/**
		 * The agent's DECLARED tool allowlist (absent when it declares none, meaning the server
		 * grants a per-surface default). Tabs that are only meaningful for certain tools gate on
		 * this — see SurfaceCaps in lib/surfaces.
		 */
		tools?: string[];
		/** Phase 3: agent-published UIs, loaded dynamically from a bundle URL. */
		customSurfaces?: CustomSurface[];
		/**
		 * `boardColumns` and `settingsSchema` are not here (#617, #623).
		 *
		 * `GET /v1/instances/my/instances` strips both before replying (they measured ~83 KB for 28
		 * instances), and it is the only endpoint any `Instance` consumer calls. Passing them through
		 * `SurfaceContext` created permanently-`undefined` props — the "fast path" that never fired.
		 * Both fields were removed from `SurfaceContext` in #623; `BoardTab` and `SettingsTab` each
		 * read the real values from their own fetch (`/board` and `/settings` respectively).
		 */
		/** Per-surface options; see workers/api/src/lib/surface-options.ts. */
		surfaceOptions?: Record<string, { repos?: string; drive?: boolean; copilot?: boolean }>;
	};
}

/**
 * What the shell knows about this agent's runner, so a surface can render an offline state
 * instead of discovering one by failing a relay round-trip (#378).
 *
 * Read from `GET /v1/instances/:id/runtime/status`, which the page already polls for the header
 * dot — so this is a fact being PASSED DOWN, not a second poll of the console's most expensive
 * endpoint, and the tab cannot end up contradicting the dot above it.
 */
export interface RunnerPresence {
	/** `relay.connected` — the live socket, pin-aware (#238). `null` until the first answer lands. */
	online: boolean | null;
	/** The machine that socket is (or would be) on. */
	node?: string;
	/**
	 * `diagnoseAttachment` (#237): why it isn't attached and the one command that fixes it. Absent
	 * when the status probe answered without one (a transient blip), which is why every consumer
	 * must carry its own fallback sentence rather than rendering an empty line.
	 */
	attachment?: { message?: string; remedy?: string | null } | null;
}

/** One option of a select settings field (mirrors the server type). */
export interface SettingsFieldOption {
	value: string;
	label: string;
}

/** One typed setting a subscriber configures per-instance (mirrors the server type). */
export interface SettingsField {
	id: string;
	label: string;
	description?: string;
	type: "select" | "text" | "number" | "toggle";
	options?: SettingsFieldOption[];
	default?: string | number | boolean;
	/** Saving this field also sets the voice language (option values are BCP-47 tags). */
	voiceLanguage?: boolean;
}

/** One kanban column on an agent's single work board (mirrors the server type). */
export interface BoardColumn {
	id: string;
	title: string;
	color: string;
	statuses?: string[];
	catchAll?: boolean;
}

/** A message's translation + transliteration (the Assistant's learning display). */
export interface MessageGloss {
	translation: string;
	transliteration?: string;
	/** Word-by-word [original, romanization] pairs for the interlinear grid. */
	pairs?: Array<[string, string]>;
}

export interface NotificationTypeSpec {
	id: string;
	label: string;
	description: string;
	/** True when this type can ALSO raise a request for your input, which a mute never hides. */
	alerts: boolean;
}

/**
 * One kind of attention an agent can ask the owner for (#991) — served by `GET /v1/preferences`,
 * so a new event gets its control by being added to `workers/api/src/lib/owner-attention.ts`.
 */
export interface AttentionEventSpec {
	id: string;
	label: string;
	description: string;
	kind: "alert" | "update";
	/** Whether this event's PUSH may be turned off. The in-app notification never can be. */
	pushOptional: boolean;
}

/** One rule of the notification policy (#992) — selectors narrow, channels decide. */
export interface NotificationPolicyRule {
	type?: string;
	event?: string;
	severity?: "update" | "alert";
	inapp?: boolean;
	push?: boolean;
}

/** `GET /v1/instances/notification-vocabulary` — what a rule may name. */
export interface NotificationVocabulary {
	types: ReadonlyArray<NotificationTypeSpec>;
	events: ReadonlyArray<AttentionEventSpec>;
	channels: ReadonlyArray<{ id: "inapp" | "push"; label: string; description: string; optional: boolean }>;
	severities: ReadonlyArray<"update" | "alert">;
}

/** A resolved cell: what will happen, and which level decided it. */
export interface NotificationChannelDecision {
	allowed: boolean;
	source: "instance" | "account" | "baseline" | "default";
	rule?: NotificationPolicyRule;
}

/** `GET/PUT/DELETE /v1/instances/:id/notifications` — the instance's own rules, resolved. */
export interface InstanceNotificationPolicy {
	instanceId: string;
	rules: NotificationPolicyRule[];
	/** Row keys (`event:<id>`, `type:<id>:<severity>`) this agent cannot raise. PUT and DELETE do not repeat it (#1595). */
	applicability?: { hidden: string[] };
	inherited?: { rules: NotificationPolicyRule[]; legacy: NotificationPolicyRule[]; muted: string[]; instances: string[] };
	effective: Array<{
		type: string;
		severity: "update" | "alert";
		event?: string;
		inapp: NotificationChannelDecision;
		push: NotificationChannelDecision;
	}>;
	restored?: boolean;
}

export interface AccountCodingPreferences {
	defaultEngineId?: string;
}

export interface ConsoleAccountPreferences {
	voice?: unknown;
	translation?: unknown;
	coding?: AccountCodingPreferences;
	notifications?: { muted?: string[]; instances?: string[]; rules?: NotificationPolicyRule[] };
	/** Event ids whose push the owner turned off (#991). The in-app row is still written. */
	attention?: { pushOff?: string[] };
	timezone?: string;
	/** The release-notes default every instance inherits (#1217). */
	releaseNotes?: AccountReleaseNotes;
}

export interface PreferenceLanguageOption {
	name: string;
	tag: string;
}

export interface CodingEngineOption {
	id: string;
	label: string;
}

export interface AccountPreferencesResponse {
	preferences?: ConsoleAccountPreferences;
	languages?: ReadonlyArray<PreferenceLanguageOption>;
	notificationTypes?: ReadonlyArray<NotificationTypeSpec>;
	attentionEvents?: ReadonlyArray<AttentionEventSpec>;
	/** #992: the channels and severities a rule may name, and the account's own resolved matrix. */
	notificationChannels?: NotificationVocabulary["channels"];
	notificationSeverities?: NotificationVocabulary["severities"];
	notificationEffective?: InstanceNotificationPolicy["effective"];
	codingEngineOptions?: ReadonlyArray<CodingEngineOption>;
}

export interface AccountPreferencesWriteResponse {
	preferences?: ConsoleAccountPreferences;
}

export interface AccountCodingDefaultApplyResponse {
	restarted: number;
	skipped?: Record<string, number>;
	/** Per coder; `detail` is the sentence to show for a skip the owner must act on (#879). */
	items?: Array<{ repoName: string; reason?: string; detail?: string }>;
}

export interface Message {
	id?: string;
	role: "user" | "assistant" | "system";
	content: string;
	createdAt?: string;
	/** Per-turn id of this message's saved voice audio (R2); the speaker button replays it. */
	audioKey?: string;
	/** What the live recognizer heard at end-of-turn, when it differs from `content` (#319).
	 *  Present only on voice turns where there is a second reading worth comparing. */
	dictation?: string;
	/** The platform observed the recognizer replacing or truncating what was heard live (#626).
	 *  The message is still delivered, but the agent is told the transcript may be suspect. */
	suspect?: boolean;
	/** The turn this message belongs to, matching `agent_events.trace_id` (#514). Absent on
	 *  messages written before it existed and on the WebSocket chat path, which mints no turn id —
	 *  feedback captured on one of those keeps its snapshot and simply offers no trace link. */
	traceId?: string;
	/** Cached gloss attached server-side (renders in the same paint as the message —
	 *  only uncached messages translate client-side). */
	gloss?: MessageGloss;
	/** The API stamped this assistant message as claiming a tool result no tool produced (#406).
	 *  Computed server-side on every read, so it appears on rows written before the guard that
	 *  catches this at generation time (#395) existed. The text is still shown — the user acted on
	 *  it and deleting it would rewrite the record — but it must not read as a real answer, and the
	 *  agent no longer reads it at all. */
	fabricated?: boolean;
}

export interface RuntimeTask {
	id: string;
	type: string;
	status: string;
	title?: string;
	description?: string;
	/** The *why* behind the ticket — pipeline/audit provenance, rendered on the detail page. */
	reasoning?: string;
	input?: Record<string, unknown>;
	output?: Record<string, unknown>;
	error?: string;
	createdAt?: string;
	updatedAt?: string;
	completedAt?: string;
	/** On an application's board card only (`applicationRunTaskRecord`, #978): its lifecycle and why it stopped. */
	application?: { applicationStatus?: string; blockReason?: string };
	/**
	 * Four fields were removed here in #617, all of them invented on this side and emitted by
	 * nothing — the mirrored payload is a `RunnerTask` verbatim
	 * (`packages/browser-runner/src/types.ts:35`, copied by `instances-runtime.ts:240`):
	 *
	 * · `result` — the runner emits `output` and `error`, both now declared above.
	 * · `needs_human` — a `TaskStatus` VALUE (`runner.ts` sets `task.status = "needs_human"`),
	 *   never a boolean field. `RunDetail` read `status === "needs_human" || task?.needs_human`,
	 *   so the dead half was masked by a correct first half.
	 * · `handoff_reason` — read nowhere.
	 * · `handoff_field` — the costly one. `RunDetail.tsx` opened its "what does it need from you"
	 *   label with `task?.handoff_field || <regex over the message> || "your answer"`. The left
	 *   operand can never win, so the prompt a user is asked to answer has ALWAYS been scraped out
	 *   of prose or defaulted to the words "your answer". The structured answer is now on the
	 *   `agent.needs_input` event's `data.field` (`RuntimeEvent.data`) — `RunDetail` reads that
	 *   first (#621), with the regex scrape as a fallback for events from older runners.
	 */
}

export interface RuntimeEvent {
	id: string;
	type: string;
	message?: string;
	/**
	 * There is no `timestamp` (#617), and the comment that used to sit here gave it away: it said
	 * the field "is often absent" while DECLARING IT REQUIRED. It is not often absent, it is always
	 * absent — the producer is `RunnerEvent` (`packages/browser-runner/src/types.ts:57`), which
	 * emits `createdAt`, and a repo-wide grep finds nothing writing `timestamp` onto a runtime event
	 * on either side. Readers carried `e.createdAt ?? e.timestamp` and the right operand never ran.
	 *
	 * Declared required, it also promised every FUTURE reader a string that never arrives, which is
	 * an `Invalid Date` waiting to be written.
	 */
	createdAt?: string;
	/** Runtime events carry taskId at the top level (not under data). */
	taskId?: string;
	data?: Record<string, unknown>;
}

// Coding types (CodingRepo/CodingSession/CodingEngine) live in @proagentstore/coder-web.

/**
 * The part of `GET /v1/instances/:id/state` the Brain model card reads (#852, #866).
 *
 * Mirrors the `model` field of `AgentState` in `workers/api/src/agent-types.ts` — the producer of
 * that response. Optional here because the card must also render against a state that has not been
 * initialised yet. `types.test.ts` asserts this names no field the producer lacks, and that the
 * producer's field is assignable to it.
 */
export interface InstanceModelState {
	model?: string; modelChosen?: boolean; // #1043: the owner picked it
}

/**
 * A knowledge-base document, as `GET /v1/instances/:id/knowledge` sends it.
 *
 * Mirrors `KnowledgeDoc` in `workers/api/src/agent-types.ts:74`. The field names below are the
 * producer's; `types.test.ts` fails to compile if this grows one the producer does not have.
 *
 * It used to declare `createdAt`, which the producer has never sent — it writes `addedAt`
 * (`agent-do-knowledge.ts:80`, `:245`). Both sides had it optional, so nothing threw and the doc
 * viewer's date simply never appeared (#617). `type` was likewise invented here; the producer's
 * provenance fields are `source` and `sourceUrl`.
 */
export interface KnowledgeDoc {
	id: string;
	title: string;
	content?: string;
	source?: string;
	/** Where an imported doc came from — set for `source: "url"`/`"google-docs"`/`"webhook"`. */
	sourceUrl?: string;
	addedAt?: string;
	updatedAt?: string;
}

/**
 * A task in the instance Durable Object's `task:` store — the agent's own list, injected into
 * its prompt every turn (#337). Distinct from `RuntimeTask`, which is the Board.
 */
export interface AgentTaskEntry {
	id: string;
	title: string;
	description?: string;
	status: string;
	/** Provenance: "user" is owner-written and marked (user-set) in the prompt; "trigger" is third-party (#754). */
	assignedBy?: "user" | "self" | "system" | "trigger";
	createdAt?: string;
	updatedAt?: string;
	/** Server-computed: too old to still be injected, but not deleted. */
	stale?: boolean;
}

export interface MemoryEntry {
	key: string;
	type: string;
	content: string;
	updatedAt?: string;
	source?: string;
	/** Server-computed: false when aged out or capped out of the prompt (#618). */
	injected?: boolean;
}

/**
 * A vault credential, as `GET /v1/instances/:id/credentials` sends it — never with its secrets.
 * Mirrors `CredentialSummary` in `workers/api/src/lib/credentials.ts:24`.
 *
 * `history` was declared here and is called `recoveryHistory` on the wire
 * (`credentials.ts:107`, from the `recovery_history` column). Unlike the `KnowledgeDoc` date, this
 * one cost the user nothing yet: no component reads either name — the card renders `domain` and
 * `username` only (`tabs/KnowledgeTab.tsx:737-738`). It is fixed because the WRONG name is what a
 * future reader would have reached for, and it would have rendered blank forever.
 */
export interface Credential {
	id: string;
	domain: string;
	loginUrl?: string;
	username?: string;
	comments?: string;
	recoveryHistory?: string;
	createdAt?: string;
	/** Which secrets are stored — the list never carries a value (`routes/credentials.ts`). */
	hasPassword?: boolean;
	hasPin?: boolean;
	hasRecoveryCodes?: boolean;
	updatedAt?: string;
	lastUsedAt?: string;
}

/** What the owner-only, audited reveal returns (#1226). Held on the page only until Hide. */
export interface CredentialSecrets {
	password?: string;
	pin?: string;
	recoveryCodes?: string;
}

export interface Notification {
	id: string;
	type: string;
	title: string;
	body?: string;
	/**
	 * D1 has no boolean: the column is `read INTEGER NOT NULL DEFAULT 0`
	 * (`migrations/0006_notifications.sql:9`) and `SELECT *` hands back `0`/`1`. Declared as a bare
	 * `boolean` this was a lie that happens to be harmless — `0` is falsy — until someone writes
	 * `read === false`, which is never true for an unread row. `lib/nextAgent.ts:36` mirrors the
	 * same row and already had it right (#617).
	 */
	read: boolean | number;
	/**
	 * There is no `instanceId` (#617). The table's column is `agent_id`
	 * (`migrations/0006_notifications.sql:8`) and it holds an AGENT id — `routes/instances.ts:264`
	 * passes `agent.id`. So `Notifications.tsx` fell through a branch that could never be taken.
	 *
	 * This is the one row in this sweep where renaming the consumer to match the producer would
	 * have been WRONG: `navigate(`/instances/${agent_id}`)` is a broken route, not a fixed one.
	 * Modern rows carry `url` and route correctly through it (#338); a pre-#338 row with no `url`
	 * falls back to `/agents/:agent_id` (#622).
	 */
	/**
	 * The agent this notification concerns. Returned by `SELECT *` since the column has always been
	 * there (migration 0006). Used as a fallback navigation target when `url` is absent (#622):
	 * clicking a pre-#338 "new subscriber" row routes to the agent's detail page rather than doing
	 * nothing. New rows also carry `url = /console/agents/:id` so both paths converge correctly.
	 */
	agent_id?: string;
	/**
	 * The INSTANCE the row is about, when the producer had one — migration 0147 (#784). Null for
	 * account-level rows (a résumé parsed, a new subscriber). This is the column #617 found the
	 * console wishing for under `instanceId`; it exists now, under the table's own name.
	 */
	instance_id?: string | null;
	/**
	 * `/v1/notifications` returns rows straight from D1, so the wire shape is snake_case — see
	 * `NotificationLike` in lib/nextAgent.ts, which had it right. The camelCase fields below are
	 * what the page WISHED for: `createdAt` was always undefined, so every row rendered
	 * "Invalid Date". Both are declared, and readers must tolerate either.
	 */
	created_at?: string;
	createdAt?: string;
	/**
	 * `alert` = a run has stopped and is waiting for you; `update` = news (#361). Absent on rows
	 * written before migration 0093.
	 */
	kind?: "alert" | "update";
	/**
	 * Where clicking it should land — the same same-origin console path the push notification
	 * carries (#338). Stored per row since migration 0026 and returned by `SELECT *`; the list
	 * simply never read it, so an in-app row for a deploy did nothing.
	 */
	url?: string;
	/**
	 * No `data` field: the table's columns are `id, user_id, type, title, body, agent_id, read,
	 * created_at` (0006) plus `url` (0026) and `dedupe_key, pushed_at, kind` (0093). There has
	 * never been a `data` column, and `SELECT *` cannot invent one — removed in #617.
	 */
}

/**
 * `GET /v1/instances/:id/connection-guide` (#772) — the generated per-instance briefing.
 *
 * Mirrors `ConnectionGuideResponse` in `workers/api/src/lib/connection-guide.ts`; the two are
 * held equal by the `Extra<>` assertion in `types.test.ts`, which is what stops this from
 * becoming the 91st hand-copied shape #616 counted.
 */
export interface ConnectionGuideResponse {
	/** The rendered Markdown document. */
	guide: string;
}

/**
 * A connector write-consent row, as `GET /v1/instances/:id/connectors/consent` returns it (#90,
 * #722). Named on both sides rather than added to KNOWN_ANONYMOUS, because the field that matters
 * here is `mode`: reading it wrong is the difference between showing an owner a per-call gate and
 * showing them none. The producer is `workers/api/src/lib/connector-consent.ts` (`ConsentRow`).
 *
 * A subset of the producer's row — `Extra<>` in `types.test.ts` forbids inventing a field, not
 * omitting one, and the console has no use for the ids it already knows.
 */
export interface ConnectorConsent {
	connector: string;
	scope: string;
	/** "always" | "ask". Absent on a body from a Worker predating #722, which means `always`. */
	mode?: string;
}

export interface ConnectorConsentsResponse {
	consents?: ConnectorConsent[];
}

/** Owner-safe permission-recovery detail, from the exact Permissions & Connections control (#1009). */
export interface InstancePermissionRequest {
	id: string;
	control: string;
	connector: string | null;
	resourceId: string | null;
	requestedScope: string;
	currentScope: string | null;
	reason: string;
	operationKind: string;
	status: string;
	expiresAt: string;
}

export interface InstancePermissionRequestResponse {
	request: InstancePermissionRequest;
}

export interface InstancePermissionRequestDecisionResponse {
	status: string;
}

/** One collection record as the Data tab reads it (worker: `CollectionRecord`, agent-storage-types.ts). */
export interface DataRecord {
	id: string;
	data: Record<string, unknown>;
	createdAt?: string;
	updatedAt?: string;
}

/** POST /v1/instances/:id/job-leads/:recordId/triage, as the Data tab reads it (worker: `TriageResponse`, routes/instances-job-leads.ts). */
export interface JobLeadTriageResponse {
	record?: DataRecord;
	error?: string;
}

/** One page of GET /v1/instances/:id/collections/:name/records (worker: `RecordQueryResult`). */
export interface RecordQueryResponse {
	records?: DataRecord[];
	total?: number;
}

/** Secure input request, as `GET /v1/instances/:id/secure-inputs` returns it. Metadata only, never the secret. */
export interface SecureInputView {
	id: string;
	status: "pending" | "ready" | "consumed" | "expired";
	label: string;
	purpose?: string;
	destinationScope: string;
	oneShot: boolean;
	expiresAt: string;
	createdAt: string;
	consumedAt?: string;
	/** Who supplies the value — `deposit` = read off a machine (#918). Absent from an older API. */
	kind?: "owner" | "deposit";
	/** The runner node a machine deposit (`tmux_secure_put`, #918) was read on. */
	sourceNode?: string;
	/** The runner node that wrote the value out (`tmux_secure_get`). */
	consumedNode?: string;
	/** `sudo` scope only (#1131): the program and arguments the platform will run as root, fixed at creation. Shown to the owner, who approves it with the value. */
	command?: string[];
	/** `sudo` scope only: the owner has approved exactly this command. */
	commandApproved?: boolean;
}

export interface ListSecureInputsResponse {
	requests?: SecureInputView[];
	/** Every request the filter matches, not just this page (#954). */
	total?: number;
	offset?: number;
	nextOffset?: number | null;
}

/** `GET /v1/instances/my/secure-inputs` (#934): per instance, the owner-facing requests still waiting. */
export interface PendingOwnerInputsResponse {
	instances: Array<{ instanceId: string; pending: number; requestId: string; label: string }>;
}

// ── Local CLI browser research (#946) — mirrors workers/api/src/lib/local-browser/* ──────────

export type LocalBrowserEngine = "claude" | "codex";
export type LocalBrowserAuthMode = "subscription" | "machine" | "api-key";
export type LocalBrowserWorkspace = { kind: "scratch" } | { kind: "path"; path: string };
export type LocalBrowserProfile = "isolated" | "default";
export type LocalBrowserRunStatus = "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
export type LocalBrowserPauseReason = "login_required" | "captcha" | "consent_required" | "access_blocked" | "paywall" | "write_affordance";

export interface LocalBrowserLimits {
	maxMinutes: number;
	maxPages: number;
	maxActions: number;
	maxConcurrent: number;
}

export interface LocalBrowserCollection {
	name: string;
	keyField?: string;
}

/** The creator's block, resolved with defaults — the ceilings an instance may lower. */
export interface LocalBrowserCapabilityView {
	engines: LocalBrowserEngine[];
	mode: "research_only";
	subscriptionOnly: boolean;
	resultSchema: { id: string; version: number };
	limits: LocalBrowserLimits;
	allowDomains: string[];
	denyDomains: string[];
	collection?: LocalBrowserCollection;
}

/** What the subscriber stored — every field optional, absent = the agent's default. */
export interface LocalBrowserSettingsValues {
	engine?: LocalBrowserEngine;
	authMode?: LocalBrowserAuthMode;
	workspace?: LocalBrowserWorkspace;
	browserProfile?: LocalBrowserProfile;
	access?: { mode?: "research_only"; allowDomains?: string[]; denyDomains?: string[] };
	limits?: Partial<LocalBrowserLimits>;
	traceRetentionDays?: number;
	collection?: LocalBrowserCollection;
	/** The owner's saved search brief (#1065), given to every run beside its objective. */
	brief?: string;
}

/** The policy a run would start with. */
export interface LocalBrowserEffectivePolicy {
	browserWebsiteAccess?: import("./websiteAccess").WebsiteAccessSettings;
	engine: LocalBrowserEngine;
	authMode: LocalBrowserAuthMode;
	workspace: LocalBrowserWorkspace;
	browserProfile: LocalBrowserProfile;
	mode: "research_only";
	allowDomains: string[];
	denyDomains: string[];
	limits: LocalBrowserLimits;
	traceRetentionDays: number;
	resultSchema: { id: string; version: number };
	collection: LocalBrowserCollection | null;
}

/** `GET /v1/instances/:id/local-browser/settings`. */
export interface LocalBrowserSettingsResponse {
	settings: LocalBrowserSettingsValues;
	effective: LocalBrowserEffectivePolicy | null;
	problem: string | null;
	capability: LocalBrowserCapabilityView;
	runnerNode: string | null;
	/** The Scout's scan schedule (#980) — a view over the cron trigger that fires it. */
	schedule?: ScanSchedule;
	scheduleSummary?: string;
	/** While no brief is saved: a memory entry YOU set that could become it (#1065). */
	briefSuggestion?: { memoryKey: string; chars: number };
}

/** `PUT …/local-browser/settings`. */
export interface LocalBrowserSettingsSaved {
	settings: LocalBrowserSettingsValues;
	effective: LocalBrowserEffectivePolicy | { error: string };
}

/** One readiness check: ok true, false, or null when it cannot be known before a run. */
export interface LocalBrowserPreflightCheck {
	id: string;
	ok: boolean | null;
	detail: string;
}

/** `GET …/local-browser/preflight`. */
export interface LocalBrowserPreflight {
	ready: boolean;
	checks: LocalBrowserPreflightCheck[];
}

export interface LocalBrowserFinding {
	title: string;
	url: string;
	evidence: string;
	fields: Record<string, string | number | boolean | null>;
}

export interface LocalBrowserSourceFailure {
	url: string;
	reason: string;
	detail?: string;
}

export interface LocalBrowserFindingReview {
	decision: "saved" | "skipped" | "duplicate";
	collection?: string;
	recordId?: string;
	duplicateOf?: string;
	at: number;
}

export interface LocalBrowserResult {
	runId: string;
	outcome: "completed" | "failed";
	findings: LocalBrowserFinding[];
	sourceFailures: LocalBrowserSourceFailure[];
	summary: string;
	traceId: string;
	engineAuth: string;
	error?: string;
}

/** One run, as `GET …/local-browser/runs/:runId` returns it. */
export interface LocalBrowserRunView {
	id: string;
	instanceId: string;
	requestId: string;
	objective: string;
	status: LocalBrowserRunStatus;
	pauseReason: LocalBrowserPauseReason | null;
	errorCode: string | null;
	error: string | null;
	policy: LocalBrowserEffectivePolicy;
	result: LocalBrowserResult | null;
	engineAuth: string | null;
	runnerNode: string | null;
	findingReviews: Record<string, LocalBrowserFindingReview>;
	/** What the scan did, structured (#980). Sent by the single-run read, not by the listing. */
	telemetry?: ScanTelemetry;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	updatedAt: number;
}

/** `GET …/local-browser/runs`. */
export interface LocalBrowserRunList {
	runs: LocalBrowserRunView[];
}

export interface LocalBrowserTraceEvent {
	seq: number;
	type: string;
	at: string;
	recordedAt: number;
	url?: string;
	domain?: string;
	pauseReason?: LocalBrowserPauseReason;
	consentId?: string;
	detail?: Record<string, unknown>;
}

/** `GET …/local-browser/runs/:runId/events`. */
export interface LocalBrowserTrace {
	events: LocalBrowserTraceEvent[];
	nextAfter: number;
}

export interface LocalBrowserConsentEntry {
	/** The decision's id (#947); null for one recorded before ids existed. */
	id: string | null;
	domain: string;
	scope: "navigate" | "signed_in_profile";
	decision: "allow" | "deny";
	decidedAt: number;
	expiresAt: number | null;
}

/** `GET`/`PUT …/local-browser/consent`. */
export interface LocalBrowserConsentList {
	consent: LocalBrowserConsentEntry[];
}

/** The two fields of `GET /v1/agents/:id/capabilities` the local browser card reads and writes. */
export interface AgentLocalBrowserCapabilities {
	runtime: string | null;
	localBrowser: LocalBrowserCapabilityView | null;
}

// ── Applications control surface (#958) — copies of workers/api/src/lib/applications/control.ts ──

export type ApplicationQueueStatus = "new" | "apply_requested" | "tailoring" | "materials_ready" | "filling" | "awaiting_review" | "submitted" | "blocked" | "deferred" | "skipped" | "archived" | "failed";
export type ApplicationQueueAction = "apply" | "skip" | "defer" | "archive" | "generate_materials" | "retry_tailoring" | "start_fill" | "request_review" | "retry_fill" | "cancel" | "resume" | "mark_not_interested" | "approve_and_proceed" | "assert_not_submitted";

export type ApplicationArtifactHandle = import("../../../../workers/api/src/lib/local-artifact/contract").LocalArtifactFile;

export interface ApplicationQueueItem {
	key: string;
	kind: "lead" | "application";
	status: ApplicationQueueStatus;
	title: string;
	company: string | null;
	location: string | null;
	url: string | null;
	source: string | null;
	postedDate: string | null;
	matchRationale: string | null;
	scoutInstanceId: string | null;
	leadId: string;
	leadVersion: number | null;
	applicationId: string | null;
	tailorInstanceId: string | null;
	stateVersion: number | null;
	blockReason: string | null;
	questions: string[];
	artifacts: { resume: ApplicationArtifactHandle | null; coverLetter: ApplicationArtifactHandle | null } | null;
	profileVersion: string | null;
	tailoringRunId: string | null;
	fillRunId: string | null;
	fillRun: { id: string; status: string; mode: string | null; pause: { reason: string; url?: string; domain?: string; question?: string } | null } | null;
	submittedAt: string | null;
	submittedUrl: string | null;
	submitAttempted: boolean;
	toolAccess?: "guarded" | "full";
	submissionVerification?: "unverified";
	submitPolicy: { allowed: boolean; failing: string[] } | null;
	/**
	 * How far the fill actually got, from the runner's own facts (#986). `label` is the server's
	 * sentence — the same one the Board card and MCP carry — and it never says a form was filled
	 * without `filled`/`uploaded` to show for it.
	 */
	fillProgress: ApplicationExecutionProjection["progress"];
	/** #988 redacted execution projection. No raw browser payload, form values, credentials or artefact content. */
	execution: ApplicationExecutionProjection | null;
	/** Why nothing reached the page (#975): the structured cause, the counts and the runner's signals. */
	diagnostic: { cause: string; bridgeCalls: number; engineExit: number; activeMs: number; pages: number; filled: number; signals: string[] } | null;
	/** Why this card's run is waiting for the machine rather than working (#974). */
	queue: { position: number; attempts: number; nextAttemptAt: string | null; reason: string | null; exhausted: boolean; label: string } | null;
	/** The owner's per-application submission approval (#973), once one has been granted. */
	submitAuthorization: { id: string; usable: boolean; label: string; approvedBy: string; approvedAt: string; approvedStateVersion: number; idempotencyKey: string; consumedAt: string | null; consumedRunId: string | null } | null;
	updatedAt: string;
	actions: ApplicationQueueAction[];
}

export interface ApplicationQueueView {
	pipeline: { scouts: string[]; tailors: string[]; runners: string[] };
	items: ApplicationQueueItem[];
	counts: Record<ApplicationQueueStatus, number>;
	connections: Array<{ id: string; eventType: string; sourceInstanceId: string; targetInstanceId: string; action: string; enabled: boolean; pending: number; delivered: number; dead: number }>;
	notes: string[];
	/** #1022 — absent on an older API. */
	health?: ApplicationPipelineHealth;
}

/** Whether the pipeline can move work now: every disabled edge, dead letter, missing member and source problem. */
export interface ApplicationPipelineHealth {
	ok: boolean;
	problems: Array<{ code: string; message: string; instanceId?: string; connectionId?: string }>;
	sources: Array<{ instanceId: string; kind: "gmail" | "browser" | "none"; ready: boolean; scheduled: boolean; lastScanAt: string | null; lastFailureAt: string | null; lastFailureMessage: string | null }>;
}

export interface ApplicationActionResponse {
	item: ApplicationQueueItem;
	result: Record<string, unknown>;
}

/** Minimal, secret-free lifecycle view returned when an owner rechecks a browser handoff. */
export interface ApplicationHandoffResumeResponse {
	state?: string;
}

export interface ApplicationTraceEntry {
	at: string;
	source: "lead" | "delivery" | "tailor" | "runner" | "lifecycle";
	type: string;
	instanceId: string | null;
	runId: string | null;
	detail: Record<string, unknown>;
}

export interface ApplicationTraceView {
	applicationId: string;
	correlation: Record<string, unknown>;
	entries: ApplicationTraceEntry[];
}

/** `GET /v1/instances/:id/jobs-pipeline` (workers/api/src/routes/instances-jobs-pipeline.ts, #1772). */
export interface JobsPipelineView {
	board: string;
	runs: Array<{ id: string; kind: "tailor" | "fill"; status: string; jobsApplicationId: string; link: string; error: string | null; createdAt: number; endedAt: number | null }>;
	problem?: { kind: string; detail: string };
	legacyApplications: number;
}

/** `POST /v1/instances/:id/jobs-pipeline/migrate-legacy`. */
export interface LegacyMigrationResponse {
	migration: LegacyMigrationView;
}

/** Copy of `LegacyMigrationReport` (workers/api/src/lib/application-pipeline/legacy-migration.ts, #1772). */
export interface LegacyMigrationView {
	dryRun: boolean;
	instanceId: string;
	found: number;
	missingGrants: string[];
	applications: Array<{ legacyId: string; title: string; company: string; legacyStatus: string; jobsStatus: string; documents: string[]; questions: number; outcome: "would_migrate" | "migrated" | "kept" | "failed"; jobsApplicationId?: string; link?: string; legacyRow?: "deleted" | "emptied"; reason?: string }>;
	migrated: number;
	kept: number;
	failed: number;
	board: string;
}

export interface ConnectionDeliveryList {
	deliveries: Array<{ id: string; connectionId: string; status: string; eventType: string; lastError: string | null; createdAt: string }>;
}
/** Copy of `ApplicationRunnerSettings` (workers/api/src/lib/local-apply/policy.ts) — the handoff + submission policy (#953). */
export interface ApplicationRunnerSettingsView {
	settings: {
		browserCommandTimeoutSeconds?: number;
		engine: "claude" | "codex";
		authMode: "machine" | "subscription";
		browserProfile: "isolated" | "default";
		escalationLevel: "conservative" | "balanced" | "autonomous";
		toolAccess: "guarded" | "full";
		toolAccessAcceptance: { revision: "full_playwright_v1"; acceptedAt: string; acceptedBy: string; instanceId: string } | null;
		workspace: string;
		sources: { profile?: string; answers?: string };
		allowDomains: string[];
		maxMinutes: number;
		maxPages: number;
		maxActions: number;
		signInEmail: string | null; // #1106: the SEEK account's address, for the email-code sign-in
		accountCreation?: boolean; // Legacy saved flag; #1422 retired its executor. Does not enable registration or recovery.
		autoSubmit: { roles: string[]; locations: string[]; exclude: string[] }; // retired (#1772): always the defaults. Auto-submit is the Jobs app's owner-only rule.
	};
	toolAccessDisclosure?: { revision: "full_playwright_v1"; title: string; risks: string[] };
	error?: string;
}

/** The operator-manual responses (#1237), the worker's own types re-exported: `agent-types.ts` imports nothing, so it is safe here. */
export type { AccountOperatorManualResponse, AgentOperatorManualResponse, OperatorManualResponse } from "../../../../workers/api/src/agent-types";

/** Copy of `KeyVerifyResponse` (workers/api/src/lib/key-verify-types.ts) — Profile → API Keys → Verify (#1326). */
export interface KeyVerifyResponse {
	ok: boolean;
	provider: string;
	checkedAt: string;
	error?: string;
	remedy?: string;
}

/** Exact application endpoint projects only the item from the Worker lookup. */
export interface ApplicationQueueItemResponse { item: ApplicationQueueItem }
