import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext } from "playwright";
import { LocalRunner } from "./runner.js";
import { WORKFLOW_DRIVEN_TASKS } from "./task-types.js";
import { isPrivateAddress, publicWebUrlProblem, resolvesPrivate, registerGuardProxy, setWebExtractGuard, WEB_EXTRACT_ALLOWED_TOOLS, webExtractToolRefusal } from "./web-extract-sandbox.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async (host: string) => (host === "rebind.example.test" ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }])) }));

const noProbe = async <T>() => null as T | null;

describe("web.extract runner sandbox: network (#1751)", () => {
	it("refuses private, loopback, link-local, metadata and non-http(s) URLs", () => {
		for (const url of ["http://127.0.0.1/", "http://127.1/", "http://localhost/", "http://a.localhost/", "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/", "http://10.1.2.3/", "http://192.168.0.1/", "http://172.20.0.1/", "http://100.64.0.1/", "http://[::1]/", "http://[fe80::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "file:///etc/passwd", "ftp://example.com/", "chrome://settings", "javascript:alert(1)", "about:blank", "nonsense"]) {
			expect(publicWebUrlProblem(url), url).toMatch(/BLOCKED by the runner/);
		}
		for (const url of ["https://example.com/", "http://example.org:8080/x?y=z", "https://93.184.216.34/"]) expect(publicWebUrlProblem(url), url).toBeNull();
	});

	it("classifies literal addresses", () => {
		expect(isPrivateAddress("10.0.0.1")).toBe(true);
		expect(isPrivateAddress("[::1]")).toBe(true);
		expect(isPrivateAddress("93.184.216.34")).toBe(false);
		expect(isPrivateAddress("example.com")).toBe(false);
	});

	it("also refuses a public-looking name that RESOLVES to a private address", async () => {
		expect(await resolvesPrivate("rebind.example.test")).toBe(true);
		expect(await resolvesPrivate("example.com")).toBe(false);
	});

	it("fails closed when the context has no connection-time proxy", async () => {
		const bare = { route: async () => undefined, pages: () => [], on: () => undefined } as unknown as BrowserContext;
		await expect(setWebExtractGuard(bare, true)).rejects.toThrow(/no connection-time network guard/);
		await expect(setWebExtractGuard(bare, false)).resolves.toBeUndefined();
	});

	it("aborts every request to a private host while armed (redirects and sub-resources included), allows public ones, and cancels downloads", async () => {
		let handler: (route: unknown) => Promise<unknown> = async () => undefined;
		const pageHandlers = new Map<string, (arg: unknown) => void>();
		const page = { on: (event: string, fn: (arg: unknown) => void) => pageHandlers.set(event, fn) };
		let onPage: (p: typeof page) => void = () => undefined;
		const context = { route: async (_glob: string, fn: typeof handler) => { handler = fn; }, pages: () => [page], on: (_e: string, fn: typeof onPage) => { onPage = fn; } } as unknown as BrowserContext;
		const armed: boolean[] = [];
		registerGuardProxy(context, { arm: (on) => { armed.push(on); } });
		const route = (url: string) => ({ request: () => ({ url: () => url }), abort: vi.fn(async () => undefined), continue: vi.fn(async () => undefined) });

		const reported: string[] = [];
		await setWebExtractGuard(context, true, (message) => reported.push(message));
		expect(armed).toEqual([true]);
		for (const url of ["http://127.0.0.1:8080/", "http://169.254.169.254/", "http://rebind.example.test/", "file:///etc/hosts", "ftp://example.com/"]) {
			const r = route(url);
			await handler(r);
			expect(r.abort, url).toHaveBeenCalledWith("blockedbyclient");
			expect(r.continue, url).not.toHaveBeenCalled();
		}
		for (const url of ["https://example.com/", "http://example.org/a", "data:text/plain,hi", "blob:https://example.com/id"]) {
			const r = route(url);
			await handler(r);
			expect(r.continue, url).toHaveBeenCalled();
		}
		expect(reported).toHaveLength(5); // every refusal is reported, for the run timeline
		expect(reported[0]).toMatch(/127\.0\.0\.1:8080/);
		const cancel = vi.fn(async () => undefined);
		pageHandlers.get("download")?.({ cancel });
		expect(cancel).toHaveBeenCalled();
		onPage(page); // a new tab is guarded too

		// Disarmed: an ordinary task sharing the session is left alone.
		await setWebExtractGuard(context, false);
		const local = route("http://127.0.0.1/");
		await handler(local);
		expect(local.continue).toHaveBeenCalled();
		const noCancel = vi.fn(async () => undefined);
		pageHandlers.get("download")?.({ cancel: noCancel });
		expect(noCancel).not.toHaveBeenCalled();
	});
});

describe("web.extract runner sandbox: tools (#1751)", () => {
	it("allows only the reading tools", () => {
		expect([...WEB_EXTRACT_ALLOWED_TOOLS].sort()).toEqual(["browser_click", "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_take_screenshot", "browser_wait_for"]);
	});

	it("refuses every other browser tool, including ones added later", async () => {
		for (const tool of ["browser_type", "browser_fill_form", "browser_select_option", "browser_press_key", "browser_file_upload", "browser_drop", "browser_drag", "browser_hover", "browser_handle_dialog", "browser_tabs", "browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_close", "browser_resize", "browser_console_messages", "browser_network_requests", "browser_pdf_save", "browser_some_future_tool"]) {
			expect(await webExtractToolRefusal(tool, { url: "https://example.com", text: "x", target: "e1" }, noProbe, false), tool).toMatch(/BLOCKED by the runner/);
		}
		// The runner's own fixed probes (internal) still work.
		expect(await webExtractToolRefusal("browser_evaluate", {}, noProbe, true)).toBeNull();
		expect(await webExtractToolRefusal("browser_type", {}, noProbe, true)).toMatch(/BLOCKED/);
	});

	it("allows only the runner's own internal browser_tabs list/select (#1761)", async () => {
		expect(await webExtractToolRefusal("browser_tabs", { action: "list" }, noProbe, true)).toBeNull();
		expect(await webExtractToolRefusal("browser_tabs", { action: "select", index: 0 }, noProbe, true)).toBeNull();
		for (const action of ["new", "close", "", undefined]) expect(await webExtractToolRefusal("browser_tabs", { action, index: 0 }, noProbe, true), String(action)).toMatch(/BLOCKED/);
		expect(await webExtractToolRefusal("browser_tabs", {}, noProbe, true)).toMatch(/BLOCKED/);
		for (const action of ["list", "select", "new", "close"]) expect(await webExtractToolRefusal("browser_tabs", { action, index: 0 }, noProbe, false), action).toMatch(/BLOCKED/);
	});

	it("navigation is public-only at the tool boundary", async () => {
		expect(await webExtractToolRefusal("browser_navigate", { url: "http://127.0.0.1/" }, noProbe, false)).toMatch(/BLOCKED/);
		expect(await webExtractToolRefusal("browser_navigate", { url: "https://example.com/" }, noProbe, false)).toBeNull();
		expect(await webExtractToolRefusal("browser_snapshot", {}, noProbe, false)).toBeNull();
	});

	it("click: links only, judged from the live element, never a submit control, field or button", async () => {
		const as = (facts: Record<string, unknown> | null) => async <T>() => facts as T | null;
		const click = (facts: Record<string, unknown> | null) => webExtractToolRefusal("browser_click", { target: "e1", element: "x" }, as(facts), false);
		expect(await click({ tag: "a", role: "", type: "", submits: false, method: "", name: "Next" })).toBeNull();
		expect(await click({ tag: "div", role: "link", type: "", submits: false, method: "", name: "Next" })).toBeNull();
		expect(await click({ tag: "button", role: "", type: "submit", submits: true, method: "post", name: "Subscribe" })).toMatch(/only follow links/);
		expect(await click({ tag: "input", role: "", type: "text", submits: false, method: "", name: "q" })).toMatch(/only follow links/);
		expect(await click({ tag: "a", role: "button", type: "", submits: false, method: "", name: "Do it" })).toMatch(/only follow links/);
		expect(await click({ tag: "a", role: "", type: "", submits: true, method: "post", name: "x" })).toMatch(/only follow links/);
		expect(await click(null)).toMatch(/only follow links/); // unverifiable is refused
		expect(await webExtractToolRefusal("browser_click", {}, as({ tag: "a" }), false)).toMatch(/only follow links/); // no target
	});
});

describe("web.extract in the runner: fresh profile, task type (#1751)", () => {
	let dir: string;
	let runner: LocalRunner;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pags-webx-"));
		runner = new LocalRunner({ host: "127.0.0.1", port: 0, dataDir: dir, headless: true });
	});
	afterEach(async () => { await runner.close(); rmSync(dir, { recursive: true, force: true }); });

	it("advertises the task type and treats it as workflow-driven", () => {
		expect(runner.capabilities().taskTypes).toContain("web.extract");
		expect(runner.capabilities().capabilities).toContain("web.extract.netguard"); // #1759: what the API requires before it starts a lookup
		expect(WORKFLOW_DRIVEN_TASKS.has("web.extract")).toBe(true);
	});

	it("never runs on WebKit or Firefox, whatever engine the session was told to use (#1759)", async () => {
		const create = (engine: string) => runner.browsers.run("agent", "headless", true, async () => runner.createTask({ type: "web.extract", input: { instruction: "x" } }), true, { engine, profilePolicy: "ephemeral" });
		await expect(create("webkit")).rejects.toThrow(/only on Chromium/);
		await expect(create("firefox")).rejects.toThrow(/only on Chromium/);
		await expect(create("chromium")).resolves.toMatchObject({ type: "web.extract" });
	});

	it("refuses to create the task unless the browser session was told to use a fresh throwaway profile", async () => {
		const create = (settings: { profilePolicy?: unknown }) => runner.browsers.run("agent", "headless", true, async () => runner.createTask({ type: "web.extract", input: { instruction: "x" } }), true, settings);
		await expect(create({})).rejects.toThrow(/fresh throwaway browser profile/);
		await expect(create({ profilePolicy: "persistent" })).rejects.toThrow(/fresh throwaway browser profile/);
		const task = await create({ profilePolicy: "ephemeral" });
		expect(task).toMatchObject({ type: "web.extract", status: "running", requiresApproval: false });
	});

	it("takes no non-read action and opens no private address, before any browser is touched", async () => {
		const task = await runner.browsers.run("agent", "headless", true, async () => runner.createTask({ type: "web.extract", input: {} }), true, { profilePolicy: "ephemeral" });
		const act = (action: Record<string, unknown>, settings: { profilePolicy?: unknown }) => runner.browsers.run("agent", "headless", false, () => runner.browserAct(action as never, undefined, undefined, task.id), true, settings);
		for (const action of [{ action: "type", ref: "e1", text: "x" }, { action: "key", key: "Enter" }, { action: "upload", ref: "e1" }, { action: "select", ref: "e1", text: "x" }, { action: "check", ref: "e1" }]) {
			await expect(act(action, { profilePolicy: "ephemeral" }), String(action.action)).rejects.toThrow(/BLOCKED by the runner/);
		}
		await expect(act({ action: "navigate", url: "http://169.254.169.254/" }, { profilePolicy: "ephemeral" })).rejects.toThrow(/BLOCKED by the runner/);
		await expect(act({ action: "navigate", url: "file:///etc/passwd" }, { profilePolicy: "ephemeral" })).rejects.toThrow(/BLOCKED by the runner/);
	});
});
