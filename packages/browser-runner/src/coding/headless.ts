import { editedPathFromToolUse } from "./edited-paths.js";
import { ShellEditTracker } from "./shell-edits.js";
import { InputLedger } from "./input-ledger.js";
import { type RecordAck, RecordBuffer, type RecordCursor } from "./record-cursor.js";
import type { CleanupManager } from "./cleanup.js";
import { type JobEnd, SessionJobTracker } from "./session-jobs.js";
import { spawnTarget, unwrapLauncher } from "./launcher-wrapper.js";
import { type ObjectiveOrigin, runObjectiveBlock } from "./run-objective.js";
import { type ChildProcess, spawn } from "node:child_process";
import { liveGh } from "./merge-gh.js";
import { type GhRunner, settleMergeLookups, trackMergeLookups } from "./merge-evidence.js";
import { classifyCommand, commandFromToolInput, type EngineActRecord, fillPushedShaFromResult, fillTargetFromResult, resultText, toolCallOk, toolResultMark } from "./engine-acts.js";
import { type EngineUsageRecord, parseEngineUsage } from "./engine-usage.js";
import { appendTurnTail, type EngineTurnReport, turnReportFromExit, turnReportFromTurnEnd } from "./engine-turn.js";
import { renderToolResult, shortInput, stripAnsi } from "./transcript-lines.js";
import { authoredTurn, authorTag, type TurnAuthor } from "./turn-author.js";
import { engineSpawnEnv, mergeEnv, writeGuardReport } from "./engine-env.js";
import { engineDisplayName, resolveEngineSpawn } from "./engine-spawn.js";
import type { GhGuardReport } from "./gh-guard.js";

import { type ClientType, handlerFor } from "./handlers.js";
import { type EngineAuthResolved, resolveEngineAuth } from "./engine-auth.js";
import { buildCodexResumeArgs, engineAdapterFor, engineInvocationModeFromAdapter, engineInvocationWarning, genericRawEngineAdapter, type EngineAdapter, type EngineInvocationMode, type EngineMode } from "./engine-adapter.js";
import { isCodexThreadId, readCodexState, readState, writeState } from "./headless-state.js";
import { afterGrokTurn, type GrokConversation, grokRejectedContinuity, grokTurnArgs, isGrokConversationId, newGrokConversation, reportedGrokSession } from "./grok-continuity.js";

export { buildClaudeArgs } from "./engine-adapter.js";
export { defaultStatePath } from "./headless-state.js";

/**
 * The coding engine — Claude Code driven through its structured **stream-json**
 * interface, NOT a scraped tmux TUI. One forward, LLM-powered path:
 *
 *   `claude -p --input-format stream-json --output-format stream-json` is a
 *   persistent agent process. We write user turns as JSON to its stdin and read
 *   real events from its stdout (assistant text, tool_use, tool_result, result).
 *
 * Why this is strictly better than pane-scraping:
 *  - **Real run-state.** A `result` event ends a turn → idle is a fact, not a
 *    regex guess. No "is it still thinking?" heuristics, no premature-finish bugs.
 *  - **Claude's actual words.** The transcript IS Claude's structured output, so
 *    the console shows the real conversation — no second "narrator" LLM needed.
 *  - **Survives a runner restart** without tmux: Claude Code persists the session
 *    to ~/.claude, so we re-spawn with `--resume <session_id>` and continue.
 *
 * Implements the same surface the {@link CodingRuntime} expects (start / snapshot
 * / runState / ready / input / interrupt / stop / alive), so the brain workflow,
 * routes and console keep working unchanged — only the guts move from tmux to
 * structured JSON.
 */
export interface HeadlessSessionConfig {
	/** Stable id (the coding_sessions row id). */
	id: string;
	/**
	 * Post-run cleanup (#1265): the engine is started in its own process group with a per-run TMPDIR and a
	 * session marker, and everything it started is ended with it. Absent (tests, an older host), the
	 * session behaves as it did before — the engine alone is signalled.
	 */
	cleanup?: CleanupManager;
	/** The `gh` that proves a completed `gh pr merge` (#1350). Absent: the engine's own `gh`. Tests inject a fake. */
	gh?: () => GhRunner;
	/** Called once for each background job this session's engine reports ended (#1736); the runtime queues it for the platform. Absent: ends are only listed. */
	onJobEnd?: (end: Omit<JobEnd, "cursor" | "sessionId" | "instanceId">) => void;
	/** Working directory the CLI runs in (the repo). */
	workDir: string;
	clientType: ClientType;
	/**
	 * The exact CLI launch command for this engine, e.g.
	 * `claude --dangerously-skip-permissions` or `codex`. Claude is driven via the
	 * structured stream-json protocol (we add the stream-json flags); any other
	 * engine is spawned as-is and its stdout is captured as the raw transcript.
	 * Defaults to the Claude command.
	 */
	command?: string;
	/** Extra env (the BYOK key) injected into the process. */
	env?: Record<string, string>;
	/** Path to persist the Claude session id (for --resume across runner restarts). */
	statePath?: string;
	/**
	 * A PREVIOUS coding-session id whose conversation this session should adopt (#408).
	 *
	 * The resume store is keyed by {@link HeadlessSessionConfig.id}, so it only ever survived a
	 * runner restart for the SAME row. A reaped session gets a new row and therefore a new id, so
	 * re-opening a repo silently started a brand-new Claude conversation — the "it forgot
	 * everything" report. The cloud decides whether continuing is still appropriate
	 * (`resolveSessionContinuity`) and names the row to continue here; this side only looks it up.
	 *
	 * Consulted ONLY when this session's own id has no entry. Our own key is always the better
	 * answer — it is this exact session's conversation — and preferring it keeps a re-attach
	 * byte-identical to what it was before this field existed.
	 */
	resumeFrom?: string;
	/**
	 * Start WITHOUT a saved conversation, even this session's own (#1076): the cloud resuming a run
	 * parked past the window in which continuing a conversation is still worth its tokens. The engine
	 * writes its new key on its first turn, replacing the old one.
	 */
	fresh?: boolean;
	/**
	 * A context brief built by the cloud from `coding_timeline`, delivered as the lead of this
	 * session's FIRST turn if — and only if — the engine came up with no conversation of its own
	 * (ADR 0005, #693).
	 *
	 * The cloud cannot make that decision: it does not know whether the resume key existed on THIS
	 * machine, and the three ways a requested resume comes up cold (an older `pags up`, a session
	 * relocated to another laptop, a cleared `~/.claude`) are all invisible from there. So the brief
	 * is always sent and this side spends it or drops it. Preferring the engine's own conversation is
	 * deliberate and stays: `--resume` is cheaper and higher fidelity than any reconstruction.
	 *
	 * A RAW engine has no conversation under any circumstance, so it always takes the brief. That is
	 * first-turn context; memory BETWEEN turns is the per-turn `replay` on each message (#693 slice
	 * 2), spent by {@link HeadlessSession.input} whenever the engine holds no conversation itself.
	 */
	seed?: string;
	/** Override the spawned binary (tests). Defaults to "claude". */
	bin?: string;
	/** Override how long a one-shot turn may produce NO output before it is ended, in ms (tests). Defaults to {@link MAX_ONE_SHOT_TURN_MS}. */
	maxTurnMs?: number;
	/** Override the absolute cap on one turn even while it keeps producing output, in ms (tests). Defaults to {@link MAX_ONE_SHOT_TURN_ABSOLUTE_MS}. */
	maxTurnAbsoluteMs?: number;
	/** Repositories a `gh` WRITE from this session may name (#679). Absent = the guard is not installed. */
	ghScope?: string[];
	/** Override where the generated `gh` guard is written (tests). Defaults to the runner's config dir. */
	ghGuardRoot?: string;
	/** Attribute the files this session's shell commands change (#1717), as park ownership evidence. Sent by the cloud for an explicit shared-direct repository only. */
	trackShellEdits?: boolean;
}

type Run = "idle" | "thinking";

/**
 * How many un-drained usage records a session holds (#267).
 *
 * Records are drained by the cloud on capture, which polls every 3s while a session is watched,
 * so this only fills when nobody is looking. Dropping the OLDEST past the cap is the right
 * direction: an unbounded queue on a long-running runner is a leak, and the alternative
 * (refusing new records) would lose the turns that just happened rather than ancient ones.
 */
const MAX_PENDING_USAGE = 200;


/**
 * How many un-drained consequential acts a session holds (#294).
 *
 * Smaller than the usage cap because acts are rare by construction — an ordinary turn produces
 * none — so filling this means something has gone very wrong (a loop force-pushing repeatedly),
 * and in that case the FIRST ones are the ones that explain it. So this cap drops the NEWEST rather
 * than the oldest, the opposite of the usage queue: a spend record is fungible and the recent ones
 * matter most, whereas the merge that started an incident is the one you cannot afford to lose.
 */
const MAX_PENDING_ACTS = 100;

/**
 * Absolute ceiling on ONE one-shot turn (#391).
 *
 * The old idle heuristic carried a 15-minute backstop so a wedged engine could not sit "thinking"
 * forever. Now that exit is the only thing that ends a one-shot turn, that ceiling has to be
 * ENFORCED rather than inferred: a rule that merely relabels a still-running process as idle is
 * the very defect #391 is about — it hands the next turn a repo another engine is still editing.
 *
 * So the timer ends the turn (SIGTERM) and says so in the transcript. Removing the ceiling
 * outright would trade an early kill for a permanent hang, which is worse: nothing else on this
 * path can unstick a process that never exits, and the console's Restart is a human noticing.
 */
const MAX_ONE_SHOT_TURN_MS = 15 * 60 * 1000;

/**
 * The runaway cap that holds even while a turn keeps writing (#1493).
 *
 * #391's ceiling was an absolute 15-minute timer, so a healthy engine that was running a long test suite and
 * reading its output was killed mid-work (exit 143) with nothing wrong with it. The 15 minutes is now a limit on
 * SILENCE — it is measured from the engine's last output byte — and this is the only thing that bounds a turn that
 * never goes quiet. Runaway protection is not removed; its two causes are told apart in the transcript.
 */
const MAX_ONE_SHOT_TURN_ABSOLUTE_MS = 3 * 60 * 60 * 1000;

/** How many instructions may wait behind a running turn (#1493). Beyond it the newest is refused, loudly. */
const MAX_QUEUED_INPUTS = 8;

/** A duration as a person reads it in the transcript: "15m", or seconds for the short ones tests use. */
function spanLabel(ms: number): string {
	return ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.max(1, Math.round(ms / 1000))}s`;
}

type InputOpts = { author?: TurnAuthor; replay?: string; inputId?: string; digest?: string; objective?: { runId: string; text: string; origin?: ObjectiveOrigin; constraints?: string[] }; whenBusy?: "queue" | "interrupt" };

export class HeadlessSession {
	/**
	 * A human-readable label for this engine process (#247).
	 *
	 * Was `sessionName`, formatted `pags-<client>-<id>` — which looked exactly like a tmux
	 * target and was reported to the console as `tmuxSession`. The engine has not used tmux
	 * since it moved to the stream-json interface, so a user who did the obvious thing with a
	 * name like that (`tmux attach -t pags-claude-…`) got "session not found" and reasonably
	 * concluded their engine was broken. It addresses nothing — it is only ever displayed.
	 */
	readonly engineLabel: string;
	/** The background jobs the engine itself reports (#1736). Empty for an engine that reports none — see {@link jobsSupported}. */
	readonly jobs: SessionJobTracker;
	private proc: ChildProcess | null = null;
	private buf = "";
	private transcript: string[] = [];
	/** Records trimmed off the front of {@link transcript} — said in the pane, never silent (#898). */
	private droppedRecords = 0;
	private run: Run = "idle";
	/** Claude Code's own session id (from the init event) — used to --resume. */
	private claudeSessionId: string | null = null;
	/** Codex's thread id from `thread.started` — used only by the explicit-ID resume path (#848). */
	private codexThreadId: string | null = null;
	/** The session id Grok's last `end` event reported (#1197), until the turn's outcome has been judged against the one asked for. */
	private grokReportedSession: string | null = null;
	/** Grok's own conversation across one-shot turns (#1156, grok-continuity.ts); null = the next turn starts one. */
	private grokConversation: GrokConversation | null = null;
	/** Off once this machine's CLI refused the continuity flags: the session then runs as before, turn by turn. */
	private grokContinuity = true;
	/**
	 * The cloud's context brief, until the first turn spends it (ADR 0005, #693). Null once
	 * delivered, and null from the start when the engine resumed its own conversation.
	 *
	 * Consumed ONCE, by construction rather than by convention: it is cleared in the same expression
	 * that reads it. A brief re-sent on every turn would be the "unbounded brief… a token bill that
	 * grows every turn" the ADR names as the cost of owning the conversation, and it would also start
	 * contradicting the engine's own memory of the turns since.
	 */
	private pendingSeed: string | null = null;
	/** "stream-json" for Claude (structured) · "raw" for any other CLI (stdout capture). */
	private mode: EngineMode;
	private adapter: EngineAdapter;
	private readonly cmdBin: string;
	/** A launcher wrapper spawned in front of the engine (`pas mcp-auth exec --`), or empty. */
	private readonly cmdPrefix: string[];
	private readonly cmdArgs: string[];
	private readonly binName: string;
	/** Wall-clock of the last stdout/stderr byte — drives the persistent-raw idle heuristic. */
	private lastOutputAt = 0;
	/** Persistent-raw: has any output arrived since the current turn's input? */
	private sawOutputSinceInput = false;
	/** Persistent-raw: when the current turn started (absolute idle backstop). */
	private turnStartedAt = 0;
	/** Set by stop() — the only thing that ends a one-shot session (see `alive`). */
	private stopped = false;
	/** How the last COMPLETED turn ended (#545). Null until one has. See {@link EngineTurnReport}. */
	private turnReport: EngineTurnReport | null = null;
	/**
	 * Inputs written to the persistent process and not yet answered by a turn end, oldest first (#1019).
	 * `null` holds the place of an input sent without an id, so the ids after it stay aligned.
	 */
	private pendingInputs: Array<string | null> = [];
	/**
	 * Instructions that arrived while a one-shot turn was running, oldest first (#1493). Delivered one at a time when the
	 * turn ends, never by killing it. `interrupt` is the only way to replace a running turn.
	 */
	private queuedInputs: Array<{ text: string; opts: InputOpts }> = [];
	/** The id of the input the current one-shot turn was spawned for (#1019). */
	private turnInputId: string | null = null;
	/** Inputs accepted and consumed, bound to their content and the engine process that read them (#1019). */
	readonly inputs = new InputLedger();
	/**
	 * The engine's own last output line of the turn in flight (#545).
	 *
	 * Recorded as it is written, so the failure detail is the engine's sentence rather than
	 * something parsed back out of a rendered pane. Reset when a turn starts, so a report can never
	 * carry a previous turn's line.
	 */
	private turnLastLine = "";
	/** This turn's own output, newest last and bounded — reported on a failed turn (#889). */
	private turnTail: string[] = [];
	/** True once this session has retried an old Codex CLI without its unsupported `--json` flag. */
	private fellBackToRaw = false;
	/** Structured events observed in the current one-shot process. */
	private sawStructuredEvent = false;
	/** A Codex CLI explicitly rejected the `--json` flag in the current one-shot process. */
	private structuredOutputRejected = false;
	/** Measured engine spend not yet handed to the cloud (#267). Drained by {@link takeUsage}. */
	private readonly records = new RecordBuffer<EngineUsageRecord, EngineActRecord>();
	/** Repo-relative files the Engine itself wrote this session (#1714): the ownership evidence a shared-checkout park accepts. */
	readonly editedPaths = new Set<string>();
	/** Attributes the files this session's shell commands changed (#1717); present only when the cloud asked (an explicit shared-direct repository). */
	private readonly shellEdits: ShellEditTracker | null;
	/**
	 * Acts whose `tool_result` has not come back yet, keyed by the engine's `tool_use` id.
	 *
	 * They are held here rather than published immediately so the record can say whether the
	 * command SUCCEEDED. A `gh pr merge` that failed on a branch-protection rule, published as a
	 * merge, would put an unattended merge to `main` in the audit trail that never happened — which
	 * damages the record exactly as much as missing a real one.
	 */
	private awaitingResult = new Map<string, EngineActRecord[]>();
	/** GitHub lookups for completed `gh pr merge` acts that have not been published yet (#1350). */
	private actLookups = new Set<Promise<void>>();
	/**
	 * `tool_use_id` → tool name, for the ONE decision the result event cannot make on its own: how
	 * much of it reaches the pane (#700, `toolResultBudget` in `transcript-lines.ts`).
	 *
	 * Separate from {@link awaitingResult}, which holds only the small minority of calls that
	 * classify as consequential acts. Entries are deleted when their result arrives and the whole
	 * map is cleared at the turn boundary, where a call that never got one is known never to.
	 */
	private toolNames = new Map<string, string>();
	/** Turn counter — only used to build a fallback id when the CLI's event has no `uuid`. */
	private usageSeq = 0;
	/**
	 * Per-PROCESS salt for that fallback id.
	 *
	 * Without it, a runner restart resets `usageSeq` and the new session's first turn reuses the
	 * id of a turn from before the restart — which the cloud's conflict-ignoring insert would
	 * silently drop, undercounting exactly the long-lived sessions this feature exists to measure.
	 * The queue is in memory and dies with the process, so a salt can never cause a double-count.
	 */
	private readonly usageRunId = Math.random().toString(36).slice(2, 10);
	/** Fallback counter for an act whose `tool_use` block carries no id of its own. */
	private actSeq = 0;
	/**
	 * Per-PROCESS salt for act ids, for the same reason as {@link usageRunId}.
	 *
	 * Claude Code's `tool_use` ids are unique within a conversation, not across restarts. Without a
	 * salt, a resumed session could re-emit an id the cloud has already written, and the
	 * conflict-ignoring insert would silently drop the SECOND act — a real merge, discarded because
	 * an older one happened to share an id. The queue is in memory and dies with the process, so a
	 * salt can never cause a double-write.
	 */
	private readonly actsRunId = Math.random().toString(36).slice(2, 10);
	/**
	 * The engine binary could not be spawned (ENOENT, not executable).
	 *
	 * Without this, `alive = !stopped` made a MISCONFIGURED engine indistinguishable from a
	 * healthy idle one — so `runCodingLoop`'s `if (!snap.alive)` guard, the thing that catches a
	 * bad command, became structurally unreachable for every one-shot engine and the Pilot burned
	 * all 40 BYOK decisions re-spawning a binary that isn't there.
	 */
	private spawnFailed = false;

	/**
	 * What this engine IS, so the question is answerable instead of implied (#248, #247).
	 *
	 * Sessions have not used tmux since the move to stream-json, but the surface kept saying
	 * `tmuxSession`/`pagsTmuxTotal` long enough that a user's reasonable next move
	 * (`tmux attach -t …`) failed and looked like a broken engine. Stating the runtime beats
	 * removing the wrong word and leaving nothing in its place.
	 */
	readonly engineRuntime = "child-process" as const;

	/**
	 * The credential this engine actually runs on — computed from the SAME expression `spawn`
	 * uses, so it reports what happened rather than what was configured (#248). A getter, not a
	 * cached field, because it must never drift from the env the next turn is spawned with.
	 * Presence only: no key or token value leaves this class.
	 */
	get authResolved(): EngineAuthResolved {
		return resolveEngineAuth(this.config.clientType, this.spawnEnv as Record<string, string | undefined>);
	}

	/** The env every turn is spawned with — one expression, three call sites. See engine-env.ts. */
	private get spawnEnv(): NodeJS.ProcessEnv {
		return engineSpawnEnv({ ...(this.config.env ?? {}), PAGS_SESSION_ID: this.config.id, PAGS_CHECKOUT: this.config.workDir }, this.config.ghScope, this.config.ghGuardRoot); // #1489/#1516: the git shim audits by session and guards this checkout's identity
	}

	/** The env an engine is SPAWNED with (#1265): the credential env plus the session marker and a per-run TMPDIR. Apart from {@link spawnEnv}, which `authResolved` reads. */
	private get engineEnv(): NodeJS.ProcessEnv {
		return this.config.cleanup?.engineEnv(this.spawnEnv, this.config.id, this.config.workDir) ?? this.spawnEnv;
	}

	/** End an engine process and what it started (#1265); the plain signal when no cleanup is attached. */
	private endProcess(proc: ChildProcess): void {
		try {
			if (this.config.cleanup) this.config.cleanup.killProcess(this.config.id, proc);
			else proc.kill();
		} catch {
			/* already gone */
		}
	}

	/** What the write guards actually did on this machine (#679, #1252) — reported, never assumed. */
	get ghGuard(): GhGuardReport {
		return writeGuardReport(this.config.ghScope, mergeEnv(process.env, this.config.env), this.config.ghGuardRoot);
	}

	/** Whether this process is running through structured events or plain stdout (#731). */
	get engineMode(): EngineInvocationMode {
		return engineInvocationModeFromAdapter(this.mode);
	}

	/** A named warning only when a structured-capable engine is actually running raw (#731). */
	get engineModeWarning(): string | null {
		return engineInvocationWarning(this.config.clientType, this.engineMode);
	}

	/**
	 * Did this engine launch with a conversation to continue (#408)?
	 *
	 * Reported back to the cloud by `/coding/start` so the sentence the agent says to the user is
	 * something this side CONFIRMED rather than something the cloud asked for. The distinction is
	 * not academic: a runner published before #408 ignores `resumeFrom` entirely and always starts
	 * clean, so a cloud that announced "resumed where we left off" on its own intent would be
	 * telling most of the fleet's users the opposite of what happened.
	 *
	 * False for raw engines. Claude has a persistent protocol-level resume; supported structured
	 * `codex exec` uses the separately proven explicit-ID one-shot path (#848), only as the
	 * machine-local stopgap before #693's platform-owned timeline becomes authoritative.
	 */
	get resumedConversation(): boolean {
		return (
			(this.config.clientType === "claude" && this.mode === "stream-json" && this.claudeSessionId !== null) ||
			(this.config.clientType === "codex" && this.mode === "stream-json" && this.codexThreadId !== null)
		);
	}

	/**
	 * Did this engine come up cold AND with a brief to lead its first turn (ADR 0005, #693)?
	 *
	 * Read by `/coding/start` so the sentence the user is shown is one this side CONFIRMED. It is
	 * armed-not-delivered: the brief goes out with the first `input()`, which may never arrive if
	 * the session is closed first. That is why the cloud's wording is "it was given a brief" — true
	 * the moment the engine holds one — and never "it has read your history".
	 */
	get seededConversation(): boolean {
		return this.pendingSeed !== null;
	}

	constructor(readonly config: HeadlessSessionConfig) {
		this.engineLabel = `${config.clientType}:${config.id}`;
		this.jobs = new SessionJobTracker((end) => config.onJobEnd?.(end));
		this.shellEdits = config.trackShellEdits ? new ShellEditTracker(config.workDir, this.editedPaths) : null;
		// `pas mcp-auth exec -- codex …` (#1006): spawn the wrapper, but drive the engine after `--`.
		const parsed = parseCommand(config.command);
		const { prefix, bin, args } = unwrapLauncher(parsed.bin, parsed.args);
		this.cmdPrefix = prefix;
		// When no explicit command is configured, fall back to THIS engine's default
		// command (codex/gemini/grok/…) — not a hard-coded "claude", which would drive a
		// non-Claude session with the wrong CLI (and mode is already "raw" for it).
		const fallback = parseCommand(handlerFor(config.clientType).cliCommand);
		// A test/override bin wins for the binary only; the command's args are kept.
		this.cmdBin = config.bin ?? (bin || fallback.bin || "claude");
		// Use the configured command's args when a command was given (bin set), else the
		// engine default's args.
		this.cmdArgs = bin ? args : fallback.args;
		this.adapter = engineAdapterFor(config.clientType, this.cmdArgs);
		this.mode = this.adapter.mode;
		// Our own key first, the cloud's nominated predecessor second. See `resumeFrom`. Codex uses
		// a distinct key namespace: a vendor thread id is not interchangeable with Claude's id.
		this.claudeSessionId =
			config.clientType === "claude" && !config.fresh
				? readState(config.statePath, config.id, "claude") ?? (config.resumeFrom ? readState(config.statePath, config.resumeFrom, "claude") : null)
				: null;
		this.codexThreadId =
			config.clientType === "codex" && this.mode === "stream-json" && !config.fresh
				? readCodexState(config.statePath, config.id) ?? (config.resumeFrom ? readCodexState(config.statePath, config.resumeFrom) : null)
				: null;
		const storedGrok = config.clientType === "grok" && !config.fresh ? (readState(config.statePath, config.id, "grok") ?? (config.resumeFrom ? readState(config.statePath, config.resumeFrom, "grok") : null)) : null;
		this.grokConversation = isGrokConversationId(storedGrok) ? { id: storedGrok, started: true } : null;
		// AFTER both lines above, because `resumedConversation` reads them: the brief is the fallback,
		// so an engine that found its own conversation drops it unread rather than being handed a
		// summary of the conversation it is already in.
		this.pendingSeed = this.resumedConversation ? null : config.seed?.trim() || null;
		this.binName = engineDisplayName(this.cmdBin) || "cli";
	}

	/**
	 * Can this session take a turn? — NOT "is a process executing right now".
	 *
	 * The distinction only appeared with one-shot engines. A persistent Claude session has a
	 * process alive between turns, so the two questions had the same answer and one getter served
	 * both. A one-shot engine has NO process between turns — that is its resting state — so the
	 * process-liveness answer is `false` for every question asked while the session sits idle,
	 * which is exactly when the Pilot asks.
	 *
	 * The cost of conflating them was total: `runCodingLoop` opens with
	 * `if (!snap.alive) return failed("coding session is not running")`, so every delegated goal
	 * on codex/grok/gemini/ollama died at iteration 0 having done nothing, reporting a dead
	 * session that was in fact healthy and answering interactive turns fine.
	 *
	 * So: a one-shot session is alive until `stop()`. Whether a turn is currently executing is
	 * `runState`, which is the question the loop actually has a use for.
	 *
	 * NOTE for the persistent path: do NOT use `proc.killed` — Node sets it true the instant a
	 * signal is DELIVERED, not when the process exits. interrupt() SIGINTs to abort a turn while
	 * the process keeps running, so `killed` gave a false "dead" → input() then spawned a SECOND
	 * process (orphaning the first). exitCode is null while running and set on normal exit;
	 * signalCode is set when a signal actually terminated it — together they're the real signal.
	 */
	/**
	 * Does this engine, in the mode the runner drives it, report background jobs (#1736)? Only a persistent structured engine whose events are
	 * understood: Claude Code in stream-json. Codex runs one `exec` per turn and exits, so nothing is left to say when a detached job ends; Grok and raw
	 * modes report none. For those the platform keeps its bounded check-in.
	 */
	get jobsSupported(): boolean {
		return this.config.clientType === "claude" && this.adapter.mode === "stream-json" && this.adapter.persistent;
	}

	get alive(): boolean {
		if (this.oneShot) return !this.stopped && !this.spawnFailed;
		return this.procAlive;
	}

	/**
	 * How the last completed turn ended (#545) — NOT whether the session can take another.
	 *
	 * Read by the snapshot and carried to the cloud. Null means no turn has completed on this
	 * session; it is never a claim that a turn went well.
	 */
	get lastTurn(): EngineTurnReport | null {
		return this.turnReport;
	}

	/**
	 * Ids of inputs a completed turn demonstrably consumed (#1019), newest last.
	 *
	 * The cloud used to mark an owner's message "processed" when ANY turn ended after it was sent —
	 * but a message queued behind a running turn arrives before that turn ends without being read
	 * by it. So consumption is correlated here, where the inputs are written: a one-shot turn
	 * consumed the input it was spawned for (unless we killed it); a persistent engine answers its
	 * inputs in order, so a turn end credits only the OLDEST outstanding one. If the engine folded
	 * two queued inputs into one turn, the second is credited one turn late — a delay, never a
	 * credit for something it had not read.
	 */
	get consumedInputs(): readonly string[] {
		return this.inputs.consumedIds;
	}

	/** Inputs this session accepted — handed to the engine, whether or not a turn has finished on them. */
	get acceptedInputs(): readonly string[] {
		return this.inputs.acceptedIds;
	}

	/** The engine process's pid while one is running — what per-session resource attribution reads (#924). */
	get pid(): number | null {
		return this.procAlive ? (this.proc?.pid ?? null) : null;
	}

	/** Is a process running THIS instant? The persistent engine's liveness, and the spawn guard. */
	private get procAlive(): boolean {
		return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null;
	}

	/** Idle = ready for the next instruction. */
	get ready(): boolean {
		return this.alive && this.runState() === "idle";
	}

	runState(): "idle" | "thinking" | "responding" {
		if (!this.alive) return "idle";
		// A ONE-SHOT engine's turn IS a process, so its exit is an exact end-of-turn signal and no
		// timer may pre-empt it (#391). Idle is set by the `close` handler; here the only question
		// is whether that process is still running.
		//
		// This used to fall through to the timer rules below, which were written for a PERSISTENT
		// interactive CLI — one with no other signal to read. Against a one-shot engine the 1.5s
		// quiet rule could only ever fire EARLY: any pause inside a turn (a test suite, an install,
		// a slow network fetch) read as "finished", the Pilot sent turn 2, and `runOneShot` killed
		// turn 1 to keep two engines off one repo. The heuristic that existed to prevent a
		// premature finish was causing one, and destroying the work in flight to do it.
		//
		// The ceiling that stops a wedged process is armed in `runOneShot` — it ENDS the turn
		// rather than relabelling a live one as idle, which is the same mistake in slower form.
		if (this.oneShot) return this.mode === "stream-json" ? this.run : this.procAlive ? "thinking" : "idle";
		// Below: a PERSISTENT non-Claude engine — alive between turns, so exit says nothing about
		// a turn and idle must be inferred. None ships today; every raw engine is one-shot. The
		// gate is `!oneShot` rather than `mode === "raw"` because the latter now means the
		// OPPOSITE of the condition these rules were written for.
		//
		// Three rules, in order:
		//  1. produced output, then went quiet for 1.5s → settled (the common case).
		//  2. NEVER produced output but 8s elapsed → a silent turn (just a prompt) is done.
		//  3. absolute 15-min backstop → never wedge "thinking" forever (e.g. a heartbeat
		//     that keeps refreshing lastOutputAt). The user can also Restart from diagnostics.
		// Rule 1 deliberately waits for first output so a slow first token can't flip us
		// to idle mid-turn (which would make the brain proceed against a half-done turn).
		//
		// This is derived PURELY from timers each call — it does NOT latch `this.run` to
		// "idle". Latching was a one-way trap: once a >1.5s pause (slow compile / test run /
		// network) flipped us idle, resumed output couldn't restore "thinking" (onStdout only
		// bumps lastOutputAt), so the brain proceeded against a still-running turn and
		// double-sent or falsely called done. Recomputing means fresh output → quiet resets →
		// "thinking" again, all on its own.
		if (this.mode === "raw" && this.run === "thinking") {
			const now = Date.now();
			const quiet = now - this.lastOutputAt;
			const elapsed = now - this.turnStartedAt;
			const settled =
				(this.sawOutputSinceInput && quiet > 1500) ||
				(!this.sawOutputSinceInput && elapsed > 8000) ||
				elapsed > 15 * 60 * 1000;
			return settled ? "idle" : "thinking";
		}
		return this.run === "thinking" ? "thinking" : "idle";
	}

	/** The rendered conversation the brain/console reads (Claude's real output). */
	snapshot(): string {
		const text = this.transcript.join("\n");
		return this.droppedRecords > 0 ? `[${this.droppedRecords} earlier lines of this session's output are no longer kept]\n${text}` : text;
	}

	/** Launch (or resume) the agent process. Idempotent if already alive. */
	/**
	 * Raw engines run ONE-SHOT PER TURN, not as a persistent interactive process.
	 *
	 * The persistent design assumed an interactive CLI reading stdin — which is what tmux used to
	 * provide, via a PTY. Without one, `codex` (and grok, and any TUI) dies immediately with
	 * "stdin is not a terminal", so three of the four engines were simply broken.
	 *
	 * AgentCoder solved this before PAGS existed and ran fine on it: `claude -p '<instruction>'`
	 * per turn, plain exec, no PTY and no tmux. Codex's exact analogue is `codex exec`. So the
	 * process is spawned when a turn ARRIVES and exits when the turn ends, rather than being
	 * kept alive for stdin writes that a non-interactive binary will never read.
	 *
	 * Claude keeps its persistent stream-json process — it is explicitly non-interactive and
	 * multi-turn, which is why it survived the migration untouched.
	 */
	private get oneShot(): boolean {
		return !this.adapter.persistent;
	}

	start(): void {
		// Starting always un-stops: `stop()` is what ends a one-shot session, so a (re)start
		// after one has to bring it back or the session is permanently unusable.
		this.stopped = false;
		this.spawnFailed = false; // a restart is also a retry of a command that could not run
		// A one-shot engine has nothing to start until there is a turn to run; starting it here
		// is what produced the instant "exited with code 1".
		if (this.oneShot) {
			this.run = "idle";
			return;
		}
		if (this.procAlive) return;
		// A new process has read none of what the old one was sent, and owns none of its half-read line.
		this.pendingInputs = [];
		this.inputs.newEngine();
		this.buf = "";
		const args = this.adapter.buildLaunchArgs(this.cmdArgs, this.claudeSessionId);

		const env = this.engineEnv;
		const target = spawnTarget(this.cmdPrefix, this.cmdBin, args);
		const launch = resolveEngineSpawn(target.command, target.args, { env });
		const proc = spawn(launch.command, launch.args, {
			cwd: this.config.workDir,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
			...this.config.cleanup?.spawnOptions(),
		});
		this.config.cleanup?.noteProcess(this.config.id, proc.pid);
		this.proc = proc;
		this.run = "idle";
		this.lastOutputAt = Date.now();
		// MUST handle 'error' — without a listener, a spawn failure (e.g. the binary
		// not on PATH) is thrown as an uncaught exception and crashes the runner.
		proc.on("error", (err: Error) => {
			if (this.proc !== proc) return; // a newer process replaced this one — ignore the stale event
			this.run = "idle";
			this.push(`[cannot run \`${this.cmdBin}\`: ${err.message} — is ${this.binName} installed and on your PATH?]`);
			this.proc = null;
		});
		// Swallow EPIPE when writing to a process that just exited (one-shot turn).
		proc.stdin?.on("error", () => {});
		// FENCED to this process (#1019). A stopped process can outlive its replacement — it may ignore the
		// signal, or flush buffered output on its way out — and its late `result` would otherwise be read as
		// the NEW process's turn end: crediting the new turn's input as consumed, filing its report and
		// marking it idle while it is still working.
		proc.stdout?.on("data", (d: Buffer) => {
			if (this.proc === proc) this.onStdout(d.toString("utf8"));
		});
		proc.stderr?.on("data", (d: Buffer) => {
			if (this.proc !== proc) return;
			this.lastOutputAt = Date.now();
			this.sawOutputSinceInput = true;
			const text = d.toString("utf8").trim();
			if (text) {
				this.push(`[${this.binName}] ${stripAnsi(text)}`);
				for (const l of stripAnsi(text).split("\n")) appendTurnTail(this.turnTail, l);
			}
		});
		proc.on("exit", (code) => {
			// A stop() + re-start() on the SAME session object can leave this old process's
			// async exit to fire AFTER the fresh start — capturing `proc` and bailing when it
			// no longer matches stops the stale handler from resetting the new turn to idle.
			if (this.proc !== proc) return;
			this.run = "idle";
			// Whatever this engine process was still running can no longer be observed: closed as unknown, never as done (#1736).
			this.jobs.engineGone();
			if (code && code !== 0) this.push(`[${this.binName} exited with code ${code}]`);
			// A bad --resume can kill the process instantly; drop it so the next
			// start is a clean session rather than looping on a dead id.
			if (code && code !== 0 && this.claudeSessionId) {
				this.claudeSessionId = null;
				writeState(this.config.statePath, this.config.id, null, "claude");
			}
		});
	}

	/**
	 * Does the engine carry its own conversation into THIS turn (#693 slice 2)?
	 *
	 * The boundary ADR 0005 draws, stated where the runner applies it: the platform's record is the
	 * source of truth and the engine's own memory is an optimisation preferred when it is there. It is
	 * there for a PERSISTENT process (Claude's stream-json session, a persistent REPL), which holds
	 * every turn since it started, and for a structured Codex turn that will resume its explicit
	 * thread (#848). A one-shot raw process has nothing: each turn is a new process.
	 */
	get holdsConversationThisTurn(): boolean {
		return this.adapter.persistent || this.codexResumeThreadId !== null;
	}

	/**
	 * Send a user turn. `author` names who wrote it, because `role` cannot — see turn-author.ts (#505).
	 *
	 * `replay` is the cloud's per-turn composition of the platform's record (#693 slice 2). It is spent
	 * only when {@link holdsConversationThisTurn} is false, so an engine with its own memory is never
	 * handed a summary of the conversation it is already in; when spent it replaces the one-shot
	 * session-start brief, being the same record composed later.
	 */
	input(text: string, opts: InputOpts = {}): void {
		// #1493: an instruction that arrives while a one-shot turn is running WAITS for it. Killing the turn (the old
		// behaviour) lost the engine's tool handles and results — "Unknown process id", "Custom tool call output is
		// missing" — and made a status poll indistinguishable from an interrupt. Deliberate steering says so.
		if (this.oneShot && !this.adapter.persistent && this.procAlive && opts.whenBusy !== "interrupt") {
			this.enqueue(text, opts);
			return;
		}
		// The Engine reads the preamble, the pane the short marker; the instruction stays evidence.
		const sent = authoredTurn(text, opts.author);
		// The brief leads the turn and is spent in the reading (#693). It goes to the ENGINE only:
		// the pane gets the one-line marker below, because the transcript is what the owner and the
		// Pilot re-read through `/coding/capture` and twelve thousand characters of reconstructed
		// history would evict the live output they are looking at — the same budget argument
		// `turn-author.ts` makes for its two-word marker.
		const replay = this.holdsConversationThisTurn ? null : opts.replay?.trim() || null;
		const seed = replay ?? this.pendingSeed;
		this.pendingSeed = null;
		if (!this.alive) this.start();
		if (opts.inputId) this.inputs.accept(opts.inputId, opts.digest ?? ""); // after start(): accepted by the process that will read it
		if (replay) this.push("[pags] this engine keeps no memory between turns, so ProAgentStore's record of the conversation so far was delivered with this turn — a reconstruction, not the engine's own memory");
		else if (seed) this.push("[pags] a context brief from ProAgentStore's record was delivered with this turn — a reconstruction, not the previous conversation");
		// The run's objective (#1019): to the ENGINE in full, the pane a one-line marker (same budget as the brief).
		const objective = opts.objective ? runObjectiveBlock(opts.objective) : null;
		if (opts.objective) this.push(`[pags] the run's objective (${opts.objective.text.length} characters, verbatim) was delivered with this turn`);
		this.push(`\n❯ [${stamp()}] ${authorTag(opts.author)}${text}`); // ❯ — your turn, timestamped
		this.run = "thinking";
		const now = Date.now();
		this.lastOutputAt = now;
		this.turnStartedAt = now;
		this.sawOutputSinceInput = false; // arm the persistent-raw idle heuristic for THIS turn
		this.turnTail = []; // a one-shot turn re-arms it at its spawn too (a --json fallback re-runs the turn)
		try {
			// Brief first, instruction second, and never the other way round: it is background for
			// the request, and an engine that reads the request last acts on the request.
			// The objective sits between them: background like the brief, and above the instruction it frames.
			const withSeed = [seed, objective, sent].filter(Boolean).join("\n\n");
			if (this.adapter.persistent) {
				// `role` stays "user" — the only role this protocol accepts, which is why the
				// disambiguation rides in the text instead (#505).
				const msg = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: withSeed }] } });
				this.proc?.stdin?.write(`${msg}\n`);
				this.pendingInputs.push(opts.inputId ?? null);
			} else {
				this.turnInputId = opts.inputId ?? null;
				// Raw CLI: spawn THIS turn. See `oneShot` — there is no persistent process to
				// write to, because a non-interactive binary would never have read it.
				this.runOneShot(withSeed);
			}
		} catch {
			/* process may have died; the next snapshot reports not-alive */
		}
	}

	/** Hold an instruction behind the running turn, and SAY so (#1493). A retry of one already waiting is not a second copy. */
	private enqueue(text: string, opts: InputOpts): void {
		if (opts.inputId && this.queuedInputs.some((q) => q.opts.inputId === opts.inputId)) return;
		if (this.queuedInputs.length >= MAX_QUEUED_INPUTS) {
			this.push(`[pags] ${this.queuedInputs.length} instructions are already waiting behind the running turn; this one was NOT accepted (nothing was interrupted)`);
			return;
		}
		this.queuedInputs.push({ text, opts: { ...opts, whenBusy: undefined } });
		this.push(`[pags] the engine is mid-turn, so this instruction is queued (${this.queuedInputs.length} waiting) and will be delivered when the turn ends — the running turn was not interrupted`);
	}

	/** How many instructions are waiting behind the running turn (#1493). */
	get queuedInstructionCount(): number {
		return this.queuedInputs.length;
	}

	/**
	 * Run ONE turn as its own process, the way AgentCoder did (`claude -p '<instruction>'`).
	 *
	 * Contract, deliberately general so it is not a Codex special case: **the preset command is a
	 * prefix and the turn text is appended as the final argument.** That makes every prompt-in /
	 * text-out CLI usable by configuration alone —
	 *
	 *   codex exec              → codex exec "<turn>"
	 *   claude -p               → claude -p "<turn>"
	 *   ollama run llama3       → ollama run llama3 "<turn>"
	 *   my-model --flag         → my-model --flag "<turn>"
	 *
	 * — including a local model, with no platform change and no cloud key. Whoever configures the
	 * preset decides what runs and what it costs; the platform does not need to know the engine.
	 */
	private runOneShot(text: string): void {
		// Arm the per-turn line capture BEFORE the spawn, so a report can only ever carry a line
		// this turn produced (#545).
		this.turnLastLine = "";
		this.turnTail = [];
		this.sawStructuredEvent = false;
		this.structuredOutputRejected = false;
		const resumedCodexThreadId = this.codexResumeThreadId;
		const inputId = this.turnInputId;
		// #1156: Grok carries its conversation by an id this runner chose — `-s` to make it, `-r` to resume it.
		if (this.config.clientType === "grok" && this.grokContinuity && !this.grokConversation) this.grokConversation = newGrokConversation();
		const grokConversation = this.config.clientType === "grok" && this.grokContinuity ? this.grokConversation : null;
		const presetArgs = this.adapter.prepareArgs?.(this.cmdArgs) ?? this.cmdArgs; // #1187: Grok's structured flags; gone with the adapter if refused
		const turnArgs = resumedCodexThreadId
			? buildCodexResumeArgs(this.cmdArgs, resumedCodexThreadId, text)
			: grokConversation
				? grokTurnArgs(presetArgs, text, grokConversation)
				: this.adapter.buildTurnArgs(presetArgs, text);
		const env = this.engineEnv;
		const target = spawnTarget(this.cmdPrefix, this.cmdBin, turnArgs);
		const launch = resolveEngineSpawn(target.command, target.args, { env });
		const proc = spawn(launch.command, launch.args, {
			cwd: this.config.workDir,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
			...this.config.cleanup?.spawnOptions(),
		});
		this.config.cleanup?.noteProcess(this.config.id, proc.pid);
		// A turn already running is aborted before its replacement starts: `input()` accepts a turn
		// at any time — a human typing in the console, a takeover, a Loop that stopped waiting —
		// so without this TWO engine processes edit the same repo at once. Still needed after #391
		// made exit authoritative: that stops the Pilot from being TOLD a running turn is over, it
		// does not stop anyone from sending anyway.
		//
		// It SAYS what it destroyed, for the same reason the non-zero exit code goes into the
		// transcript below: a turn's work vanishing with no line in the record is how the Pilot
		// ends up reasoning about a turn that never finished, with nothing to explain the gap.
		if (this.procAlive) {
			this.push(`[${this.config.clientType} turn aborted — a new instruction arrived while the previous one was still running]`);
			if (this.proc) this.endProcess(this.proc);
		}
		this.proc = proc;
		this.buf = ""; // the replaced turn's half-written line is not this turn's (#1019)
		// Without an 'error' listener a spawn failure (binary not on PATH) is an uncaught
		// exception that takes the whole runner down, not just this session.
		proc.on("error", (err: Error) => {
			if (this.proc !== proc) return; // stale: a newer turn owns the session now
			this.push(`[${this.config.clientType}] failed to start: ${err.message}`);
			appendTurnTail(this.turnTail, `failed to start: ${err.message}`);
			this.run = "idle";
			this.proc = null;
			// The command itself is unrunnable — report the session dead so the loop stops with a
			// real reason instead of retrying a binary that does not exist.
			this.spawnFailed = true;
		});
		// Fenced like the persistent process (#1019): a turn this one replaced must not speak for it.
		proc.stdout?.on("data", (d: Buffer) => {
			if (this.proc === proc) this.onStdout(d.toString());
		});
		proc.stderr?.on("data", (d: Buffer) => {
			if (this.proc === proc) this.onStdout(d.toString());
		});
		// The enforced ceilings (#391, #1493): SILENCE, measured from the engine's last output, and an absolute cap for a
		// turn that never goes quiet. A turn that is still writing — a long test run whose output the engine is reading —
		// is working, and killing it is what lost the run's process handles. `unref` so a pending timer can never keep the
		// runner's event loop alive past its own shutdown.
		const maxSilenceMs = this.config.maxTurnMs ?? MAX_ONE_SHOT_TURN_MS;
		const maxTotalMs = this.config.maxTurnAbsoluteMs ?? MAX_ONE_SHOT_TURN_ABSOLUTE_MS;
		const startedAt = Date.now();
		this.lastOutputAt = startedAt;
		const watchdog = setInterval(() => {
			if (this.proc !== proc) return clearInterval(watchdog); // a newer turn owns the session; this one is already gone
			const now = Date.now();
			if (now - this.lastOutputAt >= maxSilenceMs) {
				this.push(`[${this.config.clientType} turn ended after ${spanLabel(maxSilenceMs)} with no output — the engine never exited, so the session was unwedged]`);
			} else if (now - startedAt >= maxTotalMs) {
				this.push(`[${this.config.clientType} turn ended at the ${spanLabel(maxTotalMs)} absolute limit although it was still producing output — the engine never exited, so the session was unwedged]`);
			} else return;
			clearInterval(watchdog);
			this.endProcess(proc);
		}, Math.max(10, Math.min(30_000, Math.floor(Math.min(maxSilenceMs, maxTotalMs) / 4))));
		watchdog.unref();
		proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			clearInterval(watchdog); // cleared before the staleness guard: the timer belongs to THIS process
			// A non-zero exit is the engine's own failure (bad flags, not signed in) and the
			// operator needs to see it — silently going idle is how "stdin is not a terminal"
			// looked like an idle session for a whole afternoon.
			if (code) this.push(`[${this.config.clientType} exited with code ${code}]`);
			// STALENESS GUARD, matching the persistent path's. Without it, an older turn's
			// `close` clobbered the newer one: `run = "idle"` while process B was still working
			// (so the brain acted on a half-done turn and could double-send), and `proc = null`
			// so stop()/interrupt()/end() could no longer kill B — ending the session left a
			// codex process still editing the repo, invisible to `alive`, diagnostics and
			// kill-tmux.
			if (this.proc !== proc) return;
			// A runner cannot know the Codex version before spawning it. An old binary reliably
			// rejects the flag before it executes the prompt, so retrying only this precise failure
			// is safe. Do NOT downgrade merely because a line failed JSON parsing: current Codex can
			// interleave tool/MCP stderr with valid JSONL, and a second run could repeat real work.
			if (!this.fellBackToRaw && code && !this.sawStructuredEvent && this.structuredOutputRejected) {
				this.fellBackToRaw = true;
				this.adapter = genericRawEngineAdapter;
				this.mode = this.adapter.mode;
				this.proc = null;
				this.push(`[${this.config.clientType} CLI rejected --json; retrying this turn with raw output]`);
				this.runOneShot(text);
				return;
			}
			if (grokConversation) {
				const after = afterGrokTurn(grokConversation, { code, rejected: grokRejectedContinuity(this.turnTail), reported: this.grokReportedSession });
				this.grokReportedSession = null;
				if (after.adopted) this.push(`[grok holds this conversation as ${after.adopted}, not the id this runner asked for; resuming that one]`);
				this.grokConversation = after.next;
				writeState(this.config.statePath, this.config.id, after.persist, "grok");
				// The flags were refused before anything ran (an argument error): the same turn again, without them.
				if (after.disable) {
					this.grokContinuity = false;
					this.proc = null;
					this.push("[grok CLI rejected its session flags; retrying this turn without conversation continuity]");
					this.runOneShot(text);
					return;
				}
			}
			// A rejected/expired explicit ID is not retried as the same turn: the CLI may have started
			// work before failing. Drop only that known-bad local key so the NEXT turn is safely fresh.
			if (code && resumedCodexThreadId && this.codexThreadId === resumedCodexThreadId) {
				this.codexThreadId = null;
				writeState(this.config.statePath, this.config.id, null, "codex");
			}
			// THE EXIT CODE STOPS BEING ONLY PROSE HERE (#545). Recorded after the staleness guard
			// on purpose: a turn aborted by its successor (see the kill above) must not overwrite
			// the report of the turn that replaced it — the loser's outcome is about a turn nobody
			// is waiting on any more.
			//
			// A signal means WE ended it (the wedge ceiling, an interrupt), which is the `killed`
			// verdict: evidence about this platform's timers, not about the engine's health.
			this.turnReport = turnReportFromExit(code, signal, this.turnLastLine, Date.now(), this.turnTail);
			// A turn we killed did not finish reading its input (#1019).
			if (this.turnReport.verdict !== "killed") this.inputs.consume(inputId);
			this.run = "idle";
			this.proc = null;
			this.deliverQueued();
		});
	}

	/** The turn is over: hand the engine the next waiting instruction, if any (#1493). */
	private deliverQueued(): void {
		if (this.stopped || this.spawnFailed) return;
		const next = this.queuedInputs.shift();
		if (next) this.input(next.text, next.opts);
	}

	/**
	 * No TTY in headless mode; control is via messages. RECORDED **and** REPORTED: recording came
	 * first (#391) because a pure no-op read as success and the transcript is what the brain and
	 * the console see — but a line in the pane is no answer to the caller, `runtime.act` had
	 * nothing to raise, so the route answered 200 (#448). A real PTY backend flips `delivered`.
	 */
	key(keys: string): { delivered: false; reason: string } {
		const reason = "this session has no terminal attached";
		this.push(`[ignored keypress ${keys.slice(0, 40)} — ${reason}]`);
		return { delivered: false, reason };
	}

	/** Abort the current turn (SIGINT, like Ctrl-C). The process stays usable. */
	interrupt(): void {
		try {
			this.proc?.kill("SIGINT");
		} catch {
			/* ignore */
		}
		this.run = "idle";
		this.lastOutputAt = Date.now();
	}

	/** Tear the process down. For a one-shot engine this is the ONLY thing that ends the session. */
	stop(): void {
		this.queuedInputs = []; // an ended session delivers nothing (#1493)
		if (this.proc) this.endProcess(this.proc);
		this.proc = null;
		this.run = "idle";
		this.stopped = true;
		// Its exit handler no longer matches this.proc, so the jobs the engine was running are closed here: unobservable from now on (#1736).
		this.jobs.engineGone();
	}

	// ── internals ────────────────────────────────────────────────────────────

	private onStdout(chunk: string): void {
		this.lastOutputAt = Date.now();
		this.sawOutputSinceInput = true; // a slow first token must NOT count as idle
		this.buf += chunk;
		let nl: number;
		// biome-ignore lint/suspicious/noAssignInExpressions: standard line-buffer drain
		while ((nl = this.buf.indexOf("\n")) >= 0) {
			const line = this.buf.slice(0, nl).trim();
			this.buf = this.buf.slice(nl + 1);
			if (!line) continue;
			if (this.mode === "stream-json") {
				if (this.handle(line)) this.sawStructuredEvent = true;
				else {
					if (this.adapter.rejectsStructuredOutput?.(line)) this.structuredOutputRejected = true;
					this.pushUnframed(line);
				}
			} else this.pushRaw(line); // raw engine — the line IS the terminal output
		}
		// A TUI/raw engine may render without newlines; surface the partial output and cap
		// growth at 16KB. Claude's stream-json, though, emits ONE JSON object per line and a
		// single event (a large tool_result / the final `result`) can legitimately exceed
		// 16KB — truncating mid-line there corrupts the event, and losing a `result` line
		// wedges the turn "thinking" forever (stream-json has no idle backstop). So give the
		// structured path a far larger ceiling; only a pathologically huge line resets it.
		const cap = this.mode === "raw" ? 16 * 1024 : 4 * 1024 * 1024;
		if (this.buf.length > cap) {
			if (this.mode === "raw") this.pushRaw(this.buf);
			// Said in the pane (#898): an event this size was discarded whole, and a reader could not
			// tell a dropped tool result from one that never came.
			else this.push(`[a ${this.buf.length.toLocaleString("en-US")}-character line of engine output was too large to keep and was dropped]`);
			this.buf = "";
		}
	}

	/** A stored id is used only for the supported structured `codex exec` shape. */
	private get codexResumeThreadId(): string | null {
		return this.config.clientType === "codex" && this.mode === "stream-json" && isCodexThreadId(this.codexThreadId) ? this.codexThreadId : null;
	}

	/**
	 * A line a STRUCTURED engine printed outside its protocol — not JSON at all (#889).
	 *
	 * A one-shot turn's stderr shares this stream, and it is where the diagnosis lives: Codex logged
	 * `ERROR codex_api…: 401 Unauthorized` there on every retry. It was dropped, which is how a turn
	 * that failed for a stated reason reached the pane and the report as no output at all. JSON this
	 * build does not recognise is still skipped — that is protocol noise, not the engine talking.
	 */
	private pushUnframed(line: string): void {
		try {
			JSON.parse(line);
			return;
		} catch {
			/* not JSON — the engine's own words */
		}
		const clean = stripAnsi(line).trim();
		if (!clean) return;
		this.push(`[${this.binName}] ${clean}`);
		appendTurnTail(this.turnTail, clean);
	}

	/** Raw-engine stdout: strip ANSI control codes and append to the transcript. */
	private pushRaw(line: string): void {
		const clean = stripAnsi(line);
		if (clean.trim()) {
			this.push(clean);
			appendTurnTail(this.turnTail, clean);
			// The engine's own words, kept for the turn's report (#545) — captured on the way in,
			// never scraped back out of the rendered pane.
			this.turnLastLine = clean.trim();
		}
		this.trimTranscript();
	}

	/** Keep the newest 3,000 records once past 4,000, and COUNT what went (#898). */
	private trimTranscript(): void {
		if (this.transcript.length <= 4000) return;
		this.droppedRecords += this.transcript.length - 3000;
		this.transcript = this.transcript.slice(-3000);
	}

	private handle(line: string): boolean {
		const events = this.adapter.parseLine(line);
		for (const ev of events) {
			switch (ev.kind) {
			case "session":
				if (this.config.clientType === "claude") {
					this.claudeSessionId = ev.sessionId;
					writeState(this.config.statePath, this.config.id, ev.sessionId, "claude");
				} else if (this.config.clientType === "codex" && isCodexThreadId(ev.sessionId)) {
					this.codexThreadId = ev.sessionId;
					writeState(this.config.statePath, this.config.id, ev.sessionId, "codex");
				}
				break;
			case "assistant_text":
				this.push(`[${stamp()}] ${ev.text}`); // timestamped agent reply
				break;
			case "tool_use":
				this.push(`⚙ ${ev.name} ${shortInput(ev.input)}`); // ⚙
				// The result arrives in a LATER event carrying only `tool_use_id`, and how much
				// of it reaches the pane depends on which tool it was (#700) — so the name is
				// remembered here and read back in `settleAct`'s sibling branch below.
				if (ev.id) this.toolNames.set(ev.id, ev.name);
				this.noteAct(ev.block);
				this.noteEdit(ev.name, ev.input);
				this.shellEdits?.begin(ev.id, ev.input);
				break;
			case "tool_result": {
				// `""` when the call was not seen (a pane that began mid-turn, a runner restart):
				// an unknown tool takes the conservative budget rather than the generous one.
				const tool = this.toolNames.get(ev.toolUseId) ?? "";
				this.toolNames.delete(ev.toolUseId);
				this.push(renderToolResult(toolResultMark(ev.block), ev.content, tool)); // ↳✓ / ↳✗ (#597)
				this.settleAct(ev.block);
				this.shellEdits?.end(ev.toolUseId);
				break;
			}
			case "job_started":
				this.jobs.started(ev);
				break;
			case "job_ended":
				this.jobs.ended(ev);
				break;
			case "job_set":
				this.jobs.reconcile(ev.running);
				break;
			case "engine_error":
				this.push(`[${this.binName}] error: ${ev.text}`);
				appendTurnTail(this.turnTail, `error: ${ev.text}`);
				break;
			case "turn_end": {
				const failure = ev.isError ? ev.result : "";
				if (failure) {
					this.push(`[error] ${failure}`);
					appendTurnTail(this.turnTail, `[error] ${failure}`);
				}
				// The structured path's ANALOGUE of a non-zero exit (#545). Claude has no process
				// per turn, so `exitCode` is honestly null and the verdict comes from the protocol's
				// own `is_error` — the same claim, in the words the engine states it in. Without
				// this the field would exist for three engines and silently not for the flagship.
				this.turnReport = turnReportFromTurnEnd(this.config.clientType, ev.raw, ev.isError, failure, Date.now(), this.turnTail);
				this.inputs.consume(this.pendingInputs.shift() ?? null);
				// The same event that ends the turn also reports what the turn COST (#267). It was
				// parsed and thrown away, which is why Engine spend was absent from the ledger.
				// An errored turn still burned tokens, so this is recorded regardless of is_error.
				const usage = parseEngineUsage(ev.raw, `${this.config.id}:${this.usageRunId}:${this.usageSeq++}`);
				// Grok's `end` event names the session it ran in (#1197): kept to be cross-checked against the id this runner asked for.
				this.grokReportedSession = reportedGrokSession(ev.raw);
				if (usage) {
					this.records.pushUsage(usage, MAX_PENDING_USAGE);
				}
				// The turn ended, so no further `tool_result` is coming for anything still waiting.
				// Publish it with an UNKNOWN outcome rather than dropping it: "it ran this and we
				// never saw whether it worked" is a materially different claim from silence, and
				// silence is what a supervisor would read as "it did nothing".
				this.flushAwaitingActs();
				this.shellEdits?.clear();
				this.toolNames.clear(); // no further result is coming for anything still named here
				this.run = "idle"; // the turn is OVER — a fact, not a guess
				break;
			}
			default:
				break;
			}
		}
		// Keep the in-memory transcript bounded. Counts ENTRIES, and an entry may now be a
		// multi-line block (a result, or a long assistant reply) rather than one line — the
		// character bound that matters is `MAX_PANE` in runtime.ts, applied on the way out.
		this.trimTranscript();
		return events.length > 0;
	}

	private push(line: string): void {
		this.transcript.push(line);
	}

	private noteEdit(name: string, input: unknown): void {
		const path = editedPathFromToolUse(name, input, this.config.workDir);
		if (path) this.editedPaths.add(path);
	}

	/**
	 * A `tool_use` block just went past — record it if the command it carries is consequential
	 * (#294). Nearly every call classifies to nothing and costs one regex sweep.
	 */
	private noteAct(block: Record<string, unknown>): void {
		const command = commandFromToolInput(block.input);
		if (!command) return;
		const toolUseId = typeof block.id === "string" && block.id ? block.id : `${this.config.id}:${this.actSeq++}`;
		const acts = classifyCommand(`${this.actsRunId}:${toolUseId}`, command);
		if (!acts.length) return;
		this.awaitingResult.set(toolUseId, acts);
	}

	/**
	 * The matching `tool_result` arrived — stamp the outcome and publish.
	 *
	 * The result carries more than the outcome: `gh pr create --fill` states its PR number nowhere
	 * but its own stdout, so an unnumbered `pr.open`/`pr.merge` takes it from here (#417). It is read
	 * from the RAW `block.content`, never from `renderToolResult()`'s display lines — those are cut to
	 * the pane's budget (`transcript-lines.ts`) and would drop the URL off a verbose result.
	 *
	 * This path (and `noteAct`) is reachable ONLY from structured adapter events. Claude emits
	 * `assistant` → `tool_use`, `user` → `tool_result`; Codex `exec --json` emits
	 * `command_execution`, which the adapter normalizes to the same shape. Raw engines have no such
	 * framing, so scraping their transcript would be the temporal guess `pull-attribution.ts`
	 * refuses.
	 */
	private settleAct(block: Record<string, unknown>): void {
		const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
		const acts = this.awaitingResult.get(id);
		if (!acts) return;
		this.awaitingResult.delete(id);
		const ok = toolCallOk(block);
		const settled = fillPushedShaFromResult(fillTargetFromResult(acts, block.content), block.content).map((a) => ({ ...a, ok }));
		// A completed `gh pr merge` prints neither SHA: ask GitHub what it did (#1350) before publishing.
		if (!trackMergeLookups(settled, resultText(block.content), () => this.config.gh?.() ?? liveGh(this.config.workDir, mergeEnv(process.env, this.config.env)), (a) => this.publishAct(a), this.actLookups)) for (const a of settled) this.publishAct(a);
	}

	/** Wait (bounded) for merge lookups still in flight, so the final drain keeps the evidence they are fetching (#1350). */
	settleActs(): Promise<void> {
		return settleMergeLookups(this.actLookups);
	}

	/** Publish everything still waiting, with an unknown outcome. */
	private flushAwaitingActs(): void {
		for (const acts of this.awaitingResult.values()) {
			for (const a of acts) this.publishAct(a);
		}
		this.awaitingResult.clear();
	}

	private publishAct(act: EngineActRecord): void {
		// Drops the NEWEST at the cap — see MAX_PENDING_ACTS for why this queue is the opposite
		// way round from the usage one.
		this.records.pushAct(act, MAX_PENDING_ACTS);
	}

	/**
	 * Hand over the consequential acts seen since the last drain, and forget them (#294).
	 *
	 * Drained rather than re-reported for the same reason as {@link takeUsage}: a 3s capture poll
	 * must not re-send the same merge forever. The cloud's insert is keyed on
	 * {@link EngineActRecord.id}, so the genuine race — the console's poll and the Pilot's own
	 * capture draining at the same moment — still cannot write the act twice.
	 *
	 * A raw engine returns an empty array, always. Nothing parses its stdout, so it has nothing to
	 * hand over; an empty list here means "not observed", never "nothing happened".
	 */
	takeActs(): EngineActRecord[] {
		return this.records.takeActs();
	}

	/**
	 * Hand over the measured spend since the last drain, and forget it (#267).
	 *
	 * Draining rather than re-reporting keeps a 3s capture poll from re-sending the same rows
	 * forever; the cloud's insert is keyed on {@link EngineUsageRecord.id} and ignores conflicts,
	 * so the genuine race — two callers draining at once, or a retry — still cannot double-count.
	 *
	 * A raw engine returns an empty array here, always: nothing parses its stdout for usage, so
	 * there is nothing to hand over and the cloud writes no row for it.
	 */
	takeUsage(): EngineUsageRecord[] {
		return this.records.takeUsage();
	}

	/**
	 * The cursor protocol (#1358): forget what the cloud has confirmed it persisted, then hand over everything still pending
	 * WITHOUT forgetting it, with the cursor that acknowledges exactly this batch. Used instead of {@link takeUsage} /
	 * {@link takeActs} by a caller that sent an `ack`, so a capture that timed out but ran, or whose persistence failed, loses nothing.
	 */
	readRecords(ack: RecordAck | undefined): { usage: EngineUsageRecord[]; acts: EngineActRecord[]; cursor: RecordCursor } {
		this.records.acknowledge(ack);
		return this.records.peek();
	}
}

/** Local wall-clock "HH:MM:SS" for transcript timestamps (runner is a Node process). */
function stamp(): string {
	return new Date().toTimeString().slice(0, 8);
}

/**
 * Split a launch command into bin + args, respecting single/double quotes — the way a shell
 * would, because that is what a user editing an engine preset is writing.
 *
 * Quotes are stripped wherever they appear in a token, not only when they wrap the whole thing.
 * The earlier alternation (`"…" | '…' | \S+`) only recognised a fully-quoted token, so
 * `-c model="o3"` reached the engine as the literal `model="o3"` and
 * `--append-system-prompt="be terse"` split at the space. A preset is free text; it has to
 * tokenize like the command line it looks like.
 */
export function parseCommand(command: string | undefined): { bin: string; args: string[] } {
	const src = command ?? "";
	const tokens: string[] = [];
	const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
	let i = 0;
	while (i < src.length) {
		while (i < src.length && isSpace(src[i])) i++;
		if (i >= src.length) break;
		const tokenStart = i;
		let out = "";
		while (i < src.length) {
			const ch = src[i];
			// A DOUBLE quote always opens a span — that is what `--flag "two words"` means and
			// what anyone typing this expects.
			//
			// A SINGLE quote opens one only at a token boundary (token start, or right after `=`),
			// because in ordinary English it is an apostrophe. This field is a preset text box, not
			// a shell: a real shell would pair the two apostrophes in `don't guess and don't stop`
			// and hand the engine `dont guess and dont` plus a stray `stop`, which is exactly the
			// mangling seen here. `--agent='my agent'` and `'my agent'` still work.
			const opens = ch === '"' || (ch === "'" && (i === tokenStart || src[i - 1] === "="));
			if (opens) {
				const close = src.indexOf(ch, i + 1);
				if (close !== -1) {
					out += src.slice(i + 1, close);
					i = close + 1;
					continue;
				}
				// Unterminated — the character is literal, not the start of a span.
				out += ch;
				i++;
				continue;
			}
			if (isSpace(ch)) break;
			out += ch;
			i++;
		}
		tokens.push(out);
	}
	return { bin: tokens[0] ?? "", args: tokens.slice(1) };
}
