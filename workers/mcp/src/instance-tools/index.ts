import { registerWebExtractDiagnosticTools } from "./web-extract-diagnostics.js";
// Instance-scoped MCP tools — split by group out of the old 2029-LOC monolith (#135), and
// again out of `base.ts` when that grew to 1871 lines and 67 tools (#305). This thin index
// just builds the shared ctx and registers each group; behaviour is identical (same tool
// names, schemas, handlers, surface gating, dispatch order-independent by tool name).
//
// The registrars below are the ONLY way a tool reaches the server, which is what lets
// `contract.test.ts` enumerate the whole instance surface and hold every tool to its scope,
// its confirmation string and its dry-run behaviour — the three properties a file move is
// most likely to lose, and the three nothing else checks.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpEnv } from "../http.js";
import { registerAccountTools } from "./account.js";
import { registerAgentAuthoringTools } from "./agent-authoring.js";
import { registerAgentTaskTools } from "./agent-tasks.js";
import { registerApplicationTools } from "./applications.js";
import { registerApplyTools } from "./apply.js";
import { registerBaseTools } from "./base.js";
import { registerBoardTools } from "./board.js";
import { registerBranchTools } from "./branch-tools.js";
import { registerCodingTools } from "./coding.js";
import { registerCompositionTools } from "./composition.js";
import { registerConnectorAccountTools, registerConnectorGrantTools } from "./connectors.js";
import { registerCalendarTools } from "./calendar.js";
import { registerDiscordTools } from "./discord.js";
import { registerEmailWorkerTools } from "./email-worker.js";
import { registerGmailIdentityTools } from "./gmail-identity.js";
import { registerApprovalTools } from "./approvals.js";
import { registerReleaseNotesTools } from "./release-notes.js";
import { registerGuideTools } from "./guide.js";
import { registerHttpProfileTools } from "./http-profiles.js";
import { registerConsoleLinkTools } from "./console-link.js";
import { registerLocalBrowserTools } from "./local-browser.js";
import { registerBrowserVerificationTools } from "./browser-verification.js";
import { registerBrowserModeTools } from "./browser-mode.js";
import { registerBrowserSettingsTools } from "./browser-settings.js";
import { registerBrowserEvidenceTools } from "./browser-evidence.js";
import { registerWebsiteAccessTools } from "./website-access.js";
import { registerGmailScoutTools } from "./gmail-scout.js";
import { registerCoderBrainTools } from "./coder-brain.js";
import { registerFileReadTools } from "./file-read.js";
import { registerKnowledgeTools } from "./knowledge.js";
import { registerMachineControlTools } from "./machine-control.js";
import { registerMcpConnectionTools } from "./mcp-connections.js";
import { registerObservabilityTools } from "./observability.js";
import { registerRecentTools } from "./recent.js";
import { registerRepoTools } from "./repo.js";
import { registerRuntimeTools } from "./runtime.js";
import { registerSecureInputTools } from "./secure-input.js";
import { registerSettingsTools } from "./settings.js";
import type { InstanceToolsCtx, SafetyResolver, TokenResolver } from "./shared.js";
import { registerStatsTools } from "./stats.js";
import { registerTriggerTools } from "./triggers.js";

export function registerInstanceTools(
	server: McpServer,
	env: McpEnv,
	tokenFor: TokenResolver,
	safetyFor: SafetyResolver,
	/** The console-surface groups the connected user's subscribed agents expose —
	 *  agent-specific tools are gated to these so a user only sees tools for the
	 *  agents they actually have (e.g. a Repo Chat user never sees apply_to_job). */
	groups: Set<string>,
): void {
	const ctx: InstanceToolsCtx = { env, tokenFor, safetyFor, groups };
	// Ungated — every subscriber gets these, whatever agent they run.
	registerBaseTools(server, ctx);
	registerRuntimeTools(server, ctx);
	registerMachineControlTools(server, ctx);
	// Branches in a repo's checkout on the machine that holds it (#1700): inventory, preview, integrate, delete.
	registerBranchTools(server, ctx);
	registerKnowledgeTools(server, ctx);
	registerFileReadTools(server, ctx);
	registerObservabilityTools(server, ctx);
	// The per-instance connection guide (#772) — ungated: the discovery problem it solves
	// belongs to every agent type, not only the ones with a console surface.
	registerGuideTools(server, ctx);
	registerConsoleLinkTools(server, ctx); // a precise console URL to hand the owner (#938)
	// Local CLI browser research (#945) — ungated; the API 409s an agent of another runtime.
	registerLocalBrowserTools(server, ctx);
	registerBrowserVerificationTools(server, ctx);
	registerBrowserModeTools(server, ctx);
	registerBrowserSettingsTools(server, ctx);
	registerWebsiteAccessTools(server, ctx);
	registerBrowserEvidenceTools(server, ctx);
	registerWebExtractDiagnosticTools(server, ctx);
	registerGmailScoutTools(server, ctx);
	registerCoderBrainTools(server, ctx);
	registerApplicationTools(server, ctx);
	// "What was I working on?" (#787) — ungated for the same reason as the guide: the question
	// belongs to every agent type, and the run lookup answers for every instance.
	registerRecentTools(server, ctx);
	registerBoardTools(server, ctx);
	// The agent's OWN standing tasks — DO state rendered into its prompt, deliberately a
	// separate registrar from the runtime board above so the two task stores stay told apart.
	registerAgentTaskTools(server, ctx);
	// The creator side of an agent TEMPLATE, read as its owner (#613). Its own registrar rather
	// than joining `create_agent`/`update_agent` in index.ts: that file is the server bootstrap
	// and is pinned, and these six are one topic — what a creator authored, as opposed to what
	// the catalogue advertises. The contract table's group column is what keeps that seam visible.
	registerAgentAuthoringTools(server, ctx);
	registerSettingsTools(server, ctx);
	registerTriggerTools(server, ctx);
	registerCompositionTools(server, ctx);
	registerAccountTools(server, ctx);
	registerConnectorGrantTools(server, ctx);
	// Which of the owner's accounts an instance uses on a multi-account connector (#736).
	registerConnectorAccountTools(server, ctx);
	// PAGS as an MCP CLIENT — the outbound connections an instance makes to someone else's
	// server. Ungated: an outbound connection is config on any instance, not a console surface.
	registerMcpConnectionTools(server, ctx);
	// Secure input / one-time secret handoff (#906) — ungated: every instance may need to receive
	// secrets (Firebase codes, OTPs, passwords) from the owner outside the chat.
	registerSecureInputTools(server, ctx);
	// Named HTTP credential profiles + per-instance bindings (#1123) — ungated: metadata out, secrets never.
	registerHttpProfileTools(server, ctx);
	registerApprovalTools(server, ctx); // the account approval gate: where a held change stands, and the gate settings — no way to approve (#1268)
	registerGmailIdentityTools(server, ctx); // verified per-instance Gmail send-as sender + inbound recipient scope, owner-configured (#1279)
	registerEmailWorkerTools(server, ctx); // manage worker-backed (Cloudflare) mail connections: secure enrollment, pin, identities (#1277)
	registerCalendarTools(server, ctx); // Google Calendar status + per-instance exact-calendar grants (#1313)
	registerDiscordTools(server, ctx); // native Discord bot connect + per-instance channel grants (#1132)
	registerReleaseNotesTools(server, ctx); // release-notes setting + test send, and the Slack bot + per-instance channel grants (#1217)
	registerApplyTools(server, ctx);
	registerRepoTools(server, ctx);
	registerCodingTools(server, ctx);
	// Ungated, like base: every instance can have stats cards (#312).
	registerStatsTools(server, ctx);
}
