import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HeadlessSession } from "./headless.js";

/**
 * #1493 — an engine turn is not replaced by an instruction that merely arrives while it runs.
 * Real child processes (small fake engines), no network. The watchdog timing policy is covered with
 * a controlled process boundary and clock in headless-turn-watchdog.test.ts (#1748).
 */

let dir: string;
let lingerBin: string; // prints which instruction it got, lives 1.5s, exits 0

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pags-busy-"));
	lingerBin = join(dir, "linger.js");
	const arg = `String(process.argv[process.argv.length - 1]).split("\\n").pop()`;
	writeFileSync(lingerBin, `#!/usr/bin/env node\nprocess.stdout.write("started: " + ${arg} + "\\n");\nsetTimeout(() => { process.stdout.write("finished: " + ${arg} + "\\n"); process.exit(0); }, 1500);\n`);
	chmodSync(lingerBin, 0o755);
	// A shebang script is not directly executable on Windows: launch each fake through a .cmd shim there.
	if (process.platform === "win32") {
		writeFileSync(`${lingerBin}.cmd`, `@echo off\r\n"${process.execPath}" "${lingerBin}" %*\r\n`);
		lingerBin += ".cmd";
	}
});
afterAll(() => {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	} catch {
		/* Windows can still hold the directory as a just-killed engine's cwd; the OS temp cleaner owns it then */
	}
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms: number, what: string): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await wait(40);
	}
	throw new Error(`timed out waiting for ${what}`);
}
const session = (id: string, bin: string, extra: Partial<ConstructorParameters<typeof HeadlessSession>[0]> = {}) =>
	new HeadlessSession({ id, workDir: dir, clientType: "codex", command: "codex", bin, ...extra });

describe("a busy engine turn is never replaced by a plain instruction (#1493)", () => {
	it("queues the instruction, says so, leaves the running turn alone, and delivers it when the turn ends", async () => {
		const s = session("queue", lingerBin);
		s.start();
		s.input("first");
		await until(() => s.snapshot().includes("started: first"), 30_000, "the first turn to start");
		s.input("second"); // e.g. the Pilot's "wait for the test run" — an observation, not an interrupt
		expect(s.queuedInstructionCount).toBe(1);
		expect(s.snapshot()).toMatch(/instruction is queued .* the running turn was not interrupted/);
		await wait(300);
		expect(s.snapshot()).not.toMatch(/turn aborted/);
		expect(s.snapshot()).not.toContain("exited with code 143");
		expect(s.snapshot()).not.toContain("started: second"); // not yet: turn one is still running
		expect(s.runState()).toBe("thinking");
		// Turn one finishes untouched, THEN the queued instruction runs.
		await until(() => s.snapshot().includes("finished: first"), 30_000, "the first turn to finish");
		await until(() => s.snapshot().includes("started: second"), 30_000, "the queued instruction to be delivered");
		expect(s.snapshot().indexOf("finished: first")).toBeLessThan(s.snapshot().indexOf("started: second"));
		expect(s.queuedInstructionCount).toBe(0);
		s.stop();
	}, 60_000);

	it("a retry carrying the same input id waits once, and instructions are delivered in order", async () => {
		const s = session("queue-order", lingerBin);
		s.start();
		s.input("a");
		await until(() => s.snapshot().includes("started: a"), 30_000, "turn a");
		s.input("b", { inputId: "in-b" });
		s.input("b", { inputId: "in-b" }); // a lost-reply retry
		s.input("c");
		expect(s.queuedInstructionCount).toBe(2);
		await until(() => s.snapshot().includes("started: c"), 40_000, "turn c");
		const snap = s.snapshot();
		expect(snap.match(/started: b/g)).toHaveLength(1);
		expect(snap.indexOf("started: b")).toBeLessThan(snap.indexOf("started: c"));
		s.stop();
	}, 70_000);

	it("an explicit interrupt still replaces the running turn, and records the abort", async () => {
		const s = session("interrupt", lingerBin);
		s.start();
		s.input("one");
		await until(() => s.snapshot().includes("started: one"), 30_000, "turn one");
		s.input("two", { whenBusy: "interrupt" });
		await until(() => s.snapshot().includes("started: two"), 30_000, "the replacement turn");
		expect(s.snapshot()).toMatch(/turn aborted — a new instruction arrived/);
		expect(s.queuedInstructionCount).toBe(0);
		s.stop();
	}, 60_000);

	it("refuses loudly, without interrupting, once the queue is full", async () => {
		const s = session("queue-full", lingerBin);
		s.start();
		s.input("hold");
		await until(() => s.snapshot().includes("started: hold"), 30_000, "the running turn");
		for (let i = 0; i < 12; i++) s.input(`later ${i}`);
		expect(s.queuedInstructionCount).toBe(8);
		expect(s.snapshot()).toMatch(/was NOT accepted \(nothing was interrupted\)/);
		expect(s.snapshot()).not.toMatch(/turn aborted/);
		s.stop();
		expect(s.queuedInstructionCount).toBe(0); // an ended session delivers nothing
	}, 60_000);
});
