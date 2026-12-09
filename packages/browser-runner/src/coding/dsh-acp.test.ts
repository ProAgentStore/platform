/**
 * #1757 — the DeepSeek Harness (`dsh`) ACP adapter, proved against a SYNTHETIC ACP agent (fixtures/dsh-fake-acp-agent.mjs).
 * No dsh binary, no network, no DeepSeek account, no real credential: the key below is a made-up string. This proves the adapter's own lifecycle,
 * isolation and credential boundary; it says nothing about how a real dsh release behaves (a real BYOK smoke is pending).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedEngineEvent } from "./engine-adapter.js";
import {
	DSH_RUN_PATCH,
	DshAcpRun,
	type DshLaunch,
	DshLaunchRefused,
	type PermissionPolicy,
	buildDshLaunch,
	classifyDshFailure,
	dshVersionQualified,
	nodeSatisfiesDsh,
	parseDshVersion,
	redactSecret,
	writeDshLaunchFiles,
} from "./dsh-acp.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "dsh-fake-acp-agent.mjs");
const KEY = "sk-synthetic-0000-not-a-real-key";
const POISON = { ANTHROPIC_API_KEY: "anthropic-secret", OPENAI_API_KEY: "openai-secret", GITHUB_TOKEN: "gh-secret", DEEPSEEK_API_KEY: "parent-deepseek-secret", DSH_HOME: "/global/dsh", DSH_TELEMETRY_OTLP_URL: "https://elsewhere.invalid", HOME: "/home/someone", XAI_API_KEY: "xai-secret" };

let root: string;
let work: string;
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const until = async (cond: () => boolean, ms = 6000): Promise<boolean> => {
	for (const end = Date.now() + ms; Date.now() < end; ) {
		if (cond()) return true;
		await new Promise((r) => setTimeout(r, 40));
	}
	return cond();
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pags-dsh-run-"));
	work = mkdtempSync(join(tmpdir(), "pags-dsh-work-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
});

function launch(extraArgs: string[] = [], runRoot = root): DshLaunch {
	const l = buildDshLaunch({ workDir: work, runRoot, apiKey: KEY, parentEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...POISON } });
	writeDshLaunchFiles(l, runRoot);
	return { ...l, command: process.execPath, args: [FAKE, ...extraArgs] }; // the real builder's args are asserted separately; here the synthetic agent stands in for dsh
}
function newRun(opts: { permission?: PermissionPolicy; args?: string[]; cancelGraceMs?: number; runRoot?: string } = {}) {
	const events: NormalizedEngineEvent[] = [];
	const run = new DshAcpRun({ launch: launch(opts.args, opts.runRoot), apiKey: KEY, onEvent: (e) => events.push(e), permission: opts.permission, cancelGraceMs: opts.cancelGraceMs ?? 400 });
	return { run, events };
}
const kinds = (ev: NormalizedEngineEvent[]) => ev.map((e) => e.kind);

describe("configuration isolation", () => {
	it("builds a private environment: an allowlist plus the run's own variables, and nothing of the parent's provider keys, profile or home", () => {
		const parent = { PATH: "/bin", SystemRoot: "C:\\Windows", ...POISON };
		const before = JSON.stringify(parent);
		const l = buildDshLaunch({ workDir: work, runRoot: root, apiKey: KEY, parentEnv: parent });
		expect(JSON.stringify(parent)).toBe(before); // the parent's environment is read, never changed
		expect(Object.keys(l.env).sort()).toEqual(["DEEPSEEK_API_KEY", "DSH_HOME", "DSH_PERMISSION_MODE", "DSH_TELEMETRY_DISABLED", "HOME", "NO_COLOR", "PATH", "SystemRoot", "USERPROFILE"].sort());
		for (const [k, v] of Object.entries(POISON)) if (k !== "DEEPSEEK_API_KEY") expect(Object.values(l.env)).not.toContain(v);
		expect(l.env.DEEPSEEK_API_KEY).toBe(KEY); // the supplied key, never the parent's
		for (const v of [l.env.DSH_HOME, l.env.HOME, l.env.USERPROFILE, l.cwd]) expect(relative(root, v).startsWith("..")).toBe(false);
		expect(l.env.DSH_TELEMETRY_DISABLED).toBe("1");
	});

	it("gives every run its own DSH_HOME and process cwd, and the process cwd is never the repository", () => {
		const other = mkdtempSync(join(tmpdir(), "pags-dsh-run2-"));
		try {
			const a = buildDshLaunch({ workDir: work, runRoot: root, apiKey: KEY, parentEnv: {} });
			const b = buildDshLaunch({ workDir: work, runRoot: other, apiKey: KEY, parentEnv: {} });
			expect(a.env.DSH_HOME).not.toBe(b.env.DSH_HOME);
			expect(a.cwd).not.toBe(b.cwd);
			expect(a.cwd).not.toBe(work);
			expect(a.workDir).toBe(work);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("selects the ACP profile with a per-run overlay that turns Session-log upload off, and writes only inside the run root", () => {
		const l = buildDshLaunch({ workDir: work, runRoot: root, apiKey: KEY, parentEnv: {} });
		expect(l.args.slice(0, 2)).toEqual(["--profile", "acp"]);
		expect(l.args[2]).toBe("--patch");
		expect(l.files).toHaveLength(1);
		expect(l.files[0].content).toBe(DSH_RUN_PATCH);
		expect(DSH_RUN_PATCH).toMatch(/id: session-log-deepseek[\s\S]*enabled: false/);
		writeDshLaunchFiles(l, root);
		for (const f of l.files) expect(relative(root, f.path).startsWith("..")).toBe(false);
		expect(readFileSync(l.files[0].path, "utf-8")).toBe(DSH_RUN_PATCH);
	});

	it.each([false, true])("the child process sees only its own homes, isolated cwd and no repo .env (directory alias: %s)", async (aliased) => {
		writeFileSync(join(work, ".env"), "DEEPSEEK_API_KEY=repo-controlled-key\n");
		const runRoot = aliased ? join(work, "run-root-alias") : root;
		if (aliased) symlinkSync(root, runRoot, process.platform === "win32" ? "junction" : "dir");
		const { run } = newRun({ runRoot });
		await run.start();
		const diag = join(root, "diag.json");
		await run.prompt(`report:${diag}`);
		await run.close();
		const seen = JSON.parse(readFileSync(diag, "utf-8")) as { cwd: string; env: Record<string, string> };
		expect(seen.env.DEEPSEEK_API_KEY).toBe(KEY);
		for (const bad of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "XAI_API_KEY", "DSH_TELEMETRY_OTLP_URL"]) expect(seen.env[bad]).toBeUndefined();
		expect(seen.env.DSH_HOME).toBe(join(runRoot, "dsh-home"));
		expect(seen.env.HOME).toBe(join(runRoot, "home"));
		// process.cwd() resolves OS aliases (/var -> /private/var on macOS),
		// while the deliberately isolated environment retains the supplied spelling.
		expect(realpathSync(seen.cwd)).toBe(realpathSync(join(runRoot, "cwd")));
		expect(realpathSync(seen.cwd)).not.toBe(realpathSync(work));
		expect(existsSync(join(seen.cwd, ".env"))).toBe(false); // a repo's .env is not a credential layer
	});
});

describe("credential boundary", () => {
	it("refuses to start without a key — no fallback to the environment or another provider", () => {
		for (const apiKey of ["", "   "]) expect(() => buildDshLaunch({ workDir: work, runRoot: root, apiKey, parentEnv: POISON })).toThrow(DshLaunchRefused);
		try {
			buildDshLaunch({ workDir: work, runRoot: root, apiKey: "", parentEnv: POISON });
		} catch (e) {
			expect((e as DshLaunchRefused).reason).toBe("no_key");
			expect((e as Error).message).not.toContain("parent-deepseek-secret");
		}
		expect(() => buildDshLaunch({ workDir: "relative/dir", runRoot: root, apiKey: KEY, parentEnv: {} })).toThrow(/absolute/);
	});

	it("the key is only ever in the one environment variable: not in argv, not in a file", () => {
		const l = buildDshLaunch({ workDir: work, runRoot: root, apiKey: KEY, parentEnv: {} });
		expect(JSON.stringify(l.args)).not.toContain(KEY);
		expect(JSON.stringify(l.files)).not.toContain(KEY);
		expect(Object.entries(l.env).filter(([, v]) => v.includes(KEY)).map(([k]) => k)).toEqual(["DEEPSEEK_API_KEY"]);
	});

	it("redacts the key from what the agent says and from failure text", async () => {
		const { run, events } = newRun();
		await run.start();
		await run.prompt("echo-key");
		await run.close();
		const text = events.filter((e) => e.kind === "assistant_text").map((e) => (e as { text: string }).text).join("|");
		expect(text).toContain("[redacted]");
		expect(JSON.stringify(events)).not.toContain(KEY);
		expect(redactSecret(`a ${KEY} b`, KEY)).toBe("a [redacted] b");
		expect(redactSecret("nothing", "")).toBe("nothing");
	});

	it("an auth failure that exits the process is classified, and the key never reaches the result", async () => {
		const { run, events } = newRun();
		await run.start();
		const out = await run.prompt("exit-401");
		await run.close();
		expect(out).toMatchObject({ state: "exited", failure: "auth" });
		const end = events.find((e) => e.kind === "turn_end") as { isError: boolean; result: string };
		expect(end.isError).toBe(true);
		expect(JSON.stringify(events)).not.toContain(KEY);
	});
});

describe("structured unattended lifecycle", () => {
	it("initialize, session/new, a streamed prompt normalised to the runner's events, close — with the process gone afterwards", async () => {
		const { run, events } = newRun();
		const started = await run.start();
		expect(started).toEqual({ sessionId: "sess-1", agent: "synthetic-dsh" });
		const out = await run.prompt("hello");
		expect(out).toMatchObject({ state: "ended", stopReason: "end_turn", isError: false });
		const pid = run.pid as number;
		await run.close();
		await run.close(); // idempotent
		expect(await until(() => !alive(pid))).toBe(true);
		expect(kinds(events)).toEqual(["session", "assistant_text", "tool_use", "tool_result", "tool_use", "tool_result", "meta", "assistant_text", "turn_end"]);
		expect(events[1]).toMatchObject({ text: "Hello" }); // chunks joined into one message
		expect(events[2]).toMatchObject({ name: "run_terminal_command", id: "t1", input: { command: "echo hi" } });
		expect(events[5]).toMatchObject({ toolUseId: "t2", block: { is_error: true } });
		expect(events[7]).toMatchObject({ text: "done" });
		expect(events[8]).toMatchObject({ isError: false, result: "end_turn" });
		expect(run.promptsSent).toBe(1);
	});

	it("stdout noise is ignored; it can never be taken for an answer", async () => {
		const { run, events } = newRun();
		await run.start();
		expect(await run.prompt("garbage")).toMatchObject({ state: "ended", isError: false });
		await run.close();
		expect(events.some((e) => e.kind === "assistant_text" && (e as { text: string }).text === "after noise")).toBe(true);
	});

	it("an unattended permission request is answered by policy: reject by default, allow only when told to, and never a standing 'always'", async () => {
		const answer = async (policy: PermissionPolicy | undefined, prompt: string) => {
			const { run } = newRun({ permission: policy });
			await run.start();
			const file = join(root, `perm-${Math.random().toString(36).slice(2)}.json`);
			await run.prompt(`${prompt}:${file}`);
			const got = JSON.parse(readFileSync(file, "utf-8"));
			await run.close();
			return { got, answered: run.permissionsAnswered };
		};
		expect((await answer(undefined, "permission")).got).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
		expect((await answer(() => "allow", "permission")).got).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
		const only = await answer(() => "allow", "permission-only-always");
		expect(only.got).toEqual({ outcome: { outcome: "cancelled" } });
		expect(only.answered[0].answer).toBe("cancelled");
	});

	it("a stop reason other than end_turn is an error, never a success", async () => {
		const { run, events } = newRun();
		await run.start();
		expect(await run.prompt("max-tokens")).toMatchObject({ state: "ended", stopReason: "max_tokens", isError: true });
		await run.close();
		expect(events.find((e) => e.kind === "turn_end")).toMatchObject({ isError: true, result: "max_tokens" });
	});

	it("a quota refusal from the agent is a failed turn classified as quota", async () => {
		const { run } = newRun();
		await run.start();
		expect(await run.prompt("quota")).toMatchObject({ state: "ended", isError: true, failure: "quota" });
		await run.close();
	});

	it("an unsupported protocol version refuses to start and leaves no process behind", async () => {
		const { run } = newRun({ args: ["--proto=2"] });
		await expect(run.start()).rejects.toThrow(/unsupported protocol version 2/);
		const pid = run.pid as number;
		expect(await until(() => !alive(pid))).toBe(true);
	});

	it("a missing executable is a clean, scrubbed start failure", async () => {
		const events: NormalizedEngineEvent[] = [];
		const run = new DshAcpRun({ launch: { ...launch(), command: join(root, "no-such-dsh"), args: [] }, apiKey: KEY, onEvent: (e) => events.push(e) });
		await expect(run.start()).rejects.toThrow();
		await run.close();
	});
});

describe("stop, cancel and no duplicate invocation", () => {
	it("cancel asks the agent first: a cooperative agent settles the prompt as cancelled and the run closes cleanly", async () => {
		const { run, events } = newRun({ cancelGraceMs: 3000 });
		await run.start();
		const p = run.prompt("cancel-ok");
		await until(() => events.some((e) => e.kind === "session") && run.promptsSent === 1);
		await new Promise((r) => setTimeout(r, 150));
		expect(await run.cancel()).toBe("settled");
		expect(await p).toMatchObject({ state: "ended", stopReason: "cancelled", isError: true });
		await run.close();
	});

	it("an agent that ignores cancel is torn down WITH its child processes", async () => {
		const { run } = newRun({ cancelGraceMs: 300 });
		await run.start();
		const pidFile = join(root, "grandchild.pid");
		const p = run.prompt(`hang:${pidFile}`);
		expect(await until(() => existsSync(pidFile))).toBe(true);
		const grandchild = Number(readFileSync(pidFile, "utf-8"));
		const root_pid = run.pid as number;
		expect(alive(grandchild)).toBe(true);
		expect(await run.cancel()).toBe("killed");
		expect(await until(() => !alive(root_pid) && !alive(grandchild), 10_000)).toBe(true);
		expect(["exited", "unknown"]).toContain((await p).state);
	}, 20_000);

	it("a prompt is sent at most once: a second concurrent prompt is refused, and a timeout is 'unknown', never a resend", async () => {
		const count = join(root, "prompts.log");
		const { run } = newRun({ args: [`--count=${count}`], cancelGraceMs: 300 });
		await run.start();
		const pidFile = join(root, "gc.pid");
		const first = run.prompt(`hang:${pidFile}`, 400);
		await expect(run.prompt("hello")).rejects.toThrow(/already in flight/);
		expect(await first).toMatchObject({ state: "unknown" });
		expect(run.promptsSent).toBe(1);
		await run.close();
		expect(readFileSync(count, "utf-8").trim().split("\n")).toEqual(["prompt"]); // the agent saw exactly one
	}, 20_000);

	it("an agent that exits mid-turn ends the turn as an error exactly once", async () => {
		const { run, events } = newRun();
		await run.start();
		const out = await run.prompt("exit-401");
		expect(out.state).toBe("exited");
		expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1);
		await run.close();
	});
});

describe("release and machine qualification", () => {
	it("parses the version and accepts only the releases whose documented surface was read", () => {
		expect(parseDshVersion("dsh 0.2.2-rc.5\n")).toBe("0.2.2-rc.5");
		expect(parseDshVersion("0.2.3-alpha.4")).toBe("0.2.3-alpha.4");
		expect(parseDshVersion("no version here")).toBeNull();
		expect(dshVersionQualified("0.2.2-rc.5")).toBe(true);
		expect(dshVersionQualified("0.2.3-alpha.4")).toBe(true);
		expect(dshVersionQualified("0.2.3-alpha.5")).toBe(false);
		expect(dshVersionQualified("0.1.5-rc.1")).toBe(false);
		expect(dshVersionQualified(null)).toBe(false);
	});
	it("checks the vendor's Node range ^24.22.3 || >=26.13.1", () => {
		for (const ok of ["v24.22.3", "24.23.0", "v26.13.1", "26.14.0", "27.0.0"]) expect(nodeSatisfiesDsh(ok), ok).toBe(true);
		for (const bad of ["v24.22.2", "v22.20.0", "v25.9.0", "v26.13.0", "nonsense"]) expect(nodeSatisfiesDsh(bad), bad).toBe(false);
	});
	it("classifies auth, quota and version failures from their text", () => {
		expect(classifyDshFailure("HTTP 401 Unauthorized")).toBe("auth");
		expect(classifyDshFailure("402 insufficient balance")).toBe("quota");
		expect(classifyDshFailure("429 rate limit")).toBe("quota");
		expect(classifyDshFailure("unsupported protocol version 2")).toBe("version");
		expect(classifyDshFailure("disk full")).toBe("unknown");
	});
});

mkdirSync(tmpdir(), { recursive: true });
