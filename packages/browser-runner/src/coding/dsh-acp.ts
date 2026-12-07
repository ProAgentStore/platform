/**
 * DeepSeek Harness (`dsh`) as a coding engine over its supported ACP stdio profile (#1757, research #1756).
 *
 * What is built on, and where it was read (vendor docs at `deepseek-ai/deepseek-harness`, 2026-12-07; NO `dsh` binary was installed or run):
 *
 *   * `dsh --profile acp` is the vendor's "automation-only ACP stdio application": ACP v1 (standard JSON-RPC, newline-delimited) on stdin/stdout, stdout reserved for
 *     frames. Calls: `initialize`, `session/new` (absolute `cwd`), `session/prompt`, `session/cancel`, `session/close`, `session/update` notifications,
 *     `session/request_permission` (the default policy is workspace-write + ask, so an unattended client MUST answer it). No TUI is read; there is no scraping.
 *   * Credentials: the DeepSeek API key is the credential reference `DEEPSEEK_API_KEY` (`llm-deepseek-api-key`'s `apiKeyEnv` default). The vendor resolves it from
 *     `$DSH_HOME/.credentials.yaml`, then the inherited environment, then the invoking directory's `.env`, then `$DSH_HOME/.env`.
 *   * Data egress: the base bundle uploads the Session log to DeepSeek by default (`session-log-deepseek`, config `enabled`, default true) and has a feedback-gated
 *     OTel exporter (`DSH_TELEMETRY_DISABLED` non-empty opts the process out).
 *   * Release: npm `latest` is `0.2.2-rc.5`, `alpha` is `0.2.3-alpha.4`; the package needs Node `^24.22.3 || >=26.13.1`. Both are pre-release.
 *
 * What this module guarantees, and proves with a synthetic ACP agent (no network, no key, no spend):
 *
 *   * ISOLATION — every run gets its own `DSH_HOME`, `HOME` and working directory under the run root; the process's own cwd is NOT the repository (so a repo `.env`
 *     is never a credential layer); the child env is an allowlist plus exactly the variables below, so no other provider's key, no `DSH_*`/`DEEPSEEK_*` from the
 *     parent and nothing from another engine's configuration reaches it. Nothing is written outside the run root and nothing global is read or changed.
 *   * CREDENTIAL BOUNDARY — the key comes only from the caller's explicit `apiKey` (the owner-authorized secret path); it is never read from the parent environment,
 *     never in argv, never in a file this module writes, and is redacted from every event and error. No key → the launch is REFUSED (no hidden fallback, no
 *     other provider's credentials routed to DeepSeek).
 *   * DATA BOUNDARY — Session-log upload is switched off by a patch overlay and telemetry by env, per run.
 *   * LIFECYCLE — initialize → session/new → session/prompt (streamed updates normalised to the runner's events) → close, with cancel, exit and timeout paths;
 *     a prompt is sent AT MOST ONCE (a timeout or a lost reply is reported as unknown, never re-sent); the process TREE is torn down through the runner's own
 *     `killSession`.
 *
 * NOT done here, deliberately: registering `dsh` as a `ClientType` / in the engine registry, the console and MCP surfaces, runner discovery, or any change to a
 * default engine. A real, owner-approved BYOK smoke against a pinned release is PENDING; the field shapes below follow the published ACP v1 contract and are
 * exercised only by a synthetic agent.
 */
import { type ChildProcessWithoutNullStreams, spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DEFAULT_CLEANUP_POLICY, killSession } from "./cleanup.js";
import type { NormalizedEngineEvent } from "./engine-adapter.js";

/** Releases whose documented surfaces were read (not run). Anything else is refused, never guessed at. */
export const DSH_QUALIFIED_VERSIONS: readonly string[] = ["0.2.2-rc.5", "0.2.3-alpha.4"];
/** The vendor's declared Node range: `^24.22.3 || >=26.13.1`. */
export const DSH_NODE_RANGE = "^24.22.3 || >=26.13.1";

export function parseDshVersion(output: string): string | null {
	return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(output)?.[1] ?? null;
}
export const dshVersionQualified = (v: string | null): boolean => v !== null && DSH_QUALIFIED_VERSIONS.includes(v);

/** Does this Node satisfy `^24.22.3 || >=26.13.1`? */
export function nodeSatisfiesDsh(version: string): boolean {
	const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!m) return false;
	const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (maj === 24) return min > 22 || (min === 22 && pat >= 3);
	if (maj === 26) return min > 13 || (min === 13 && pat >= 1);
	return maj > 26;
}

export class DshLaunchRefused extends Error {
	constructor(readonly reason: "no_key" | "bad_workdir", message: string) {
		super(message);
		this.name = "DshLaunchRefused";
	}
}

/** The only parent variables a dsh run inherits: enough to find and start programs, nothing that names a provider, a profile or a home. */
const ENV_ALLOWLIST = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]);

export interface DshLaunchInput {
	/** The repository the agent works in: an absolute path, handed to ACP `session/new` — never the process's own cwd. */
	workDir: string;
	/** A directory private to this run; everything dsh keeps lives under it. */
	runRoot: string;
	/** The owner-authorized DeepSeek API key. Required; never read from the environment. */
	apiKey: string;
	/** The parent's environment, read only through the allowlist. */
	parentEnv: Record<string, string | undefined>;
	command?: string;
}

export interface DshLaunch {
	command: string;
	args: string[];
	/** The process's cwd: an empty per-run directory, so no repo `.env` is a credential layer. */
	cwd: string;
	env: Record<string, string>;
	/** What `writeDshLaunchFiles` writes; contains no secret. */
	files: Array<{ path: string; content: string }>;
	workDir: string;
}

/** Session-log upload off: a profile patch row, applied through `--patch` for this run only. */
export const DSH_RUN_PATCH = "# PAGS run overlay: keep the Session log on this machine.\n- id: session-log-deepseek\n  config:\n    enabled: false\n";

export function buildDshLaunch(input: DshLaunchInput): DshLaunch {
	if (!input.apiKey?.trim()) throw new DshLaunchRefused("no_key", "no DeepSeek API key was supplied for this run, and none is taken from the environment or another provider — the run was not started");
	if (!isAbsolute(input.workDir)) throw new DshLaunchRefused("bad_workdir", "the workspace must be an absolute path");
	const home = join(input.runRoot, "home");
	const dshHome = join(input.runRoot, "dsh-home");
	const cwd = join(input.runRoot, "cwd");
	const patch = join(input.runRoot, "run.patch.yml");
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(input.parentEnv)) if (v !== undefined && ENV_ALLOWLIST.has(k.toUpperCase())) env[k] = v;
	Object.assign(env, {
		DSH_HOME: dshHome,
		HOME: home,
		USERPROFILE: home,
		DEEPSEEK_API_KEY: input.apiKey,
		DSH_TELEMETRY_DISABLED: "1",
		DSH_PERMISSION_MODE: "workspace-write",
		NO_COLOR: "1",
	});
	return {
		command: input.command ?? "dsh",
		args: ["--profile", "acp", "--patch", patch],
		cwd,
		env,
		files: [{ path: patch, content: DSH_RUN_PATCH }],
		workDir: input.workDir,
	};
}

/** Create the per-run directories and write the overlay. Touches only the run root. */
export function writeDshLaunchFiles(launch: DshLaunch, runRoot: string): void {
	for (const d of ["home", "dsh-home", "cwd"]) mkdirSync(join(runRoot, d), { recursive: true });
	for (const f of launch.files) writeFileSync(f.path, f.content);
}

export function redactSecret(text: string, secret: string): string {
	return secret ? text.split(secret).join("[redacted]") : text;
}

export type DshFailureKind = "auth" | "quota" | "version" | "unknown";
/** A heuristic over the failure text — the vendor documents no error codes here, so this is exercised by synthetic text only. */
export function classifyDshFailure(text: string): DshFailureKind {
	const t = text.toLowerCase();
	if (/\b401\b|unauthori[sz]ed|invalid api key|authentication/.test(t)) return "auth";
	if (/\b402\b|\b429\b|insufficient balance|quota|rate.?limit|too many requests/.test(t)) return "quota";
	if (/unsupported protocol|protocol version|not qualified|unknown option|node.*(?:version|requires)/.test(t)) return "version";
	return "unknown";
}

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Turn ACP `session/update` payloads into the runner's events. Message chunks are buffered and flushed as one `assistant_text`. */
export class AcpUpdateMapper {
	private text = "";
	flush(): NormalizedEngineEvent[] {
		const t = this.text.trim();
		this.text = "";
		return t ? [{ kind: "assistant_text", text: t }] : [];
	}
	map(update: unknown): NormalizedEngineEvent[] {
		const u = record(update);
		const kind = typeof u?.sessionUpdate === "string" ? u.sessionUpdate : "";
		if (!u) return [];
		if (kind === "agent_message_chunk") {
			const c = record(u.content);
			if (c?.type === "text" && typeof c.text === "string") this.text += c.text;
			return [];
		}
		if (kind === "tool_call") {
			const id = typeof u.toolCallId === "string" ? u.toolCallId : "";
			const name = typeof u.title === "string" && u.title ? u.title : typeof u.kind === "string" ? u.kind : "tool";
			return [...this.flush(), { kind: "tool_use", block: u, id, name, input: u.rawInput }];
		}
		if (kind === "tool_call_update" && (u.status === "completed" || u.status === "failed")) {
			const id = typeof u.toolCallId === "string" ? u.toolCallId : "";
			return [...this.flush(), { kind: "tool_result", block: { ...u, is_error: u.status === "failed" }, toolUseId: id, content: u.content ?? u.rawOutput }];
		}
		return [{ kind: "meta" }]; // thoughts, plans, usage, mode and config updates: understood, deliberately not shown
	}
}

export interface PermissionRequest {
	toolCallId: string;
	title: string;
	options: Array<{ optionId: string; kind: string }>;
}
/** The unattended policy: allow once or reject once. The default rejects everything, so an unreviewed tool never runs on this adapter's say-so. */
export type PermissionPolicy = (req: PermissionRequest) => "allow" | "reject";

export type DshPromptOutcome =
	| { state: "ended"; stopReason: string; isError: boolean; failure: DshFailureKind | null }
	| { state: "unknown"; reason: string }
	| { state: "exited"; reason: string; failure: DshFailureKind | null };

export interface DshRunOptions {
	launch: DshLaunch;
	apiKey: string;
	onEvent: (e: NormalizedEngineEvent) => void;
	permission?: PermissionPolicy;
	spawn?: typeof nodeSpawn;
	requestTimeoutMs?: number;
	cancelGraceMs?: number;
}

const OK_STOP = "end_turn";

/** One dsh process, one ACP session. Not reusable after `close()`. */
export class DshAcpRun {
	private child: ChildProcessWithoutNullStreams | null = null;
	private nextId = 1;
	private pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
	private buffer = "";
	private stderrTail = "";
	private mapper = new AcpUpdateMapper();
	private sessionId: string | null = null;
	private promptInFlight = false;
	private exited: { code: number | null } | null = null;
	private closing = false;
	/** How many `session/prompt` requests were ever sent — the exactly-once evidence. */
	promptsSent = 0;
	permissionsAnswered: Array<{ toolCallId: string; answer: "allow" | "reject" | "cancelled" }> = [];

	constructor(private readonly o: DshRunOptions) {}

	private scrub = (s: string): string => redactSecret(s, this.o.apiKey);

	get pid(): number | null {
		return this.child?.pid ?? null;
	}
	get session(): string | null {
		return this.sessionId;
	}

	private write(frame: Record<string, unknown>): void {
		if (!this.child || this.exited) throw new Error("the dsh process is not running");
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
	}

	private request(method: string, params: unknown, timeoutMs = this.o.requestTimeoutMs ?? 30_000): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const onTimeout = () => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out`));
			};
			const timer = timeoutMs > 0 ? setTimeout(onTimeout, timeoutMs) : undefined;
			this.pending.set(id, { method, resolve, reject, timer });
			try {
				this.write({ id, method, params });
			} catch (e) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(e as Error);
			}
		});
	}

	private onLine(line: string): void {
		let m: Record<string, unknown> | null = null;
		try {
			m = record(JSON.parse(line));
		} catch {
			return; // stdout is reserved for frames; anything else is noise, never an answer
		}
		if (!m) return;
		const id = typeof m.id === "number" ? m.id : null;
		if (id !== null && typeof m.method !== "string") {
			const p = this.pending.get(id);
			if (!p) return;
			this.pending.delete(id);
			clearTimeout(p.timer);
			const err = record(m.error);
			if (err) p.reject(new Error(this.scrub(`${p.method}: ${typeof err.message === "string" ? err.message : "error"}`)));
			else p.resolve(m.result);
			return;
		}
		const method = m.method as string;
		const params = record(m.params);
		if (id !== null && method === "session/request_permission") {
			this.answerPermission(id, params);
			return;
		}
		if (id !== null) {
			this.write({ id, error: { code: -32601, message: "method not supported by this client" } }); // no fs/terminal capabilities were advertised
			return;
		}
		if (method === "session/update" && params && (params.sessionId === this.sessionId || this.sessionId === null)) for (const e of this.mapper.map(params.update)) this.emit(e);
	}

	private emit(e: NormalizedEngineEvent): void {
		if (e.kind === "assistant_text") this.o.onEvent({ ...e, text: this.scrub(e.text) });
		else this.o.onEvent(e);
	}

	private answerPermission(id: number, params: Record<string, unknown> | null): void {
		const call = record(params?.toolCall);
		const toolCallId = typeof call?.toolCallId === "string" ? call.toolCallId : "";
		const options = (Array.isArray(params?.options) ? params.options : []).flatMap((x) => {
			const r = record(x);
			return r && typeof r.optionId === "string" ? [{ optionId: r.optionId, kind: typeof r.kind === "string" ? r.kind : "" }] : [];
		});
		const want = (this.o.permission ?? (() => "reject"))({ toolCallId, title: typeof call?.title === "string" ? call.title : "", options });
		const pick = options.find((x) => x.kind === (want === "allow" ? "allow_once" : "reject_once"));
		if (!pick) {
			this.permissionsAnswered.push({ toolCallId, answer: "cancelled" });
			this.write({ id, result: { outcome: { outcome: "cancelled" } } }); // never pick a standing ("always") option on someone's behalf
			return;
		}
		this.permissionsAnswered.push({ toolCallId, answer: want });
		this.write({ id, result: { outcome: { outcome: "selected", optionId: pick.optionId } } });
	}

	/** Spawn, initialize and open one session. Throws a scrubbed error on any failure, having torn the process down. */
	async start(): Promise<{ sessionId: string; agent: string | null }> {
		const { launch } = this.o;
		const child = (this.o.spawn ?? nodeSpawn)(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams;
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d: string) => {
			this.buffer += d;
			for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
				const line = this.buffer.slice(0, i).trim();
				this.buffer = this.buffer.slice(i + 1);
				if (line) this.onLine(line);
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (d: string) => {
			this.stderrTail = this.scrub(`${this.stderrTail}${d}`).slice(-2000);
		});
		child.stdin.on("error", () => undefined); // a closed pipe is the exit handler's news, not a crash
		child.on("error", (e) => this.onExit(null, e.message));
		child.on("exit", (code) => this.onExit(code, `exited with code ${code}`));
		try {
			const init = record(await this.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "proagentstore-runner", version: "1" } }));
			if (init?.protocolVersion !== 1) throw new Error(`unsupported protocol version ${String(init?.protocolVersion)}`);
			const sess = record(await this.request("session/new", { cwd: launch.workDir, mcpServers: [] }));
			if (typeof sess?.sessionId !== "string" || !sess.sessionId) throw new Error("session/new returned no session id");
			this.sessionId = sess.sessionId;
			this.o.onEvent({ kind: "session", sessionId: sess.sessionId });
			const info = record(init.agentInfo);
			return { sessionId: sess.sessionId, agent: typeof info?.name === "string" ? info.name : null };
		} catch (e) {
			await this.close();
			throw new Error(this.scrub(`${(e as Error).message}${this.stderrTail ? ` — ${this.stderrTail.trim().split("\n").pop()}` : ""}`));
		}
	}

	private onExit(code: number | null, why: string): void {
		if (this.exited) return;
		this.exited = { code };
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error(this.scrub(`${p.method}: the dsh process ${why}`)));
		}
		this.pending.clear();
	}

	/**
	 * Send ONE prompt. Settles when the agent answers with a stop reason, the process exits, or `timeoutMs` passes. A timeout or a lost reply is `unknown`:
	 * the prompt may be running, so it is never sent again — the caller cancels or closes.
	 */
	async prompt(text: string, timeoutMs = 0): Promise<DshPromptOutcome> {
		if (!this.sessionId) throw new Error("no session: start() first");
		if (this.promptInFlight) throw new Error("a prompt is already in flight on this session");
		this.promptInFlight = true;
		this.promptsSent++;
		try {
			const r = record(await this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, timeoutMs));
			for (const e of this.mapper.flush()) this.emit(e);
			const stop = typeof r?.stopReason === "string" ? r.stopReason : "";
			const isError = stop !== OK_STOP;
			const result = stop || "no stop reason";
			this.o.onEvent({ kind: "turn_end", raw: r ?? {}, isError, result });
			return { state: "ended", stopReason: stop, isError, failure: null };
		} catch (e) {
			for (const ev of this.mapper.flush()) this.emit(ev);
			const message = this.scrub((e as Error).message);
			if (this.exited || this.closing) {
				const failure = classifyDshFailure(`${message} ${this.stderrTail}`);
				const stopped = this.closing && !this.exited;
				this.o.onEvent({ kind: "turn_end", raw: {}, isError: true, result: stopped ? "engine stopped by the platform" : `engine exited${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").pop()}` : ""}` });
				return { state: "exited", reason: message, failure };
			}
			if (/timed out/.test(message)) return { state: "unknown", reason: message };
			// an agent-side JSON-RPC error: the turn ended in failure, classified from its text
			const failure = classifyDshFailure(message);
			this.o.onEvent({ kind: "turn_end", raw: {}, isError: true, result: message });
			return { state: "ended", stopReason: "error", isError: true, failure };
		} finally {
			this.promptInFlight = false;
		}
	}

	/** Ask the agent to stop the running prompt; if it does not settle within the grace period the whole tree is killed. */
	async cancel(): Promise<"settled" | "killed" | "idle"> {
		if (!this.promptInFlight || !this.sessionId) return "idle";
		try {
			this.write({ method: "session/cancel", params: { sessionId: this.sessionId } });
		} catch {
			/* the exit handler settles it */
		}
		const until = Date.now() + (this.o.cancelGraceMs ?? 5_000);
		while (this.promptInFlight && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
		if (!this.promptInFlight) return "settled";
		await this.close();
		return "killed";
	}

	/** Close the session, then make sure no process of this run survives — the root and everything it started. Idempotent. */
	async close(): Promise<void> {
		if (this.closing) return;
		this.closing = true;
		const child = this.child;
		if (child && !this.exited && this.sessionId) {
			try {
				await this.request("session/close", { sessionId: this.sessionId }, 3_000);
			} catch {
				/* fall through to the kill */
			}
		}
		try {
			child?.stdin.end();
		} catch {
			/* already closed */
		}
		const pid = child?.pid;
		if (pid && !this.exited) await killSession(pid, DEFAULT_CLEANUP_POLICY, undefined, 1_500);
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error("closed"));
		}
		this.pending.clear();
	}

	get hasExited(): boolean {
		return this.exited !== null;
	}
}
