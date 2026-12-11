import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalRunner } from "./runner.js";
import { ensureTestChromiumInstalled } from "./test-chromium.js";

/**
 * #1761 end to end: a `web.extract` snapshot runs through the REAL `McpRuntime.selectPage` (its own
 * internal browser_tabs list + select) with the sandbox armed, in a real Chromium with the real
 * connect-time proxy. The #1751 tests stubbed the browser runtime, so this path never met the sandbox.
 */
describe("web.extract snapshot through the real McpRuntime with the sandbox armed (#1761)", () => {
	let dir: string;
	let runner: LocalRunner;
	beforeEach(() => {
		ensureTestChromiumInstalled();
		dir = mkdtempSync(join(tmpdir(), "pags-webx-snap-"));
		runner = new LocalRunner({ host: "127.0.0.1", port: 0, dataDir: dir, headless: true });
	});
	afterEach(async () => { await runner.close(); rmSync(dir, { recursive: true, force: true }); });

	it("returns a snapshot instead of failing to initialise the tab registry, and still refuses a model-issued browser_tabs", async () => {
		const settings = { engine: "chromium", profilePolicy: "ephemeral" };
		const task = await runner.browsers.run("agent", "headless", true, async () => runner.createTask({ type: "web.extract", input: { instruction: "x" } }), true, settings);
		const snap = await runner.browsers.run("agent", "headless", false, () => runner.browserSnapshot(task.id), true, settings);
		expect(snap.url).toBe("about:blank");
		expect(typeof snap.snapshot).toBe("string");

		const mcp = await runner.browsers.run("agent", "headless", false, async () => (runner as unknown as { getMcp(): Promise<{ callTool(n: string, a: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text?: string }> }> }> }).getMcp(), true, settings);
		const refused = await mcp.callTool("browser_tabs", { action: "list" });
		expect(refused.isError).toBe(true);
		expect(refused.content[0]?.text).toMatch(/BLOCKED by the runner/);
	}, 120_000);

	it("reads a picked element's innerText, keeping <br> as a line break, and null for a ref that is gone (#1782)", async () => {
		const settings = { engine: "chromium", profilePolicy: "ephemeral" };
		const task = await runner.browsers.run("agent", "headless", true, async () => runner.createTask({ type: "web.extract", input: { instruction: "x" } }), true, settings);
		const out = await runner.browsers.run("agent", "headless", false, async () => {
			const page = await (runner as unknown as { getActivePage(): Promise<{ setContent(h: string): Promise<void> }> }).getActivePage();
			await page.setContent("<main><p>line one<br>line two</p></main>");
			const snap = await runner.browserSnapshot(task.id);
			const ref = /paragraph \[ref=(e\d+)\]/.exec(snap.snapshot)?.[1];
			return { ref, read: await runner.browserReadText(task.id, [ref, "e9999"].filter(Boolean)) };
		}, true, settings);
		expect(out.ref).toBeTruthy();
		expect(out.read.texts).toEqual(["line one\nline two", null]);
	}, 120_000);

	it("refuses to read for a task that is not a web.extract lookup", async () => {
		await expect(runner.browserReadText(undefined, ["e1"])).rejects.toThrow(/only available to a web.extract task/);
	});
});
