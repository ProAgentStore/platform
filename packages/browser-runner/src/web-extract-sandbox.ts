import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { BrowserContext, Page } from "playwright";
import { ELEMENT_PROBE_FN, type ElementFacts } from "./commit-guard.js";

/**
 * The runner half of the `web.extract` sandbox (#1751).
 *
 * `web.extract` runs without a per-run approval because it cannot do harm, and the cloud enforces
 * that first (`workers/api/src/lib/web-extract/sandbox.ts`). This is the SECOND wall, at the runner's
 * own tool boundary, because the runner is the party that actually touches the owner's machine and
 * network: a bug or a compromise upstream must not be able to turn a read-only lookup into a click on
 * a form, a typed value, a download, or a request to the owner's router.
 *
 * Three rules, none of them about any website:
 *  - TOOLS: only the reading tools below, and `browser_click` only on a link;
 *  - NETWORK: only public http(s) hosts — every request the page makes, redirects included, is
 *    checked before it leaves (literal private/loopback/link-local/metadata addresses, and names that
 *    RESOLVE to one); nothing but http(s), plus inert `data:`/`blob:`/`about:`, is allowed;
 *  - NO DOWNLOADS: a download the page starts is cancelled.
 *
 * The profile rule — a fresh throwaway profile, never the seeded real-Chrome copy — is enforced where
 * the browser is launched (`BrowserSessions`, profile policy `ephemeral`), and checked again by the
 * runner before it will act for this task type.
 */
export { WEB_EXTRACT_TASK_TYPE } from "./task-types.js";

/** The browser tools a `web.extract` run may call. Everything else is refused, including every tool added later. */
export const WEB_EXTRACT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
	"browser_navigate",
	"browser_navigate_back",
	"browser_snapshot",
	"browser_wait_for",
	"browser_take_screenshot",
	"browser_click",
]);

/** The action kinds the runner will take for this task type (the cloud sends the same four). */
export const WEB_EXTRACT_ALLOWED_ACTIONS: ReadonlySet<string> = new Set(["navigate", "click", "scroll", "wait"]);

function privateV4(o: number[]): boolean {
	const [a, b] = o;
	return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** True for an address (literal) that is not on the public internet. */
export function isPrivateAddress(raw: string): boolean {
	let host = raw.toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const kind = isIP(host);
	if (kind === 4) return privateV4(host.split(".").map(Number));
	if (kind === 6) {
		const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return privateV4(mapped[1].split(".").map(Number));
		return host === "::" || host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:");
	}
	return false;
}

/** Why this URL may not be opened by a `web.extract` run, or null. Literal checks only — see {@link resolvesPrivate}. */
export function publicWebUrlProblem(raw: string): string | null {
	let url: URL;
	try { url = new URL(raw); } catch { return "BLOCKED by the runner — not a valid URL."; }
	if (url.protocol !== "http:" && url.protocol !== "https:") return "BLOCKED by the runner — a read-only lookup may open only http(s) pages.";
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local") || isPrivateAddress(host)) {
		return "BLOCKED by the runner — a read-only lookup may not open private, loopback, link-local or metadata addresses.";
	}
	return null;
}

const resolved = new Map<string, { at: number; priv: boolean }>();
/** True when a public-looking NAME resolves to a private address. A name that does not resolve is left to the browser to fail on. */
export async function resolvesPrivate(host: string, now = Date.now()): Promise<boolean> {
	const key = host.toLowerCase();
	const hit = resolved.get(key);
	if (hit && now - hit.at < 60_000) return hit.priv;
	let priv = false;
	if (!isIP(key.replace(/^\[|\]$/g, ""))) {
		try { priv = (await lookup(key, { all: true })).some((a) => isPrivateAddress(a.address)); } catch { priv = false; }
	}
	if (resolved.size > 500) resolved.clear();
	resolved.set(key, { at: now, priv });
	return priv;
}

type Probe = <T>(args: Record<string, unknown>) => Promise<T | null>;

/** Why a tool call is refused for a `web.extract` run, or null. `internal` calls are the runner's own fixed probes. */
export async function webExtractToolRefusal(name: string, args: Record<string, unknown>, probe: Probe, internal: boolean): Promise<string | null> {
	if (internal && name === "browser_evaluate") return null;
	// McpRuntime.selectPage's own tab-registry setup (#1761): list, then select. Never `new`/`close`, never the model.
	if (internal && name === "browser_tabs" && (args.action === "list" || args.action === "select")) return null;
	if (!WEB_EXTRACT_ALLOWED_TOOLS.has(name)) return "BLOCKED by the runner — a read-only lookup cannot use this browser tool.";
	if (name === "browser_navigate") return publicWebUrlProblem(String(args.url ?? ""));
	if (name === "browser_click") {
		const target = args.target ?? args.ref;
		const facts = typeof target === "string" ? await probe<ElementFacts>({ target, element: String(args.element ?? "link"), function: ELEMENT_PROBE_FN }) : null;
		const isLink = !!facts && !facts.submits && (facts.tag === "a" || facts.role === "link") && facts.role !== "button";
		return isLink ? null : "BLOCKED by the runner — a read-only lookup may only follow links.";
	}
	return null;
}

/** What the sandbox needs of the connect-time proxy (web-extract-proxy.ts): arm it and say where refusals go. */
export interface GuardProxyHandle { arm(on: boolean, report: (message: string, data: Record<string, unknown>) => void): void }
const proxies = new WeakMap<BrowserContext, GuardProxyHandle>();
/** Called where the browser is launched: this context sends every connection through the proxy. */
export function registerGuardProxy(context: BrowserContext, proxy: GuardProxyHandle): void { proxies.set(context, proxy); }

type Report = (message: string, data: Record<string, unknown>) => void;
interface GuardState { on: boolean; report: Report }
const guards = new WeakMap<BrowserContext, GuardState>();

/**
 * Arm or disarm the network and download guard on a context. Installed once per context; `on` says
 * whether the task driving it right now is a `web.extract` run, so an ordinary task sharing the same
 * ephemeral session is not constrained by it.
 *
 * Two layers (#1753). The route below refuses what is wrong by name or literal address before it
 * leaves, and records why. It cannot see the address the browser finally connects to, so every
 * connection ALSO goes through the context's own proxy, which resolves the name once, checks that
 * address and connects to it — DNS rebinding, redirects, sub-resources, fetch/XHR and WebSocket
 * upgrades alike. A guarded run on a context with no such proxy fails closed.
 */
export async function setWebExtractGuard(context: BrowserContext, on: boolean, report: Report = () => undefined): Promise<void> {
	const proxy = proxies.get(context);
	if (on && !proxy) throw new Error("BLOCKED by the runner — this browser has no connection-time network guard, so a read-only lookup will not run in it.");
	proxy?.arm(on, report);
	let state = guards.get(context);
	if (!state) {
		const fresh: GuardState = { on, report };
		state = fresh;
		guards.set(context, fresh);
		await context.route("**/*", async (route) => {
			if (!fresh.on) return route.continue();
			const request = route.request();
			const url = request.url();
			if (/^(?:data|blob|about):/i.test(url)) return route.continue();
			let problem = publicWebUrlProblem(url);
			if (!problem && (await resolvesPrivate(new URL(url).hostname))) problem = "BLOCKED by the runner — this name resolves to a private address.";
			if (!problem) return route.continue();
			const target = new URL(url, "http://invalid.invalid").host || "a non-http(s) address";
			fresh.report(`Blocked a request to ${target}: ${problem}`, { host: target, resourceType: request.resourceType?.() });
			return route.abort("blockedbyclient");
		});
		const cancelDownloads = (page: Page) => { page.on("download", (download) => { if (fresh.on) void download.cancel().catch(() => undefined); }); };
		context.pages().forEach(cancelDownloads);
		context.on("page", cancelDownloads);
	}
	state.on = on;
	state.report = report;
}

/**
 * Why this browser may not run a `web.extract` lookup, or null (#1759). Chromium only: WebKit on macOS does not send loopback
 * traffic through the connect-time proxy, so the guard would not hold there, and Firefox is not covered either.
 */
export function webExtractEngineProblem(engine: string | undefined, launch?: { active: boolean; browserType: string }): string | null {
	if (engine === "firefox" || engine === "webkit" || (launch?.active && launch.browserType !== "chromium")) return "BLOCKED by the runner — a web.extract lookup runs only on Chromium, never WebKit or Firefox.";
	return null;
}
