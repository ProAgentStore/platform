import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchRunnerBrowser } from "./browser-launch.js";
import { ensureTestChromiumInstalled } from "./test-chromium.js";

/**
 * `web.extract` always runs on the `ephemeral` profile policy (the cloud sends it on every dispatch,
 * and the runner refuses the task otherwise). This pins what that policy MEANS on a real browser:
 * a new, empty profile every launch — no cookies carried over, and nothing copied from the owner's
 * own Chrome even when the opt-in real-profile mode is switched on (#1751).
 */
describe("web.extract browser profile: fresh, throwaway, never the owner's (#1751)", () => {
	let root: string;
	let fakeChrome: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pags-webx-profile-"));
		// A stand-in for the owner's everyday Chrome profile, with a marker file that must never be copied.
		fakeChrome = join(root, "chrome-user-data");
		mkdirSync(join(fakeChrome, "Default"), { recursive: true });
		writeFileSync(join(fakeChrome, "Default", "Cookies"), "owner-session-cookie");
		writeFileSync(join(fakeChrome, "Local State"), "{}");
		vi.stubEnv("PAGS_RUNNER_REAL_PROFILE", "1");
		vi.stubEnv("PAGS_RUNNER_CHROME_USER_DATA_DIR", fakeChrome);
		ensureTestChromiumInstalled();
	});
	afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

	const launch = () => launchRunnerBrowser({ headless: true, engine: "chromium", profilePolicy: "ephemeral", preference: "default", profileRoot: join(root, "agent"), legacy: { rootDir: root, instanceDir: join(root, "instance") } });

	it("starts every run in a new profile with no cookies, and removes it afterwards", async () => {
		const first = await launch();
		let firstDir: string;
		try {
			firstDir = first.profileDir;
			await first.context.addCookies([{ name: "session", value: "secret", url: "https://example.com/" }]);
			expect((await first.context.cookies("https://example.com/")).map((c) => c.name)).toEqual(["session"]);
		} finally { await first.stop(); }
		expect(existsSync(firstDir)).toBe(false);

		const second = await launch();
		try {
			expect(second.profileDir).not.toBe(firstDir);
			expect(await second.context.cookies("https://example.com/")).toEqual([]);
		} finally { await second.stop(); }
	}, 120_000);

	it("never seeds from the owner's Chrome profile, even with real-profile mode on", async () => {
		const run = await launch();
		try {
			expect(run.receipt).toMatchObject({ profilePolicy: "ephemeral", profileSource: "managed" });
			const files = readdirSync(run.profileDir, { recursive: true }).map(String);
			expect(files.some((f) => f.includes("real-profile-copy"))).toBe(false);
			const cookies = join(run.profileDir, "Default", "Cookies");
			expect(existsSync(cookies) ? readFileSync(cookies).includes("owner-session-cookie") : false).toBe(false);
			expect(existsSync(join(root, "instance", "real-profile-copy"))).toBe(false);
		} finally { await run.stop(); }
	}, 120_000);
});
