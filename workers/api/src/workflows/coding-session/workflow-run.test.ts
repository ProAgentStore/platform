/**
 * The Pilot's run, RUN (#915).
 *
 * The invariants below used to be "guard tests" that read `workflow-run.ts` as text and asserted it
 * contained particular lines. They said nothing about whether the run behaved, and #912's file move
 * turned ~30 of them red without a single behavioural change. Each is now stated as what the run
 * DOES: the real `runCodingSessionWorkflow`, over the real D1 schema, with only its two edges faked —
 * the machine (`runner-client`) and the BYOK brain (`decideCodingAction`). Every test names the
 * issue whose invariant it carries.
 *
 * The workflow `step` is a faithful in-memory journal: `do` runs a callback once and records its
 * result, `sleep` records and resolves. Passing a journal from an earlier run REPLAYS it the way
 * Cloudflare does — a journalled step returns its recorded value and its callback never runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { callRunner, decideCodingAction, jobCheck } = vi.hoisted(() => ({ callRunner: vi.fn(), decideCodingAction: vi.fn(), jobCheck: vi.fn() }));
vi.mock("../../lib/runner-client.js", async () => {
	const actual = await vi.importActual<typeof import("../../lib/runner-client.js")>("../../lib/runner-client.js");
	const conn = { kind: "relay", instanceId: "i1", runnerNode: "n1", relayName: "i1:node:n1" };
	return {
		...actual,
		callRunner: (...a: unknown[]) => callRunner(...a),
		getRunnerConnIgnoringLiveness: async () => conn,
		getBoundRunnerConn: async () => conn,
		relayConnected: async () => true,
	};
});
vi.mock("../../lib/coding-loop.js", async () => {
	const actual = await vi.importActual<typeof import("../../lib/coding-loop.js")>("../../lib/coding-loop.js");
	return { ...actual, decideCodingAction: (...a: unknown[]) => decideCodingAction(...a) };
});
// The runner has no job registry (#1736), so the fallback check is the one edge a test must be able to script.
vi.mock("../../lib/background-job-park.js", async () => {
	const actual = await vi.importActual<typeof import("../../lib/background-job-park.js")>("../../lib/background-job-park.js");
	return { ...actual, checkJobAliveWithRunner: (...a: unknown[]) => jobCheck(...a) };
});

import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { runCodingSessionWorkflow } from "./workflow-run.js";
import type { CodingSessionParams } from "../coding-session-params.js";
import type { CodingDecision, CodingGoal } from "../../lib/coding-loop.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../../lib/d1-sqlite.js";
import { canonicalBinding } from "../../lib/coding-ask.js";
import { ownerDirectivesBlock } from "../../lib/coding-owner-directives.js";
import { systemPromptBlocks } from "../../lib/coding-pilot.js";
import { setControllerAiSleepForTest } from "../../lib/controller-ai-recovery.js";
import { UserAiProviderError } from "../../lib/user-ai.js";
import type { Env } from "../../types.js";
import { recordAnswer } from "../../lib/coder-question-store.js";
import { requestCancel, isResumableStopReason } from "../../lib/agent-loop-store.js";
import { DECISION_PARK_MS } from "../../lib/coding-park.js";
import { backgroundJobEventType, JOB_CHECK_BASE_MS, JOB_CHECK_CAP_MS, JOB_PARK_MAX_MS, signalBackgroundJobDone } from "../../lib/background-job-park.js";
import { markJobDelivered, recordJobOutcome } from "../../lib/background-job-store.js";

// ── The harness ─────────────────────────────────────────────────────────────────────────────────

interface Journal {
	done: Map<string, unknown>;
	order: string[];
	sleeps: { name: string; ms: number }[];
	/** Called as each sleep starts — a test's window onto what the run looks like while it waits. */
	onSleep?: (name: string, ms: number) => void;
	/** Every `waitForEvent` the run made (#1076): a park waits here, at zero compute. */
	events: { name: string; type: string; timeout: unknown }[];
	/** Called while the run waits on an event; resolve `"timeout"` to make the wait time out. Default: the event arrives. */
	onEvent?: (name: string, type: string) => unknown;
}
const newJournal = (): Journal => ({ done: new Map(), order: [], sleeps: [], events: [] });

function fakeStep(journal: Journal): WorkflowStep {
	const step = {
		async do(name: string, a: unknown, b?: unknown) {
			const cb = (typeof a === "function" ? a : b) as () => Promise<unknown>;
			if (journal.done.has(name)) return journal.done.get(name);
			journal.order.push(name);
			const value = await cb();
			journal.done.set(name, value);
			return value;
		},
		async sleep(name: string, ms: number) {
			journal.sleeps.push({ name, ms });
			journal.onSleep?.(name, ms);
		},
		// Journalled like `do`: a replay returns the event it already received. A timeout throws, as Cloudflare's does.
		async waitForEvent(name: string, opts: { type: string; timeout?: unknown }) {
			if (journal.done.has(name)) return journal.done.get(name);
			journal.events.push({ name, type: opts.type, timeout: opts.timeout });
			if ((await journal.onEvent?.(name, opts.type)) === "timeout") throw new Error(`waitForEvent ${name} timed out`);
			const ev = { payload: {}, timestamp: new Date(), type: opts.type };
			journal.done.set(name, ev);
			return ev;
		},
	};
	return step as unknown as WorkflowStep;
}

/** What the machine answers. Each test overrides only the paths it is about. */
type RunnerRoute = (body: Record<string, unknown>) => unknown;
let runner: Record<string, RunnerRoute>;
let runnerCalls: { path: string; body: Record<string, unknown> }[];
const IDLE = { pane: "$ ", runState: "idle", ready: true, alive: true };
const IN_SYNC = { checked: true, branch: "main", upstream: "origin/main", localHead: "aaaaaaaa1", remoteHead: "aaaaaaaa1", ahead: 0, behind: 0, fetched: true };

/** The brain: one scripted decision per call, the last repeated. */
let decisions: CodingDecision[];
let decided: { goal: CodingGoal }[];

let d1: RealSchemaD1;
let env: Env;

beforeEach(() => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["i1"] });
	d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, workdir, clone_status) VALUES ('r1', 'i1', 'u1', 'owner/repo', '/w/repo', 'ready')`);
	d1.exec(`INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, client_type) VALUES ('s1', 'i1', 'r1', 'u1', 'active', 'claude')`);
	env = { DB: d1.DB } as unknown as Env;
	runnerCalls = [];
	runner = {
		"/coding/start": () => ({ ok: true, sessionId: "s1" }),
		"/coding/capture": () => IDLE,
		"/coding/act": () => IDLE,
		// A clean checkout, level with its upstream — the state a run is allowed to start from.
		"/coding/git": () => ({ output: "## main...origin/main\n" }),
		"/coding/sync": () => IN_SYNC,
	};
	callRunner.mockReset();
	callRunner.mockImplementation(async (_conn: unknown, path: string, body: Record<string, unknown> = {}) => {
		runnerCalls.push({ path, body });
		const route = runner[path];
		return route ? route(body) : {};
	});
	decisions = [{ finish: { status: "done", detail: "all green" } }];
	decided = [];
	jobCheck.mockReset();
	jobCheck.mockImplementation(async () => ({ alive: "unknown" }));
	decideCodingAction.mockReset();
	decideCodingAction.mockImplementation(async (_env: unknown, _uid: unknown, p: { goal: CodingGoal }) => {
		decided.push({ goal: structuredClone(p.goal) });
		return decisions.length > 1 ? decisions.shift() : decisions[0];
	});
});
afterEach(() => d1.close());

function params(over: Partial<CodingSessionParams> = {}, goal: Partial<CodingGoal> = {}): CodingSessionParams {
	return {
		instanceId: "i1",
		userId: "u1",
		sessionId: "s1",
		repoId: "r1",
		runnerNode: "n1",
		goal: { objective: "make the tests pass", repo: "owner/repo", clientType: "claude", ...goal },
		...over,
	} as CodingSessionParams;
}

async function run(p: CodingSessionParams = params(), journal: Journal = newJournal()) {
	const result = await runCodingSessionWorkflow(env, { payload: p } as WorkflowEvent<CodingSessionParams>, fakeStep(journal));
	return { result, journal };
}

const rows = <T>(sql: string) => d1.sqlite.prepare(sql).all() as T[];

const one = <T>(sql: string) => d1.sqlite.prepare(sql).get() as T;

/** The board card the session owns (#553), as the previous run left it. */
function seedCard(status = "failed") {
	d1.exec(`INSERT INTO instance_runtime_tasks (id, instance_id, user_id, type, status, payload, created_at, updated_at)
	  VALUES ('csess-s1', 'i1', 'u1', 'coding', '${status}', '{"status":"${status}"}', datetime('now'), datetime('now'))`);
}
const cardStatus = () => one<{ status: string }>("SELECT status FROM instance_runtime_tasks WHERE id = 'csess-s1'").status;

/** The loop-run row a delegated/owner-started run is opened with before the workflow starts. */
function seedLoopRun(runId = "run-1") {
	d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at, session_id)
	  VALUES ('${runId}', 'u1', 'i1', 'make the tests pass', 'running', 10, ${Date.now()}, 's1')`);
}
const loopRun = (runId = "run-1") =>
	one<{ status: string; stop_reason: string | null; detail: string | null; last_alive_at: number | null; waiting_reason: string | null; waiting_until: number | null }>(
		`SELECT status, stop_reason, detail, last_alive_at, waiting_reason, waiting_until FROM agent_loop_runs WHERE run_id = '${runId}'`,
	);
const timeline = () => rows<{ type: string; content: string }>("SELECT type, content FROM coding_timeline WHERE session_id = 's1' ORDER BY seq");
const errors = () =>
	rows<{ message: string; context: string }>("SELECT message, context FROM error_log WHERE source = 'coding:session' ORDER BY id").map((r) => ({
		message: r.message,
		context: JSON.parse(r.context) as Record<string, unknown>,
	}));
const events = (event: string) => rows<{ message: string; context: string | null }>(`SELECT message, context FROM agent_events WHERE event = '${event}'`);

/** A handoff the owner answers on the first poll. */
function ownerAnswers(value?: string) {
	runner["/coding/takeover-status"] = () => ({ resolved: true, value });
}

const DO_RESET = "Durable Object reset because its code was updated.";

// ── The tests ───────────────────────────────────────────────────────────────────────────────────

describe("the harness runs the real workflow", () => {
	it("starts the engine, asks the brain, and ends done", async () => {
		const { result, journal } = await run();
		expect(result).toMatchObject({ outcome: "done" });
		expect(runnerCalls.map((c) => c.path)).toContain("/coding/start");
		expect(decided).toHaveLength(1);
		expect(journal.order).toContain("end");
	});
});

describe("the Pilot moves its card at all three points of a run (#553)", () => {
	it("claims the card at the start, so a second run on one session is not born Failed", async () => {
		seedCard("failed");
		let atFirstDecision = "";
		decideCodingAction.mockImplementationOnce(async () => {
			atFirstDecision = cardStatus();
			return { finish: { status: "done", detail: "ok" } };
		});
		await run();
		expect(atFirstDecision).toBe("running");
	});

	it("is in Needs you while the run waits on the owner, and back to running once answered", async () => {
		seedCard("running");
		const seen: string[] = [];
		runner["/coding/takeover-status"] = () => {
			seen.push(cardStatus());
			return { resolved: true };
		};
		decisions = [{ stuck: { why: "a captcha" } }, { finish: { status: "done", detail: "ok" } }];
		decideCodingAction.mockImplementation(async () => {
			seen.push(cardStatus());
			return decisions.length > 1 ? decisions.shift() : decisions[0];
		});
		await run();
		expect(seen).toEqual(["running", "needs_human", "running"]);
	});

	it("writes the run's verdict at the end — also when a HUMAN opened the session, which the run does not end", async () => {
		seedCard("running");
		decisions = [{ finish: { status: "failed", detail: "tests still red" } }];
		await run(params({ sessionOpenedByRun: false, driverId: "drv-1" }));
		expect(cardStatus()).toBe("failed");
		expect(one<{ status: string }>("SELECT status FROM coding_sessions WHERE id = 's1'").status).toBe("active");
	});

	it("gives the delegation card the same status as the run's own card and loop-run row", async () => {
		seedCard("running");
		seedLoopRun();
		d1.exec(`INSERT INTO instance_runtime_tasks (id, instance_id, user_id, type, status, payload, created_at, updated_at)
		  VALUES ('task-1', 'i1', 'u1', 'delegation', 'running', '{}', datetime('now'), datetime('now'))`);
		decisions = [{ stuck: { why: "needs a decision" } }];
		runner["/coding/takeover-status"] = () => ({ resolved: false });
		await run(params({ loopRunId: "run-1", boardTaskId: "task-1" }));
		const task = one<{ status: string }>("SELECT status FROM instance_runtime_tasks WHERE id = 'task-1'").status;
		expect(task).toBe("needs_human");
		expect(cardStatus()).toBe("needs_human");
		// #1234: a stuck run asks on its card and parks like any question, so a park nobody answers ends continuable.
		expect(loopRun().stop_reason).toBe("decision");
	});
});

describe("the owner-turn counter the report stamp reads (#505)", () => {
	const CLAIM = "Bumped the version per explicit user instruction.";

	it("stamps a report that speaks for an owner who never spoke", async () => {
		seedLoopRun();
		decisions = [{ finish: { status: "done", detail: CLAIM } }];
		await run(params({ loopRunId: "run-1" }));
		expect(loopRun().detail).toContain("You sent no message to this run");
	});

	it("counts an answered handoff, so the next round sees it and the report is left alone", async () => {
		seedLoopRun();
		ownerAnswers("424242");
		decisions = [{ needsInput: { field: "otp", why: "2FA" } }, { finish: { status: "done", detail: CLAIM } }];
		await run(params({ loopRunId: "run-1" }));
		expect(decided[1].goal).toMatchObject({ ownerTurns: 1, userHint: "otp: 424242" });
		expect(loopRun().detail).toContain(CLAIM);
		expect(loopRun().detail).not.toContain("You sent no message");
	});
});

describe("a crash is recorded, diagnosably, and the run still ends (#529, #546)", () => {
	it("files the failure with where it was, how far it got, and when it started — and tears down", async () => {
		seedCard("running");
		seedLoopRun();
		decisions = [{ action: { kind: "message", text: "run the tests" } }];
		let calls = 0;
		decideCodingAction.mockImplementation(async (_e: unknown, _u: unknown, p: { goal: CodingGoal }) => {
			decided.push({ goal: p.goal });
			if (++calls === 2) throw new Error("brain exploded");
			return decisions[0];
		});
		const { result, journal } = await run(params({ loopRunId: "run-1" }));
		expect(result.outcome).toBe("failed");
		const [row] = errors();
		expect(row.context).toMatchObject({ disposition: "ended", sessionId: "s1", runId: "run-1", steps: 1 });
		// The probe names the step it died in — the decide step, by its journal name.
		expect(String(row.context.phase)).toMatch(/^s\d+-decide$/);
		expect(journal.done.has(String(row.context.phase)), "the step it died in recorded no result").toBe(false);
		expect(typeof row.context.elapsedMs).toBe("number");
		// …and the teardown still ran.
		for (const s of ["repo-state-end", "repo-sync-end", "acts-final-drain", "end", "notify-end"]) expect(journal.order).toContain(s);
		expect(loopRun().status).not.toBe("running");
	});

	it("re-measures a journalled pane on REPLAY, and still knows the instruction it drove", async () => {
		// The defect: the probe measured inside the snapshot callback, which a replay never runs, so a
		// resumed attempt filed `paneChars: 0` — "it died on an empty pane".
		const BIG = "x".repeat(4_096);
		runner["/coding/capture"] = () => ({ ...IDLE, pane: BIG });
		runner["/coding/act"] = () => ({ ...IDLE, pane: BIG });
		const crashOnCall = (n: number) => {
			let calls = 0;
			decideCodingAction.mockImplementation(async () => {
				if (++calls === n) throw new Error("brain exploded");
				return { action: { kind: "message", text: "run the tests" } };
			});
		};
		crashOnCall(2);
		const { journal } = await run();
		// Replay: every journalled step returns its record, and the machine now shows an empty pane.
		runner["/coding/capture"] = () => ({ ...IDLE, pane: "" });
		runner["/coding/act"] = () => ({ ...IDLE, pane: "" });
		// The first decision is journalled, so the first LIVE one is the decide that died.
		crashOnCall(1);
		await run(params(), journal);
		// The same death of the same run collapses into one row; the attempt that just died is its
		// `last_context`.
		const row = one<{ repeat_count: number; last_context: string }>("SELECT repeat_count, last_context FROM error_log WHERE source = 'coding:session'");
		expect(row.repeat_count).toBe(2);
		const replayed = JSON.parse(row.last_context) as Record<string, unknown>;
		expect(replayed.paneChars).toBe(4_096);
		expect(replayed.instructionChars).toBe("run the tests".length);
	});
});

describe("a platform interruption is resumed in the workflow, not rethrown (#855, #546)", () => {
	it("records it as resumed, parks with the instant it retries, sleeps durably, and runs the round again", async () => {
		seedLoopRun();
		let calls = 0;
		decideCodingAction.mockImplementation(async () => {
			if (++calls === 1) throw new Error(DO_RESET);
			return { finish: { status: "done", detail: "ok" } };
		});
		const journal = newJournal();
		let parked: ReturnType<typeof loopRun> | null = null;
		journal.onSleep = (name) => {
			if (!/waitidle/.test(name)) parked ??= loopRun();
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		expect(errors().map((e) => e.context.disposition)).toEqual(["resumed"]);
		expect(journal.order).toContain("interrupt-1");
		// The park while it backs off: a SCHEDULED resume, stating when — not "being resumed" with
		// nothing behind it.
		expect(parked).toMatchObject({ waiting_reason: "platform_interrupt" });
		expect(parked!.waiting_until).toBeGreaterThan(Date.now() - 1_000);
	});

	it("does not count an interruption twice when its bookkeeping step is replayed", async () => {
		seedLoopRun();
		let calls = 0;
		decideCodingAction.mockImplementation(async () => {
			if (++calls === 1) throw new Error(DO_RESET);
			return { finish: { status: "done", detail: "ok" } };
		});
		const { journal } = await run(params({ loopRunId: "run-1" }));
		const before = errors().length;
		// Replay the whole run from its journal: the decide that threw is re-run, but `interrupt-1` is not.
		calls = 0;
		journal.done.delete("end");
		await run(params({ loopRunId: "run-1" }), journal);
		expect(errors().length).toBe(before);
	});
});

describe("the resume note reaches the brain (#523, #806)", () => {
	const predecessor = (finishedAgoMs: number) => {
		d1.exec(`INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status) VALUES ('s0', 'i1', 'r1', 'u1', 'error')`);
		const end = Date.now() - finishedAgoMs;
		d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, stop_reason, max_iterations, started_at, finished_at, session_id)
		  VALUES ('run-0', 'u1', 'i1', 'earlier', 'failed', 'max_iterations', 10, ${end - 60_000}, ${end}, 's0')`);
		const ctx = JSON.stringify({ act: "push.trunk", ok: true, irreversible: true, command: "git push origin main", sessionId: "s0" });
		d1.exec(`INSERT INTO agent_events (id, ts, user_id, instance_id, trace_id, source, event, message, context)
		  VALUES ('act-0', ${end - 30_000}, 'u1', 'i1', 'run-0', 'coding', 'act.consequential', 'pushed directly to the trunk origin main', '${ctx}')`);
	};

	it("puts the predecessor's note on goal.resumeNote for the FIRST decision only, and on the timeline", async () => {
		predecessor(30 * 60_000);
		decisions = [{ stuck: { why: "check" } }, { finish: { status: "done", detail: "ok" } }];
		ownerAnswers();
		await run();
		expect(decided[0].goal.resumeNote).toContain("pushed directly to the trunk origin main");
		// Platform voice, never the owner's.
		expect(decided[0].goal.userHint).toBeUndefined();
		// Cleared after round 0.
		expect(decided[1].goal.resumeNote).toBeUndefined();
		expect(timeline().some((t) => t.type === "brain" && t.content.includes("pushed directly to the trunk origin main"))).toBe(true);
	});

	it("honours the run's own lookback, so a CONTINUE reaches a predecessor older than the default window", async () => {
		predecessor(8 * 60 * 60_000);
		await run();
		expect(decided[0].goal.resumeNote).toBeUndefined();
		decided = [];
		await run(params({ resumeLookbackMs: 24 * 60 * 60_000 }));
		expect(decided[0].goal.resumeNote).toContain("used up its step limit");
	});

	it("counts the tree the run STARTS on, and tells a repair run nothing about it", async () => {
		d1.exec(`INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status) VALUES ('s0', 'i1', 'r1', 'u1', 'error')`);
		d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, stop_reason, max_iterations, started_at, finished_at, session_id)
		  VALUES ('run-0', 'u1', 'i1', 'earlier', 'failed', 'max_iterations', 10, ${Date.now() - 120_000}, ${Date.now() - 60_000}, 's0')`);
		runner["/coding/git"] = () => ({ output: "## main...origin/main\n M a.ts\n M b.ts\n?? c.ts\n" });
		await run();
		expect(decided[0].goal.resumeNote).toContain("3 uncommitted files");
		decided = [];
		await run(params({}, { repairCheckout: true }));
		expect(decided[0].goal.resumeNote ?? "").not.toContain("uncommitted files");
	});
});

describe("the sync gate: a run on an unconfirmed base never reaches the loop (#801, #802, #804)", () => {
	it("stops the run before the first decision, without throwing, and says so on every surface", async () => {
		seedLoopRun();
		runner["/coding/sync"] = () => ({ checked: false, error: "not a git repository" });
		const { result } = await run(params({ loopRunId: "run-1" }));
		expect(decided).toHaveLength(0);
		expect(result).toMatchObject({ outcome: "failed", steps: 0 });
		expect(result.detail).toContain("could not be confirmed");
		expect(errors()).toEqual([]); // a refusal, not a crash
		expect(timeline().some((t) => t.content.includes("could not be confirmed"))).toBe(true);
		expect(events("coding.run.blocked")).toHaveLength(1);
	});

	it("fast-forwards a clean checkout that is behind, gates on the RE-READ, and tells the owner with the undo", async () => {
		let synced = 0;
		runner["/coding/sync"] = () => (synced++ === 0 ? { ...IN_SYNC, behind: 2, remoteHead: "bbbbbbbb2" } : { ...IN_SYNC, localHead: "bbbbbbbb2", remoteHead: "bbbbbbbb2" });
		runner["/coding/fast-forward"] = () => ({ ok: true, from: "aaaaaaaa1", to: "bbbbbbbb2", commits: 2 });
		const { result } = await run();
		expect(result.outcome).toBe("done");
		expect(decided).toHaveLength(1);
		expect(events("coding.run.self_heal")).toHaveLength(1);
	});

	describe("an unreadable tree state does not block the heal (#1319)", () => {
		const behind = (n = 48) => ({ ...IN_SYNC, behind: n, remoteHead: "bbbbbbbb2" });
		const healsTo = () => {
			let synced = 0;
			runner["/coding/sync"] = () => (synced++ === 0 ? behind() : { ...IN_SYNC, localHead: "bbbbbbbb2", remoteHead: "bbbbbbbb2" });
		};
		const fastForwards = () => runnerCalls.filter((c) => c.path === "/coding/git-write" && c.body.cmd === "fast-forward");
		const stateReads = () => runnerCalls.filter((c) => c.path === "/coding/git");

		it("behind + a state read that fails twice: the runner is asked to fast-forward anyway, the run proceeds, the error is on the trace", async () => {
			// The re-pin incident: the Mac mini's first request after the re-pin timed out, and the 48-commit-behind checkout was never pulled.
			healsTo();
			runner["/coding/git"] = () => { throw new Error("timed out waiting for the runner after the re-pin"); };
			runner["/coding/git-write"] = () => ({ ok: true, changed: true, from: "eeb8b768", to: "bbbbbbbb2", commits: 48 });
			const { result } = await run();
			expect(result.outcome).toBe("done");
			expect(decided).toHaveLength(1);
			expect(fastForwards()).toHaveLength(1);
			expect(stateReads().length).toBeGreaterThanOrEqual(2); // read, then retried once
			const [heal] = events("coding.run.self_heal");
			expect(heal.message).toContain("Fast-forwarded `main` by 48 commits");
			expect(heal.message).toContain("timed out waiting for the runner after the re-pin");
			expect(JSON.parse(heal.context ?? "{}")).toMatchObject({ status: "healed", stateReadError: expect.stringContaining("timed out waiting") });
			expect(events("coding.run.blocked")).toHaveLength(0);
		});

		it("a read that fails once and then works is just a read: no error recorded", async () => {
			healsTo();
			let n = 0;
			runner["/coding/git"] = () => { if (n++ === 0) throw new Error("transient"); return { output: "## main...origin/main\n" }; };
			runner["/coding/git-write"] = () => ({ ok: true, changed: true, from: "eeb8b768", to: "bbbbbbbb2", commits: 48 });
			await run();
			expect(fastForwards()).toHaveLength(1);
			expect(events("coding.run.self_heal").every((e) => !(e.context ?? "").includes("stateReadError"))).toBe(true);
		});

		it("behind on a clean, readable tree still heals and proceeds", async () => {
			healsTo();
			runner["/coding/git-write"] = () => ({ ok: true, changed: true, from: "eeb8b768", to: "bbbbbbbb2", commits: 48 });
			const { result } = await run();
			expect(result.outcome).toBe("done");
			expect(fastForwards()).toHaveLength(1);
		});

		it("the runner still decides: unreadable state + a diverged or conflicting checkout blocks, with the machine's reason and the read error", async () => {
			runner["/coding/sync"] = () => behind(3);
			runner["/coding/git"] = () => { throw new Error("runner busy"); };
			runner["/coding/git-write"] = () => ({ ok: false, refused: "diverged" });
			const { result } = await run();
			expect(decided).toHaveLength(0);
			expect(result.outcome).toBe("failed");
			expect(fastForwards()).toHaveLength(1);
			expect(result.detail).toContain("did not happen");
			expect(events("coding.run.blocked")).toHaveLength(1);
			expect(events("coding.run.self_heal").some((e) => e.message.includes("runner busy"))).toBe(true);
		});

		it("an unreadable state on a checkout that is NOT behind records the error and changes nothing", async () => {
			runner["/coding/git"] = () => { throw new Error("older CLI"); };
			const { result } = await run();
			expect(result.outcome).toBe("done");
			expect(fastForwards()).toHaveLength(0);
			expect(events("coding.run.self_heal")[0].message).toContain("older CLI");
		});
	});

	it("gives a repair run the platform's brief INSTEAD of its objective, and lets it through the gate", async () => {
		runner["/coding/sync"] = () => ({ ...IN_SYNC, ahead: 1, behind: 3 });
		await run(params({}, { repairCheckout: true, objective: "owner note" }));
		expect(decided).toHaveLength(1);
		expect(decided[0].goal.objective).not.toBe("owner note");
		expect(decided[0].goal.specialInstructions ?? "").not.toContain("UPSTREAM SYNC");
	});
});

describe("the run's lifecycle is on the trace and its report derives from its stop reason (#580, #523)", () => {
	it("records a start and an end, so a run that never crashed is still accounted for", async () => {
		await run();
		expect(events("coding.run.start")).toHaveLength(1);
		expect(events("coding.run.end")).toHaveLength(1);
	});

	it("finishes the loop-run row with the reason its outcome word is derived from — an interruption never reads `failed`", async () => {
		// The placeholder every death carries is `outcome: "failed"`; an interrupted run's card leading
		// with it is how a platform restart read as the objective failing. Interrupted past the resume
		// bound, the run ends — and the row and the report must say the same thing about why.
		seedLoopRun();
		decideCodingAction.mockImplementation(async () => {
			throw new Error(DO_RESET);
		});
		await run(params({ loopRunId: "run-1" }));
		const row = loopRun();
		expect(row.stop_reason).toBe("interrupted");
		expect(row.detail ?? "").toMatch(/^outcome: interrupted\b/);
	});
});

describe("the idle wait (#814)", () => {
	const continueOnce = () => {
		decisions = [{ action: { kind: "message", text: "go" } }, { finish: { status: "done", detail: "ok" } }];
	};

	it("takes durable steps by default, and one step when the flag is off — with the SAME step names after it", async () => {
		continueOnce();
		const durable = await run();
		expect(durable.journal.order.some((n) => /-waitidle-c0$/.test(n))).toBe(true);
		expect(durable.journal.sleeps.some((s) => /-waitidle-z/.test(s.name))).toBe(true);

		continueOnce();
		decided = [];
		(env as unknown as { CODING_IDLE_DURABLE: string }).CODING_IDLE_DURABLE = "0";
		const oneStep = await run();
		expect(oneStep.journal.order.some((n) => /^s\d+-waitidle$/.test(n))).toBe(true);
		// The counter does not depend on which wait ran: every later step lines up.
		const later = (j: Journal) => j.order.filter((n) => /^s\d+-(decide|snapshot|act|event)$/.test(n));
		expect(later(oneStep.journal)).toEqual(later(durable.journal));
	});
});

describe("every turn the Pilot sends is composed through the turn replay (#693)", () => {
	it("carries the platform's record to an engine with no memory of its own", async () => {
		d1.exec(`UPDATE coding_sessions SET client_type = 'grok' WHERE id = 's1'`);
		d1.exec(`INSERT INTO coding_timeline (session_id, instance_id, user_id, type, content, created_at) VALUES ('s1', 'i1', 'u1', 'command', 'EARLIER-INSTRUCTION', datetime('now'))`);
		decisions = [{ action: { kind: "message", text: "go on" } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({}, { clientType: "grok" }));
		const act = runnerCalls.find((c) => c.path === "/coding/act");
		expect(JSON.stringify(act?.body)).toContain("EARLIER-INSTRUCTION");
	});
});

describe("liveness: a working run clears its park, a waiting one states when it ends (#580, #591)", () => {
	it("a capturing run is alive and parked on nothing — WHILE it works, not only once it ends", async () => {
		seedLoopRun();
		// A stale park from an earlier wait: capturing again means the run is no longer waiting.
		d1.exec(`UPDATE agent_loop_runs SET waiting_reason = 'human', waiting_until = ${Date.now() + 60_000} WHERE run_id = 'run-1'`);
		let atDecision: ReturnType<typeof loopRun> | null = null;
		decideCodingAction.mockImplementationOnce(async () => {
			atDecision = loopRun();
			return { finish: { status: "done", detail: "ok" } };
		});
		await run(params({ loopRunId: "run-1" }));
		expect(atDecision).toMatchObject({ waiting_reason: null, waiting_until: null });
		expect(atDecision!.last_alive_at).not.toBeNull();
	});

	it("a run waiting on the owner parks with a reason AND an until", async () => {
		seedLoopRun();
		let parked: { waiting_reason: string | null; waiting_until: number | null } | null = null;
		runner["/coding/takeover-status"] = () => {
			parked = loopRun();
			return { resolved: true };
		};
		decisions = [{ stuck: { why: "captcha" } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(parked).toMatchObject({ waiting_reason: "decision" }); // #1234: every wait on the owner is a question
		expect(parked!.waiting_until).toBeGreaterThan(Date.now());
	});
});

describe("a question parks the run on `decision`, on its card, and the answer comes back as one (#960)", () => {
	it("publishes agent.needs_input with a `from:` list, stores the ask on the run, and hands the answer to the next decision", async () => {
		seedLoopRun();
		let parked: { waiting_reason: string | null; waiting_ask: string | null } | null = null;
		runner["/coding/takeover-status"] = () => {
			parked = one("SELECT waiting_reason, waiting_ask FROM agent_loop_runs WHERE run_id = 'run-1'");
			return { resolved: true, value: "drop it" };
		};
		decisions = [
			{ needsInput: { field: "Keep the old API or drop it?", why: "breaking change", options: ["keep it", "drop it"] } },
			{ finish: { status: "done", detail: "ok" } },
		];
		await run(params({ loopRunId: "run-1" }));

		expect(parked).toMatchObject({ waiting_reason: "decision" });
		expect(JSON.parse(parked!.waiting_ask ?? "null")).toEqual({
			question: "Keep the old API or drop it?",
			options: ["keep it", "drop it"],
			why: "breaking change",
			field: "Keep the old API or drop it?",
			taskId: "csess-s1",
			issueStatus: "none", // no issue is bound to this run, and the stored ask says so rather than staying silent (#1363)
		});
		// The console's RunDetail reads this exact shape off `/task-events` for its tap-to-answer box.
		const ev = rows<{ task_id: string; type: string; payload: string }>("SELECT task_id, type, payload FROM instance_runtime_task_events WHERE type = 'agent.needs_input'");
		expect(ev).toHaveLength(1);
		expect(ev[0].task_id).toBe("csess-s1");
		expect(JSON.parse(ev[0].payload).data).toMatchObject({ field: "Keep the old API or drop it?", why: "breaking change — from: keep it, drop it" });
		// The takeover still opens on the runner — that map is what the answer resolves.
		expect(runnerCalls.find((c) => c.path === "/coding/takeover")?.body).toMatchObject({ sessionId: "s1", reason: "needs_input" });
		expect(decided[1].goal.userHint).toBe('The owner answered your question "Keep the old API or drop it?": drop it');
	});

	it("a stuck run parks as `decision` WITH its ask and a needs_input event — never a blank `human` wait (#1234)", async () => {
		seedLoopRun();
		let parked: { waiting_reason: string | null; waiting_ask: string | null } | null = null;
		runner["/coding/takeover-status"] = () => {
			parked = one("SELECT waiting_reason, waiting_ask FROM agent_loop_runs WHERE run_id = 'run-1'");
			return { resolved: true };
		};
		decisions = [{ stuck: { why: "captcha" } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(parked).toMatchObject({ waiting_reason: "decision" });
		expect(JSON.parse(parked!.waiting_ask as string)).toMatchObject({ question: "captcha", options: [] });
		expect(rows("SELECT id FROM instance_runtime_task_events WHERE type = 'agent.needs_input'")).toHaveLength(1);
	});
});

// ── #1015: the owner's rules and latest words reach EVERY decision; a settled cancel is final ────

describe("standing rules and owner directives reach every Pilot decision (#1015)", () => {
	const SEND = (text: string): CodingDecision => ({ action: { kind: "message", text } });

	it("gives a run started WITHOUT rules in its goal (the loop/queue path) the instance + repo rules", async () => {
		// `loopDriverFor(...).start` builds the goal from the objective alone — the entry point that
		// used to run with no standing rules at all. The workflow reads them itself.
		d1.exec(`UPDATE agent_instances SET config = '{"specialInstructions":"Never open a pull request."}' WHERE id = 'i1'`);
		d1.exec(`UPDATE coding_repos SET instructions = 'Run pnpm test before pushing.' WHERE id = 'r1'`);
		await run(params({}, {}));
		expect(decided[0].goal.standingInstructions).toBe("Never open a pull request.\n\nRun pnpm test before pushing.");
	});

	it("keeps an owner correction in force for every later decision, not just one round", async () => {
		// The incident: the engine acknowledged a narrower read-only restriction, and a later decision
		// re-issued the original mutation objective, because a mid-run owner message lived one round.
		decisions = [SEND("implement the feature"), SEND("run the suite"), { finish: { status: "done", detail: "ok" } }];
		let acts = 0;
		runner["/coding/act"] = () => {
			if (++acts === 1) {
				// The owner steers mid-run — recorded exactly as `POST …/message` records a steer.
				d1.exec(`INSERT INTO coding_session_directives (id, session_id, instance_id, user_id, repo_id, run_id, kind, delivery, content, created_at)
				  VALUES ('dir-1', 's1', 'i1', 'u1', 'r1', NULL, 'steer', 'queued', 'Read-only from now on: no edits, no stash, no pull. Stop after the push and do not wait for CI.', ${Date.now() + 1})`);
			}
			return IDLE;
		};
		await run();
		expect(decided).toHaveLength(3);
		expect(decided[0].goal.ownerDirectives ?? []).toEqual([]);
		for (const d of decided.slice(1)) {
			expect(d.goal.ownerDirectives?.map((x) => x.text)).toEqual(["Read-only from now on: no edits, no stash, no pull. Stop after the push and do not wait for CI."]);
		}
		// …and the prompt states it as outranking the objective, every round.
		const block = ownerDirectivesBlock(decided[2].goal.ownerDirectives ?? []);
		expect(block).toContain("OVERRIDE the objective");
		expect(block).toContain("do not wait for CI");
	});

	it("a rules edit made mid-run binds the next decision", async () => {
		decisions = [SEND("go"), { finish: { status: "done", detail: "ok" } }];
		runner["/coding/act"] = () => {
			d1.exec(`UPDATE coding_repos SET instructions = 'Read-only audit: no writes.' WHERE id = 'r1'`);
			return IDLE;
		};
		await run();
		expect(decided[0].goal.standingInstructions).toBeUndefined();
		expect(decided[1].goal.standingInstructions).toBe("Read-only audit: no writes.");
	});
});

describe("a late terminal write never overwrites a settled cancellation (#1015)", () => {
	let posts: string[];
	beforeEach(() => {
		posts = [];
		env = {
			DB: d1.DB,
			AGENT: {
				idFromName: (n: string) => n,
				get: () => ({
					fetch: async (req: Request) => {
						posts.push(((await req.json()) as { content: string }).content);
						return new Response("{}");
					},
				}),
			},
		} as unknown as Env;
	});
	const runFinishedEvents = () => rows<{ n: number }>("SELECT count(*) AS n FROM run_events WHERE run_id = 'run-1' AND event_type = 'run.finished'")[0].n;

	it.each([
		["a late success", { finish: { status: "done", detail: "all green" } } as CodingDecision],
		["a late failure", { finish: { status: "failed", detail: "tests red" } } as CodingDecision],
	])("%s after the owner's stop settled: row stays cancelled, no completion post, card cancelled", async (_label, last) => {
		seedLoopRun();
		seedCard("running");
		decisions = [{ action: { kind: "message", text: "keep going" } }, last];
		runner["/coding/act"] = () => {
			// The runner's wait resolves AFTER the stop was settled (the sweeper's enforced cancel).
			d1.exec(`UPDATE agent_loop_runs SET status = 'cancelled', stop_reason = 'cancelled', detail = 'stopped by owner', finished_at = ${Date.now()} WHERE run_id = 'run-1'`);
			return IDLE;
		};
		await run(params({ loopRunId: "run-1" }));
		expect(loopRun()).toMatchObject({ status: "cancelled", stop_reason: "cancelled", detail: "stopped by owner" });
		expect(posts.filter((p) => p.includes("Loop complete") || p.includes("Loop stopped"))).toEqual([]);
		expect(cardStatus()).toBe("cancelled");
		expect(runFinishedEvents()).toBe(0);
	});

	it("still lets the run's real outcome correct a PLATFORM-inferred `interrupted` close (the sweeper's standing rule)", async () => {
		seedLoopRun();
		decisions = [{ action: { kind: "message", text: "go" } }, { finish: { status: "done", detail: "pushed" } }];
		runner["/coding/act"] = () => {
			d1.exec(`UPDATE agent_loop_runs SET status = 'needs_human', stop_reason = 'interrupted', finished_at = ${Date.now()} WHERE run_id = 'run-1'`);
			return IDLE;
		};
		await run(params({ loopRunId: "run-1" }));
		expect(loopRun()).toMatchObject({ status: "completed", stop_reason: "done" });
		expect(posts.some((p) => p.includes("Loop complete"))).toBe(true);
	});

	it("a run nobody else settled closes exactly as before, and announces once", async () => {
		seedLoopRun();
		await run(params({ loopRunId: "run-1" }));
		expect(loopRun()).toMatchObject({ status: "completed", stop_reason: "done" });
		expect(posts.filter((p) => p.includes("Loop complete"))).toHaveLength(1);
		expect(runFinishedEvents()).toBe(1);
	});
});

// ── #907: the controller's AI-provider stalls are recovered on the REAL decide path ─────────────────

describe("controller AI-provider stall recovery in the Pilot's decide (#907)", () => {
	const slept: number[] = [];
	beforeEach(() => {
		slept.length = 0;
		setControllerAiSleepForTest(async (ms) => {
			slept.push(ms);
		});
	});
	afterEach(() => setControllerAiSleepForTest(null));

	/** A stall exactly as the Anthropic reader raises one. Synthetic — no prompt or reply content. */
	const stall = () =>
		Object.assign(new UserAiProviderError("The AI provider did not begin replying within 60s. [stream: phase=pre-content events=1 last=ping silent=60s elapsed=60s]", 504, undefined, undefined, true), {
			streamPhase: { contentStarted: false, eventsSeen: 1, lastEventType: "ping", silentForMs: 60_000, elapsedMs: 60_000 },
			provider: "anthropic",
			model: "claude-sonnet-4-6",
		});
	const decideCalls = () => decideCodingAction.mock.calls.length;
	const acts = () => runnerCalls.filter((c) => c.path === "/coding/act").length;
	const trace = (event: string) => rows<{ context: string }>(`SELECT context FROM agent_events WHERE event = '${event}'`).map((r) => JSON.parse(r.context) as Record<string, unknown>);

	it("a stall then a decision: the run completes, the retry is recorded, nothing partial reached the engine", async () => {
		// A controlled clock, for this test only: the first attempt's `totalMs` is the ceiling minus the time
		// since recovery began, and the real clock let an awaited `isCancelled` read cost 1ms (239_999 in CI
		// job 114505719115). Time moves only when the stubbed backoff sleeps.
		let t = 1_760_000_000_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => t);
		setControllerAiSleepForTest(async (ms) => {
			slept.push(ms);
			t += ms;
		});
		decideCodingAction.mockReset();
		decideCodingAction.mockRejectedValueOnce(stall()).mockResolvedValueOnce({ finish: { status: "done", detail: "all green" } });
		const { result } = await run().finally(() => clock.mockRestore());
		expect(result).toMatchObject({ outcome: "done" });
		expect(decideCalls()).toBe(2);
		expect(slept).toEqual([2_000]);
		expect(acts()).toBe(0);
		// Each attempt carried that attempt's deadlines — the documented defaults on an unconfigured instance.
		expect(decideCodingAction.mock.calls[0][4]).toEqual({ preContentMs: 60_000, silenceMs: 45_000, totalMs: 240_000, attempt: 1 });
		// Telemetry names the provider/model the request ran on and the measured phase — no content.
		expect(trace("controller_ai.stall")[0]).toMatchObject({ surface: "pilot", provider: "anthropic", model: "claude-sonnet-4-6", attempt: 1, phase: { contentStarted: false, lastEventType: "ping" } });
		expect(trace("controller_ai.recovered")).toHaveLength(1);
	});

	it("uses the instance's own validated settings", async () => {
		d1.exec(`UPDATE agent_instances SET config = '{"controllerAi":{"preContentSeconds":90,"silenceSeconds":30}}' WHERE id = 'i1'`);
		await run();
		expect(decideCodingAction.mock.calls[0][4]).toMatchObject({ preContentMs: 90_000, silenceMs: 30_000 });
	});

	it("exhaustion is RETURNED across the step (never multiplied by the step retry) and ends the run truthfully as a provider stall", async () => {
		seedLoopRun();
		decideCodingAction.mockReset();
		decideCodingAction.mockRejectedValue(stall());
		const { result, journal } = await run(params({ loopRunId: "run-1" }));
		// Every decide step recorded a returned `stalled` value — the step itself never threw a stall.
		const decideSteps = [...journal.done.entries()].filter(([name]) => name.includes("-decide"));
		expect(decideSteps.length).toBeGreaterThan(0);
		for (const [, value] of decideSteps) expect(value).toMatchObject({ stalled: { attempts: 4 } });
		// Four attempts per round; the round-level resume is the one outer layer (bounded per run).
		expect(decideCalls()).toBe(decideSteps.length * 4);
		expect(acts()).toBe(0);
		expect(result.outcome).toBe("failed");
		const row = loopRun();
		expect(row.stop_reason).toBe("interrupted");
		expect(row.detail).toContain("controller's AI provider stalled on 4 attempts");
		expect(row.detail).toContain("coding CLI, the runner and the repository were not involved");
		expect(trace("controller_ai.exhausted").length).toBe(decideSteps.length);
	});

	it("a cancellation during the backoff ends the run as cancelled after one attempt, sending nothing", async () => {
		seedLoopRun();
		decideCodingAction.mockReset();
		decideCodingAction.mockRejectedValue(stall());
		setControllerAiSleepForTest(async () => {
			d1.exec("UPDATE agent_loop_runs SET cancel_requested = 1 WHERE run_id = 'run-1'");
		});
		const { result } = await run(params({ loopRunId: "run-1" }));
		expect(result.outcome).toBe("cancelled");
		expect(decideCalls()).toBe(1);
		expect(acts()).toBe(0);
		expect(trace("controller_ai.cancelled")).toHaveLength(1);
	});

	it("a non-stall provider error is not retried by the recovery", async () => {
		decideCodingAction.mockReset();
		decideCodingAction.mockRejectedValue(new UserAiProviderError("Anthropic (401): invalid x-api-key", 400, 401, undefined, false));
		await run();
		// One attempt per decide step: the recovery added nothing on top of the workflow's own handling.
		const decideSteps = decideCodingAction.mock.calls.length;
		expect(slept).toEqual([]);
		expect(decideSteps).toBeGreaterThanOrEqual(1);
		expect(trace("controller_ai.stall")).toEqual([]);
	});
});

// ── #1076: a question parks the run at ZERO compute, and an answer resumes the same run ──────────────

describe("a parked question costs nothing and resumes the same run (#1076)", () => {
	const ASK: CodingDecision = { needsInput: { field: "Keep the old API or drop it?", why: "breaking change", options: ["keep it", "drop it"] } };
	const answer = (value: string) => recordAnswer(env, { instanceId: "i1", userId: "u1", taskId: "csess-s1", value, via: "console" });
	const parkRow = () => one<{ status: string; waiting_reason: string | null; waiting_until: number | null; workflow_instance_id: string | null }>("SELECT status, waiting_reason, waiting_until, workflow_instance_id FROM agent_loop_runs WHERE run_id = 'run-1'");
	beforeEach(() => {
		seedLoopRun();
		// The runner forgets: the park stopped its engine, so it has no takeover to report resolved.
		runner["/coding/takeover-status"] = () => ({ resolved: false });
		decisions = [ASK, { finish: { status: "done", detail: "ok" } }];
	});
	afterEach(() => vi.useRealTimers());

	it("while parked: no sleep loop, no runner poll, the engine stopped, the park recorded with its 30-day end", async () => {
		const journal = newJournal();
		let atPark: { calls: string[]; row: ReturnType<typeof parkRow>; sleeps: number } | null = null;
		journal.onEvent = async () => {
			atPark = { calls: runnerCalls.map((c) => c.path), row: parkRow(), sleeps: journal.sleeps.length };
			await answer("drop it");
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		expect(atPark!.sleeps).toBe(0);
		expect(atPark!.calls.filter((p) => p === "/coding/takeover-status")).toEqual([]);
		expect(atPark!.calls).toContain("/coding/end");
		expect(atPark!.row).toMatchObject({ status: "running", waiting_reason: "decision", workflow_instance_id: "run-1" });
		expect(atPark!.row.waiting_until! - Date.now()).toBeGreaterThan(DECISION_PARK_MS - 60_000);
		expect(journal.events).toHaveLength(1);
		expect(journal.events[0].type).toMatch(/^answer-[0-9a-f-]{36}$/);
	});

	it("the answer — read from D1 — resumes the SAME run: same run id, an owner turn, the answer marked applied by it", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await answer("drop it");
			return undefined;
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided[1].goal).toMatchObject({ ownerTurns: 1, userHint: 'The owner answered your question "Keep the old API or drop it?": drop it' });
		expect(loopRun()).toMatchObject({ status: "completed", waiting_reason: null });
		expect(one("SELECT applied_run_id FROM coder_questions WHERE task_id = 'csess-s1'")).toEqual({ applied_run_id: "run-1" });
		// The engine came back on the same session id, to adopt its own resume key.
		expect(runnerCalls.filter((c) => c.path === "/coding/start").at(-1)?.body).toMatchObject({ sessionId: "s1" });
	});

	it("a wake with nothing to act on (a duplicate event) waits again rather than resuming", async () => {
		const journal = newJournal();
		journal.onEvent = async (name) => {
			if (name.endsWith("-1")) await answer("keep it");
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events.map((e) => e.name)).toEqual(["answer-0-0", "answer-0-1"]);
		expect(decided[1].goal.userHint).toContain("keep it");
	});

	it("within 4 days a Claude engine is relaunched to continue its conversation; past them it starts fresh, seeded", async () => {
		const within = newJournal();
		within.onEvent = async () => {
			await answer("drop it");
			return undefined;
		};
		await run(params({ loopRunId: "run-1" }), within);
		expect(runnerCalls.filter((c) => c.path === "/coding/start").at(-1)?.body.fresh).toBeUndefined();

		d1.exec("DELETE FROM agent_loop_runs; DELETE FROM coder_questions");
		seedLoopRun();
		runnerCalls = [];
		decisions = [ASK, { finish: { status: "done", detail: "ok" } }];
		const past = newJournal();
		past.onEvent = async () => {
			vi.useFakeTimers({ now: Date.now() + 5 * 86_400_000, toFake: ["Date"] });
			await answer("drop it");
		};
		await run(params({ loopRunId: "run-1" }), past);
		expect(runnerCalls.filter((c) => c.path === "/coding/start").at(-1)?.body).toMatchObject({ sessionId: "s1", fresh: true });
	});

	it("stays cancellable: stop_work on a parked run ends it `cancelled` through the normal terminal path, which drains the queue", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await requestCancel(env, "u1", "run-1");
			return undefined;
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("cancelled");
		expect(loopRun().status).toBe("cancelled");
		expect(journal.order).toContain("objective-queue-drain");
	});

	it("an unanswered park times out as `decision` — continuable, `needs_human`, never `failed`", async () => {
		const journal = newJournal();
		journal.onEvent = async () => "timeout" as const;
		await run(params({ loopRunId: "run-1" }), journal);
		expect(loopRun()).toMatchObject({ status: "needs_human", stop_reason: "decision" });
		expect(isResumableStopReason("decision")).toBe(true);
	});

	it("a run with no loop-run row (nothing could wake it) keeps the live wait", async () => {
		d1.exec("DELETE FROM agent_loop_runs");
		ownerAnswers("drop it");
		const journal = newJournal();
		await run(params(), journal);
		expect(journal.events).toEqual([]);
		expect(journal.sleeps.some((s) => s.name.startsWith("wait-"))).toBe(true);
	});
});

// ── #1077: a parked run lets go of its checkout, and takes it back on resume ────────────────────────

describe("a parked run releases its checkout and takes it back on resume (#1077)", () => {
	const SNAP = "a".repeat(40);
	const ASK: CodingDecision = { needsInput: { field: "Ship behind a flag?", why: "irreversible", options: ["yes", "no"] } };
	const answer = (value: string) => recordAnswer(env, { instanceId: "i1", userId: "u1", taskId: "csess-s1", value, via: "console" });
	const run1 = () => one<{ status: string; checkout_released_at: number | null; checkout_snapshot: string | null }>("SELECT status, checkout_released_at, checkout_snapshot FROM agent_loop_runs WHERE run_id = 'run-1'");
	const session = (id: string) => one<{ status: string; driver_id: string | null } | undefined>(`SELECT status, driver_id FROM coding_sessions WHERE id = '${id}'`);
	beforeEach(() => {
		seedLoopRun();
		d1.exec("UPDATE coding_sessions SET driver_id = 'drv-1', driver_at = 1 WHERE id = 's1'");
		runner["/coding/takeover-status"] = () => ({ resolved: false });
		runner["/coding/park-snapshot"] = () => ({ snapshot: SNAP, files: 2, clean: true, ref: "refs/pags/parked/run-1" });
		runner["/coding/park-restore"] = () => ({ restored: true });
		decisions = [ASK, { finish: { status: "done", detail: "ok" } }];
	});

	it("at the park: the work is set aside first, then the run stops owning the repo, its session is suspended (card + resume key kept), and the queue drains", async () => {
		const journal = newJournal();
		let atPark: { run: ReturnType<typeof run1>; s1: ReturnType<typeof session>; calls: string[] } | null = null;
		journal.onEvent = async () => {
			atPark = { run: run1(), s1: session("s1"), calls: runnerCalls.map((c) => c.path) };
			await answer("yes");
			return undefined;
		};
		await run(params({ loopRunId: "run-1", driverId: "drv-1" }), journal);
		expect(atPark!.calls.indexOf("/coding/park-snapshot")).toBeGreaterThan(atPark!.calls.indexOf("/coding/end"));
		expect(atPark!.run).toMatchObject({ status: "running", checkout_snapshot: SNAP });
		expect(atPark!.run.checkout_released_at).toBeGreaterThan(0);
		expect(atPark!.s1).toEqual({ status: "suspended", driver_id: null });
		expect(journal.order).toContain("park-drain-0");
		// The answer took it all back: work restored by its exact id, own session active again, release cleared.
		expect(runnerCalls.find((c) => c.path === "/coding/park-restore")?.body).toMatchObject({ runId: "run-1", snapshot: SNAP, repoId: "r1" });
		expect(run1()).toMatchObject({ status: "completed", checkout_released_at: null, checkout_snapshot: null });
		expect(decided[1].goal.userHint).toContain("yes");
	});

	it("an answer while another run holds the checkout waits — same run identity — and resumes when that run finishes", async () => {
		const journal = newJournal();
		journal.onEvent = async (name) => {
			if (name === "answer-0-0") {
				// Run 2 started on the released repo, on a session of its own, and is working.
				d1.exec("INSERT INTO coding_sessions (id, instance_id, repo_id, user_id, status, client_type) VALUES ('s2', 'i1', 'r1', 'u1', 'active', 'claude')");
				d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at, session_id) VALUES ('run-2', 'u1', 'i1', 'other', 'running', 10, ${Date.now()}, 's2')`);
				await answer("yes");
			} else {
				d1.exec("UPDATE agent_loop_runs SET status = 'completed', finished_at = 1 WHERE run_id = 'run-2'; UPDATE coding_sessions SET status = 'ended' WHERE id = 's2'");
			}
			return undefined;
		};
		await run(params({ loopRunId: "run-1", driverId: "drv-1" }), journal);
		expect(journal.events.map((e) => e.name)).toEqual(["answer-0-0", "answer-0-1"]);
		// It did not resume over run 2: the restore came only after run 2 had finished.
		expect(runnerCalls.filter((c) => c.path === "/coding/park-restore")).toHaveLength(1);
		expect(run1()).toMatchObject({ status: "completed" });
		expect(one("SELECT applied_run_id FROM coder_questions WHERE task_id = 'csess-s1'")).toEqual({ applied_run_id: "run-1" });
	});

	it("work that no longer applies is never forced: nothing changes, the run stops `needs you`, naming where the work is", async () => {
		runner["/coding/park-restore"] = () => ({ restored: false, refused: "the saved work no longer applies cleanly to this checkout" });
		const journal = newJournal();
		journal.onEvent = async () => {
			await answer("yes");
			return undefined;
		};
		const { result } = await run(params({ loopRunId: "run-1", driverId: "drv-1" }), journal);
		expect(result.outcome).toBe("stuck");
		expect(result.detail).toContain(`refs/pags/parked/run-1`);
		expect(result.detail).toContain(`git stash apply ${SNAP}`);
		expect(loopRun().status).toBe("needs_human");
	});

	it("a runner that cannot set the work aside keeps the checkout held, exactly as before", async () => {
		runner["/coding/park-snapshot"] = () => {
			throw new Error("404 Not Found");
		};
		const journal = newJournal();
		let atPark: ReturnType<typeof run1> | null = null;
		journal.onEvent = async () => {
			atPark = run1();
			expect(session("s1")?.status).toBe("active");
			await answer("yes");
			return undefined;
		};
		await run(params({ loopRunId: "run-1", driverId: "drv-1" }), journal);
		expect(atPark).toMatchObject({ checkout_released_at: null });
		expect(journal.order).not.toContain("park-drain-0");
		expect(runnerCalls.some((c) => c.path === "/coding/park-restore")).toBe(false);
	});

	it("a cancel while released ends the run and says where its set-aside work is", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await requestCancel(env, "u1", "run-1");
			return undefined;
		};
		const { result } = await run(params({ loopRunId: "run-1", driverId: "drv-1" }), journal);
		expect(result.outcome).toBe("cancelled");
		expect(result.detail).toContain(`git stash apply ${SNAP}`);
	});
});

// ── #1078: a resume re-syncs onto the current upstream BEFORE the answer is applied ─────────────────

describe("a parked run is brought onto the current main before its answer is applied (#1078)", () => {
	const SNAP = "b".repeat(40);
	const ASK: CodingDecision = { needsInput: { field: "Ship behind a flag?", why: "irreversible", options: ["yes", "no"] } };
	const BEHIND = { checked: true, branch: "main", upstream: "origin/main", localHead: "aaaaaaaa1", remoteHead: "bbbbbbbb2", ahead: 0, behind: 3, fetched: true };
	const DIVERGED = { ...BEHIND, ahead: 1 };
	const answer = (value: string) => recordAnswer(env, { instanceId: "i1", userId: "u1", taskId: "csess-s1", value, via: "console" });
	let upstream: "same" | "moved" | "diverged";
	let fastForwarded: boolean;
	const order = (path: string) => runnerCalls.findIndex((c) => c.path === path || (path === "fast-forward" && c.path === "/coding/git-write" && c.body.cmd === "fast-forward"));
	beforeEach(() => {
		seedLoopRun();
		upstream = "same";
		fastForwarded = false;
		runner["/coding/takeover-status"] = () => ({ resolved: false });
		runner["/coding/park-snapshot"] = () => ({ snapshot: SNAP, files: 1, clean: true, ref: "refs/pags/parked/run-1" });
		runner["/coding/park-restore"] = () => ({ restored: true });
		runner["/coding/sync"] = () => (upstream === "diverged" ? DIVERGED : upstream === "moved" && !fastForwarded ? BEHIND : IN_SYNC);
		runner["/coding/git-write"] = () => {
			fastForwarded = true;
			return { ok: true, changed: true, branch: "main", upstream: "origin/main", from: "aaaaaaaa1", to: "bbbbbbbb2", commits: 3 };
		};
		runner["/coding/git"] = (b) => (b.cmd === "diff-stat" ? { output: " src/api.ts   | 12 +++---\n src/flag.ts  |  4 ++\n 2 files changed\n" } : { output: "## main...origin/main\n" });
		decisions = [ASK, { action: { kind: "message", text: "Apply the owner's answer." } }, { finish: { status: "done", detail: "ok" } }];
	});
	const parkThen = (move: typeof upstream) => {
		const journal = newJournal();
		journal.onEvent = async () => {
			upstream = move; // main moved on the remote while the run was parked
			await answer("yes");
			return undefined;
		};
		return journal;
	};

	it("fast-forwards BEFORE the answer turn, puts the work back on the new base, and the answer turn says what moved", async () => {
		const { result } = await run(params({ loopRunId: "run-1" }), parkThen("moved"));
		expect(result.outcome).toBe("done");
		const snapshot = order("/coding/park-snapshot");
		const ff = order("fast-forward");
		const restore = order("/coding/park-restore");
		const answerTurn = order("/coding/act");
		expect(snapshot).toBeGreaterThan(-1);
		expect(ff).toBeGreaterThan(snapshot);
		expect(restore).toBeGreaterThan(ff);
		expect(answerTurn).toBeGreaterThan(restore);
		expect(decided[1].goal.userHint).toContain("yes");
		expect(decided[1].goal.resumeNote).toContain("`main` moved: 3 commits (aaaaaaaa → bbbbbbbb), touching `src/api.ts`, `src/flag.ts`");
		expect(decided[1].goal.resumeNote).toMatch(/Re-read any of those files/);
	});

	it("an unreadable tree state does not stop the resume fast-forward either (#1319): the machine's own checks decide, the error is on the record", async () => {
		runner["/coding/git"] = () => { throw new Error("runner busy after the re-pin"); };
		const { result } = await run(params({ loopRunId: "run-1" }), parkThen("moved"));
		expect(result.outcome).toBe("done");
		expect(order("fast-forward")).toBeGreaterThan(-1);
		expect(order("/coding/act")).toBeGreaterThan(order("fast-forward"));
		expect(decided[1].goal.resumeNote).toContain("`main` moved");
	});

	it("a base that did not move adds nothing to the answer turn", async () => {
		await run(params({ loopRunId: "run-1" }), parkThen("same"));
		expect(order("fast-forward")).toBe(-1);
		expect(decided[1].goal.resumeNote).toBeUndefined();
	});

	it("a diverged base stops the run `needs you`, naming what moved — no answer applied, no merge, the work still set aside", async () => {
		const { result } = await run(params({ loopRunId: "run-1" }), parkThen("diverged"));
		expect(result.outcome).toBe("stuck");
		expect(result.detail).toContain("could not bring it onto the current upstream");
		expect(result.detail).toContain("Upstream changed `src/api.ts`, `src/flag.ts`");
		expect(order("fast-forward")).toBe(-1);
		expect(order("/coding/park-restore")).toBe(-1);
		expect(order("/coding/act")).toBe(-1);
		expect(loopRun().status).toBe("needs_human");
		expect(one("SELECT checkout_snapshot FROM agent_loop_runs WHERE run_id = 'run-1'")).toEqual({ checkout_snapshot: SNAP });
	});

	it("work that conflicts with the new main stops the run naming the files, and stays recoverable", async () => {
		runner["/coding/park-restore"] = () => ({ restored: false, refused: "the saved work no longer applies cleanly to this checkout", conflicts: ["src/api.ts"] });
		const { result } = await run(params({ loopRunId: "run-1" }), parkThen("moved"));
		expect(result.outcome).toBe("stuck");
		expect(result.detail).toContain("Conflicting files: `src/api.ts`");
		expect(result.detail).toContain(`git stash apply ${SNAP}`);
		expect(order("/coding/act")).toBe(-1);
	});
});

describe("a run that ends with nothing queued wakes its coder's triage at once (#1232)", () => {
	it("the terminal step drains the queue, finds it empty, and runs a `queue_empty` triage in the same breath", async () => {
		const { setCoderBrain } = await import("../../lib/coder-brain.js");
		await setCoderBrain(env, "i1", "u1", { enabled: true, poEnabled: true });
		seedLoopRun();
		const { journal } = await run(params({ loopRunId: "run-1" }));
		expect(journal.order.indexOf("idle-coder-wake")).toBeGreaterThan(journal.order.indexOf("objective-queue-drain"));
		expect(journal.done.get("idle-coder-wake")).toBe("triage");
		expect(rows<{ trigger_source: string; status: string }>("SELECT trigger_source, status FROM po_triage_reports WHERE instance_id = 'i1'")).toEqual([{ trigger_source: "queue_empty", status: "completed" }]);
	});

	it("with triage and auto-pickup both off, the step runs and wakes nothing", async () => {
		seedLoopRun();
		const { journal } = await run(params({ loopRunId: "run-1" }));
		expect(journal.done.get("idle-coder-wake")).toBe("auto-pickup: auto-pickup is off for this instance");
		expect(rows("SELECT id FROM po_triage_reports")).toEqual([]);
	});
});

describe("a transient provider outage gets the short wait ladder per OUTAGE, not per run (#1362)", () => {
	it("four separate outages, each followed by a working turn, all wait and the run finishes", async () => {
		// Each outage is two failed turns in a row (the first is a free retry, the second parks). A turn that works
		// follows every outage. Before #1362 the third park spent the run's ladder and the fourth outage ended it.
		const script: Array<"down" | "up"> = ["down", "down", "up", "down", "down", "up", "down", "down", "up", "down", "down", "up"];
		let turn = 0;
		let at = 1_000;
		let lastTurn: Record<string, unknown> | undefined;
		runner["/coding/act"] = () => {
			const kind = script[turn++] ?? "up";
			at += 1_000;
			lastTurn = kind === "up" ? { verdict: "ok", exitCode: 0, signal: null, at } : { verdict: "failed", exitCode: 1, signal: null, at, detail: "API Error: 503 Service Unavailable", tail: ["API Error: 503 Service Unavailable"] };
			return { ...IDLE, lastTurn };
		};
		runner["/coding/capture"] = () => ({ ...IDLE, ...(lastTurn ? { lastTurn } : {}) });
		let n = 0;
		decideCodingAction.mockImplementation(async () => (turn >= script.length ? { finish: { status: "done", detail: "all green" } } : { action: { kind: "message", text: `step ${++n}` } }));
		seedLoopRun();
		const { journal } = await run(params({ loopRunId: "run-1" } as Partial<CodingSessionParams>));
		expect(loopRun().stop_reason).toBe("done");
		// Four transient parks, each the FIRST rung (2 minutes, spread ±20% by the run, #1391): the ladder restarted after every working turn.
		const parks = journal.sleeps.filter((s) => s.name.startsWith("ewait-"));
		expect(parks).toHaveLength(4);
		for (const park of parks) {
			expect(park.ms).toBeGreaterThanOrEqual(96_000);
			expect(park.ms).toBeLessThanOrEqual(144_000);
		}
		// …and it is the SAME instant each time, because the spread comes from the run and the attempt: a ladder that restarted lands where it did before.
		expect(new Set(parks.map((s) => s.ms)).size).toBe(1);
	});
});

// ── #1392: the opt-in model fallback, through the real workflow ──────────────────────────────────────────────────────────────────────
describe("a model fallback when every retry on the first model is spent (#1392)", () => {
	const CODEX = "codex exec --model gpt-5.1-codex --json --sandbox danger-full-access";
	const CAPACITY = "Selected model is at capacity. Please try a different model.";
	const down = (at: number) => ({ verdict: "failed", exitCode: 1, signal: null, at, detail: "[codex exited with code 1]", tail: [`[codex] error: ${CAPACITY}`, `[error] ${CAPACITY}`, "[codex exited with code 1]"] });
	const sessionCommand = () => one<{ launch_command: string | null }>("SELECT launch_command FROM coding_sessions WHERE id = 's1'").launch_command;
	const traced = () => rows<{ event: string; context: string; trace_id: string }>("SELECT event, context, trace_id FROM agent_events WHERE source = 'coding' ORDER BY ts, rowid").filter((r) => r.event.startsWith("coding.run.provider_"));
	const events = () => traced().map((r) => r.event.replace("coding.run.", ""));

	/** A Codex session whose instance retries once and, only if the owner said so, falls back; the turns follow `script`. */
	function arrange(opts: { fallback: boolean; script: Array<"down" | "up"> }) {
		d1.exec(`UPDATE coding_sessions SET launch_command = '${CODEX}', client_type = 'codex' WHERE id = 's1'`);
		const retry = { attempts: 1, baseMs: 5_000, maxMs: 5_000, jitter: 0, ...(opts.fallback ? { fallbackModel: "gpt-5.1-codex-mini" } : {}) };
		d1.exec(`UPDATE agent_instances SET config = '${JSON.stringify({ loopLimits: { providerRetry: retry } })}' WHERE id = 'i1'`);
		let turn = 0;
		let at = 1_000;
		let lastTurn: Record<string, unknown> | undefined;
		runner["/coding/act"] = () => {
			const kind = opts.script[turn++] ?? "up";
			at += 1_000;
			lastTurn = kind === "up" ? { verdict: "ok", exitCode: 0, signal: null, at } : down(at);
			return { ...IDLE, lastTurn };
		};
		runner["/coding/capture"] = () => ({ ...IDLE, ...(lastTurn ? { lastTurn } : {}) });
		let n = 0;
		decisions = [{ action: { kind: "message", text: "step" } }];
		decideCodingAction.mockImplementation(async (_e: unknown, _u: unknown, p: { goal: CodingGoal }) => {
			decided.push({ goal: structuredClone(p.goal) }); // what the Pilot was told, round by round
			return turn >= opts.script.length ? { finish: { status: "done", detail: "all green" } } : { action: { kind: "message", text: `step ${++n}` } };
		});
		seedLoopRun();
	}
	const go = () => run(params({ loopRunId: "run-1" } as Partial<CodingSessionParams>, { clientType: "codex" }));

	it("THE WHOLE PATH: retries spent → switched to the configured model and restarted → a turn works on it → the session's own model is put back at the end", async () => {
		arrange({ fallback: true, script: ["down", "down", "down", "down", "up"] });
		const { journal } = await go();
		expect(loopRun().stop_reason).toBe("done");
		// The switch: the engine was ended and relaunched with the fallback model in its command…
		const starts = runnerCalls.filter((c) => c.path === "/coding/start");
		expect(starts).toHaveLength(2);
		expect(String(starts[0].body.command ?? "")).not.toContain("gpt-5.1-codex-mini");
		expect(String(starts[1].body.command)).toBe("codex exec --model gpt-5.1-codex-mini --json --sandbox danger-full-access");
		expect(journal.order).toEqual(expect.arrayContaining([expect.stringMatching(/^fallback-read-/), expect.stringMatching(/^fallback-set-/), expect.stringMatching(/^fallback-end-/), expect.stringMatching(/^fallback-start-/), "fallback-restore"]));
		// …and the run ended with the session back on the model the owner configured, the engine ended so the next use relaunches on it.
		expect(sessionCommand()).toBe(CODEX);
		expect(runnerCalls.filter((c) => c.path === "/coding/end")).toHaveLength(2); // the switch, and the restore (the session outlives this run)
		// Every step is a structured fact on the run, in the order it happened.
		expect(events()).toEqual([
			"provider_error_classified", "provider_retry_decision", // the free resend
			"provider_error_classified", "provider_retry_decision", // the repeat parks
			"provider_retry_scheduled", "provider_retry_attempt", // the one wait on the first model
			"provider_error_classified", "provider_retry_decision", // resend
			"provider_error_classified", "provider_retry_decision", // repeat: attempts spent
			"provider_fallback_attempt", // → the switch
			"provider_fallback_outcome", // a turn worked on it
			"provider_fallback_restored",
		]);
		const attempt = traced().find((r) => r.event.endsWith("provider_fallback_attempt"));
		expect(attempt?.trace_id).toBe("run-1");
		expect(JSON.parse(attempt?.context ?? "{}")).toMatchObject({ from: "gpt-5.1-codex", to: "gpt-5.1-codex-mini", afterRetries: 1, rule: "openai (codex)/transient" });
		expect(JSON.parse(traced().find((r) => r.event.endsWith("provider_fallback_outcome"))?.context ?? "{}")).toMatchObject({ model: "gpt-5.1-codex-mini", outcome: "recovered" });
	});

	it("the Pilot is told the model changed, that it is the owner's fallback, and to resend — and that the switch is undone at the end", async () => {
		arrange({ fallback: true, script: ["down", "down", "down", "down", "up"] });
		await go();
		expect(decided.some((d) => /the fallback the owner configured/.test(String(d.goal.resumeNote ?? "")) && /undone when this run ends/.test(String(d.goal.resumeNote ?? "")))).toBe(true);
		expect(decided.some((d) => /switched this session's engine from gpt-5\.1-codex to gpt-5\.1-codex-mini/.test(String(d.goal.resumeNote ?? "")))).toBe(true);
	});

	it("if the fallback model ALSO keeps failing the run ends failed with the whole chain — and the session is still put back", async () => {
		arrange({ fallback: true, script: Array.from({ length: 12 }, () => "down" as const) });
		await go();
		const end = loopRun();
		expect(end.stop_reason).toBe("engine_error");
		expect(end.detail).toContain("kept failing on every model it was given");
		expect(end.detail).toMatch(/\(1\) gpt-5\.1-codex — 1 retry/);
		expect(end.detail).toMatch(/\(2\) gpt-5\.1-codex-mini — 1 retry/);
		expect(events()).toEqual(expect.arrayContaining(["provider_fallback_attempt", "provider_retry_exhausted", "provider_fallback_outcome", "provider_fallback_restored"]));
		expect(JSON.parse(traced().find((r) => r.event.endsWith("provider_retry_exhausted"))?.context ?? "{}").chain).toHaveLength(2);
		expect(runnerCalls.filter((c) => c.path === "/coding/start")).toHaveLength(2); // switched once, never twice
		expect(sessionCommand()).toBe(CODEX);
	});

	it("NEVER unless the owner configured one: the same outage ends as before, with no switch, no restart and no fallback fact", async () => {
		arrange({ fallback: false, script: Array.from({ length: 12 }, () => "down" as const) });
		await go();
		expect(loopRun().stop_reason).toBe("engine_error");
		expect(loopRun().detail).not.toMatch(/fallback|every model/i);
		expect(runnerCalls.filter((c) => c.path === "/coding/start")).toHaveLength(1);
		expect(runnerCalls.filter((c) => c.path === "/coding/end")).toHaveLength(0);
		expect(events().filter((e) => e.startsWith("provider_fallback"))).toEqual([]);
		expect(sessionCommand()).toBe(CODEX);
	});

	it("an engine whose command takes no model flag is not switched: the reason is recorded and the run ends as it would have", async () => {
		arrange({ fallback: true, script: Array.from({ length: 12 }, () => "down" as const) });
		d1.exec(`UPDATE coding_sessions SET launch_command = 'ollama run llama3' WHERE id = 's1'`);
		await go();
		expect(loopRun().stop_reason).toBe("engine_error");
		expect(loopRun().detail).toMatch(/A fallback model \(gpt-5\.1-codex-mini\) was configured but could not be used: the engine's command \(ollama\) takes no --model flag/);
		expect(JSON.parse(traced().find((r) => r.event.endsWith("provider_fallback_unavailable"))?.context ?? "{}")).toMatchObject({ to: "gpt-5.1-codex-mini" });
		expect(sessionCommand()).toBe("ollama run llama3");
		expect(runnerCalls.filter((c) => c.path === "/coding/start")).toHaveLength(1);
	});

	it("a run that never meets the outage takes none of these steps", async () => {
		arrange({ fallback: true, script: ["up", "up"] });
		const { journal } = await go();
		expect(loopRun().stop_reason).toBe("done");
		expect(journal.order.filter((n) => n.startsWith("fallback-") || n === "provider-retry-policy")).toEqual([]);
		expect(events()).toEqual([]);
	});
});

// ── A background job the run started (#1736) ───────────────────────────────────────
//
// Invariant: while a run is parked on a job it started it spends NO model turns and NO steps, keeps its session and checkout, and is
// resumed exactly once — by the job's event or by the bounded fallback check — never by a duplicate, stale or early signal.
/** Moves "now" on by each wait the run asks for, so a park can be driven to its bound without really waiting. */
function timeAdvancer(): (ms: number) => void {
	const t0 = Date.now();
	let at = 0;
	let on = false;
	return (ms) => {
		at += ms;
		if (!on) {
			vi.useFakeTimers({ toFake: ["Date"] });
			on = true;
		}
		vi.setSystemTime(t0 + at);
	};
}

/** The schedule of check-ins the park asked for, with time advanced by each, until it gave up waiting (it has no model turn in between). */
function runToBound(journal: Journal): number[] {
	const advance = timeAdvancer();
	const waits: number[] = [];
	journal.onEvent = async () => {
		const ms = journal.events.at(-1)?.timeout as number;
		waits.push(ms);
		advance(ms);
		return "timeout" as const;
	};
	return waits;
}

describe("a background job park (#1736)", () => {
	const WAIT: CodingDecision = { waitJob: { jobId: "job-1", why: "npm test" } };
	const DONE: CodingDecision = { finish: { status: "done", detail: "ok" } };
	const parkRow = () => one<{ status: string; waiting_reason: string | null; waiting_until: number | null; workflow_instance_id: string | null }>("SELECT status, waiting_reason, waiting_until, workflow_instance_id FROM agent_loop_runs WHERE run_id = 'run-1'");
	beforeEach(() => {
		seedLoopRun();
		decisions = [WAIT, DONE];
	});
	afterEach(() => vi.useRealTimers());

	it("ZERO extra model turns while parked, the session and checkout kept, and exactly ONE decision after the event", async () => {
		const journal = newJournal();
		let atPark: { decisions: number; row: ReturnType<typeof parkRow>; calls: string[]; sleeps: number } | null = null;
		journal.onEvent = async () => {
			atPark = { decisions: decided.length, row: parkRow(), calls: runnerCalls.map((c) => c.path), sleeps: journal.sleeps.length };
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		// While waiting: one decision (the one that chose to wait), no sleep loop, no engine stop and no checkout release.
		expect(atPark!.decisions).toBe(1);
		expect(atPark!.sleeps).toBe(0);
		expect(atPark!.calls).not.toContain("/coding/end");
		expect(atPark!.calls).not.toContain("/coding/park-snapshot");
		expect(atPark!.row).toMatchObject({ status: "running", waiting_reason: "background_job", workflow_instance_id: "run-1" });
		expect(atPark!.row.waiting_until! - Date.now()).toBeGreaterThan(JOB_PARK_MAX_MS - 60_000);
		expect(journal.events.map((e) => e.type)).toEqual([backgroundJobEventType("job-1")]);
		// After the wake: exactly one more decision, told what became of the job; the park is cleared.
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain('The background job "job-1" reported completion');
		expect(loopRun()).toMatchObject({ status: "completed", waiting_reason: null, waiting_until: null });
	});

	it("an early or duplicate event for a job that is still running starts nothing: it waits again, then resumes once", async () => {
		jobCheck.mockResolvedValueOnce({ alive: true }).mockResolvedValue({ alive: false });
		const journal = newJournal();
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		expect(journal.events.map((e) => e.name)).toEqual(["jwait-0-0", "jwait-0-1"]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain('has finished');
	});

	it("a missing event is recovered by the fallback check, a status check and not a model prompt", async () => {
		jobCheck.mockResolvedValue({ alive: false });
		const journal = newJournal();
		journal.onEvent = async () => "timeout" as const;
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		expect(journal.events).toHaveLength(1);
		expect(journal.events[0].timeout).toBe(JOB_CHECK_BASE_MS);
		expect(decided).toHaveLength(2);
		expect(loopRun().waiting_reason).toBeNull();
	});

	it("a job that is verifiably still running is never reported finished: the wait runs to its bound, then says so", async () => {
		jobCheck.mockResolvedValue({ alive: true });
		const journal = newJournal();
		const t0 = Date.now();
		let jumps = 0;
		journal.onEvent = async () => {
			if (!jumps++) vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(t0 + jumps * 50 * 60_000);
			return "timeout" as const;
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events.length).toBeGreaterThan(1);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("was still running after");
		expect(decided[1].goal.resumeNote).not.toContain("has finished");
	});

	it("runner loss at the check reads as unknown, never as finished: it is retried, then the brain is handed the run with that said", async () => {
		jobCheck.mockImplementation(async () => ({ alive: "unknown" }));
		const journal = newJournal();
		const waits = runToBound(journal);
		await run(params({ loopRunId: "run-1" }), journal);
		// Unknown is not an outcome: it is checked again, backing off, until the two-hour bound — and only then handed back as unverified.
		expect(waits.filter((_, i) => i < 6)).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
		expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(JOB_PARK_MAX_MS);
		expect(Math.max(...waits)).toBe(JOB_CHECK_CAP_MS);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("could not verify");
	});

	it("a cancel while parked ends the run `cancelled` through the normal path, with the park cleared", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await requestCancel(env, "u1", "run-1");
			return "timeout" as const;
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("cancelled");
		expect(loopRun().status).toBe("cancelled");
		expect(decided).toHaveLength(1);
		expect(journal.order).toContain("objective-queue-drain");
	});

	it("without a loop-run row nothing could wake the park, so it hands back once instead of hanging", async () => {
		const journal = newJournal();
		const { result } = await run(params(), journal);
		expect(result.outcome).toBe("done");
		expect(journal.events).toEqual([]);
		expect(decided[1].goal.resumeNote).toContain("not available for this run");
	});
});

describe("signalBackgroundJobDone: the producer sends only to a run parked on a job (#1736)", () => {
	const sent: { type: string }[] = [];
	const senv = () => ({ DB: d1.DB, CODING_SESSION: { get: async () => ({ sendEvent: async (e: { type: string }) => void sent.push(e) }) } }) as unknown as Parameters<typeof signalBackgroundJobDone>[0];
	beforeEach(() => {
		sent.length = 0;
		seedLoopRun();
		d1.exec("UPDATE agent_loop_runs SET workflow_instance_id = 'wf-1' WHERE run_id = 'run-1'");
	});

	it("a run that is not parked on a job is never sent anything (a duplicate after the wake, or a stale signal)", async () => {
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("not_parked");
		d1.exec("UPDATE agent_loop_runs SET waiting_reason = 'decision' WHERE run_id = 'run-1'");
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("not_parked");
		expect(sent).toEqual([]);
	});

	it("a parked run is sent the event for ITS job; another job's id is a different event type and cannot satisfy the wait", async () => {
		d1.exec("UPDATE agent_loop_runs SET waiting_reason = 'background_job' WHERE run_id = 'run-1'");
		expect(await signalBackgroundJobDone(senv(), "run-1", "job-1")).toBe("woken");
		expect(await signalBackgroundJobDone(senv(), "run-1", "wrong-id")).toBe("woken");
		expect(sent.map((e) => e.type)).toEqual([backgroundJobEventType("job-1"), backgroundJobEventType("wrong-id")]);
		expect(backgroundJobEventType("job-1")).not.toBe(backgroundJobEventType("wrong-id"));
		expect(backgroundJobEventType("a b:c")).toMatch(/^[A-Za-z0-9_-]+$/);
	});
});

// ── Recorded results, early wake, and the check-in (#1736, remaining acceptance) ──────────────────
//
// Invariant: a job's result is RECORDED first and the run signalled second, so the record — not the signal — is what the run trusts. A result that
// arrived before the park is found when it parks, a lost signal is found at the next check-in, a duplicate or stale report changes nothing, and the
// result is handed to the model by exactly one resume. While parked the run spends no model turn and no iteration.
describe("an answered question: reused only for the same bound question, kept as context otherwise (#1389)", () => {
	const asked = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM coder_questions").n;
	const needsInputEvents = () => rows<{ id: string }>("SELECT id FROM instance_runtime_task_events WHERE type = 'agent.needs_input'").length;
	const deploy = (target: string, environment = "production") => ({ action: "deploy", target, environment });
	// The checkout head the test runner's sync reports (IN_SYNC, as the 8-character short sha the verdict carries): the platform's verified base, which a bound answer is scoped to (#1389).
	const HEAD = "aaaaaaaa";
	const answered = (id: string, q: string, options: string[], answer: string, binding: ReturnType<typeof deploy> | null, base: string | null = HEAD) =>
		d1.sqlite
			.prepare(`INSERT INTO coder_questions (id, instance_id, user_id, session_id, run_id, question, options, state, asked_at, expires_at, answered_at, decision, applied_at, answered_by, scope_binding, history) VALUES (?, 'i1', 'u1', 's1', 'run-1', ?, ?, 'answered_human', 1, 99, 5000, ?, 5001, 'human', ?, '[]')`)
			.run(id, q, JSON.stringify(options), answer, canonicalBinding(binding, base));
	const Q = "Deploy billing to production?";
	const ask = (field: string, binding: ReturnType<typeof deploy> | null, options = ["Yes", "No"]): CodingDecision => ({ needsInput: { field, why: "needs a go-ahead", options, ...(binding ? { binding } : {}) } });
	beforeEach(() => seedLoopRun());

	it("THE ORIGINAL RETRY: the identical question, bound to the identical action and target, is not asked again — nothing parks or is published", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		decisions = [ask(Q, deploy("billing")), { finish: { status: "done", detail: "ok" } }];
		const { result } = await run(params({ loopRunId: "run-1" }));
		expect(result.outcome).toBe("done");
		expect(asked()).toBe(1);
		expect(needsInputEvents()).toBe(0);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("exact question already, for the same action and target");
		expect(decided[1].goal.ownerDirectives?.some((d) => d.questionId === "q-old")).toBe(true);
	});

	it("the SAME words and Yes/No for a DIFFERENT target still ask the owner, and the earlier answer is only context", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "No" });
		decisions = [ask(Q, deploy("search")), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(asked()).toBe(2);
		expect(needsInputEvents()).toBe(1);
		expect(decided[1].goal.userHint).toContain("No");
		const context = decided[1].goal.ownerDirectives?.find((d) => d.questionId === "q-old");
		expect(context?.text).toContain("does not authorize a different action, target, environment or scope");
	});

	it("a different ENVIRONMENT with the same question is asked", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing", "staging"));
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "No" });
		decisions = [ask(Q, deploy("billing", "production")), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(asked()).toBe(2);
		expect(needsInputEvents()).toBe(1);
	});

	it("a REWORDED question with the same binding is asked: wording likeness never skips a prompt", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "Yes" });
		decisions = [ask("Should we deploy billing to production?", deploy("billing")), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(asked()).toBe(2);
		expect(needsInputEvents()).toBe(1);
	});

	it("a question with NO binding is asked even when it is word for word an answered one", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "Yes" });
		decisions = [ask(Q, null), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(asked()).toBe(2);
		expect(needsInputEvents()).toBe(1);
	});

	it("an answer given in round 1 is in the prompt of EVERY later decision, as context", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		decisions = [{ action: { kind: "message", text: "one", author: "pilot" } }, { action: { kind: "message", text: "two", author: "pilot" } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(decided).toHaveLength(3);
		for (const d of decided) expect(d.goal.ownerDirectives?.map((x) => x.questionId)).toContain("q-old");
	});

	// ── Resume acceptance (#1389): what the platform verified is restored, and nothing is inferred ──
	const prereq = (runId: string, key: string, kind: "base_verified" | "job_result", head: string | null, summary: string, at = 1000) =>
		d1.sqlite.prepare("INSERT INTO run_prerequisites (run_id, key, kind, head, summary, ref, recorded_at) VALUES (?, ?, ?, ?, ?, NULL, ?)").run(runId, key, kind, head, summary, at);
	const dirtyTree = () => {
		runner["/coding/git"] = () => ({ output: "## main...origin/main\n M src/a.ts\n" });
	};
	const movedTo = (head: string) => {
		runner["/coding/sync"] = () => ({ ...IN_SYNC, localHead: head, remoteHead: head });
	};

	it("a clean checkout the platform verified is recorded, and the prompt says start-up is done — without inventing anything", async () => {
		await run(params({ loopRunId: "run-1" }));
		expect(decided[0].goal.verifiedBase).toMatchObject({ head: HEAD, branch: "main", upstream: "origin/main" });
		expect(rows<{ key: string; kind: string; head: string }>("SELECT key, kind, head FROM run_prerequisites WHERE run_id = 'run-1'")).toEqual([{ key: `base:${HEAD}`, kind: "base_verified", head: HEAD }]);
		const prompt = systemPromptBlocks(decided[0].goal as CodingGoal).map((b) => b.text).join("");
		expect(prompt).toContain("Start-up is done");
		expect(prompt).toContain("do not send `git pull --ff-only` again");
		expect(prompt).toContain("They do not authorize anything new");
	});

	it("FRESH-ENGINE RESTART: the receipts a previous start recorded come back, judged against the checkout verified now", async () => {
		prereq("run-1", `base:${HEAD}`, "base_verified", HEAD, `Checkout verified clean and level with origin/main at ${HEAD}`);
		prereq("run-1", "job:job-1", "job_result", HEAD, "Background job job-1 ended succeeded (exit code 0)", 2000);
		prereq("run-1", "job:job-0", "job_result", null, "Background job job-0 ended failed", 1500);
		await run(params({ loopRunId: "run-1" })); // a new invocation: nothing carried in memory
		const got = decided[0].goal.prerequisites ?? [];
		expect(got.map((r) => [r.kind, r.state])).toEqual([["base_verified", "current"], ["job_result", "unbound"], ["job_result", "current"]]);
		const prompt = systemPromptBlocks(decided[0].goal as CodingGoal).map((b) => b.text).join("");
		expect(prompt).toContain("Background job job-1 ended succeeded (exit code 0)");
		expect(prompt).toContain("still holds for the checkout verified now");
		expect(prompt).toContain("not tied to any checkout state");
	});

	it("UPSTREAM MOVED: a receipt from an earlier head is STALE, and an answer given on that head is asked again", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"), HEAD);
		prereq("run-1", "job:job-1", "job_result", HEAD, "Background job job-1 ended succeeded");
		movedTo("bbbbbbbb1");
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "No" });
		decisions = [ask(Q, deploy("billing")), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(decided[0].goal.verifiedBase?.head).toBe("bbbbbbbb");
		expect(decided[0].goal.prerequisites?.find((r) => r.kind === "job_result")?.state).toBe("stale");
		expect(systemPromptBlocks(decided[0].goal as CodingGoal).map((b) => b.text).join("")).toContain("the checkout has moved since");
		expect(asked()).toBe(2); // the identical bound question was asked again, not answered from the old head
		expect(needsInputEvents()).toBe(1);
	});

	it("DIRTY CHECKOUT: nothing is verified, nothing is called current, the pull rule stands, and a bound answer is asked again", async () => {
		answered("q-old", Q, ["Yes", "No"], "Yes", deploy("billing"));
		prereq("run-1", "job:job-1", "job_result", HEAD, "Background job job-1 ended succeeded");
		dirtyTree();
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "No" });
		decisions = [ask(Q, deploy("billing")), { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(decided[0].goal.verifiedBase).toBeUndefined();
		expect(decided[0].goal.prerequisites?.every((r) => r.state !== "current")).toBe(true);
		const prompt = systemPromptBlocks(decided[0].goal as CodingGoal).map((b) => b.text).join("");
		expect(prompt).not.toContain("Start-up is done");
		expect(prompt).toContain("FIRST STEP, before any change");
		expect(asked()).toBe(2);
		expect(needsInputEvents()).toBe(1);
	});

	it("a receipt is never made from nothing: a run with no platform-verified facts carries none", async () => {
		dirtyTree();
		await run(params({ loopRunId: "run-1" }));
		expect(rows("SELECT * FROM run_prerequisites")).toEqual([]);
		expect(decided[0].goal.prerequisites).toBeUndefined();
	});

	it("a no-field input is never answered from an earlier answer, however exactly it matches", async () => {
		answered("q-old", "a value", [], "use the staging key", deploy("billing"));
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "use the production key" });
		decisions = [{ needsInput: { field: "", why: "", options: [] } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(asked()).toBe(2);
		expect(decided[1].goal.userHint).toContain("use the production key");
	});

	it("a needs_input with NO field name still delivers the owner's answer, verbatim", async () => {
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "use the staging key" });
		decisions = [{ needsInput: { field: "", why: "", options: [] } }, { finish: { status: "done", detail: "ok" } }];
		await run(params({ loopRunId: "run-1" }));
		expect(decided[1].goal.userHint).toContain("use the staging key");
	});
});

describe("decision records on the run's timeline (#1743)", () => {
	type Rec = { type: string; body: Record<string, unknown> };
	const timeline = (): Rec[] => rows<{ type: string; content: string }>("SELECT type, content FROM coding_timeline WHERE type IN ('decision', 'decision_outcome') ORDER BY seq").map((r) => ({ type: r.type, body: JSON.parse(r.content) }));
	beforeEach(() => seedLoopRun());

	it("a job result resumes the run: the decision records the result as evidence it had, and every decision has one outcome", async () => {
		decisions = [{ waitJob: { jobId: "job-1", why: "the full test suite" } }, { finish: { status: "done", detail: "ok" } }];
		const journal = newJournal();
		journal.onEvent = async () => {
			await recordJobOutcome(env, { userId: "u1", instanceId: "i1", sessionId: "s1", jobId: "job-1", outcome: "succeeded", exitCode: 0, summary: "412 tests passed" }, Date.now(), async () => "woken" as const);
		};
		await run(params({ loopRunId: "run-1" }), journal);
		const t = timeline();
		const decisionsOnly = t.filter((r) => r.type === "decision");
		expect(decisionsOnly.map((r) => r.body.action)).toEqual(["wait_job", "finish_done"]);
		// The second decision names the job result it was handed — by id and state, never its text.
		const second = decisionsOnly[1].body as { evidence: Array<{ kind: string; state: string; id?: string; outcome?: string }>; reasonCode: string };
		expect(second.evidence.find((e) => e.kind === "job_result")).toMatchObject({ state: "included", outcome: "succeeded" });
		expect(second.reasonCode).toBe("finish_done");
		expect(JSON.stringify(t)).not.toContain("412 tests passed");
		// One outcome per decision, joined by id, written after it.
		const outs = t.filter((r) => r.type === "decision_outcome");
		expect(outs.map((o) => o.body.decisionId)).toEqual(decisionsOnly.map((d) => d.body.decisionId));
		expect(outs.map((o) => o.body.result)).toEqual(["waiting_job", "done"]);
		expect(new Set(decisionsOnly.map((d) => d.body.decisionId)).size).toBe(2);
	});

	it("an owner's answer resumes the run: the next decision's record says the answer was in its prompt, and an instruction is settled by its delivery receipt", async () => {
		runner["/coding/takeover-status"] = () => ({ resolved: true, value: "drop it" });
		decisions = [
			{ needsInput: { field: "Keep the old API or drop it?", why: "breaking change", options: ["keep it", "drop it"] } },
			{ action: { kind: "message", text: "Remove the old API. Use token ghp_0123456789abcdefghijklmnopqrstuvwxyz01", author: "pilot" }, reason: "the owner chose to drop it", thought: "PRIVATE-REASONING" } as CodingDecision,
			{ finish: { status: "done", detail: "ok" } },
		];
		await run(params({ loopRunId: "run-1" }));
		const t = timeline();
		const recs = t.filter((r) => r.type === "decision").map((r) => r.body as { action: string; reason: string | null; reasonCode: string; evidence: Array<{ kind: string; state: string }>; instruction?: { bytes: number } });
		expect(recs.map((r) => r.action)).toEqual(["ask_owner", "send_instruction", "finish_done"]);
		const send = recs[1];
		expect(send.evidence.find((e) => e.kind === "owner_answer")).toMatchObject({ state: "included" });
		expect(send.reason).toBe("the owner chose to drop it");
		expect(send.instruction?.bytes).toBeGreaterThan(0);
		const outcomes = t.filter((r) => r.type === "decision_outcome").map((r) => r.body);
		const sendOutcome = outcomes[1] as { state: string; receipt?: string };
		expect(sendOutcome.state).toBe("ok");
		expect(sendOutcome.receipt).toBeDefined();
		// Nothing private reached the store.
		const all = JSON.stringify(t);
		expect(all).not.toContain("PRIVATE-REASONING");
		expect(all).not.toContain("ghp_0123456789");
		expect(all).not.toContain("Remove the old API");
	});

	it("a send that fails is recorded as a failed outcome, with the failure still raised", async () => {
		decisions = [{ action: { kind: "message", text: "do it", author: "pilot" } }, { finish: { status: "done", detail: "ok" } }];
		runner["/coding/act"] = () => {
			throw new Error("runner exploded");
		};
		await run(params({ loopRunId: "run-1" })).catch(() => undefined);
		const outs = timeline().filter((r) => r.type === "decision_outcome");
		expect(outs.length).toBeGreaterThan(0);
		expect(outs[0].body.state).toBe("failed");
	});
});

describe("a background job park: the recorded result (#1736)", () => {
	const WAIT: CodingDecision = { waitJob: { jobId: "job-1", why: "the full test suite" } };
	const DONE: CodingDecision = { finish: { status: "done", detail: "ok" } };
	const woken = async () => "woken" as const;
	const report = (over: Partial<Parameters<typeof recordJobOutcome>[1]> = {}, signal: Parameters<typeof recordJobOutcome>[3] = woken) =>
		recordJobOutcome(env, { userId: "u1", instanceId: "i1", sessionId: "s1", jobId: "job-1", outcome: "succeeded", exitCode: 0, summary: "412 tests passed", ...over }, Date.now(), signal);
	const jobRow = () => one<{ status: string; exit_code: number | null; summary: string | null; delivered_at: number | null }>("SELECT status, exit_code, summary, delivered_at FROM background_jobs WHERE run_id = 'run-1' AND job_id = 'job-1'");
	const traced = (name: string) => rows<{ message: string }>(`SELECT message FROM agent_events WHERE event = 'coding.run.${name}'`).map((r) => r.message);
	beforeEach(() => {
		seedLoopRun();
		decisions = [WAIT, DONE];
	});
	afterEach(() => vi.useRealTimers());

	it("EARLY COMPLETION wakes the SAME run once and hands it the recorded result — zero model turns while parked", async () => {
		const journal = newJournal();
		let during = -1;
		journal.onEvent = async () => {
			during = decided.length;
			expect(await report()).toEqual({ recorded: true, signal: "woken" });
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("done");
		expect(during).toBe(1);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain('The background job "job-1" SUCCEEDED');
		expect(decided[1].goal.resumeNote).toContain("(exit code 0)");
		expect(decided[1].goal.resumeNote).toContain("412 tests passed");
		expect(jobRow()).toMatchObject({ status: "succeeded", exit_code: 0 });
		expect(jobRow().delivered_at).not.toBeNull();
		expect(loopRun()).toMatchObject({ status: "completed", waiting_reason: null });
		expect(journal.sleeps).toEqual([]);
	});

	const sent: string[] = [];
	const recordSend = async (_e: unknown, _r: string, jobId: string) => {
		sent.push(jobId);
		return "woken" as const;
	};
	const sendRecorded = async (_e: unknown, runId: string, jobId: string) => {
		sent.push(`${runId}/${jobId}`);
		return "woken" as const;
	};
	it("a DUPLICATE or later report changes nothing: the first result stands and nothing is delivered twice", async () => {
		sent.length = 0;
		const journal = newJournal();
		journal.onEvent = async () => {
			expect(await report({}, recordSend)).toEqual({ recorded: true, signal: "woken" });
			// The same report again, and a contradicting one: the first result stands and nobody is signalled a second time.
			expect(await report({}, recordSend)).toEqual({ recorded: false, reason: "this job's result was already recorded" });
			expect(await report({ outcome: "failed", exitCode: 1, summary: "late and wrong" })).toEqual({ recorded: false, reason: "this job's result was already recorded" });
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(sent).toEqual(["job-1"]);
		expect(jobRow()).toMatchObject({ status: "succeeded", exit_code: 0 });
		expect(await markJobDelivered(env, "run-1", "job-1", Date.now())).toBe(false); // already handed over once
		expect(decided).toHaveLength(2);
	});

	it("FINISHED BEFORE THE PARK: the result is found at once — nothing is waited for and nothing is lost", async () => {
		expect(await report({}, async () => "not_parked")).toEqual({ recorded: true, signal: "not_parked" });
		const journal = newJournal();
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events).toEqual([]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("SUCCEEDED");
		expect(jobRow().delivered_at).not.toBeNull();
		expect(traced("job_park_entered")[0]).toContain("had already finished");
	});

	it("a LOST SIGNAL is recovered at the check-in, which reads the record the event never announced", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await report({ outcome: "failed", exitCode: 1, summary: "2 tests failed" }, async () => "failed");
			return "timeout" as const;
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain('"job-1" FAILED');
		expect(decided[1].goal.resumeNote).toContain("2 tests failed");
		expect(traced("job_park_woke")[0]).toContain("check_in");
		expect(traced("job_result_delivered")[0]).toContain("delivered to the run once");
	});

	it("the four outcomes stay distinct all the way to the model: success, failure, cancellation, unknown", async () => {
		const said: Record<string, string> = {};
		for (const outcome of ["succeeded", "failed", "cancelled", "unknown"] as const) {
			d1.exec("DELETE FROM background_jobs; DELETE FROM agent_loop_runs");
			seedLoopRun();
			decisions = [WAIT, DONE];
			decided.length = 0;
			const journal = newJournal();
			journal.onEvent = async () => void (await report({ outcome, exitCode: null, summary: null }));
			await run(params({ loopRunId: "run-1" }), journal);
			said[outcome] = decided[1].goal.resumeNote ?? "";
		}
		expect(said.succeeded).toContain("SUCCEEDED");
		expect(said.failed).toContain("FAILED");
		expect(said.cancelled).toContain("CANCELLED");
		expect(said.unknown).toContain("could not be determined");
		expect(new Set(Object.values(said)).size).toBe(4);
	});

	it("an UNRELATED job's result neither wakes nor resolves this park: it is not reported as this job's", async () => {
		const journal = newJournal();
		const advance = timeAdvancer();
		journal.onEvent = async () => {
			await report({ jobId: "some-other-job", outcome: "succeeded" }, async () => "not_parked");
			advance(journal.events.at(-1)?.timeout as number);
			return "timeout" as const; // an event for another job is another event type: this wait never receives it
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided[1].goal.resumeNote).toContain("could not verify");
		expect(decided[1].goal.resumeNote).not.toContain("SUCCEEDED");
		expect(jobRow()).toMatchObject({ status: "running" });
		expect(one<{ status: string }>("SELECT status FROM background_jobs WHERE run_id = 'run-1' AND job_id = 'some-other-job'").status).toBe("succeeded");
	});

	it("a STALE report — for a run that is no longer running on that session — records nothing and wakes nothing", async () => {
		d1.exec("UPDATE agent_loop_runs SET status = 'completed' WHERE run_id = 'run-1'");
		sent.length = 0;
		expect(await report({}, sendRecorded)).toEqual({ recorded: false, reason: "no run is running on this session" });
		expect(sent).toEqual([]);
		expect(rows("SELECT * FROM background_jobs")).toEqual([]);
		// Nor does another user's or another instance's report reach this run.
		d1.exec("UPDATE agent_loop_runs SET status = 'running' WHERE run_id = 'run-1'");
		expect((await report({ userId: "u2" })).recorded).toBe(false);
		expect((await report({ instanceId: "i2" })).recorded).toBe(false);
	});

	it("a MISSING SIGNAL and no result is reported as unknown, never as done: the brain is handed the run with that said", async () => {
		const journal = newJournal();
		runToBound(journal);
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("could not verify");
		expect(decided[1].goal.resumeNote).not.toMatch(/SUCCEEDED|FAILED|finished/);
		expect(traced("job_park_woke")[0]).toContain("timeout");
	});

	it("the CHECK-IN: a reported monitor interval is a bounded hint, not a deadline — and the default applies without one", async () => {
		const timeouts: Array<number | undefined> = [];
		for (const hint of [90, 5, 99_999, undefined, -3, 0]) {
			d1.exec("DELETE FROM background_jobs; DELETE FROM agent_loop_runs");
			seedLoopRun();
			decisions = [{ waitJob: { jobId: "job-1", why: "x", ...(hint === undefined ? {} : { checkInSeconds: hint }) } }, DONE];
			const journal = newJournal();
			await run(params({ loopRunId: "run-1" }), journal);
			timeouts.push(journal.events[0]?.timeout as number | undefined);
		}
		expect(timeouts).toEqual([90_000, 30_000, 900_000, 60_000, 60_000, 60_000]);
	});

	it("CANCEL while parked still ends the run `cancelled`, with the park cleared and no result delivered", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await requestCancel(env, "u1", "run-1");
			return "timeout" as const;
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("cancelled");
		expect(decided).toHaveLength(1);
		expect(jobRow().delivered_at).toBeNull();
		expect(traced("job_park_woke")[0]).toContain("Stopped by the owner");
	});

	it("RUNNER DISCONNECT: a check that cannot reach the runner is unknown — retried, then reported as unverifiable, never as finished", async () => {
		jobCheck.mockImplementation(async () => ({ alive: "unknown" }));
		const journal = newJournal();
		runToBound(journal);
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided).toHaveLength(2); // no model turn between the first check and the bound
		expect(decided[1].goal.resumeNote).toContain("could not verify");
	});

	it("the FIVE-MINUTE background test: parked for five minutes of (simulated) time with no model turn, resumed at once on completion, the result counted once", async () => {
		const t0 = Date.now();
		const journal = newJournal();
		let during = -1;
		journal.onEvent = async () => {
			during = decided.length;
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(t0 + 5 * 60_000);
			await report({ summary: "the five-minute suite passed" });
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(during).toBe(1); // one decision — the one that chose to wait — and no other while parked
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("after 5 minutes");
		expect(decided[1].goal.resumeNote).toContain("the five-minute suite passed");
		expect(journal.sleeps).toEqual([]); // no sleep loop: the wait is an event, not polling
		expect(rows("SELECT job_id FROM background_jobs WHERE delivered_at IS NOT NULL")).toHaveLength(1);
		expect(traced("job_park_entered")).toHaveLength(1);
		expect(traced("job_result_delivered")).toHaveLength(1);
	});
});

// ── A job the RUNNER verified (#1736, owner-approved runner half) ──────────────────────────────────
//
// Invariant: the park binds to the engine's immutable launch identity (`claude:<engine run>:<task>`), never to the brain's words, so only that job's
// completion — never another job's, nor one delayed from a prior engine run — can wake it; a probe that is temporarily unavailable is not an
// outcome; the result is handed to the run once; and nothing between the park and the wake costs a model turn or an iteration.
describe("a background job the runner verified (#1736)", () => {
	const ENGINE_RUN = "RUN-LIVE";
	const JID = `claude:${ENGINE_RUN}:tsk1`;
	const OTHER = `claude:${ENGINE_RUN}:tsk2`;
	type RJob = { id: string; taskId: string; description: string; state: "running" | "ended"; outcome: string | null; status: string | null; summary: string | null; exitCode: number | null };
	const rjob = (over: Partial<RJob> = {}): RJob => ({ id: JID, taskId: "tsk1", description: "the long suite", state: "running", outcome: null, status: null, summary: null, exitCode: null, ...over });
	const ended = (over: Partial<RJob> = {}): RJob => rjob({ state: "ended", outcome: "succeeded", status: "completed", summary: "Background command completed (exit code 0)", exitCode: 0, ...over });
	let view: () => unknown;
	const WAIT = (jobId: string, extra: Record<string, unknown> = {}): CodingDecision => ({ waitJob: { jobId, why: "the long suite", ...extra } });
	const DONE: CodingDecision = { finish: { status: "done", detail: "ok" } };
	const report = (jobId: string, over: Record<string, unknown> = {}) =>
		recordJobOutcome(env, { userId: "u1", instanceId: "i1", sessionId: "s1", jobId, outcome: "succeeded", exitCode: 0, summary: "the suite passed", ...over } as Parameters<typeof recordJobOutcome>[1], Date.now(), async () => "woken");
	const row = (jobId: string) => one<{ status: string; source: string | null; delivered_at: number | null } | undefined>(`SELECT status, source, delivered_at FROM background_jobs WHERE run_id = 'run-1' AND job_id = '${jobId}'`);
	const traced = (name: string) => rows<{ message: string }>(`SELECT message FROM agent_events WHERE event = 'coding.run.${name}'`).map((r) => r.message);
	beforeEach(() => {
		seedLoopRun();
		view = () => ({ supported: true, engine: "claude:s1", alive: true, jobs: [rjob()] });
		runner["/coding/jobs"] = () => view();
		decisions = [WAIT("tsk1"), DONE];
	});
	afterEach(() => vi.useRealTimers());

	it("REAL PARK, AUTHORITATIVE EVENT: bound to the launch identity, zero model turns while parked, and the event wakes the same run once with the result", async () => {
		const journal = newJournal();
		let during = -1;
		journal.onEvent = async () => {
			during = decided.length;
			expect(await report(JID, { outcome: "failed", exitCode: 3, summary: "Background command failed with exit code 3" })).toEqual({ recorded: true, signal: "woken" });
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events.map((e) => e.type)).toEqual([backgroundJobEventType(JID)]);
		expect(during).toBe(1);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain(`"${JID}" FAILED`);
		expect(decided[1].goal.resumeNote).toContain("exit code 3");
		expect(row(JID)).toMatchObject({ status: "failed", source: "event" });
		expect(row(JID)?.delivered_at).not.toBeNull();
		expect(journal.sleeps).toEqual([]);
		expect(traced("job_park_entered")[0]).toContain("verified on the runner");
		expect(decided[0].goal.resumeNote ?? "").not.toContain("wait");
	});

	it("a job named in the brain's own words binds to the ONE job the runner has running", async () => {
		decisions = [WAIT("npm test, the whole suite"), DONE];
		const journal = newJournal();
		journal.onEvent = async () => void (await report(JID));
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events[0].type).toBe(backgroundJobEventType(JID));
		expect(decided[1].goal.resumeNote).toContain("SUCCEEDED");
	});

	it("SEVERAL jobs running and a name that matches none: it is refused ONCE with what is tracked — nothing is suspended and no wait message is sent", async () => {
		view = () => ({ supported: true, engine: "claude:s1", alive: true, jobs: [rjob(), rjob({ id: OTHER, taskId: "tsk2", description: "the build" })] });
		decisions = [WAIT("the tests"), DONE];
		const journal = newJournal();
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events).toEqual([]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("more than one background job is running");
		expect(decided[1].goal.resumeNote).toContain("tsk1");
		expect(decided[1].goal.resumeNote).toContain("tsk2");
		expect(rows("SELECT * FROM background_jobs")).toEqual([]);
	});

	it("…and it never binds to ANY job: the exact task id picks one, and a brain that repeats the unmatched name is parked unverified rather than refused again", async () => {
		view = () => ({ supported: true, engine: "claude:s1", alive: true, jobs: [rjob(), rjob({ id: OTHER, taskId: "tsk2" })] });
		decisions = [WAIT("tsk2"), DONE];
		const exact = newJournal();
		exact.onEvent = async () => void (await report(OTHER));
		await run(params({ loopRunId: "run-1" }), exact);
		expect(exact.events[0].type).toBe(backgroundJobEventType(OTHER));
		expect(decided[1].goal.resumeNote).toContain(`"${OTHER}" SUCCEEDED`);

		d1.exec("DELETE FROM background_jobs; DELETE FROM agent_loop_runs");
		seedLoopRun();
		decided.length = 0;
		decisions = [WAIT("the tests"), WAIT("the tests"), DONE];
		const repeat = newJournal();
		repeat.onEvent = async () => "timeout" as const;
		const advance = timeAdvancer();
		repeat.onEvent = async () => {
			advance(repeat.events.at(-1)?.timeout as number);
			return "timeout" as const;
		};
		await run(params({ loopRunId: "run-1" }), repeat);
		expect(decided).toHaveLength(3);
		expect(decided[1].goal.resumeNote).toContain("more than one background job is running");
		expect(traced("job_park_entered").some((m) => m.includes("unverified"))).toBe(true);
	});

	it("no job tracked in the session: refused once, saying so — a park on nothing would only wait for a timer", async () => {
		view = () => ({ supported: true, engine: "claude:s1", alive: true, jobs: [] });
		const journal = newJournal();
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events).toEqual([]);
		expect(decided[1].goal.resumeNote).toContain("no background job tracked in this session");
	});

	it("FINISHED BEFORE THE PARK: the runner already shows it ended, so its result is recorded and handed over at once — nothing is waited for", async () => {
		view = () => ({ supported: true, engine: "claude:s1", alive: true, jobs: [ended()] });
		const journal = newJournal();
		await run(params({ loopRunId: "run-1" }), journal);
		expect(journal.events).toEqual([]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("SUCCEEDED");
		expect(row(JID)).toMatchObject({ status: "succeeded", source: "reconcile" });
		expect(row(JID)?.delivered_at).not.toBeNull();
	});

	it("MISSING SIGNAL: still running at the first two check-ins (backing off 60s, 120s, no model turn), then ended — the check-in finds the result and resumes the run once", async () => {
		let checks = 0;
		view = () => {
			checks += 1;
			return { supported: true, engine: "claude:s1", alive: true, jobs: [checks <= 3 ? rjob() : ended({ outcome: "failed", status: "failed", exitCode: 3, summary: "Background command failed with exit code 3" })] };
		};
		const journal = newJournal();
		const waits = runToBound(journal);
		await run(params({ loopRunId: "run-1" }), journal);
		// The first read is the bind (running); the first two check-ins find it still running (60s, 120s); the third finds it ended (after 240s).
		expect(waits).toEqual([60_000, 120_000, 240_000]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain(`"${JID}" FAILED`);
		expect(row(JID)).toMatchObject({ status: "failed", source: "reconcile" });
		expect(traced("job_park_woke").at(-1)).toContain("check_in");
	});

	it("TEMPORARILY UNKNOWN, THEN CONFIRMED: a runner that cannot be reached at two check-ins is `unknown` (not done, not failed), and the confirmed completion after it resumes the run with its result", async () => {
		let calls = 0;
		runner["/coding/jobs"] = () => {
			calls += 1;
			if (calls === 1) return view(); // the bind
			if (calls <= 3) throw new Error("the runner is away"); // two check-ins that cannot be answered
			return { supported: true, engine: "claude:s1", alive: true, jobs: [ended()] };
		};
		const journal = newJournal();
		const waits = runToBound(journal);
		await run(params({ loopRunId: "run-1" }), journal);
		expect(waits).toEqual([60_000, 120_000, 240_000]);
		expect(decided).toHaveLength(2);
		expect(decided[1].goal.resumeNote).toContain("SUCCEEDED");
		expect(decided[1].goal.resumeNote).not.toContain("could not verify");
	});

	it("a DELAYED EVENT FROM A PRIOR ENGINE RUN, for the same task id, resolves nothing: it is another job, and the real one's own result is what the run gets", async () => {
		let checks = 0;
		view = () => {
			checks += 1;
			return { supported: true, engine: "claude:s1", alive: true, jobs: [checks <= 1 ? rjob() : ended({ outcome: "failed", status: "failed", exitCode: 1, summary: "Background command failed with exit code 1" })] };
		};
		const journal = newJournal();
		const advance = timeAdvancer();
		journal.onEvent = async () => {
			// The old engine process's notice, arriving late: same task id, an older engine run.
			expect(await report("claude:RUN-OLD:tsk1", { outcome: "succeeded" })).toEqual({ recorded: true, signal: "woken" });
			advance(journal.events.at(-1)?.timeout as number);
			return "timeout" as const; // and it is a different event type, so this wait never receives it
		};
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided[1].goal.resumeNote).toContain(`"${JID}" FAILED`);
		expect(decided[1].goal.resumeNote).not.toContain("SUCCEEDED");
		expect(row("claude:RUN-OLD:tsk1")).toMatchObject({ status: "succeeded" });
		expect(row("claude:RUN-OLD:tsk1")?.delivered_at).toBeNull(); // nobody was ever handed the prior run's result
	});

	it("an engine that restarted: the runner closed the job as `unknown`, and the run is told the outcome could not be determined — never that it succeeded", async () => {
		view = () => ({ supported: true, engine: "claude:s1", alive: false, jobs: [ended({ outcome: "unknown", status: "engine_gone", exitCode: null, summary: null })] });
		const journal = newJournal();
		await run(params({ loopRunId: "run-1" }), journal);
		expect(decided[1].goal.resumeNote).toContain("could not be determined");
		expect(decided[1].goal.resumeNote).not.toContain("SUCCEEDED");
	});

	it("an engine or runner that cannot report jobs (Codex, an older runner, an unreachable one) keeps the bounded check-in: parked unverified, never refused", async () => {
		for (const how of ["unsupported", "old-runner", "unreachable"] as const) {
			d1.exec("DELETE FROM background_jobs; DELETE FROM agent_loop_runs");
			seedLoopRun();
			decided.length = 0;
			decisions = [WAIT("tsk1"), DONE];
			if (how === "unsupported") runner["/coding/jobs"] = () => ({ supported: false, engine: "codex:s1", alive: true, jobs: [] });
			else if (how === "old-runner") delete runner["/coding/jobs"];
			else runner["/coding/jobs"] = () => {
				throw new Error("relay down");
			};
			const journal = newJournal();
			runToBound(journal);
			await run(params({ loopRunId: "run-1" }), journal);
			expect(journal.events.length, how).toBeGreaterThan(1);
			expect(journal.events[0].timeout, how).toBe(60_000);
			expect(decided, how).toHaveLength(2);
			expect(decided[1].goal.resumeNote, how).toContain("could not verify");
			expect(traced("job_park_entered").some((m) => m.includes("unverified")), how).toBe(true);
		}
	});

	it("CANCEL while parked on a verified job still ends the run `cancelled`, delivering nothing", async () => {
		const journal = newJournal();
		journal.onEvent = async () => {
			await requestCancel(env, "u1", "run-1");
			return "timeout" as const;
		};
		const { result } = await run(params({ loopRunId: "run-1" }), journal);
		expect(result.outcome).toBe("cancelled");
		expect(decided).toHaveLength(1);
		expect(row(JID)?.delivered_at).toBeNull();
	});
});
