import { describe, expect, it } from "vitest";
import type { WebsiteGrantsResponse } from "./websiteAccess";
import type { WebsiteGrantsResponse as WorkerWebsiteGrantsResponse } from "../../../../workers/api/src/lib/website-access-response-types";
import type { ApplicationHandoffResponse as WorkerApplicationHandoffResponse, KnowledgeDoc as WorkerKnowledgeDoc } from "../../../../workers/api/src/agent-types";
import type { KeyVerifyResponse as WorkerKeyVerifyResponse } from "../../../../workers/api/src/lib/key-verify-types";
import type { ConnectionGuideResponse as WorkerConnectionGuideResponse } from "../../../../workers/api/src/lib/connection-guide";
import type { ApplyDefaultEngineResult as WorkerApplyDefaultEngineResult } from "../../../../workers/api/src/lib/coding-default-engine-types";
import type { AccountPreferencesResponse as WorkerAccountPreferencesResponse, AccountPreferencesWriteResponse as WorkerAccountPreferencesWriteResponse } from "../../../../workers/api/src/lib/preferences";
import type { AgentState as WorkerAgentState, ConsentRow as WorkerConsentRow, DiscordChannelListResponse as WorkerDiscordChannelListResponse, DiscordGrantListResponse as WorkerDiscordGrantListResponse, DiscordGrantResponse as WorkerDiscordGrantResponse, DiscordGuildListResponse as WorkerDiscordGuildListResponse, GmailScoutScanResponse as WorkerGmailScoutScanResponse, ApplicationExecutionProjection as WorkerApplicationExecutionProjection, InstancePermissionRequestView as WorkerInstancePermissionRequestView, InstancePermissionRequestResponse as WorkerInstancePermissionRequestResponse, InstancePermissionRequestDecisionResponse as WorkerInstancePermissionRequestDecisionResponse, PreparedApplicationTransferReceipt as WorkerPreparedApplicationTransferReceipt } from "../../../../workers/api/src/agent-types";
import type { CollectionRecord as WorkerCollectionRecord, RecordQueryResult as WorkerRecordQueryResult } from "../../../../workers/api/src/agent-storage-types";
import type { RunnerEvent, RunnerTask } from "../../../../packages/browser-runner/src/types";
import type { LegacyMigrationView, ApplicationHandoffResponse, AccountCodingDefaultApplyResponse, KeyVerifyResponse, AccountPreferencesResponse, AccountPreferencesWriteResponse, ConnectionGuideResponse, ConnectorConsent, InstanceModelState, Credential, DataRecord, KnowledgeDoc, Notification, RecordQueryResponse, RuntimeEvent, RuntimeTask, TriggerAction, ApplicationQueueItem, ApplicationQueueItemResponse, InstancePermissionRequest, InstancePermissionRequestResponse, InstancePermissionRequestDecisionResponse } from "./types";
import type { DiscordChannelListResponse, DiscordGrantListResponse, DiscordGrantResponse, DiscordGuildListResponse } from "./discordTypes";
import type { GmailScoutScanResponse, LeadVerification, LeadVerificationListResponse } from "./gmailScout";
import type { RemoteAuthRequestResponse, RemoteAuthRequestView } from "./remoteAuth";
import type { DeviceDecisionResponse, DeviceRequestResponse, DeviceRequestView } from "./deviceAuth";
import type { DeviceDecisionResponse as WorkerDeviceDecisionResponse, DeviceRequestResponse as WorkerDeviceRequestResponse, DeviceRequestView as WorkerDeviceRequestView } from "../../../../workers/api/src/lib/device-auth-view";
import type { RemoteAuthRequestResponse as WorkerRemoteAuthRequestResponse, RemoteAuthRequestView as WorkerRemoteAuthRequestView } from "../../../../workers/api/src/lib/remote-auth";
import type { BrowserTakeover, BrowserTakeoverListResponse, BrowserTakeoverTransitionResponse } from "./browserTakeovers";
import type { BrowserTakeover as WorkerBrowserTakeover, BrowserTakeoverListResponse as WorkerBrowserTakeoverListResponse, BrowserTakeoverTransitionResponse as WorkerBrowserTakeoverTransitionResponse } from "../../../../workers/api/src/lib/browser-takeover-types";
import type { LeadVerification as WorkerLeadVerification, LeadVerificationListResponse as WorkerLeadVerificationListResponse } from "../../../../workers/api/src/lib/job-lead-browser-verification-types";
import type { PreparedApplicationTransferReceipt } from "./applicationTransfer";
import type { BrowserArtifactListResponse, BrowserArtifactView } from "./runReplay";
import type { BrowserArtifactListResponse as WorkerBrowserArtifactListResponse, BrowserArtifactView as WorkerBrowserArtifactView } from "../../../../workers/api/src/agent-types";
import type { ActionsRecoveryResponse as WorkerActionsRecoveryResponse } from "../../../../workers/api/src/lib/actions-runner-recovery-types";
import type { ActionsRecoveryResponse } from "./actionsRunnerStatus";
import type { AppGrantsResponse } from "./appGrants";
import type { AppGrantsResponse as WorkerAppGrantsResponse } from "../../../../workers/api/src/lib/app-grant-types";

/**
 * The console's API-response types, checked against the Worker declarations they copy (#617).
 *
 * ## Why this file is types, not assertions
 *
 * The divergence class this pins is invisible at runtime by construction. Both sides declared the
 * field OPTIONAL, so a console reading `doc.createdAt` off a body carrying `addedAt` type-checked
 * on both sides, threw nothing, logged nothing, and produced `undefined` forever. A unit test that
 * feeds a hand-written fixture through a reader cannot catch it either — the fixture is written
 * from the same wrong belief as the code, so it agrees with the bug.
 *
 * What catches it is comparing the two DECLARATIONS, which is what `Extra<>` below does. Each
 * assignment is a compile error when the console grows a field its producer does not have, and
 * `store/console/tsconfig.json` has `include: ["src"]`, so CI's `tsc --noEmit` compiles this file
 * and the error is a build failure rather than a comment.
 *
 * ## Scope, honestly
 *
 * Only import-safe producers are covered by type assertions: `workers/api/src/agent-types.ts` (zero
 * imports) and `packages/browser-runner/src/types.ts`. Two others were tried and cannot be reached
 * from this project, which is itself worth recording so nobody repeats it:
 *
 * · `lib/trigger-types.ts` imports `ConnectorProvider` from `connector-grants.ts`, which reaches
 *   `Env` and therefore `D1Database`/`R2Bucket`/`Workflow` — globals the console's `lib` array does
 *   not (and should not) have. A type-only import still type-checks the module.
 * · The D1-shaped responses (`Notification`, `Credential`, `Agent`) come from `SELECT *`, so their
 *   real "declaration" is a migration, not a TypeScript type.
 *
 * Those are pinned by NAME below against the column list. That is weaker, and saying so is the
 * point — the honest gap is exactly what #616 has to close, and this file deliberately does not
 * build that guard.
 */

/** The console field names the producer does not have. `never` when the two agree. */
type Extra<Console, Producer> = Exclude<keyof Console, keyof Producer>;
const _handoffEnvelopeHasNoInventedFields: Extra<ApplicationHandoffResponse, WorkerApplicationHandoffResponse> extends never ? true : never = true;
const _handoffViewHasNoInventedFields: Extra<ApplicationHandoffResponse["handoff"], WorkerApplicationHandoffResponse["handoff"]> extends never ? true : never = true;

const _websiteGrantsHaveNoInventedFields: Extra<WebsiteGrantsResponse, WorkerWebsiteGrantsResponse> extends never ? true : never = true;
const _websiteDecisionsHaveNoInventedFields: Extra<WebsiteGrantsResponse["decisions"][number], WorkerWebsiteGrantsResponse["decisions"][number]> extends never ? true : never = true;

const _appGrantsHaveNoInventedFields: Extra<AppGrantsResponse["grants"][number], WorkerAppGrantsResponse["grants"][number]> extends never ? true : never = true;
const _actionsRecoveryHasNoInventedFields: Extra<ActionsRecoveryResponse, WorkerActionsRecoveryResponse> extends never ? true : never = true;
const _actionsRecoveryReceiptHasNoInventedFields: Extra<ActionsRecoveryResponse["recovery"], WorkerActionsRecoveryResponse["recovery"]> extends never ? true : never = true;

// ── KnowledgeDoc ─────────────────────────────────────────────────────────────────────────────
//
// The headline defect: `createdAt` here vs `addedAt` on the wire, so the doc viewer's date stamp
// (`tabs/KnowledgeTab.tsx`) rendered for nobody. Restoring either `createdAt` or `type` to the
// console interface makes the next line "Type 'string' is not assignable to type 'never'", naming
// the offending key in the error.
const _knowledgeDocHasNoInventedFields: Extra<KnowledgeDoc, WorkerKnowledgeDoc> extends never
	? true
	: never = true;

// ── RecordQueryResponse / DataRecord ────────────────────────────────────────────────────────────
//
// The Data tab's paginated records read (#616): it was an inline `{ records?: Rec[]; total?: number }`
// until f9236781 added `total` without recording the shape. The producer is `agent-storage-types.ts`,
// import-safe for the same reason `agent-types.ts` is: it imports nothing.
const _recordPageHasNoInventedFields: Extra<RecordQueryResponse, WorkerRecordQueryResult> extends never ? true : never = true;
const _dataRecordHasNoInventedFields: Extra<DataRecord, WorkerCollectionRecord> extends never ? true : never = true;

// ── KeyVerifyResponse ───────────────────────────────────────────────────────────────────────────
// #1326: Profile → API Keys → Verify. The producer is the leaf `key-verify-types.ts`.
const _keyVerifyHasNoInventedFields: Extra<KeyVerifyResponse, WorkerKeyVerifyResponse> extends never ? true : never = true;

// ── InstanceModelState ──────────────────────────────────────────────────────────────────────────
//
// #866: the Brain model card read `GET /v1/instances/:id/state` through an inline `{ model?: string }`
// that no list recorded, which is what turned CI red. The producer is `AgentState` in
// `agent-types.ts` (import-safe: it imports nothing). The key check catches a field the console
// invents; the assignment catches the producer changing `model`'s type under it.
const _instanceModelStateHasNoInventedFields: Extra<InstanceModelState, WorkerAgentState> extends never ? true : never = true;
const _instanceModelStateAcceptsTheProducer: InstanceModelState = {} as Pick<WorkerAgentState, "model">;

// ── Account preferences ─────────────────────────────────────────────────────
//
// #879 added the account-wide coding-engine default to the Preferences page. Naming the response
// keeps new sections from arriving as unguarded inline `api<{...}>` shapes, and the producer types
// live in `lib/preferences.ts`, which is pure enough for the console to import.
const _accountPreferencesHasNoInventedFields: Extra<AccountPreferencesResponse, WorkerAccountPreferencesResponse> extends never
	? true
	: never = true;
const _accountPreferencesAcceptsTheProducer: AccountPreferencesResponse = {} as WorkerAccountPreferencesResponse;
const _accountPreferencesWriteHasNoInventedFields: Extra<AccountPreferencesWriteResponse, WorkerAccountPreferencesWriteResponse> extends never
	? true
	: never = true;
const _accountPreferencesWriteAcceptsTheProducer: AccountPreferencesWriteResponse = {} as WorkerAccountPreferencesWriteResponse;
const _accountCodingApplyHasNoInventedFields: Extra<AccountCodingDefaultApplyResponse, WorkerApplyDefaultEngineResult> extends never
	? true
	: never = true;
const _accountCodingApplyAcceptsTheProducer: AccountCodingDefaultApplyResponse = {} as WorkerApplyDefaultEngineResult;

// ── ConnectionGuideResponse ──────────────────────────────────────────────────────────────────
//
// #772's response, named on both sides from the start rather than added to KNOWN_ANONYMOUS. The
// producer is `lib/connection-guide.ts`, which is import-safe here for the same reason
// `agent-types.ts` is: it imports nothing, so no `Env`/`D1Database` global follows it in.
const _connectionGuideHasNoInventedFields: Extra<ConnectionGuideResponse, WorkerConnectionGuideResponse> extends never
	? true
	: never = true;

// ── ConnectorConsent ─────────────────────────────────────────────────────────────────────────
//
// #722's `mode` field, named on both sides. The producer is `agent-types.ts`, which is why the
// row is declared THERE and not beside its queries: `lib/connector-consent.ts` imports `Env`, and
// `Env` names `D1Database`/`R2Bucket`/`Workflow`, none of which exist in this DOM tsconfig.
//
// The field this guards is `mode`, and getting it wrong has a direction: a console that cannot see
// it renders "Always allow" for a connector the owner set to "Ask each time", which is a UI
// claiming there is no gate where there is one.
const _connectorConsentHasNoInventedFields: Extra<ConnectorConsent, WorkerConsentRow> extends never
	? true
	: never = true;

// ── Discord channel grants ──────────────────────────────────────────────────────────────────
//
// These owner-only picker envelopes are named on both sides, so an added field cannot quietly
// become another anonymous response assertion in the console.
const _discordGuildsHaveNoInventedFields: Extra<DiscordGuildListResponse, WorkerDiscordGuildListResponse> extends never ? true : never = true;
const _discordChannelsHaveNoInventedFields: Extra<DiscordChannelListResponse, WorkerDiscordChannelListResponse> extends never ? true : never = true;
const _discordGrantsHaveNoInventedFields: Extra<DiscordGrantListResponse, WorkerDiscordGrantListResponse> extends never ? true : never = true;
const _discordGrantHasNoInventedFields: Extra<DiscordGrantResponse, WorkerDiscordGrantResponse> extends never ? true : never = true;
const _discordGuildsAcceptTheProducer: DiscordGuildListResponse = {} as WorkerDiscordGuildListResponse;
const _discordChannelsAcceptTheProducer: DiscordChannelListResponse = {} as WorkerDiscordChannelListResponse;
const _discordGrantsAcceptTheProducer: DiscordGrantListResponse = {} as WorkerDiscordGrantListResponse;
const _discordGrantAcceptsTheProducer: DiscordGrantResponse = {} as WorkerDiscordGrantResponse;

// ── Permission-recovery request responses ──────────────────────────────────────────────────
//
// The owner-control card must render what was blocked without receiving an owner id or an opaque
// continuation fingerprint. These contracts are deliberately projections of the private D1 row.
const _permissionRequestHasNoInventedFields: Extra<InstancePermissionRequest, WorkerInstancePermissionRequestView> extends never
	? true
	: never = true;
const _permissionRequestResponseHasNoInventedFields: Extra<InstancePermissionRequestResponse, WorkerInstancePermissionRequestResponse> extends never
	? true
	: never = true;
const _permissionRequestDecisionHasNoInventedFields: Extra<InstancePermissionRequestDecisionResponse, WorkerInstancePermissionRequestDecisionResponse> extends never
	? true
	: never = true;

// ── GmailScoutScanResponse ─────────────────────────────────────────────────────────────────
//
// The read-only Scout panel starts a server-side ingestion. Naming the whole envelope matters:
// `added` and `deduped` are rendered today, but a later Worker field must not become an inline
// Console assertion that has no producer contract.
const _gmailScoutScanHasNoInventedFields: Extra<GmailScoutScanResponse, WorkerGmailScoutScanResponse> extends never
	? true
	: never = true;
const _gmailScoutScanAcceptsTheProducer: GmailScoutScanResponse = {} as WorkerGmailScoutScanResponse;

// ── Browser takeovers (#1031) + Gmail lead browser verification (#1030) ──────────────────────
//
// The TakeoverBanner and the Scout's verification list read these envelopes (#1045). The row types
// are checked too: an envelope with no invented keys still drifts if its rows do.
const _browserTakeoverHasNoInventedFields: Extra<BrowserTakeover, WorkerBrowserTakeover> extends never ? true : never = true;
const _browserTakeoverListHasNoInventedFields: Extra<BrowserTakeoverListResponse, WorkerBrowserTakeoverListResponse> extends never ? true : never = true;
const _browserTakeoverListAcceptsTheProducer: BrowserTakeoverListResponse = {} as WorkerBrowserTakeoverListResponse;
const _browserTakeoverTransitionHasNoInventedFields: Extra<BrowserTakeoverTransitionResponse, WorkerBrowserTakeoverTransitionResponse> extends never ? true : never = true;
const _browserTakeoverTransitionAcceptsTheProducer: BrowserTakeoverTransitionResponse = {} as WorkerBrowserTakeoverTransitionResponse;
const _leadVerificationHasNoInventedFields: Extra<LeadVerification, WorkerLeadVerification> extends never ? true : never = true;
const _leadVerificationListHasNoInventedFields: Extra<LeadVerificationListResponse, WorkerLeadVerificationListResponse> extends never ? true : never = true;
const _leadVerificationListAcceptsTheProducer: LeadVerificationListResponse = {} as WorkerLeadVerificationListResponse;
// #1005: the remote sign-in request page reads exactly what the Worker returns.
const _remoteAuthViewHasNoInventedFields: Extra<RemoteAuthRequestView, WorkerRemoteAuthRequestView> extends never ? true : never = true;
const _remoteAuthViewAcceptsTheProducer: RemoteAuthRequestView = {} as WorkerRemoteAuthRequestView;
const _remoteAuthResponseAcceptsTheProducer: RemoteAuthRequestResponse = {} as WorkerRemoteAuthRequestResponse;
// #1157: the device sign-in approval page reads exactly what the worker sends.
const _deviceViewHasNoInventedFields: Extra<DeviceRequestView, WorkerDeviceRequestView> extends never ? true : never = true;
const _deviceViewAcceptsTheProducer: DeviceRequestView = {} as WorkerDeviceRequestView;
const _deviceResponseAcceptsTheProducer: DeviceRequestResponse = {} as WorkerDeviceRequestResponse;
const _deviceDecisionAcceptsTheProducer: DeviceDecisionResponse = {} as WorkerDeviceDecisionResponse;
// #1063: the replay artifact list the shared player reads.
const _browserArtifactHasNoInventedFields: Extra<BrowserArtifactView, WorkerBrowserArtifactView> extends never ? true : never = true;
const _browserArtifactAcceptsTheProducer: BrowserArtifactView = {} as WorkerBrowserArtifactView;
const _browserArtifactListAcceptsTheProducer: BrowserArtifactListResponse = {} as WorkerBrowserArtifactListResponse;

// #988: queue detail uses the named Worker projection instead of rebuilding lifecycle/checkpoint
// semantics in the browser. This compile-time assignment catches incompatible widening.
const _applicationExecutionAcceptsTheProducer: NonNullable<ApplicationQueueItem["execution"]> = {} as WorkerApplicationExecutionProjection;

const _preparedApplicationTransferReceiptHasNoInventedFields: Extra<PreparedApplicationTransferReceipt, WorkerPreparedApplicationTransferReceipt> extends never
	? true
	: never = true;
const _preparedApplicationTransferReceiptAcceptsTheProducer: PreparedApplicationTransferReceipt = {} as WorkerPreparedApplicationTransferReceipt;

// ── RuntimeTask / RuntimeEvent ───────────────────────────────────────────────────────────────
//
// `mirrorRuntimeTask` stringifies the task whole, so the payload is a `RunnerTask` — EXCEPT for
// rows the cloud synthesises itself, which is a real second producer and not a loophole. Its one
// extra field is `reasoning` (`routes/instances-tasks.ts:328`, rendered as the WHY on the card).
// Naming it explicitly is what keeps this assertion exact: widen `CloudAdded` and you have to say
// which route writes the field and where it is read. `application` is an application's board card
// (`lib/applications/application-board.ts` `applicationRunTaskRecord`), read by `RunDetail` to offer the
// post-run sign-in (#1100).
type CloudAdded = { reasoning?: string; application?: { applicationStatus?: string; blockReason?: string } };

// Four invented fields lived here before #617. `handoff_field` was the expensive one — it headed a
// `||` chain in `pages/RunDetail.tsx` whose first operand could never win, so the prompt a user is
// asked to answer has always been scraped out of prose. #621 fixed it: the structured field now
// comes from the `agent.needs_input` event's `data.field` (`RuntimeEvent.data`).
const _runtimeTaskHasNoInventedFields: Extra<RuntimeTask, RunnerTask & CloudAdded> extends never
	? true
	: never = true;
const _runtimeEventHasNoInventedFields: Extra<RuntimeEvent, RunnerEvent> extends never ? true : never = true;

// ── TriggerAction ────────────────────────────────────────────────────────────────────────────
//
// `trigger-types.ts` cannot be imported here (see the header), so this restates `TRIGGER_ACTIONS`
// with its citation and checks the console's union against it exhaustively in BOTH directions: the
// console may neither drop a member (`IndexingTab` had four of the seven) nor invent one the
// validator would reject. `Record<TriggerAction, true>` is what makes it exhaustive — a member
// added to the union and not to the list fails to compile, and vice versa.
const WORKER_TRIGGER_ACTIONS: Record<TriggerAction, true> = {
	create_task: true,
	add_knowledge: true,
	sync_connector: true,
	run_pipeline: true,
	insert_record: true,
	run_browse: true,
	run_local_browser: true,
	generate_application_materials: true,
	find_original_posting: true,
	start_application_fill: true,
	log_event: true,
	start_loop: true,
	run_po_triage: true,
};

describe("console response types match the Worker declarations they copy (#617)", () => {
	it("compiles — the assertions above are the test", () => {
		// The `const` assignments are erased at runtime; this arm exists so the file is a test and
		// not a silently-unrun module, and so a reader looking for the guard finds it named.
		expect([
			_knowledgeDocHasNoInventedFields,
			_runtimeTaskHasNoInventedFields,
			_runtimeEventHasNoInventedFields,
			_recordPageHasNoInventedFields,
			_dataRecordHasNoInventedFields,
			_instanceModelStateHasNoInventedFields,
			_accountPreferencesHasNoInventedFields,
			_accountPreferencesWriteHasNoInventedFields,
			_accountCodingApplyHasNoInventedFields,
			_permissionRequestHasNoInventedFields,
			_permissionRequestResponseHasNoInventedFields,
			_permissionRequestDecisionHasNoInventedFields,
			_gmailScoutScanHasNoInventedFields,
			_applicationExecutionAcceptsTheProducer.schemaVersion === 1 || true,
			_browserTakeoverHasNoInventedFields,
			_browserTakeoverListHasNoInventedFields,
			_browserTakeoverTransitionHasNoInventedFields,
			_leadVerificationHasNoInventedFields,
			_leadVerificationListHasNoInventedFields,
			_remoteAuthViewHasNoInventedFields,
			_browserArtifactHasNoInventedFields,
			_deviceViewHasNoInventedFields,
		]).toEqual([true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]);
		expect(_instanceModelStateAcceptsTheProducer).toEqual({});
		expect(_accountPreferencesAcceptsTheProducer).toEqual({});
		expect(_accountPreferencesWriteAcceptsTheProducer).toEqual({});
		expect(_accountCodingApplyAcceptsTheProducer).toEqual({});
		expect(_gmailScoutScanAcceptsTheProducer).toEqual({});
		expect(_browserTakeoverListAcceptsTheProducer).toEqual({});
		expect(_browserTakeoverTransitionAcceptsTheProducer).toEqual({});
		expect(_leadVerificationListAcceptsTheProducer).toEqual({});
		expect(_remoteAuthViewAcceptsTheProducer).toEqual({});
		expect(_remoteAuthResponseAcceptsTheProducer).toEqual({});
		expect(_deviceViewAcceptsTheProducer).toEqual({});
		expect(_deviceResponseAcceptsTheProducer).toEqual({});
		expect(_deviceDecisionAcceptsTheProducer).toEqual({});
		expect(_browserArtifactAcceptsTheProducer).toEqual({});
		expect(_browserArtifactListAcceptsTheProducer).toEqual({});
	});

	it("declares every trigger action the Worker's TRIGGER_ACTIONS has, and no more", () => {
		// The runtime half of the assertion above: the exhaustive Record catches a MISSING member at
		// compile time, and this catches the list drifting from `lib/trigger-types.ts:34` in size.
		expect(Object.keys(WORKER_TRIGGER_ACTIONS).sort()).toEqual([
			"add_knowledge", "create_task", "find_original_posting", "generate_application_materials", "insert_record", "log_event", "run_browse", "run_local_browser", "run_pipeline", "run_po_triage", "start_application_fill", "start_loop", "sync_connector",
		]);
	});

	/**
	 * The D1-shaped responses, pinned by NAME against their migrations.
	 *
	 * Weaker than the type assertions above and deliberately so: `SELECT *` has no TypeScript
	 * declaration to compare with, so this restates the column list with its citation. It fails if
	 * someone reinstates a name the table does not have, which is the mistake that was actually
	 * made three times here.
	 */
	it("declares no notification field the notifications table lacks", () => {
		// EXHAUSTIVE on purpose. An `Array<keyof Notification>` would have been a second hand-written
		// list — the very thing this file exists to stop — and re-adding `instanceId` to the
		// interface would not have touched it. `Record<keyof Notification, true>` cannot be built
		// without naming every declared field, so a field added to the interface fails HERE, at
		// compile time, until someone names the column it comes from.
		const declared: Record<keyof Notification, true> = {
			id: true, type: true, title: true, body: true, read: true,
			created_at: true, createdAt: true, kind: true, url: true, agent_id: true, instance_id: true,
		};
		// 0006 create + 0026 url + 0093 dedupe_key/pushed_at/kind. Note `agent_id`, NOT `instance_id`:
		// the console declared `instanceId`, so `pages/Notifications.tsx` carried a navigation branch
		// that could never be taken — and matching the producer's NAME would have been wrong too,
		// because the value is an agent id and the branch routed to /instances/. `agent_id` is now
		// declared (#622) as the fallback navigation target when `url` is absent.
		// + 0147 instance_id (#784): the column the earlier `instanceId` never had.
		const columns = ["id", "user_id", "type", "title", "body", "agent_id", "read", "created_at", "url", "dedupe_key", "pushed_at", "kind", "instance_id"];
		const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
		for (const field of Object.keys(declared)) {
			expect(columns, `\`${field}\` is declared on Notification but the table has no such column`)
				.toContain(camelToSnake(field));
		}
	});

	it("declares the credential recovery field under the producer's name", () => {
		// `lib/credentials.ts:107` maps `recovery_history` -> `recoveryHistory`. The console called it
		// `history`. Nothing rendered it either way, so this cost the user nothing YET — it is fixed
		// because the wrong name is what the next person to build the UI would have reached for.
		const declared: Record<keyof Credential, true> = {
			id: true, domain: true, loginUrl: true, username: true,
			comments: true, recoveryHistory: true, createdAt: true,
			// #1226: the console's credential panel now renders these.
			hasPassword: true, hasPin: true, hasRecoveryCodes: true, updatedAt: true, lastUsedAt: true,
		};
		// `CredentialSummary` (`workers/api/src/lib/credentials.ts:24`), which also carries hasPassword
		// / hasPin / hasRecoveryCodes / updatedAt / lastUsedAt. Declaring FEWER fields than the
		// producer sends is fine — this guard is about fields the console invents.
		const wire = ["id", "domain", "loginUrl", "username", "comments", "recoveryHistory", "hasPassword", "hasPin", "hasRecoveryCodes", "createdAt", "updatedAt", "lastUsedAt"];
		for (const field of Object.keys(declared)) {
			expect(wire, `\`${field}\` is declared on Credential but toView() never sets it`).toContain(field);
		}
	});
});

// The exact-item endpoint omits the lookup's internal pipeline metadata.
type WorkerLegacyMigrationReport = import("../../../../workers/api/src/lib/application-pipeline/legacy-migration-types").LegacyMigrationReport;
const _legacyMigrationHasNoInventedFields: Extra<LegacyMigrationView, WorkerLegacyMigrationReport> extends never ? true : never = true;
const _legacyMigrationAcceptsTheProducer: LegacyMigrationView = {} as WorkerLegacyMigrationReport;
type WorkerApplicationQueueItemResponse = import("../../../../workers/api/src/lib/applications/response-types").ApplicationQueueItemResponse;
const _exactApplicationHasNoInventedFields: Extra<ApplicationQueueItemResponse, WorkerApplicationQueueItemResponse> extends never ? true : never = true;
const _exactApplicationAcceptsTheProducer: ApplicationQueueItemResponse = {} as WorkerApplicationQueueItemResponse;

const _exactApplicationItemHasNoInventedFields: Extra<ApplicationQueueItem, WorkerApplicationQueueItemResponse["item"]> extends never ? true : never = true;

// Screenshot pagination is a plain wire DTO, never an import of Worker implementations.
type ConsoleArtifactPage = import("./replayHistory").BrowserArtifactPageResponse;
type WorkerArtifactPage = import("../../../../workers/api/src/lib/browser-artifact-response-types").BrowserArtifactPageResponse;
const _artifactPageHasNoInventedFields: Extra<ConsoleArtifactPage, WorkerArtifactPage> extends never ? true : never = true;
const _artifactPageAcceptsTheProducer: ConsoleArtifactPage = {} as WorkerArtifactPage;
