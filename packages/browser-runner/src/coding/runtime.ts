import { confineWorkDir, realPathOf } from "./workdir-guard.js";
import { confineCloneTarget, requireEmptyCloneTarget, resolveCloneLocation } from "./clone-target.js";
import { codingEngineModelProblem } from "./engine-model-policy.js";
import type { RecordAck, RecordCursor } from "./record-cursor.js";
import { actDigest, type EngineInputs } from "./input-ledger.js";
import { recoverCheckout, type RecoverInput } from "./checkout-recover.js";
import { cleanCheckout, type CheckoutCleanAction } from "./checkout-clean.js";
import { parkRestore, parkSnapshot } from "./park-snapshot.js";
import { runObjective } from "./run-objective.js";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { RunnerInputError } from "../errors.js";
import { JobOutbox, type JobEnd, type TrackedJob } from "./session-jobs.js";
import { defaultStatePath, HeadlessSession } from "./headless.js";
import type { EngineTurnReport } from "./engine-turn.js";
import type { EngineActRecord } from "./engine-acts.js";
import type { EngineUsageRecord } from "./engine-usage.js";
import type { ClientType } from "./handlers.js";
import type { EngineAuthResolved } from "./engine-auth.js";
import type { EngineInvocationMode } from "./engine-adapter.js";
import { type GitCmd, InspectError, readGitRemoteOrigin, readRepoFile, type RepoSearchMode, repoSearch, repoSync, repoTree, runRepoGit } from "./inspect.js";
import { fastForwardRepo, type GitWriteCmd, switchRepoBranch } from "./repo-write.js";
import { resolveHomePath, homeRelative, type ResolvedWorkdir } from "./home-path.js";
import { checkWorkdir, cloneIntoWorkdir, ensureRepo, sanitizeSessionName } from "./repo.js";
import { type CloneProtocol, CloneJobs } from "./repo-clone-job.js";
import { defaultReceiptStorePath } from "./clone-receipt-store.js";
import { asTurnAuthor, type TurnAuthor } from "./turn-author.js";
import type { GhGuardReport } from "./gh-guard.js";
import { CleanupManager } from "./cleanup.js";
import { reconcileAllWorktrees } from "./isolated-routes.js";
import { type IsolatedCheckout, runIdForSession, startIsolatedCheckout, worktreeRootFor } from "./isolated-start.js";

/**
 * The coding runtime: the local "hands" that hold live coding-engine sessions — CLI child
 * processes ({@link HeadlessSession}), NOT tmux panes — the counterpart of the browser
 * runtime's Playwright page management (#247).
 *
 * The remote brain (CodingSessionWorkflow) drives sessions through the
 * `/coding/*` HTTP surface: start a session, `capture` what the CLI shows, `act`
 * (send a message), and `end`. A human can attach via the takeover helpers for the
 * "stuck" handoff. Keystrokes are NOT part of that surface — see `act` (#448).
 *
 * Kept separate from `LocalRunner` (Playwright) so the two runtimes share the
 * runner harness — registration, tunnel, auth — without entangling their guts.
 */

export interface StartCodingInput {
	sessionId: string;
	repoId: string;
	clientType: ClientType;
	/** Explicit working dir (tests / already-cloned). When omitted, derived under the repos base dir. */
	workDir?: string;
	/** Clone source — fetched on first start if the working dir is absent. */
	cloneUrl?: string;
	/**
	 * Clone source for an owner-configured `workDir`, used only when that path is absent or empty
	 * (#828). A separate field, not `cloneUrl`, because a runner older than #828 would treat a
	 * `cloneUrl` beside a non-empty folder with no `.git` (a monorepo subfolder) as a clone target
	 * and refuse to start; it ignores this one and runs in the folder as it always has.
	 */
	emptyCheckoutCloneUrl?: string;
	branch?: string;
	/** Clone credential for a private repo (GitHub App installation token, GitLab PAT, …). */
	token?: string;
	/** Username half of that credential — provider-specific (#221). Default `x-access-token`. */
	tokenUsername?: string;
	env?: Record<string, string>;
	/** Override the agent binary (tests / a custom `claude` path). */
	bin?: string;
	/** The exact CLI launch command for this session's engine (e.g. `claude --dangerously-skip-permissions`, `codex`). */
	command?: string;
	/**
	 * A previous coding-session id whose engine conversation this one should continue (#408).
	 * Optional and additive: a runner published before #408 ignores it and starts clean, which is
	 * exactly what every re-open did before this existed.
	 */
	resumeFrom?: string;
	/** Start without any saved conversation, this session's own included (#1076). An older cloud omits it. */
	fresh?: boolean;
	/**
	 * The platform's own record of this repository, rendered as a context brief, for the engine to
	 * lead its FIRST turn with if it comes up without a conversation of its own (ADR 0005, #693).
	 *
	 * The cloud always sends it (except when the user asked for a clean slate) and this side decides
	 * whether it is needed, because only this side knows whether `--resume` actually landed. A runner
	 * published before #693 ignores it and starts cold — today's behaviour — which is why the cloud
	 * reports {@link StartCodingResult.seeded} rather than its own intent.
	 */
	seed?: string;
	/**
	 * Repositories a `gh` WRITE from this session may name (#679).
	 *
	 * Comes from the CLOUD, never from the checkout: the Engine has a shell in that checkout and
	 * could rewrite `git remote origin`, so a scope derived locally would be a scope the Engine can
	 * widen itself. Absent (an older cloud) means the guard is not installed — "not said" is not
	 * "allow nothing", and refusing every write on an absent field would break those sessions.
	 */
	ghScope?: string[];
	/**
	 * The repository's checkout/publishing preset (#1708): `isolated-direct` or `isolated-pr` start the engine in a runner-managed worktree
	 * at the latest `branch` commit. Absent (an older cloud, or a repository that chose nothing) means the repository's own folder, as always.
	 */
	strategy?: string;
	/** Attribute the files the engine's shell commands change (#1717). Sent only for an explicit shared-direct repository; absent (an older cloud) tracks nothing. */
	trackShellEdits?: boolean;
}

/**
 * What `/coding/start` answers: the first snapshot, plus the one fact only this side knows —
 * whether the engine actually launched with a conversation to continue (#408).
 *
 * On the snapshot rather than beside it because every other "the machine decided this, not the
 * cloud" field (`authResolved`, `engineRuntime`) rides there too, and because the cloud reads the
 * start response and the capture response through the same shape.
 */
export interface StartCodingResult extends CodingSnapshot {
	resumed: boolean;
	/**
	 * The engine came up with NO conversation of its own and is holding the cloud's context brief to
	 * lead its first turn with (ADR 0005, #693).
	 *
	 * Never true at the same time as `resumed`: the brief is the fallback, and an engine that has its
	 * own conversation is not given one. `false` when no brief was sent, when the engine resumed, or
	 * when the session was already running here — a re-attach does not re-brief an engine mid-work.
	 */
	seeded: boolean;
	/**
	 * How the folder this session runs in was resolved on THIS machine (#1379): what was asked for, the absolute path it became, and which
	 * rule produced it. Absent when the session already existed (nothing was resolved) or no folder was named (a managed clone).
	 */
	workDirResolution?: ResolvedWorkdir;
	/** Present only for an isolated session (#1708): the worktree the engine runs in. A runner older than this never reports it. */
	checkout?: IsolatedCheckout;
}

export type CodingAction =
	/**
	 * `author` is who WROTE this turn (#505). `/coding/act` is a shared door — the console's
	 * manual `/message`, MCP, the Overseer's delegation and the Pilot all arrive through it — and
	 * the Engine sees every one of them as `role: "user"`. Optional because a caller that does not
	 * declare an author has said nothing, and `turn-author.ts` renders that as nothing.
	 */
	| {
			kind: "message";
			text: string;
			author?: TurnAuthor;
			/**
			 * The platform's record of this repo, composed by the cloud for THIS turn (#693 slice 2).
			 * Spent only when the engine holds no conversation of its own — see `HeadlessSession.input`.
			 */
			replay?: string;
			/**
			 * The cloud's id for this input (#1019) — an owner directive's id. Reported back in
			 * {@link CodingSnapshot.consumedInputs} once a completed turn has read it.
			 */
			inputId?: string;
			/**
			 * The run's objective, verbatim as the platform accepted it (#1019): delivered ahead of the
			 * instruction and attributed to the platform, not to whoever wrote `text`.
			 */
			objective?: { runId: string; text: string; origin?: { kind?: string; by?: string }; constraints?: string[] };
			/** `"interrupt"` replaces a running one-shot turn (deliberate steering); anything else waits behind it (#1493). */ whenBusy?: "queue" | "interrupt";
	  }
	/**
	 * Still in the union, and refused by `act` (#448). The cloud no longer constructs it — the
	 * kind is gone from `CodingActionKind` there — but this runner is a published npm package
	 * that any caller can POST to, so the shape has to be RECOGNISED in order to be refused.
	 * Dropping it from the union would make an old client's keystroke fall into `default` as an
	 * "Unknown coding action", which is a worse sentence for the one thing it definitely is.
	 */
	| { kind: "keys"; keys: string }
	| { kind: "interrupt" };

export interface CodingSnapshot {
	sessionId: string;
	pane: string;
	/** The pane's length BEFORE the 64 KiB cut (#898), so a reader can say "the last N of M". */
	paneChars?: number;
	ready: boolean;
	runState: "idle" | "thinking" | "responding";
	alive: boolean;
	/**
	 * What credential the engine actually got, and what the engine actually is (#248). Rides on
	 * the snapshot because this is the ONLY side that can know the first one — the cloud picks a
	 * mode, the machine's own shell decides the outcome. Enum only, never a key or token.
	 */
	authResolved: EngineAuthResolved;
	engineRuntime: "child-process";
	/** Whether this runner is parsing structured engine events or forwarding raw stdout (#731). */
	engineMode: EngineInvocationMode;
	/** Named downgrade warning when Claude, the structured engine, is actually running raw (#731). */
	engineModeWarning: string | null;
	/**
	 * How the last COMPLETED turn ended (#545) — the outcome the pane used to hold only as prose.
	 *
	 * Rides beside `alive`/`runState` rather than changing either: this session can still take a
	 * turn (`alive`) and is not taking one right now (`runState: "idle"`) even when the last turn
	 * exited 1. Both of those were true and correct in the production capture that filed this
	 * issue; what was missing is this field, so nothing in the platform could see three consecutive
	 * exit-1s that were printed in the pane each time.
	 *
	 * Absent = not measured (no turn has finished, or the runner predates the field). Never "fine".
	 */
	lastTurn?: EngineTurnReport;
	/**
	 * Ids (from `inputId`) of inputs a completed turn consumed, newest last (#1019). Absent when none
	 * has, or on a runner that predates the field — never read as "nothing was consumed".
	 */
	consumedInputs?: string[];
	/**
	 * Ids of inputs this session ACCEPTED (handed to the engine), newest last and bounded (#1019) — present
	 * on every snapshot from a `coding.input-idempotent` runner, so "absent" means an older runner.
	 */
	acceptedInputs?: string[];
	/** Set when this act carried an inputId the session had already accepted WITH THE SAME CONTENT: nothing was sent again. */
	duplicateInput?: string;
	/** Set when this act's inputId was already accepted with DIFFERENT content (#1019): refused, nothing was sent. */
	inputConflict?: string;
	/** Whose input record this is, which engine process is current, and the newest entries bound to content and process (#1019). */
	engine?: EngineInputs;
	/**
	 * Measured engine spend since the last drain (#267) — present ONLY when the caller asked to
	 * drain, so the many read-only capture callers (chat context, sign-in detection, repo status)
	 * cannot consume records the ledgering caller needs. Absent for a raw engine, which reports
	 * nothing measurable; absent is the honest answer there, a zero would not be.
	 */
	usage?: EngineUsageRecord[];
	/**
	 * Consequential acts observed since the last drain (#294) — a PR opened or merged, a push, a
	 * force-push, a delete, a deploy. Present under the SAME `drainUsage` opt-in as spend: the two
	 * cloud callers that pass it are exactly the two that persist what a run did, and letting a
	 * read-only capture drain either one would silently discard records the recorder needed.
	 *
	 * Absent for a raw engine — nothing parses its stdout, so an empty list means "not observed",
	 * never "nothing happened".
	 */
	acts?: EngineActRecord[];
	/**
	 * The cursor that acknowledges exactly the `usage` and `acts` in this snapshot (#1358); present only when the caller sent an
	 * `ack`. The cloud persists the records, then sends this back as the next capture's `ack`; only then are they forgotten.
	 */
	recordCursor?: RecordCursor;
}

/** Hard cap on a pane returned to the brain/console (matches the worker MAX_PANE_CHARS). */
const MAX_PANE = 64 * 1024;

export class CodingRuntime {
	private sessions = new Map<string, HeadlessSession>();
	/**
	 * Which agent instance each session belongs to (#1164). One `pags up` serves every agent on the
	 * machine, and every relayed request names the instance whose socket it arrived on — so a session
	 * started by one agent must not be driven, read or ended through another's. Bound at `/coding/start`;
	 * a session with no binding (one started before this, or by a local caller) answers to anyone, as before.
	 */
	private owners = new Map<string, string>();
	/** The ends of the background jobs engines reported, for the CLI relay to carry to the platform (#1736). */
	private readonly jobOutbox = new JobOutbox();

	/**
	 * Sessions a platform run owns, and until when (#1178). A run is a sequence of turns with the Pilot deciding BETWEEN them — up to 12
	 * minutes in which the engine sits at `runState: "idle"`, which the update guard reads as safe to restart. The run says it owns the
	 * session with a lease on each capture (`holdForRun`), the lease outlives the longest decision, and an expired one stops counting by
	 * itself, so a run that died without releasing cannot pin a machine forever. Memory-only like the sessions themselves: a restart
	 * that does happen loses both together.
	 */
	private runLeases = new Map<string, number>();

	/** The longest lease a caller may ask for — a decision is bounded at 12 minutes, so this is a cap, not a default. */
	static readonly MAX_RUN_LEASE_MS = 20 * 60_000;

	/** A platform run owns this session for `leaseMs` more (capped). A non-positive or non-finite lease releases it. */
	holdForRun(sessionId: string, leaseMs: unknown, now: number = Date.now()): void {
		if (!this.sessions.has(sessionId)) return;
		if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
			this.runLeases.delete(sessionId);
			return;
		}
		this.runLeases.set(sessionId, now + Math.min(leaseMs, CodingRuntime.MAX_RUN_LEASE_MS));
	}

	/** The run is over with this session; it is no longer owned. */
	releaseRun(sessionId: string): void {
		this.runLeases.delete(sessionId);
	}

	/** Does a live platform run own this session right now? */
	ownedByRun(sessionId: string, now: number = Date.now()): boolean {
		const until = this.runLeases.get(sessionId);
		if (until === undefined) return false;
		if (until <= now) {
			this.runLeases.delete(sessionId);
			return false;
		}
		return true;
	}

	/**
	 * Coding turns that are running here (#896, #1007).
	 *
	 * A retained session is a conversation, not necessarily work in flight: a healthy engine remains
	 * available at `runState: "idle"` between turns. Runner updates must protect only turns that can
	 * be interrupted. If this runtime cannot observe a session's state, retain the conservative busy
	 * answer rather than restarting across work whose state it cannot prove is idle.
	 */
	liveWork(): string[] {
		return [...this.sessions.entries()].flatMap(([sessionId, s]) => {
			// The engine lives on the session's CONFIG (#1053): reading a top-level `clientType` — which a
			// HeadlessSession does not have — labelled every live Claude turn "coding turn is lost on a restart".
			const engine = s.config?.clientType ?? "";
			const consequence = engine === "claude" ? "Claude conversation resumes after a restart" : `${engine || "coding"} turn is lost on a restart`;
			try {
				// `alive: false` is an observed inactive session. Any other answer (including a
				// malformed older implementation) is unknown and must fail closed below.
				const alive = s.alive;
				if (alive === false) return [];
				const state = s.runState();
				// Idle BETWEEN the turns of a platform run is not idle: the Pilot is deciding and the engine's context is the run's (#1178).
				if (alive === true && state === "idle") return this.ownedByRun(sessionId) ? [`coding session ${sessionId} (idle, owned by a platform run): ${consequence}`] : [];
				if (alive === true && (state === "thinking" || state === "responding")) return [`coding session ${sessionId} (${state}): ${consequence}`];
				// An unrecognised `alive`/`runState` pair is not proof that an engine is idle.
				return [`coding session ${sessionId} (${typeof state === "string" ? state : "unknown"}): ${consequence}`];
			} catch {
				// Do not turn a failed state probe into permission to restart the machine.
				return [`coding session ${sessionId} (unknown): ${consequence}`];
			}
		});
	}
	/** Background cold-start clones, one per folder (#858). Durable across a crash or forced
	 *  restart via a receipt under `reposBaseDir` (#1459) — set in the constructor, once
	 *  `reposBaseDir` itself is assigned. */
	private cloneJobs!: CloneJobs;
	/** Clones are background local work, not coding turns (#1458). */
	cloneWork(): string[] { return this.cloneJobs.liveWork(); }
	/**
	 * Active human handoffs keyed by session id. `resolved` flips when the human
	 * finishes (console "Resume" / submits a value); the brain workflow polls
	 * {@link takeoverStatus} and continues once it does — the coding-session analogue of
	 * the browser runtime's handoff-status machinery.
	 */
	private takeovers = new Map<string, { reason: string; label: string; resolved: boolean; value?: string }>();

	/** Base directory under which repos are cloned (one subdir per repo). */
	constructor(private readonly reposBaseDir: string = join(homedir(), ".config", "proagentstore", "repos")) {
		this.cloneJobs = new CloneJobs(undefined, { receiptsPath: defaultReceiptStorePath(this.reposBaseDir) });
	}

	/**
	 * Post-run cleanup (#1265): the mode the platform set for this machine, the per-run TMPDIR and the
	 * sweeps. Built lazily so a test that never starts a session creates no exit hook; gentle until the
	 * platform says otherwise.
	 */
	private cleanupManager: CleanupManager | null = null;
	/** Sessions running in a managed worktree (#1708), by session id. */
	private isolated = new Map<string, IsolatedCheckout>();
	/** Files the engine of an ENDED session wrote (#1714), newest last and bounded: a run parks AFTER its engine stops, and resumes in a new process. */
	private endedEdits = new Map<string, Set<string>>();
	get cleanup(): CleanupManager {
		this.cleanupManager ??= new CleanupManager({ baseDir: join(this.reposBaseDir, ".."), reposBaseDir: this.reposBaseDir });
		return this.cleanupManager;
	}

	/** Session ids with a live engine, and their engine pids — what a sweep must never touch. */
	private liveSessions(): { ids: Set<string>; roots: number[] } {
		const live = this.enginePids();
		return { ids: new Set(live.map((l) => l.sessionId)), roots: live.map((l) => l.pid) };
	}

	/** A cleanup pass on demand (the platform's "clean now"): reports what it ended and the bytes freed. */
	async cleanupNow(reason: string) {
		const live = this.liveSessions();
		return this.cleanup.runPass(reason, live.ids, live.roots);
	}

	/** Capabilities advertised to PAGS at registration. `coding.inspect` signals the
	 *  read-only code-inspection endpoints exist, so the cloud offers the grounding tools
	 *  (older runners omit it → the cloud degrades to terminal-only). */
	static capabilities(): string[] {
		// `coding.repo-write` announces the ONE write verb (#322). Advertised rather than probed, so
		// a reader of the registration can see which machines can restore a branch invariant; the
		// cloud still never trusts it, because an older runner simply 404s and the policy reports
		// that it asked and was not answered.
		// `coding.capture-ack` (#1358): a capture that names an `ack` cursor READS its usage/act records without deleting them, and
		// they go only when a later capture acknowledges them — so a capture that timed out but ran, or whose persistence failed,
		// loses nothing. A runner without it drains destructively and returns no cursor, which a cloud reads as "not available".
		// `coding.run-objective` (#1019): a message may carry the run's objective, delivered verbatim and
		// attributed to the platform. `.v2`: attributed by its VERIFIED origin (run-objective.ts) — a cloud
		// sends the objective only to a v2 runner, so an older one is never made to call it the owner's.
		// `coding.input-idempotent`: a message whose inputId this session already accepted is not run again,
		// and every snapshot lists the accepted ids, so a retry after a lost reply can be reconciled.
		// `.v3` renders the owner's constraints in force with the objective; `coding.engine-identity`: every snapshot
		// names its input ledger and engine process, and an id is deduplicated together with its content (input-ledger.ts).
		return ["coding.sessions", "coding.stream", "human.takeover", "coding.inspect", "coding.repo-write", "coding.run-objective", "coding.run-objective.v2", "coding.run-objective.v3", "coding.input-idempotent", "coding.engine-identity", "coding.checkout-clean", "coding.capture-ack", "coding.branches", "coding.worktrees"];
	}

	/**
	 * Resolve the workDir for a read-only inspection. Prefer the tracked session's real
	 * workDir (authoritative even for managed clone dirs); fall back to an explicit path
	 * (the cloud passes the D1 `repo.workdir` when the session map is empty after a runner
	 * restart). Expands a leading `~` the same way start() does.
	 *
	 * An explicit path is CONFINED (#1165): never the home folder or above it, never inside a
	 * credential directory — so `{ workDir: "~", path: ".ssh/id_ed25519" }` is refused rather
	 * than a confined read of a private key. See `workdir-guard.ts`.
	 */
	private resolveWorkDir(input: { sessionId?: string; workDir?: string }): string {
		if (input.sessionId) {
			const s = this.sessions.get(input.sessionId);
			// The session's own folder answers to the same rule: a session started in `~` must not reopen it.
			if (s) return confineWorkDir(s.config.workDir, { allow: [this.reposBaseDir, worktreeRootFor(this.reposBaseDir)] });
		}
		if (input.workDir) return confineWorkDir(input.workDir, { allow: [this.reposBaseDir] });
		throw new InspectError("no session or workDir to inspect");
	}

	/** Where a parked run's checkout is (#1077): its declared folder, else the managed clone dir `start()` uses. */
	private parkWorkDir(input: { workDir?: string; repoId?: string }): string {
		if (input.workDir) return confineWorkDir(input.workDir, { allow: [this.reposBaseDir] });
		if (input.repoId) return join(this.reposBaseDir, sanitizeSessionName(input.repoId));
		throw new InspectError("no workDir or repoId for the parked checkout");
	}

	/** Set a parked run's work aside on its own ref (#1077); only a verified `owned` list is read from the wire — unknown ownership leaves a dirty checkout untouched (#1547). */
	parkSnapshot(input: { workDir?: string; repoId?: string; runId: string; owned?: string[]; sessionId?: string }) {
		// #1714: for a shared checkout the cloud may name the SESSION instead of a list; the paths ownership rests on are then the ones this
		// runner watched the engine write (`editedPaths`). Unknown session, or a raw engine that reports none, leaves a dirty tree untouched.
		const owned = Array.isArray(input.owned) && input.owned.every((p) => typeof p === "string") ? input.owned : input.sessionId ? [...(this.sessions.get(input.sessionId)?.editedPaths ?? this.endedEdits.get(input.sessionId) ?? [])] : undefined;
		return parkSnapshot(this.parkWorkDir(input), input.runId, owned ? { owned } : {});
	}

	/** The deps the checkout-strategy routes (`isolated-routes.ts`) run on (#1714, #1713). */
	isolatedRouteDeps() {
		return {
			resolveWorkDir: (i: { workDir?: string; repoId?: string }) => this.parkWorkDir(i),
			root: worktreeRootFor(this.reposBaseDir),
			liveRunIds: () => new Set([...this.sessions.keys()].map((id) => runIdForSession(id)).filter((r): r is string => !!r)),
		};
	}

	/** Runner start (#1714): clean, published worktrees of runs that are gone are removed; every other leftover is kept and reported. */
	reconcileWorktrees() {
		const d = this.isolatedRouteDeps();
		return reconcileAllWorktrees(d.root, d.liveRunIds());
	}

	/** The confined checkout folder for a repo-scoped call that has no session (#1700, #1701). */
	repoWorkDir(input: { workDir?: string; repoId?: string }): string {
		return this.parkWorkDir(input);
	}

	worktreeRoot = (): string => worktreeRootFor(this.reposBaseDir); // #1709: where this machine's managed per-run checkouts live

	/** Stash or discard a checkout's local changes with a backup, then optionally fast-forward it (#1324, `checkout-clean.ts`). */
	checkoutClean(input: { workDir?: string; repoId?: string; action: CheckoutCleanAction; label: string; pull?: boolean; branch?: string }) {
		return cleanCheckout(this.parkWorkDir(input), input);
	}

	/** Preserve and fast-forward an abandoned, blocking checkout when every safety check holds (#1755, `checkout-recover.ts`). Local refs only. */
	checkoutRecover(input: { workDir?: string; repoId?: string } & RecoverInput) {
		return recoverCheckout(this.parkWorkDir(input), input);
	}

	/** Put a parked run's work back by its exact id — onto a clean tree, only if it applies cleanly (#1077). */
	parkRestore(input: { workDir?: string; repoId?: string; runId: string; snapshot: string; fetch?: boolean }) {
		return parkRestore(this.parkWorkDir(input), input.runId, input.snapshot, { fetch: input.fetch === true });
	}

	/** Read one file inside the session's repo (traversal-guarded, size-capped). */
	readFile(input: { sessionId?: string; workDir?: string; path: string; maxBytes?: number; startLine?: number; startColumn?: number }) {
		return readRepoFile(this.resolveWorkDir(input), input.path, input.maxBytes, { startLine: input.startLine, startColumn: input.startColumn });
	}

	/** Run a whitelisted read-only git command in the session's repo. */
	git(input: { sessionId?: string; workDir?: string; cmd: GitCmd; path?: string; n?: number; ref?: string }) {
		return runRepoGit(this.resolveWorkDir(input), input.cmd, { path: input.path, n: input.n, ref: input.ref });
	}

	/**
	 * Where the checkout stands against its upstream — fetch (cached), then count ahead/behind
	 * (#785). Never pulls. The one endpoint here that reaches the NETWORK, which is why it carries
	 * its own cache and its own no-prompt environment (`inspect.ts`).
	 */
	sync(input: { sessionId?: string; workDir?: string; branch?: string; forceFetch?: boolean }) {
		return repoSync(this.resolveWorkDir(input), { branch: input.branch, forceFetch: input.forceFetch });
	}

	/**
	 * The writes the platform may make in a checkout by itself — put it back on a branch it
	 * declared (#322), or fast-forward it to its upstream (#802) — or refuse. See `repo-write.ts`:
	 * fixed argv, clean tree required, nothing in the `checkout .`/`reset`/`clean`/`stash` family
	 * exists to be reached.
	 */
	gitWrite(input: { sessionId?: string; workDir?: string; cmd: GitWriteCmd; branch?: string }) {
		const workDir = this.resolveWorkDir(input);
		if (input.cmd === "switch-branch") {
			if (typeof input.branch !== "string") throw new InspectError("switch-branch needs a branch");
			return switchRepoBranch(workDir, input.branch);
		}
		// The second verb (#802): bring a clean checkout that is ON `branch` up to its upstream.
		if (input.cmd === "fast-forward") return fastForwardRepo(workDir, { branch: input.branch });
		throw new InspectError(`unsupported git write command: ${String(input.cmd)}`);
	}

	/**
	 * Find something in the repo — by file CONTENT or by file NAME (#508).
	 *
	 * The one capability the read-only inspection surface never had. Without it, locating a file
	 * meant walking `tree` by hand, and a path deeper than the tree's four-level cap was not
	 * reachable in any number of calls that did not already know the answer.
	 */
	search(input: { sessionId?: string; workDir?: string; pattern: string; path?: string; mode?: RepoSearchMode; maxResults?: number; glob?: string }) {
		return repoSearch(this.resolveWorkDir(input), input);
	}

	/** Bounded recursive file tree of the session's repo (names/type/size only). */
	tree(input: { sessionId?: string; workDir?: string; path?: string; maxDepth?: number; maxEntries?: number }) {
		return repoTree(this.resolveWorkDir(input), input.path, input.maxDepth, input.maxEntries);
	}

	/** Read the local checkout's `origin` remote URL — lets PAGS auto-associate a
	 *  local-path repo with its GitHub owner/repo (so build status can query Actions). */
	gitRemote(input: { sessionId?: string; workDir?: string }) {
		return { remote: readGitRemoteOrigin(this.resolveWorkDir(input)) };
	}

	/**
	 * Is the configured workdir usable AT ALL — present, non-empty, a checkout (#405)?
	 *
	 * The only endpoint here that answers a question about the PATH rather than about its
	 * contents, and the one the cloud needs before it may call a repo `ready`. Reports the
	 * resolved path so a message can name the thing the owner actually typed, `~` and all.
	 */
	checkRepo(input: { sessionId?: string; workDir?: string }) {
		let resolved: string;
		try {
			resolved = this.resolveWorkDir(input);
		} catch (error) {
			// A fresh destination is not a repository yet (#1446). Permit only its empty/missing
			// preflight; file/tree/git still use the unchanged inspection resolver.
			if (!input.workDir || input.sessionId) throw error;
			resolved = confineCloneTarget(input.workDir, { managed: this.reposBaseDir });
		}
		// `homeRelative` (#1379), against the home's REAL path because `resolved` is one (a symlinked home must not read as 'outside home'): the machine-independent spelling of where this is, which the cloud stores as the folder's source of truth.
		return { ...checkWorkdir(resolved), ...(input.workDir ? { requested: input.workDir } : {}), homeRelative: homeRelative(resolved, { home: realPathOf(homedir()) }) };
	}

	/**
	 * Start — or join — a background clone of GitHub `slug` into an absent or empty owner folder (#858).
	 * Answers at once with the job; `cloneStatus` reads it back. See `repo-clone-job.ts`.
	 */
	startClone(input: { workDir?: string; slug?: string; protocol?: CloneProtocol }) {
		if (!input.workDir || !input.slug || !/^[\w.-]+\/[\w.-]+$/.test(input.slug)) throw new InspectError("workDir and an owner/repo slug are required");
		const protocol: CloneProtocol = input.protocol === "https" || input.protocol === "ssh" ? input.protocol : "auto";
		let path = resolveCloneLocation(input.workDir, { managed: this.reposBaseDir });
		const current = this.cloneJobs.status(path);
		if (current.state === "cloning") {
			if (current.slug.toLowerCase() !== input.slug.toLowerCase()) throw new InspectError("A different repository is already being cloned into this destination.");
			return current;
		}
		requireEmptyCloneTarget(path);
		// Reserve the validated empty destination before publishing the job. Native resolution
		// can now identify differently cased names on this filesystem without folding all paths.
		mkdirSync(path, { recursive: true });
		path = resolveCloneLocation(path, { managed: this.reposBaseDir });
		return this.cloneJobs.start(path, input.slug, protocol);
	}

	/** The background clone for this folder, or `state: "none"` (#858). */
	cloneStatus(input: { workDir?: string }) {
		if (!input.workDir) throw new InspectError("workDir is required");
		return this.cloneJobs.status(resolveCloneLocation(input.workDir, { managed: this.reposBaseDir }));
	}

	/** Clone a repository into an absent or empty owner folder (#857) — see `cloneIntoWorkdir`. */
	cloneRepo(input: { workDir?: string; cloneUrl?: string }) {
		if (!input.workDir || !input.cloneUrl) throw new InspectError("workDir and cloneUrl are required");
		return cloneIntoWorkdir(confineCloneTarget(input.workDir, { managed: this.reposBaseDir }), input.cloneUrl);
	}

	static taskTypes(): string[] {
		return ["coding.session"];
	}

	/** Start (or return the existing) session and report its first snapshot. */
	start(input: StartCodingInput): StartCodingResult {
		let session = this.sessions.get(input.sessionId);
		let resolution: ResolvedWorkdir | null = null;
		const modelProblem = codingEngineModelProblem(session?.config.command ?? input.command, { ...process.env, ...(session?.config.env ?? input.env) }, session?.config.clientType ?? input.clientType);
		if (modelProblem) throw new RunnerInputError(modelProblem);
		if (!session) {
			// Resolve the working dir and ensure the repo is present (clone on first
			// start). A user-supplied local path may use ~ — expand it; otherwise
			// clone into a managed dir. Without this the CLI would launch nowhere.
			// A local path is cloned into only when absent or empty (#828).
			// #1379: the stored folder is home-relative (`~/dev/x`); THIS machine expands it against its own home, whatever user
			// or OS it is, and the answer carries how it was translated.
			resolution = input.workDir ? resolveHomePath(input.workDir) : null;
			const workDir = resolution ? resolution.path : join(this.reposBaseDir, sanitizeSessionName(input.repoId));
			ensureRepo(workDir, { cloneUrl: input.cloneUrl ?? input.emptyCheckoutCloneUrl, branch: input.branch, token: input.token, tokenUsername: input.tokenUsername, ownFolder: Boolean(input.workDir) });
			const isolated = startIsolatedCheckout(workDir, worktreeRootFor(this.reposBaseDir), input); // #1708
			if (isolated) this.isolated.set(input.sessionId, isolated);
			session = new HeadlessSession({
				id: input.sessionId,
				// A job the engine reports ended is queued once, tagged with the instance that owns this session (#1736).
				onJobEnd: (end) => void this.jobOutbox.push({ ...end, sessionId: input.sessionId, instanceId: this.owners.get(input.sessionId) ?? null }),
				workDir: isolated?.path ?? workDir,
				clientType: input.clientType,
				command: input.command,
				env: input.env,
				statePath: defaultStatePath(this.reposBaseDir),
				resumeFrom: input.resumeFrom,
				fresh: input.fresh === true,
				seed: input.seed,
				ghScope: input.ghScope,
				trackShellEdits: input.trackShellEdits === true,
				bin: input.bin,
				cleanup: this.cleanup,
			});
			for (const p of this.endedEdits.get(input.sessionId) ?? []) session.editedPaths.add(p);
			this.sessions.set(input.sessionId, session);
		}
		// Read BEFORE `start()`: a bad `--resume` can kill the process on spawn, and the engine
		// clears its own key on that exit. Reporting after would say "started clean" about a launch
		// that did carry a conversation, and the transcript (which shows the crash) would disagree.
		const resumed = session.resumedConversation;
		// Read alongside `resumed`, and BEFORE `start()` for the same reason: a bad `--resume` that
		// kills the process on spawn clears the engine's key, and a seed answer read afterwards would
		// describe a different launch from the one the caller asked about.
		const seeded = session.seededConversation;
		session.start();
		return { ...this.snapshot(input.sessionId), resumed, seeded, ...(resolution ? { workDirResolution: resolution } : {}), ...(this.isolated.has(input.sessionId) ? { checkout: this.isolated.get(input.sessionId) } : {}) };
	}

	/**
	 * The pane the brain reasons over + the inferred run state.
	 *
	 * `drainUsage` is opt-in because draining is destructive: nine cloud call sites hit
	 * `/coding/capture` and only the two that actually write the ledger may consume the records.
	 */
	snapshot(sessionId: string, opts: { drainUsage?: boolean; ack?: RecordAck } = {}): CodingSnapshot {
		const session = this.require(sessionId);
		const alive = session.alive;
		// ALWAYS return the transcript — it holds the produced output AND the
		// `[exited with code N]` / `[error]` lines recorded on exit. Blanking it when the
		// process is dead lost exactly the output + failure reason the brain/console needs
		// to diagnose a crash or read a one-shot CLI's final result.
		const full = session.snapshot();
		const pane = clip(full);
		return {
			sessionId,
			pane,
			paneChars: full.length,
			alive,
			ready: alive ? session.ready : false,
			runState: alive ? session.runState() : "idle",
			// Reported even when the process is not alive: "what would this session bill?" is
			// exactly the question asked about a session that just stopped.
			authResolved: session.authResolved,
			engineRuntime: session.engineRuntime,
			engineMode: session.engineMode,
			engineModeWarning: session.engineModeWarning,
			// Reported on EVERY capture, including one where the session is not alive: "how did the
			// last turn end" is exactly the question asked about a session that just stopped, and
			// the omitted-when-null shape keeps "not measured" distinguishable from a verdict.
			...(session.lastTurn ? { lastTurn: session.lastTurn } : {}),
			...(session.consumedInputs.length ? { consumedInputs: [...session.consumedInputs] } : {}),
			acceptedInputs: [...session.acceptedInputs],
			engine: session.inputs.report(),
			...(opts.drainUsage ? this.records(session, opts.ack) : {}),
		};
	}

	/**
	 * The records a draining capture carries. With an `ack` (#1358) they are read, not taken: what the cloud acknowledged is
	 * forgotten, the rest is returned with the cursor that acknowledges it. Without one — an older cloud — they are drained as before.
	 */
	private records(session: HeadlessSession, ack: RecordAck | undefined): Pick<CodingSnapshot, "usage" | "acts" | "recordCursor"> {
		if (!ack) return { usage: session.takeUsage(), acts: session.takeActs() };
		const { usage, acts, cursor } = session.readRecords(ack);
		return { usage, acts, recordCursor: cursor };
	}

	/** Perform one action, then return the fresh snapshot (non-blocking, like browser act). */
	act(sessionId: string, action: CodingAction): CodingSnapshot {
		const session = this.require(sessionId);
		switch (action.kind) {
			case "message": {
				const inputId = typeof action.inputId === "string" && action.inputId.length <= 128 ? action.inputId : undefined;
				// The same input twice is a retry after a lost reply, not a second instruction (#1019) — but only with
				// the same content: a changed payload under an accepted id is refused, never credited as the first.
				const digest = actDigest(action);
				const seen = inputId ? session.inputs.check(inputId, digest) : "new";
				if (seen !== "new") return { ...this.snapshot(sessionId), ...(seen === "duplicate" ? { duplicateInput: inputId } : { inputConflict: inputId }) };
				// Narrowed BEFORE the input is accepted: an envelope whose constraints cannot be delivered whole is refused here (400), never run.
				const objective = runObjective(action.objective);
				// Narrowed rather than trusted: this runner is a published package any caller can
				// POST to, and an unrecognised author must read as "unstated", not become a label.
				session.input(action.text, {
					author: asTurnAuthor(action.author),
					replay: typeof action.replay === "string" ? action.replay : undefined,
					inputId,
					digest,
					objective,
					whenBusy: action.whenBusy === "interrupt" ? "interrupt" : "queue",
				});
				break;
			}
			case "keys": {
				// A snapshot is no longer the whole answer (#448). `key()` records the attempt and
				// reports that it was not delivered; answering 200 with a pane that simply did not
				// change is the defect this replaces — a caller cannot tell it apart from success.
				// `RunnerInputError` (400) is the honest class: with no PTY, asking this runner for
				// a keystroke is a bad request, not a runner fault. The cloud refuses it a step
				// earlier with a 409, so in practice this only catches a direct runner caller.
				const { reason } = session.key(action.keys);
				throw new RunnerInputError(`Keystrokes are not deliverable: ${reason} — send an instruction instead, or take the session over.`);
			}
			case "interrupt":
				session.interrupt();
				break;
			default:
				throw new RunnerInputError(`Unknown coding action: ${(action as { kind: string }).kind}`);
		}
		return this.snapshot(sessionId);
	}

	/** Tear down a session. */
	/**
	 * Stop and forget a session.
	 *
	 * Returns any un-drained spend (#267) rather than discarding it with the session: the last
	 * turn of a session very often runs after the final capture poll, and ending is where that
	 * record would otherwise be lost — silently, and only for the turns at the end of every
	 * session, which is a bias rather than noise.
	 *
	 * …and, since #554, WHO PAID for it. The spend was already returned here; the observation that
	 * makes it attributable was one field away on the session object in hand, so every closing turn
	 * of every session reached the ledger with `payer` NULL even when the credential was known. The
	 * bias is the same one the paragraph above describes, which is why the omission mattered: it
	 * did not lose a random sample of turns, it lost the last turn of every session.
	 *
	 * `null` is a REAL answer here, not a default. `end()` tolerates a `sessionId` it has never
	 * heard of, and the honest report for a session this runner does not have is that it cannot say
	 * what the engine authenticated with — not a guess derived from the preset (see
	 * `usage-payer.ts`, and the alternative #554 rejected).
	 */
	/** `end()`, after any GitHub lookup for a just-completed merge has finished, so its evidence is in the final drain (#1350). */
	async endAfterActs(sessionId: string): Promise<ReturnType<CodingRuntime["end"]>> {
		await this.sessions.get(sessionId)?.settleActs();
		return this.end(sessionId);
	}

	end(sessionId: string): { ok: true; usage: EngineUsageRecord[]; acts: EngineActRecord[]; authResolved: EngineAuthResolved | null } {
		const session = this.sessions.get(sessionId);
		const usage = session ? session.takeUsage() : [];
		// Acts drain here too, and for a sharper version of the same reason (#294): the LAST thing a
		// coding run does is very often the consequential one — push, open the PR, merge it — and it
		// happens after the final capture poll. Discarding the tail would systematically lose exactly
		// the acts this record exists for.
		const acts = session ? session.takeActs() : [];
		// Read BEFORE `stop()`: `authResolved` is a live getter over the merged spawn env
		// (`headless.ts`), so it must be taken while the session is still the object that spawned
		// the process rather than after it has been torn down and dropped from the map.
		const authResolved = session ? session.authResolved : null;
		if (session) {
			session.stop();
			this.sessions.delete(sessionId);
			this.runLeases.delete(sessionId);
			this.endedEdits.delete(sessionId);
			if (session.editedPaths?.size) this.endedEdits.set(sessionId, new Set(session.editedPaths)); // `?.`: test doubles carry no engine
			for (const old of [...this.endedEdits.keys()].slice(0, Math.max(0, this.endedEdits.size - 64))) this.endedEdits.delete(old);
			this.isolated.delete(sessionId); // the worktree itself is kept: ending a session never deletes work (#1708)
			// What the run left behind: its leftovers, browsers, temp folder and worktrees (#1265).
			// After the delete, so this session is no longer "live" to its own sweep. Never blocks the answer.
			const live = this.liveSessions();
			void this.cleanup.endSession(sessionId, live.ids, live.roots).catch(() => undefined);
		}
		this.takeovers.delete(sessionId);
		return { ok: true, usage, acts, authResolved };
	}

	/** Record the instance a session belongs to — the first one to start it (#1164). */
	bindInstance(sessionId: string, instanceId: string | undefined): void {
		if (sessionId && instanceId && !this.owners.has(sessionId)) this.owners.set(sessionId, instanceId);
	}

	/** Why `instanceId` may not touch this session, or null (#1164). An unbound session, or no caller instance, is not refused. */
	instanceRefusal(sessionId: string, instanceId: string | undefined): string | null {
		const owner = this.owners.get(sessionId);
		if (!owner || !instanceId || owner === instanceId) return null;
		return `Coding session ${sessionId} belongs to another agent on this machine; a request from this agent cannot reach it.`;
	}

	/** Is this session visible to `instanceId` — its own, unbound, or no caller instance (#1164)? */
	visibleTo(sessionId: string, instanceId: string | undefined): boolean {
		return this.instanceRefusal(sessionId, instanceId) === null;
	}

	list(): Array<{ sessionId: string; alive: boolean; engineLabel: string; runState: "idle" | "thinking" | "responding"; platformRun: boolean }> {
		return [...this.sessions.entries()].map(([sessionId, s]) => ({
			sessionId,
			alive: s.alive,
			engineLabel: s.engineLabel,
			// Additive (#1178): a platform run owns this session, so idle is not safe to restart across. An older reader ignores it.
			platformRun: this.ownedByRun(sessionId),
			// Whether an engine is mid-turn — what `runner_update` waits on before restarting (#859).
			runState: s.runState(),
		}));
	}

	/**
	 * The background jobs one session's engine reports (#1736). `supported: false` says this engine, in the mode the runner drives it, reports none, so the
	 * platform keeps its check-in; it is never an empty list standing in for "no jobs". Null: no such session, or not this caller's.
	 */
	jobs(sessionId: string, instanceId?: string): { supported: boolean; engine: string; alive: boolean; jobs: TrackedJob[] } | null {
		const s = this.sessions.get(sessionId);
		if (!s || !this.visibleTo(sessionId, instanceId)) return null;
		return { supported: s.jobsSupported, engine: s.engineLabel, alive: s.alive, jobs: s.jobsSupported ? s.jobs.list() : [] };
	}

	/** Every reported job end after `since`, for the sessions `instanceId` may see (#1736). A reader holding another epoch starts over from 0. */
	jobEnds(since: number, instanceId?: string): { epoch: string; cursor: number; oldest: number; ends: JobEnd[] } {
		const r = this.jobOutbox.read(since);
		return { ...r, ends: r.ends.filter((e) => this.visibleTo(e.sessionId, instanceId)) };
	}

	/** Every session with a live engine process, and its pid — the roots resource attribution walks (#924). */
	enginePids(): Array<{ sessionId: string; engineLabel: string; pid: number }> {
		return [...this.sessions.entries()].flatMap(([sessionId, s]) => (s.pid ? [{ sessionId, engineLabel: s.engineLabel, pid: s.pid }] : []));
	}

	/** Rich diagnostics for every tracked session — the console's transparency view. */
	diagnostics(): Array<{
		sessionId: string;
		engineLabel: string;
		alive: boolean;
		runState: "idle" | "thinking" | "responding";
		ready: boolean;
		paneLines: number;
		clientType: string;
		workDir: string;
		takeover: boolean;
		authResolved: EngineAuthResolved;
		engineRuntime: "child-process";
		engineMode: EngineInvocationMode;
		engineModeWarning: string | null;
		/** What the `gh` write guard did on this machine (#679) — including what it does NOT stop. */
		ghGuard: GhGuardReport;
	}> {
		return [...this.sessions.entries()].map(([sessionId, s]) => ({
			sessionId,
			engineLabel: s.engineLabel,
			alive: s.alive,
			runState: s.alive ? s.runState() : "idle",
			ready: s.alive ? s.ready : false,
			paneLines: s.alive ? (s.snapshot().split("\n").length) : 0,
			clientType: s.config.clientType,
			workDir: s.config.workDir,
			takeover: this.takeovers.has(sessionId),
			authResolved: s.authResolved,
			engineRuntime: s.engineRuntime,
			engineMode: s.engineMode,
			engineModeWarning: s.engineModeWarning,
			ghGuard: s.ghGuard,
		}));
	}

	// ── Human takeover (the "stuck" handoff) ────────────────────────────────
	// A text-frame equivalent of the browser takeover: the console shows the live
	// pane and forwards the human's keystrokes until they Resume.

	/** Begin a handoff (the brain calls this with why it's pausing). */
	beginTakeover(sessionId: string, opts: { reason?: string; label?: string } = {}): CodingSnapshot {
		this.require(sessionId);
		this.takeovers.set(sessionId, { reason: opts.reason ?? "stuck", label: opts.label ?? "this step", resolved: false });
		return this.snapshot(sessionId);
	}

	takeoverFrame(sessionId: string): CodingSnapshot {
		return this.snapshot(sessionId);
	}

	/** Forward a human keystroke/message during takeover. */
	takeoverInput(sessionId: string, value: { text?: string; keys?: string }): CodingSnapshot {
		const session = this.require(sessionId);
		if (value.keys) session.key(value.keys);
		else if (value.text != null) session.input(value.text, { whenBusy: "interrupt" }); // a human at the keyboard is deliberate (#1493)
		return this.snapshot(sessionId);
	}

	/** The human finished — mark resolved so the brain workflow can resume. */
	resolveTakeover(sessionId: string, value?: string): { ok: true } {
		const t = this.takeovers.get(sessionId);
		if (t) {
			t.resolved = true;
			t.value = value;
		}
		return { ok: true };
	}

	/**
	 * Polled by the brain workflow: has the human resolved the handoff? Defaults to
	 * NOT resolved when there's no live entry — if the runner restarted mid-handoff
	 * we must NOT auto-resume (the brain would proceed without the value it was told
	 * to wait for); the workflow's poll loop times out safely instead.
	 */
	takeoverStatus(sessionId: string): { resolved: boolean; value?: string } {
		const t = this.takeovers.get(sessionId);
		return { resolved: t?.resolved ?? false, value: t?.value };
	}

	endTakeover(sessionId: string): { ok: true } {
		this.takeovers.delete(sessionId);
		return { ok: true };
	}

	isUnderTakeover(sessionId: string): boolean {
		return this.takeovers.has(sessionId);
	}

	/**
	 * Stop every session (runner shutdown).
	 *
	 * Each `stop()` is isolated (#274 lineage). `stop()` kills a child process, and killing an
	 * already-dead or wedged one throws — so a single bad session used to abort the loop, leaving
	 * every LATER session's engine running and skipping `sessions.clear()` entirely. The caller
	 * (`LocalRunner.close`) wraps this in a `catch {}`, so that escape was silent: the runner
	 * reported a clean shutdown while orphaned CLI processes kept editing the user's repo with
	 * nothing left holding their ids. Same shape as the `browserContext.close()` leak — a throw
	 * on the teardown path is what MAKES the leak, so every session is stopped independently and
	 * the maps always clear.
	 */
	closeAll(): void {
		const failures: unknown[] = [];
		for (const s of this.sessions.values()) {
			try {
				s.stop();
			} catch (e) {
				failures.push(e);
			}
		}
		this.sessions.clear();
		this.takeovers.clear();
		if (failures.length) {
			// Cleared the state, then report: teardown completed as far as it could, but the
			// operator needs to know a child process may have survived it.
			throw new AggregateError(failures, `${failures.length} coding session(s) failed to stop`);
		}
	}

	/** True if any session this runtime owns still has a live agent process. */
	hasLiveSessions(): boolean {
		return [...this.sessions.values()].some((s) => s.alive);
	}

	private require(sessionId: string): HeadlessSession {
		const session = this.sessions.get(sessionId);
		// A caller naming a session this runner does not hold is a lookup, not a crash (#1116): 404, with the same sentence.
		if (!session) throw new RunnerInputError(`No coding session: ${sessionId}`, 404);
		return session;
	}
}

/** The tail, marked (#898): the head it drops is said, with both numbers, at the top. */
function clip(pane: string): string {
	return pane.length > MAX_PANE ? `[cut: showing the last ${MAX_PANE} of ${pane.length} characters]\n${pane.slice(pane.length - MAX_PANE)}` : pane;
}
