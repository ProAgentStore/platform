import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeadlessSession } from "./headless.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof import("node:child_process")>()), spawn }));

/**
 * #1493, #1748: exercise the real session/watchdog with controlled OS events and time. A real
 * Node fixture can take longer to START than the 700ms silence limit under full-suite load,
 * so waiting for its first byte races the very watchdog being tested. Real process launch,
 * queuing, interruption and termination remain covered by headless-busy-turn/headless tests.
 * No readiness grace is added: the initially silent case pins the existing spawn-time limit.
 */
class EngineProcess extends EventEmitter {
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	// Signalling a process does not make it idle. Only its later close event ends the turn.
	kill = vi.fn(() => true);
	closeKilled(): void {
		this.signalCode = "SIGTERM";
		this.emit("close", null, this.signalCode);
	}
}

let engine: EngineProcess;
let session: HeadlessSession;
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	engine = new EngineProcess();
	spawn.mockReset().mockReturnValue(engine as unknown as ChildProcess);
});
afterEach(() => {
	session?.stop();
	vi.clearAllTimers();
	vi.useRealTimers();
});

function start(maxTurnMs: number, maxTurnAbsoluteMs = 60_000): void {
	session = new HeadlessSession({ id: "watchdog", workDir: process.cwd(), clientType: "codex", command: "codex", bin: "fixture-engine", maxTurnMs, maxTurnAbsoluteMs });
	session.start();
	session.input("run the full suite");
	expect(spawn).toHaveBeenCalledTimes(1);
	expect(session.runState()).toBe("thinking");
}

describe("a long turn is told apart from a wedged one (#1493)", () => {
	it("does not end a turn that keeps writing, however long it runs past the silence limit", () => {
		start(700);
		for (let i = 0; i < 16; i++) {
			vi.advanceTimersByTime(175);
			engine.stdout.emit("data", Buffer.from("test output line\n"));
		}
		expect(session.runState()).toBe("thinking"); // 2800ms, four times the silence limit
		expect(engine.kill).not.toHaveBeenCalled();
		expect(session.snapshot()).not.toMatch(/turn ended/);
	});

	it("still ends a runaway that never goes quiet, at the absolute cap, and says that is why", () => {
		start(700, 1800);
		for (let i = 0; i < 10; i++) {
			vi.advanceTimersByTime(175);
			engine.stdout.emit("data", Buffer.from("test output line\n"));
		}
		expect(engine.kill).not.toHaveBeenCalled();
		vi.advanceTimersByTime(175); // next watchdog poll after the 1800ms absolute cap
		expect(engine.kill).toHaveBeenCalledTimes(1);
		expect(session.snapshot()).toMatch(/turn ended at the .* absolute limit although it was still producing output/);
		expect(session.snapshot()).not.toMatch(/with no output/);
		expect(session.runState()).toBe("thinking"); // a kill request alone is not an exit
		engine.closeKilled();
		expect(session.runState()).toBe("idle");
		expect(session.alive).toBe(true); // the session survives; only the turn ended
	});

	it("ends a silent hang at the silence limit, measured from its LAST output, and says that is why", () => {
		start(900);
		vi.advanceTimersByTime(675);
		engine.stdout.emit("data", Buffer.from("one line, then more\n"));
		vi.advanceTimersByTime(675);
		engine.stderr.emit("data", Buffer.from("last partial output"));
		vi.advanceTimersByTime(899);
		expect(engine.kill).not.toHaveBeenCalled();
		expect(session.runState()).toBe("thinking"); // already far past the spawn-time silence limit
		vi.advanceTimersByTime(1);
		expect(engine.kill).toHaveBeenCalledTimes(1);
		expect(session.snapshot()).toMatch(/turn ended after .* with no output — the engine never exited/);
		expect(session.snapshot()).not.toMatch(/absolute limit/);
		engine.closeKilled();
		expect(session.runState()).toBe("idle");
		expect(session.alive).toBe(true);
	});

	it("also ends an engine that never produces its first byte, without waiting for readiness", () => {
		start(700);
		vi.advanceTimersByTime(699);
		expect(engine.kill).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(engine.kill).toHaveBeenCalledTimes(1);
		expect(session.snapshot()).toMatch(/turn ended after .* with no output/);
		engine.closeKilled();
		expect(session.runState()).toBe("idle");
	});

	it.each(["exit", "stop"] as const)("ignores late output and retires the watchdog after %s", (end) => {
		start(700);
		engine.stdout.emit("data", Buffer.from("working\n"));
		if (end === "exit") {
			engine.exitCode = 0;
			engine.emit("close", 0, null);
		} else session.stop();
		const snapshot = session.snapshot();
		const killCount = engine.kill.mock.calls.length;
		engine.stdout.emit("data", Buffer.from("late output from the old process\n"));
		vi.advanceTimersByTime(60_000);
		expect(session.snapshot()).toBe(snapshot);
		expect(engine.kill).toHaveBeenCalledTimes(killCount);
		expect(session.runState()).toBe("idle");
		expect(vi.getTimerCount()).toBe(0);
	});
});
