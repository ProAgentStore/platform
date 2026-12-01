// How an agent reads back its OWN runs (#256).
//
// `start_work` gave an agent a way to act. Nothing gave it a way to look. Its resolved tool set —
// after `drive:false` correctly removed `read_terminal` / `send_to_cli` / `list_coding_repos`, so a
// chat could not become a second uncoordinated driver — contained no tool that takes the run id
// `start_work` returns, and `get_activity` is a generic event feed, not an answer to "did the thing
// I started finish?".
//
// That is the mechanism behind #254, not a separate problem. Asked "did YOU pull it or did the
// agent?", the agent had nothing that could settle the question: it could not check the run, read
// the terminal, or see the session. With no evidence it deferred to a system prompt that said it
// could not act, and denied work it had really done.
//
// **An agent that can act but cannot observe its own actions is structurally forced to either
// fabricate or deny.** Both were observed on the same instance within two days. So the fix is a way
// to LOOK, not another instruction to be careful.
//
// Pure and exported: the same rendering serves the `check_work` tool result and the automatic
// "recent work" context block, so the two can never tell different stories about one run.
import { formatInZone } from "./agent-clock.js";
import type { LoopRunView, RunWaitReason, WaitingAsk } from "./agent-loop-store.js";
import { type TerminalView } from "./terminal-label.js";

/**
 * A run's wall-clock time, in the OWNER's zone, formatted here (#329).
 *
 * The reported symptom of #329 was a Lead saying *"the run completed at 22:34:19 UTC"* — a different
 * claim from the one its reader heard. Relative times (`ago`) were always safe because they carry no
 * zone; the moment an absolute time is wanted, the honest place to produce it is here, where the
 * epoch millisecond and the zone are both in hand, rather than in a model asked to do DST arithmetic
 * on an ISO string. Absent zone ⇒ absent clause: no zone means no local time, never a guessed one.
 */
function at(ms: number, zone?: string): string {
	if (!zone) return "";
	try {
		return ` (${formatInZone(ms, zone)})`;
	} catch {
		// A stored zone this runtime cannot resolve must not take down a chat turn. The relative time
		// beside it is still true, so degrading to it loses precision and nothing else.
		return "";
	}
}

/** Round to a human interval. Exact ms in a prompt invites the model to quote it back as precision. */
function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s ago`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h}h ago`;
	return `${Math.round(h / 24)}d ago`;
}

/**
 * How long a `running` run may go quiet before it should be reported as possibly stalled.
 *
 * A Workflow that dies mid-step leaves `status = 'running'` forever, so "running" alone is not
 * evidence that anything is happening — reporting it as live is the same over-claim in a new place.
 * 15 minutes is well past a normal engine step and well short of a long build.
 */
export const STALLED_AFTER_MS = 15 * 60 * 1000;

/**
 * How long a park may last before it stops being a park and starts being a wedge (#790).
 *
 * This is the DEFAULT — the bound for a reason with no budget of its own. Per-reason budgets are
 * {@link PARK_LIMIT_MS}, and they are the point: a single number is wrong here, which is the
 * surprise this ticket turned up. `coding-session.ts:605` records that "a usage-limit park may
 * legitimately last six [hours]", so a flat four-hour cap would call a perfectly healthy
 * `engine_limit` park stalled — turning a bug where nothing is ever reported into a bug where
 * healthy runs are, which is the #459 direction and the worse of the two.
 */
export const MAX_PARK_MS = 4 * 60 * 60 * 1000;

/**
 * What each park's silence is WORTH, in milliseconds, before it reads as death.
 *
 * The three reasons are not the same kind of wait and their honest budgets differ by two orders of
 * magnitude:
 *
 *   platform_interrupt  A journal replay in flight. Cloudflare replays in seconds; #583's own
 *                       measured storm was seven deploys in 48 minutes, each resumed promptly. A
 *                       replay that has not landed in 15 minutes is not landing — and this is the
 *                       park run fe53a0c1 sat in for 25+ minutes reporting `waiting` (#790). Same
 *                       15 minutes as {@link STALLED_AFTER_MS}, deliberately: this park's claim is
 *                       precisely "nothing is ticking and that is fine", so once it stops being
 *                       fine it should be judged by the same clock as any other silence.
 *   human               A takeover or a needs-input handoff, which `coding-pause.ts` already bounds
 *                       at 15 minutes. Doubled, so the platform's own give-up fires first and this
 *                       only catches a handoff whose timer never ran.
 *   engine_limit        The engine's OWN subscription window, which really can be ~6h. 8h leaves an
 *                       hour of headroom past the longest window anyone has observed, and this park
 *                       almost always carries `waitingUntil` anyway — which overrides everything
 *                       here (see {@link runHealth}).
 *
 * A table rather than an `if`, for the reason `RUN_WAIT_REASONS` is an array (#596): a fourth park
 * reason must not be able to arrive without someone choosing its budget, and
 * `run-health-readers.test.ts` walks the enum to make sure it cannot.
 */
export const PARK_LIMIT_MS: Record<RunWaitReason, number> = {
	platform_interrupt: STALLED_AFTER_MS,
	human: 30 * 60 * 1000,
	// The same 15-minute give-up as a takeover (#960): it is the same pause loop, only answerable
	// from a conversation. Doubled for the same reason `human` is.
	// A parked question (#1076) publishes its 30-day end as `waitingUntil`, which outranks this budget.
	decision: 30 * 60 * 1000,
	engine_limit: 8 * 60 * 60 * 1000,
	// The same 15-minute give-up as a handoff (`coding-pause.ts`'s `waitForSignIn`), doubled for the
	// same reason `human` is (#881).
	engine_auth: 30 * 60 * 1000,
	// The machine went away (#1160). Its `waitingUntil` (a day, `RUNNER_PARK_MS`) outranks this; an hour past
	// it only catches a park whose run died without closing it.
	runner_away: 25 * 60 * 60 * 1000,
	// A job the run is waiting on (#1736). Its `waitingUntil` (`JOB_PARK_MAX_MS`, two hours) outranks this; the hour past it only catches a park whose run died.
	background_job: 3 * 60 * 60 * 1000,
};

/**
 * What a `running` row actually means right now (#580).
 *
 * `status` has three states hiding inside it, and until 0127 the record could only express two of
 * them — badly. The distinction is not cosmetic: each licenses a different sentence to the owner and
 * a different intervention, and the two wrong ones are both destructive.
 *
 *   working  — the orchestrator is ticking. It may be many minutes into ONE instruction; a large
 *              refactor legitimately is. Nothing is wrong and nothing is wanted.
 *   waiting  — it is deliberately parked, until a stated instant or a stated event. This is the
 *              state run 70ea298e was in for 4.35 hours while every surface said "running".
 *   stalled  — nothing has ticked. The Workflow is gone and the row will say `running` forever.
 *   ended    — the run is CLOSED. No liveness claim is made in either direction (#459's rule),
 *              and `status`/`stopReason` are the answer to what happened.
 *
 * ── Why `ended` is a member and not an absence (#588)
 *
 * The first three describe a `running` row, so the original enum simply had no word for a closed
 * one and the classifier fell through to `working`. Measured live 2026-08-15: `health` was
 * `"working"` on ALL 89 runs across 7 instances, including runs that had failed days earlier. The
 * intent was right — a closed run makes no liveness claim — but "no claim" was folded onto the
 * member that reads as the strongest possible POSITIVE claim, which is strictly worse than the two
 * timestamps it replaced, because those at least disagreed visibly.
 *
 * Omitting the field on a closed run was the alternative and is rejected, on this batch's own
 * evidence: #594 records two supervision legends telling the model to read `acts[].ok`, a key the
 * payload never carried, and the failure mode it names is that **a model reads an absent key as
 * "fine"**. An absence cannot carry a meaning; a word can.
 */
export const RUN_HEALTH_STATES = ["working", "waiting", "stalled", "ended"] as const;

/**
 * The verdict, as a type — DERIVED from the runtime list above rather than declared beside it.
 *
 * A `type` union is erased, and this repo does not typecheck its Worker tests: `workers/api` and
 * `workers/mcp` both `exclude: ["src/**\/*.test.ts"]`, and vitest transpiles without checking. So a
 * guard written as `Record<RunHealth, true>` — the shape #588's own first pass used, and the shape
 * this file's legend guard used until now — compiles nowhere and fails never. It reads like an
 * exhaustiveness check and is decorative.
 *
 * One `as const` array makes the domain a VALUE, so the guards can iterate it at run time and go
 * red for real. It is also what lets `workers/mcp` back its copy: that worker cannot import from
 * here, so `state-vocabulary.test.ts` parses this declaration out of the source — the same shape,
 * and the same reason, as `coding-run-state.ts`'s `ENGINE_RUN_STATES`.
 */
export type RunHealth = (typeof RUN_HEALTH_STATES)[number];

/**
 * What `health` claims, said in the payload — because the payload is what the model reads (#259).
 *
 * Exported so every surface that ships the verdict ships the same explanation of it. A legend
 * restated by hand at each call site is the #585/#594 failure: prose that describes a field the
 * code has since changed, believed because it is right next to the data.
 */
export const RUN_HEALTH_LEGEND =
	// #596: a park's deadline is not one kind of thing. `waitNote` states when the wait ends AND
	// which end it is — an `engine_limit` park resumes at its instant, a `human` handoff GIVES UP at
	// it — because the two license opposite actions and a single verb cannot carry both. The earlier
	// wording promised "until when" unconditionally, which was true of one producer and kept honest
	// only because the other declined to publish anything at all. State what is true for EVERY park
	// reason, and say that the verb is the part to read.
	// The COUNT is computed, not typed. "three values" is the exact sentence that went stale in two
	// MCP descriptions when `ended` arrived (#588); a hand-written number restating the size of an
	// enum is the same claim as a hand-written list of it, and drifts the same way.
	`\`health\` is the PLATFORM'S OWN verdict on a run and there are ${RUN_HEALTH_STATES.length} values: \`working\` (the orchestrator is ticking — it may legitimately be many minutes into ONE instruction), ` +
	"`waiting` (deliberately parked — `waitNote` says what for and, when the end is knowable, when the wait runs out AND what running out means: a usage-limit park RESUMES then, a human handoff GIVES UP then. Read the verb before you decide it needs nothing, because one park is waiting for a PERSON and its clock is running against them, not for them), `stalled` (nothing has ticked; the row will say `running` forever and the workflow is probably gone), " +
	"and `ended` (the run is CLOSED — read `status` and `stopReason` for what happened; `ended` makes NO claim that anything is running). " +
	"Quote `health` rather than deriving your own from `status` or the timestamps: a fresh heartbeat beside a stale advance is equally what a long engine turn, a park and a stall look like, and that inference has told an owner a run was stuck while the engine was mid-edit. " +
	"None of these speaks for the ENGINE — `health` is the orchestrator's state, never the CLI's output.";

/**
 * The fields a verdict is read from — a STRUCTURAL subset of `LoopRunView`, not that type (#589).
 *
 * `LoopRunView` is what `agent-loop-store` returns, and only two of the five readers of
 * `agent_loop_runs` hold one. The supervision path reads its own narrower row shape
 * (`instance-work.ts`'s `RunItem`, a cross-instance `UNION ALL`), and because it could not satisfy
 * `LoopRunView` it derived activity from the raw `status` column instead — reporting a run parked
 * 4.35 hours as `activity:"working"` while `check_instance_loop` (now `coding_loop_status`) said `waiting` about the same row
 * at the same instant.
 *
 * So the input is the SIGNALS rather than a producer's record type. Anything holding these four
 * fields gets the platform's verdict; nothing has an excuse to compute a second one. Every field
 * but `status` is optional-and-nullable so a caller that genuinely has not read a column is a
 * missing signal (falling back exactly as an unwritten column does) rather than a type error that
 * pushes the caller into hand-rolling the rule again.
 */
export interface RunHealthInput {
	status: string;
	waitingReason?: string | null;
	lastAliveAt?: number | null;
	lastProgressAt?: number | null;
	startedAt: number;
	/**
	 * ms epoch this park began (0150, #790). Optional-and-nullable like every other signal here: a
	 * caller that has not read the column falls back through the heartbeat exactly as an unwritten
	 * column does, which is conservative in the safe direction — it can only make a park look OLDER
	 * and so be bounded sooner, never younger.
	 */
	parkedSince?: number | null;
	/** ms epoch this park's clock runs out, when the platform knows one (#596). See {@link runHealth}. */
	waitingUntil?: number | null;
}

/**
 * Classify a run, from the run record alone.
 *
 * ── Why the test is LIVENESS and not progress
 *
 * #580's own comment proposed classifying a run stalled when "liveness is fresh but progress is
 * stale". That signature is real, and it is also produced by the two healthiest things a coding run
 * does: one long engine turn (ten minutes of editing and a test suite, with no new instruction), and
 * a deliberate park. Calling either of them stalled is #459 exactly — a Lead read "step 3/50 after 9
 * minutes" as a stuck progress bar, told the owner there was "nothing I can do", and the
 * intervention that invites destroys work that was progressing normally.
 *
 * So progress-staleness is reported as a FACT (how long the current instruction has been running,
 * which `describeLoopRun` already prints) and never as a verdict, while the verdict is read off the
 * two signals that can actually carry it: the heartbeat, and the park.
 *
 * The heartbeat is what makes this stronger than what it replaces rather than merely different.
 * Before 0127 the only column was written per INSTRUCTION, so a healthy long turn crossed the 15
 * minute line and read as stalled; `last_alive_at` is written by the pause tick and by the capture
 * poll, at most a minute apart, so silence on it is evidence rather than a slow step.
 */
/**
 * Has this park outstayed what its reason is worth? (#790)
 *
 * ── `waitingUntil` wins, and that ordering is the argument
 *
 * When the platform has published an instant, it KNOWS when this park ends — `planEngineWait`
 * computed it off the engine's own stated window — and a budget guessed from a table has no
 * business overriding a fact. So a park inside its own deadline is never overrun, however long it
 * is. The budget below is what governs the park that publishes NO instant, which is exactly
 * `platform_interrupt`: it has no knowable end (`coding-pause.ts`), it is therefore the park that
 * can hide indefinitely, and it is the one the incident was in.
 *
 * Past a published deadline the budget applies again, from the park's start. A deadline that has
 * come and gone with the run still parked is a claim that has been falsified, not a licence.
 *
 * `parkedSince` absent falls back through the heartbeat to `startedAt`, the same chain the sweeper
 * and `runHealth` already share — so a pre-0150 row is bounded from a timestamp that is at least as
 * old as its park, never newer.
 */
function parkOverrun(run: RunHealthInput, now: number): boolean {
	if (run.waitingUntil && now < run.waitingUntil) return false;
	const limit = PARK_LIMIT_MS[run.waitingReason as RunWaitReason] ?? MAX_PARK_MS;
	const since = run.parkedSince ?? run.lastAliveAt ?? run.lastProgressAt ?? run.startedAt;
	return now - since > limit;
}

export function runHealth(run: RunHealthInput, now: number): RunHealth {
	// A CLOSED run makes no liveness claim in either direction (#459's rule, #588's member).
	if (run.status !== "running") return "ended";
	// A park OUTRANKS the heartbeat test, and deliberately so: a run parked on a platform
	// interruption (#583) is mid-resume and has nothing ticking BY DESIGN, so reading its silence as
	// death would report a recovery in progress as a failure.
	//
	// It no longer outranks it FOREVER (#790). That short-circuit had no time bound, so `stalled`
	// was unreachable for a parked run at any age — and `waiting_reason` is cleared by exactly one
	// condition (an iteration ADVANCING), which a wedged run never meets. Run fe53a0c1 sat here for
	// 25+ minutes on instruction 1 of 15, reporting `waiting`, which is the sentence that tells an
	// owner nothing is wrong.
	if (run.waitingReason) return parkOverrun(run, now) ? "stalled" : "waiting";
	const last = run.lastAliveAt ?? run.lastProgressAt ?? run.startedAt;
	return now - last > STALLED_AFTER_MS ? "stalled" : "working";
}

/** Is this run's `running` status believable right now? */
export function isStalled(run: RunHealthInput, now: number): boolean {
	return runHealth(run, now) === "stalled";
}

/**
 * What running out of time MEANS for a park — the distinction `waiting_until` alone cannot carry.
 *
 *   resume   — the clock runs out and the run continues by itself. The owner does nothing.
 *   give_up  — the clock runs out and the run STOPS waiting. The owner has until then to act.
 *
 * The two demand opposite actions, so the verb is the load-bearing half of the sentence: "resuming
 * in 12m" means sit still, "gives up in 12m" means go and answer it now.
 */
export type ParkDeadline = "resume" | "give_up";

interface Park {
	/** What the run is waiting FOR, in the second person where the reader is the one holding it up. */
	why: string;
	/** Which question this park's `waitingUntil` answers. */
	deadline: ParkDeadline;
}

/**
 * Every park reason, with what it waits for and which KIND of deadline it has (#596).
 *
 * ── The decision this table records, and the two alternatives it rejects
 *
 * #591 gave `waiting_until` a production writer and `waitClause` rendered it as "expected to resume
 * in …". That was true of the one park that wrote it, and the field stayed coherent only because
 * its other producer ABSTAINED: `coding-pause.ts`'s human handoff had a computable 15-minute
 * deadline and deliberately published nothing, because publishing a give-up under a resume-time
 * verb would sit an owner in front of a run that was about to stop waiting for them. A field kept
 * honest by a writer declining to write is a gap held open by omission, and the cost was that the
 * deadline the owner most needs — the one they can still beat — was knowable only by its absence.
 *
 * **Rejected: a second column** (`waiting_deadline_kind`, or a `waiting_giveup_at` beside
 * `waiting_until`). The kind of a deadline is not an independent fact — it is entailed by WHY the
 * run is parked, and that reason is already stored, already closed, already a platform enum. A
 * column duplicating it is a second copy of one fact that a writer must keep in step and nothing
 * can force to agree; this batch has spent four tickets (#580, #583, #588, #589) removing exactly
 * that shape, where `status` and the timestamps each carried a piece of a verdict and readers
 * derived a fifth answer of their own. It also costs a migration, which is not free here (#369),
 * to store something derivable.
 *
 * **Rejected: a reason-aware `if` in the renderer.** That is what the ternary chain this replaces
 * already was, and it is precisely the shape that let the human case be handled by omission — a
 * chain has no denominator, so nothing goes red when a reason is added and falls through to the
 * last branch. (It did fall through: any unrecognised reason was rendered as "a platform update
 * interrupted it", asserting a specific park about a value nothing recognised.)
 *
 * **Chosen: one instant, one reason, and the verb derived from a table over ALL park reasons.**
 * The record keeps one column; the semantics live where the vocabulary lives; and because the table
 * is keyed by `RunWaitReason`, a new reason fails `run-health-readers.test.ts`'s sweep (which walks
 * {@link RUN_WAIT_REASONS} at run time) rather than quietly inheriting someone else's verb.
 *
 * **Also rejected: publishing the kind as a payload field** (`waitDeadline: "resume"|"give_up"`
 * beside `waitingUntil`). Nothing reads `waitingUntil` programmatically — every non-test reference
 * in the tree either produces the column or hands it to this function — so it would add a third
 * thing to keep in step for no reader that exists. If a client ever needs the kind without the
 * prose, derive it here and export it; do not store it.
 */
const PARKS: Record<RunWaitReason, Park> = {
	engine_limit: { why: "the coding CLI's own usage limit has to reset", deadline: "resume" },
	human: { why: "it is waiting for YOU to answer a handoff", deadline: "give_up" },
	// #960: answerable from a conversation — the clause below adds the question and how to answer it.
	// #1076: a captured question parks at zero compute until it is answered (up to 30 days, its `waitingUntil`).
	decision: { why: "it is PARKED, waiting for YOUR ANSWER to a question", deadline: "give_up" },
	engine_auth: { why: "the coding engine is not signed in — sign it in with coding_engine_reauth, from any device", deadline: "give_up" },
	// #1160: woken when the machine re-registers; its `waitingUntil` is when it stops waiting.
	runner_away: { why: "its PAGS runner connection is unavailable — it continues by itself when that connection recovers", deadline: "give_up" },
	// "Being resumed" only while a retry is actually SCHEDULED — see `waitClause` for the park without one (#855).
	platform_interrupt: { why: "it was interrupted by something other than the work and a retry is scheduled", deadline: "resume" },
	// #1736: the run suspended its own turns on a job it started; the instant is when it stops waiting and looks again.
	background_job: { why: "it is waiting for a background job it started in this session to finish — no model turns are spent while it waits", deadline: "resume" },
};

/**
 * How each kind of deadline is SAID. One clause per kind, so the verb cannot be chosen per call
 * site — the same reason `RUN_HEALTH_LEGEND` is a constant rather than a sentence each surface
 * retypes.
 *
 * The give-up clause names the consequence as well as the instant, because the instant alone is
 * what "expected to resume" already looked like: an owner who reads a bare time reads it as the
 * good kind. It is also stated in the second person, because they are the only one who can beat it.
 */
const DEADLINE_CLAUSE: Record<ParkDeadline, (left: string) => string> = {
	resume: (left) => `, expected to resume in ${left}`,
	give_up: (left) => `, and it GIVES UP in ${left} if nobody does — that is a deadline for YOU, not a resume time`,
};

/**
 * The clause a parked run gets instead of a stall or a false all-clear.
 *
 * Takes {@link RunHealthInput} plus the park's end, for the same reason `runHealth` does: the
 * supervision reader holds these columns and nothing else, and a signature it cannot satisfy is
 * what sent it off to derive its own answer.
 *
 * `waitingUntil` is the instant this park's clock RUNS OUT. What running out means is read from
 * {@link PARKS}, never assumed — see that table for why the kind is derived and not stored (#596).
 * A deadline already in the past renders as no clause at all: "gives up in -3m" is not a sentence,
 * and the next tick either clears the park or closes the run.
 */
export function waitClause(run: RunHealthInput & { waitingUntil?: number | null; waitingAsk?: WaitingAsk | null; answerPendingSince?: number | null }, now: number): string | null {
	// A FINISHED run makes no liveness claim in either direction (#459) — and `finishLoopRun` does
	// not clear the park columns, so a run that ended while parked still carries them. Reading them
	// on a closed row would announce a wait that is over.
	if (run.status !== "running" || !run.waitingReason) return null;
	// #1231: the answer is IN. "Waiting for your answer" would send the owner to answer a third time.
	if (run.waitingReason === "decision" && run.answerPendingSince != null) {
		const q = run.waitingAsk ? ` to "${run.waitingAsk.question}"` : "";
		return `ANSWER PENDING, not waiting on you — your answer${q} was recorded ${ago(Math.max(0, now - run.answerPendingSince))} and the run has not applied it yet. It resumes with it as soon as its repository is free; a run whose workflow has stopped is closed within a minute and the answer carries to the run that continues it. Do not answer again`;
	}
	// #1236: a run that reached its iteration cap asks for more — said as what it is, with what it did and how to answer.
	const more = run.waitingReason === "decision" ? /^Approve (\d+) more iterations$/.exec(run.waitingAsk?.options[0] ?? "") : null;
	if (more && run.waitingAsk) {
		const done = run.waitingAsk.why ? ` ${run.waitingAsk.why.replace(/\s+$/, "")}.` : "";
		return `WAITING on YOUR APPROVAL, not stalled and not working — it reached its iteration cap without finishing and asks for ${more[1]} more iterations.${done} Approve with answer_instance_input (task_id ${run.waitingAsk.taskId}, value "approve" or a number of iterations) to resume this same run, or answer "deny" to stop it here. Its session and working tree stay exactly as they are meanwhile`;
	}
	const park = PARKS[run.waitingReason as RunWaitReason] as Park | undefined;
	// A park whose reason this build does not know is still a park (`coding-run-state.ts` takes the
	// same line). What it does NOT get is a deadline clause: with no kind, the instant could only be
	// rendered under a guessed verb, and a guessed verb is the entire defect.
	const why = (park?.why ?? `it is parked (${run.waitingReason})`) + (run.waitingReason === "decision" ? askClause(run.waitingAsk) : "");
	const left = run.waitingUntil && run.waitingUntil > now ? ago(run.waitingUntil - now).replace(" ago", "") : "";
	// An interruption with NO retry scheduled is not "being resumed" (#855): that note sat over a run
	// nothing was going to resume for 13 minutes while the owner was told to expect it. Said as what it
	// is, with the only clock that does apply — the park budget the sweeper closes it on.
	if (run.waitingReason === "platform_interrupt" && !left) {
		return `WAITING on an interruption with NO resume scheduled — nothing is set to advance it, so it is closed as interrupted once it has been parked ${Math.round(PARK_LIMIT_MS.platform_interrupt / 60_000)}m. Sending the session a message, or starting the run again, moves it now`;
	}
	const until = park && left ? DEADLINE_CLAUSE[park.deadline](left) : "";
	// Said out loud, because the whole defect is that this state was indistinguishable from working:
	// nothing has advanced and that is CORRECT, so neither "stalled" nor a bare "running" is honest.
	return `WAITING, not stalled and not working — ${why}${until}. No instruction has advanced since it parked, which is expected`;
}

/**
 * The question a `decision` park is waiting on, and how to answer it (#960) — said in the wait note
 * because that note is what every reader (coding_loop_status, recent_instances, the fleet, a
 * supervisor) already quotes. Without the ask stored, it says only how to find it.
 */
export function askClause(ask: WaitingAsk | null | undefined): string {
	if (!ask) return " (open the run's card to see it)";
	const options = ask.options.length ? ` Options: ${ask.options.join(" | ")}.` : "";
	return `: "${ask.question}".${options} Answer with answer_instance_input (task_id ${ask.taskId}) or in the console on that card`;
}

/**
 * Liveness, stated POSITIVELY (#459).
 *
 * The report used to say something about liveness only when a run was stalled. A healthy run got
 * silence, and a model fills silence with an inference — on a live instance it read "step 3/50
 * after 9 minutes" as a stuck progress bar and told the owner the run was stalled and that there
 * was "nothing I can do", while the engine was mid-edit patching tests. The owner's next question
 * was "why is it blocked?", and the intervention that invites — restart the session, kill the
 * engine — destroys work that was progressing normally.
 *
 * `isStalled` is the platform's answer to "is this run stuck?". This makes it say the NEGATIVE
 * answer out loud, so the agent has a verdict to quote instead of a counter to interpret.
 *
 * What it deliberately does NOT claim: that the ENGINE is working. `lastAliveAt` is the
 * ORCHESTRATOR's heartbeat and `lastProgressAt` its last advance — neither is the engine's last
 * output. The live `runState` lives behind `/capture`, on the coding surface, and `work-report.ts`
 * describes loop runs that may have no engine at all. Asserting "engine: working" from these columns
 * would replace a false stall with a false all-clear, which is the same defect facing the other way.
 *
 * #580 measured that gap from the other end: `check_instance_loop` (now `coding_loop_status`) reported `running` with a fresh
 * timestamp at the same moment `coding_session_capture.runState` said `idle` and the pane showed the
 * engine's own limit message. The caveat written here was correct and was confined to this file.
 */
// The word "engine" is deliberately absent from this sentence: #465's guards assert that a run with
// no live capture renders NO engine clause by matching /engine/i over the whole report, and a
// caveat that names it here would satisfy that match and quietly disarm them.
const NOT_STALLED = `NOT stalled — a run counts as stalled only after ${Math.round(STALLED_AFTER_MS / 60_000)}m with nothing ticking, and this one is inside that window`;

/**
 * The engine clause from a live terminal capture (#465).
 *
 * Pure so it is unit-testable without I/O. The ABSENCE of a clause (no session) is a real
 * answer — never render "unknown" or blank for a non-coding run.
 *
 * The four cases mirror `describeTerminal`'s `TerminalKind`:
 *   live-active  → the engine is visibly working right now
 *   live-idle    → the engine is not producing output this turn
 *   capture-failed → could not read the engine; the caller must NOT infer idle or done
 *   runner-offline → the PAGS connection is unavailable; local process/work state is unknown
 *   empty-pane / none / absent → omit the clause entirely
 */
export function engineClause(view: TerminalView | null | undefined): string | null {
	if (!view) return null;
	switch (view.kind) {
		case "live-active":
			return "engine: working (as of this turn)";
		case "live-idle":
			return "engine: idle — not producing output right now";
		case "capture-failed":
			return "engine: could not be read this turn — do NOT infer idle or finished";
		case "runner-offline":
			return "engine: PAGS connection unavailable; local engine state is unknown";
		default:
			// empty-pane, none — not enough signal to make a claim either way
			return null;
	}
}

/**
 * One run, in the words the agent should use about it.
 *
 * The outcome is stated FIRST and unhedged. The whole point is that when the user asks "did that
 * actually happen?", the agent has a sentence it can quote instead of a belief it has to form.
 *
 * `engineView` is an optional pre-resolved terminal capture for a RUNNING coding run (#465).
 * The caller (check_work handler) fetches it live so this function stays pure and its unit tests
 * stay self-contained. Absent for non-coding runs, in which case no engine clause is rendered.
 */
export function describeLoopRun(run: LoopRunView, now: number = Date.now(), timeZone?: string, engineView?: TerminalView | null): string {
	const parts: string[] = [];
	const health = runHealth(run, now);
	const stalled = health === "stalled";
	const status =
		health === "stalled"
			? "running but STALLED (nothing has ticked recently — it may have died)"
			: health === "waiting"
				? "running but PARKED (deliberately waiting — see below)"
				: run.status;
	parts.push(`run ${run.runId}: ${status}`);
	parts.push(`objective: ${run.objective}`);
	// "step N/M" read as a progress bar and is not one: it counts the instructions the orchestrator
	// has SENT, and one instruction is a whole engine turn — reading files, editing, running a test
	// suite — which legitimately takes ten minutes. "step 3/50 after 9 minutes" looks like 6% done;
	// it was one long healthy step. Naming it an instruction, capping it with "up to", and pairing
	// it with the elapsed time IN the current step leaves a long step legible as a long step.
	const inStep = run.status === "running" ? ` (this one has been running ${ago(now - (run.lastProgressAt ?? run.startedAt)).replace(" ago", "")})` : "";
	parts.push(`instruction ${run.iteration} of up to ${run.maxIterations}${inStep}`);
	// The park clause REPLACES the not-stalled clause rather than joining it (#580). Both are true
	// of a parked run and printing them together is what produced the reported confusion: "NOT
	// stalled" beside a four-hour-old instruction reads as an all-clear, which is the same over-claim
	// facing the other way.
	const waiting = waitClause(run, now);
	if (waiting) parts.push(waiting);
	else if (!stalled && run.status === "running") parts.push(NOT_STALLED);
	// #465: the engine clause is only present for a running coding run with a resolved capture.
	// Absent for non-coding runs and for completed/failed runs (the engine is no longer running).
	if (run.status === "running") {
		const clause = engineClause(engineView);
		if (clause) parts.push(clause);
	}
	if (run.stopReason) parts.push(`stopped because: ${run.stopReason}`);
	if (run.detail) parts.push(`result: ${run.detail}`);
	parts.push(`started ${ago(now - run.startedAt)}${at(run.startedAt, timeZone)}`);
	if (run.finishedAt) parts.push(`finished ${ago(now - run.finishedAt)}${at(run.finishedAt, timeZone)}`);
	if (run.cancelRequested && run.status === "running") parts.push("a cancel has been requested");
	return parts.join(" · ");
}

/**
 * What ELSE counts as this agent's work (#318).
 *
 * A supervisor's runs are not on its own instance — `delegate_goal` starts them on the subordinate
 * — so for a delegator the instance-scoped list is structurally empty and says nothing about what
 * it has done.
 */
export interface WorkCheckContext {
	/** Runs this instance started on agents it supervises, newest first. */
	delegated?: readonly LoopRunView[];
	/**
	 * Does this instance supervise anyone at all?
	 *
	 * Read ONLY in the nothing-to-report case, where it decides what the answer is entitled to
	 * assert. See {@link describeWorkCheck}.
	 */
	supervises?: boolean;
	/**
	 * The OWNER's IANA timezone (#329), when they have set one.
	 *
	 * Optional and unset-by-default on purpose: it is the account preference from #211, and an
	 * account that has never set one gets relative times only — the same output as before this
	 * existed — rather than a wall-clock in a zone nobody chose.
	 */
	timeZone?: string;
	/**
	 * Live terminal views for running coding runs, keyed by `runId` (#465).
	 *
	 * Resolved by the `check_work` handler via `/coding/capture` so `describeLoopRun` stays pure.
	 * Absent (or missing a key) ⇒ no engine clause for that run, which is correct for non-coding
	 * runs and for runs whose capture failed at the handler level.
	 */
	engineViews?: ReadonlyMap<string, TerminalView>;
}

/** One delegated run, named with the agent it was handed to so the supervisor can cite both. */
function describeDelegatedRun(run: LoopRunView, now: number, timeZone?: string, engineViews?: ReadonlyMap<string, TerminalView>): string {
	return `${describeLoopRun(run, now, timeZone, engineViews?.get(run.runId))} · delegated to instance ${run.instanceId}`;
}

/**
 * The `check_work` tool result.
 *
 * The empty case is a real answer, not an error: "you have not started any work" is exactly what an
 * agent needs to hear before it agrees with a user who thinks it did something. An error would be
 * read as "could not tell", which is the state that produces a guess.
 *
 * But there are TWO empty cases and they license different sentences. For an agent that runs its
 * own work, an empty record IS the whole record, so #254's correction stands unchanged: it was
 * written for an agent that ran nothing and claimed it had. For a DELEGATOR the same emptiness is
 * expected — its work lives on its subordinates — and the correction fired on a Lead that had
 * delegated 90 seconds earlier and reported it truthfully, instructing it to retract a true
 * statement. Asserting the user was misled is an inference this record cannot support unless it
 * can see everything the agent could have done, which for a supervisor it cannot.
 */
export function describeWorkCheck(
	runs: readonly LoopRunView[],
	now: number = Date.now(),
	ctx: WorkCheckContext = {},
): string {
	const delegated = ctx.delegated ?? [];
	const ev = ctx.engineViews;
	const sections: string[] = [];
	if (runs.length) {
		sections.push(
			`${runs.length === 1 ? "The run" : `Your ${runs.length} most recent runs`} on this instance, newest first:\n` +
				runs.map((r) => `- ${describeLoopRun(r, now, ctx.timeZone, ev?.get(r.runId))}`).join("\n"),
		);
	}
	if (delegated.length) {
		sections.push(
			`${delegated.length === 1 ? "One run" : `${delegated.length} runs`} YOU started by delegating to an agent you` +
				" supervise, newest first. You started these — the work runs on them, and saying you did it is accurate:\n" +
				delegated.map((r) => `- ${describeDelegatedRun(r, now, ctx.timeZone, ev)}`).join("\n"),
		);
	}
	if (!sections.length) {
		return ctx.supervises
			? "No runs on this instance, and none you delegated to the agents you supervise. Your own work would be" +
					" delegated, so check `check_delegation` and `subordinate_status` before agreeing that nothing happened —" +
					" and do not tell the user you were wrong on the strength of this answer alone."
			: "You have not started any work on this instance — there are no runs. If you told the user you did something, that was wrong; say so.";
	}
	return (
		`${sections.join("\n\n")}\n\nThis is the record of what you actually started. Report it as-is; do not soften or retract it.`
	);
}

/**
 * The automatic context block — what the agent knows about its own work WITHOUT calling a tool.
 *
 * #256 asks for this explicitly, and it is the stronger half of the fix: the denial happened in a
 * single turn, in reply to a direct challenge, and a model that has to decide to call a tool before
 * it can defend a true statement will often just apologise instead. Having the answer already in
 * the prompt removes the decision.
 *
 * Capped at a few runs — this is orientation, not a log; `check_work` is there for the rest.
 *
 * `ctx.delegated` is the same fix as in `describeWorkCheck` and for the stronger reason: the Lead
 * in #318 DID call `check_work` and still recanted, so a supervisor's delegations belong in the
 * prompt before the challenge arrives, not only in a tool it has to decide to reach for.
 */
export function recentWorkPrompt(
	runs: readonly LoopRunView[],
	now: number = Date.now(),
	ctx: WorkCheckContext = {},
): string {
	const delegated = ctx.delegated ?? [];
	if (!runs.length && !delegated.length) return "";
	const lines = [
		...runs.map((r) => `- ${describeLoopRun(r, now, ctx.timeZone)}`),
		...delegated.map((r) => `- ${describeDelegatedRun(r, now, ctx.timeZone)}`),
	];
	return (
		"\n\n## Your recent work\nRuns YOU started — with `start_work`, or by delegating to an agent you supervise" +
		" (newest first). This is fact, from the run record: if the user asks whether you did something, answer from" +
		" here, and call `check_work` for more. Never deny one of these because you do not remember it:\n" +
		lines.join("\n")
	);
}
