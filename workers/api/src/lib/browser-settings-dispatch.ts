import { listWebsiteDomainDecisions } from "./website-access.js";
import { websiteAccessRunnerProblem, type BrowserWebsiteAccess, type BrowserWebsiteAccessWire } from "./browser-website-policy.js";
import { screenshotBlurRunnerProblem, taskScreenshotSettings } from "./browser-screenshots.js";
import type { Env } from "../types.js";
import { compareVersions } from "./machine-capability-compat.js";
import { BROWSER_SETTINGS_MIN_CLI, readBrowserSettings } from "./browser-settings.js";
import type { BrowserMode } from "./browser-mode.js";
import type { BrowserEngine, BrowserProfilePolicy } from "./browser-settings.js";
import { WEB_EXTRACT_TASK_TYPE } from "./web-extract/constants.js";
import { isWebExtractRun } from "./web-extract/store.js";

export interface BrowserDispatchSettings { browserMode?: BrowserMode; browserEngine?: BrowserEngine; browserProfilePolicy?: BrowserProfilePolicy; browserWebsiteAccess?: BrowserWebsiteAccessWire }

/** Only browser-bearing dispatches read the setting. The cloud supplies it, never model input. */
export function browserModePath(path: string, body?: unknown): boolean {
	const route = path.split("?")[0] ?? path;
	const type = body && typeof body === "object" ? (body as { type?: unknown }).type : undefined;
	return /^\/tasks\/[^/]+\/(?:approve|website-access-resume)$/.test(route) || /^\/(?:browser|local-browser|local-apply|takeover)(?:\/|$)/.test(route)
		|| (route === "/tasks" && ["browser.open", "browser.task", "job.apply_agent", "local_browser.research", "local_browser.apply", WEB_EXTRACT_TASK_TYPE].includes(String(type)));
}

/**
 * Is this dispatch part of a `web.extract` run (#1751)? Decided from the cloud's own records: the
 * task type on creation, the owner-scoped run row afterwards. Never from anything the model sent.
 */
async function isWebExtractDispatch(env: Env, instanceId: string, uid: string, path: string, body?: unknown): Promise<boolean> {
	const route = path.split("?")[0] ?? path;
	const fields = body && typeof body === "object" ? body as { type?: unknown; taskId?: unknown } : {};
	if (route === "/tasks") return fields.type === WEB_EXTRACT_TASK_TYPE;
	if (/^\/browser\//.test(route) && typeof fields.taskId === "string" && fields.taskId) return isWebExtractRun(env, instanceId, uid, fields.taskId);
	return false;
}

/** Starts need support; observing, completing, or resuming an existing run must remain possible. */
function startsBrowserSession(path: string, body?: unknown): boolean {
	const route = (path.split("?")[0] ?? path).replace(/\/$/, "");
	if (route === "/tasks") return browserModePath(route, body);
	if (/^\/tasks\/[^/]+\/approve$/.test(route)) return true;
	if (["/local-browser/run", "/local-apply/run", "/local-apply/preflight", "/local-apply/sign-in", "/local-apply/reconciliation/run"].includes(route)) return true;
	const taskId = body && typeof body === "object" ? (body as { taskId?: unknown }).taskId : undefined;
	return /^\/browser\/(act|snapshot)$/.test(route) && !(typeof taskId === "string" && taskId.length > 0);
}

/** Old runners ignore this wire field. Refuse explicit configuration before it can silently lose. */
export async function browserSettingsForDispatch(env: Env, instanceId: string, uid: string, path: string, node?: string | null, registeredVersion?: string | null, body?: unknown): Promise<BrowserDispatchSettings> {
	if (!browserModePath(path, body)) return {};
	const approval = /^\/tasks\/([^/]+)\/approve$/.exec(path.split("?")[0] ?? path);
	const approvalTask = approval ? await env.DB.prepare("SELECT type, payload FROM instance_runtime_tasks WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3").bind(decodeURIComponent(approval[1]), instanceId, uid).first<{ type: string; payload?: string }>() : null;
	let approvalInput: Record<string, unknown> = {};
	if (approvalTask?.type === "browser.open" && approvalTask.payload) {
		try { approvalInput = (JSON.parse(approvalTask.payload) as { input?: Record<string, unknown> }).input ?? {}; } catch { /* Legacy defaults remain blurred. */ }
	}
	// The run's frozen owner value, never re-read from a setting that may change mid-run.
	const captureBody = body && typeof body === "object" ? body as Record<string, unknown> : {};
	const captureInput = approval ? approvalInput : captureBody.input && typeof captureBody.input === "object" ? captureBody.input as Record<string, unknown> : {};
	const capturePolicy = captureBody.policy && typeof captureBody.policy === "object" ? captureBody.policy as Record<string, unknown> : {};
	const wantsUnblurred = captureBody.blurFormFields === false || captureInput.blurFormFields === false || capturePolicy.blurFormFields === false;
	const captureEnabled = captureBody.screenshot !== false && captureInput.screenshots !== false && capturePolicy.screenshots !== false;
	const existingHandoff = path === "/browser/handoff" && typeof captureBody.taskId === "string" ? await taskScreenshotSettings(env, instanceId, uid, captureBody.taskId) : null;
	if ((startsBrowserSession(path, body) || (path === "/browser/handoff" && !existingHandoff)) && captureEnabled && wantsUnblurred) {
		const version = registeredVersion === undefined ? await browserRunnerVersion(env, instanceId, uid, node) : registeredVersion;
		const problem = screenshotBlurRunnerProblem(false, version, node);
		if (problem) throw new Error(problem);
	}
	const settings = await readBrowserSettings(env, instanceId, uid);
	// A web.extract run ALWAYS gets a fresh throwaway profile, whatever the instance is set to: never the
	// seeded copy of the owner's Chrome, never a persistent one (#1751). Decided by the cloud, per dispatch.
	const sandboxed = await isWebExtractDispatch(env, instanceId, uid, path, body);
	const { mode, websiteAccess } = settings.effective;
	// ...and always Chromium, whatever the instance's engine is set to: the connect-time network guard does not hold on WebKit (loopback bypasses the proxy on macOS) and Firefox is not covered (#1759).
	const engine = sandboxed ? "chromium" as const : settings.effective.engine;
	const profile = sandboxed ? "ephemeral" as const : settings.effective.profile;
	const requiredCli = sandboxed && compareVersions(settings.requiredCli, BROWSER_SETTINGS_MIN_CLI) < 0 ? BROWSER_SETTINGS_MIN_CLI : settings.requiredCli;
	const websiteWire = await withWebsiteDecisions(env, uid, instanceId, websiteAccess);
	const wire: BrowserDispatchSettings = { ...(mode ? { browserMode: mode } : {}), ...(engine ? { browserEngine: engine } : {}), ...(profile ? { browserProfilePolicy: profile } : {}), ...(websiteWire ? { browserWebsiteAccess: websiteWire } : {}) };
	// Explicit website policy must bind existing tasks too; an old runner would ignore it.
	if (websiteWire && ((path.endsWith("/sign-in/end") && captureBody.complete === true) || startsBrowserSession(path, body) || /^\/tasks\/[^/]+\/website-access-resume$/.test(path) || /\/(?:act|snapshot|resume|input|navigate|approve|handoff|start|frame)(?:\/|$)/.test(path))) {
		const version = registeredVersion === undefined ? await browserRunnerVersion(env, instanceId, uid, node) : registeredVersion;
		const problem = websiteAccessRunnerProblem(websiteWire, version, node);
		if (problem) throw new Error(problem);
	}
	if (!mode && !engine && !profile) return wire;
	if (!startsBrowserSession(path, body)) return wire;
	if (approvalTask && approvalTask.type !== "browser.open") return wire;

	const version = registeredVersion === undefined ? await browserRunnerVersion(env, instanceId, uid, node) : registeredVersion;
	if (!version || !/^v?\d+\.\d+\.\d+(?:[-+].*)?$/.test(version.trim()) || compareVersions(version.trim(), requiredCli) < 0) {
		throw new Error(`Browser ${engine || profile ? "settings" : `mode ${mode}`} requires CLI ${requiredCli} or newer on ${node || "this instance's runner"}; registered version is ${version || "unknown"}. Update the runner before starting a browser session, or clear the explicit browser settings to use its launch default.`);
	}
	return wire;
}

export async function browserRunnerVersion(env: Env, instanceId: string, uid: string, node?: string | null): Promise<string | null> {
	const row = await (node
		? env.DB.prepare("SELECT runner_version FROM instance_runtime_nodes WHERE instance_id = ?1 AND user_id = ?2 AND runner_node = ?3").bind(instanceId, uid, node)
		: env.DB.prepare("SELECT runner_version FROM instance_runtimes WHERE instance_id = ?1 AND user_id = ?2").bind(instanceId, uid)
	).first<{ runner_version: string | null }>();
	return row?.runner_version ?? null;
}

/** Attach only this owner's saved decisions; model-supplied remembered hosts are never read. */
export async function withWebsiteDecisions(env: Env, uid: string, instanceId: string, access: BrowserWebsiteAccess | null | undefined): Promise<BrowserWebsiteAccessWire | undefined> {
	if (!access) return undefined;
	if (access.mode !== "ask_once") return { mode: access.mode, domains: access.domains };
	const decisions = await listWebsiteDomainDecisions(env, uid, instanceId);
	return { ...access, rememberedDomains: decisions.filter((d) => d.decision === "allow").map((d) => d.hostname), deniedDomains: decisions.filter((d) => d.decision === "deny").map((d) => d.hostname) };
}

export async function websiteAccessForInstance(env: Env, uid: string, instanceId: string): Promise<BrowserWebsiteAccessWire | undefined> {
	return withWebsiteDecisions(env, uid, instanceId, (await readBrowserSettings(env, instanceId, uid)).effective.websiteAccess);
}
