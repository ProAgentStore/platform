---
description: "Interpret run health, heartbeat and progress timestamps, parked states, repository CI, and pre-run checkout and engine checks."
---

# Run Lifecycle

A **run** is one autonomous unit of work an agent started for you — a Loop objective, a coding session's Pilot, an apply workflow. While it is going, the platform reports it through a small, fixed vocabulary: a verdict called `health`, three timestamps, and a park.

This page is the reference for that vocabulary. It exists because the words are easy to guess at and expensive to guess wrong: the same run can be legitimately silent for ten minutes, deliberately parked for four hours, or actually dead, and the intervention each one deserves is different.

The value sets below are **generated from the code that emits them**. If a state or a park reason is added, this page stops matching and the docs gate fails — so what you read here is what the platform will actually send you.

## Liveness, Progress And A Park Are Three Different Facts

Migration `0127` split what used to be one column, because a single "is it still going" signal was being asked three incompatible questions at once.

| Field | What it means | What it does **not** mean |
| --- | --- | --- |
| `lastAliveAt` | The orchestrator's **heartbeat**. Written by every tick and by every real advance. | Not evidence that anything is being accomplished — a parked run keeps ticking on purpose. |
| `lastProgressAt` | The last time the run **advanced an instruction**. | Not a liveness signal. It stands still through one long, healthy engine turn. |
| `waitingUntil` / `waitingReason` | The run is **deliberately parked**, named and dated. | Not a stall. Nothing is advancing and that is correct. |
| `interruptions` | How many times something other than the work cut this run off and it was resumed — our own deploy evicting a Durable Object, or the AI provider's connection dropping mid-reply. | Not a failure count. A resumed run is a working run. |

The reason this matters is that the two signals disagree constantly in normal operation, and each disagreement has an innocent explanation:

- **Fresh heartbeat, stale progress.** A large refactor is legitimately many minutes into one instruction. This is also exactly what a park looks like, and what a stall looks like from a distance.
- **Stale heartbeat.** Now something is wrong: a Workflow that dies mid-step leaves its row saying `running` forever.

Read `health` rather than deriving your own verdict from the timestamps. That inference has told an owner a run was stuck while the engine was mid-edit, and the intervention it invites — restart the session, kill the engine — destroys work that was progressing normally.

## `health` — The Platform's Own Verdict

<!-- generated:run-health — rendered from `RUN_HEALTH_STATES` in `workers/api/src/lib/work-report.ts`. Do not edit by hand; `pnpm docs:drift` prints the expected text. -->

`health` has **4** values: `working`, `waiting`, `stalled`, `ended`.

<!-- /generated:run-health -->

- **`working`** — the orchestrator is ticking. It may legitimately be many minutes into a single instruction. Nothing is wrong and nothing is wanted from you.
- **`waiting`** — deliberately parked. See the park table below; the reason says what for, and the verb says what happens when the clock runs out.
- **`stalled`** — nothing has ticked for 15 minutes. The row will say `running` forever and the Workflow is probably gone. This is the state worth acting on.
- **`ended`** — the run is **closed**. Read `status` and `stopReason` for what happened.

### `ended` Is The Common Answer, Not An Edge Case

`coding_loop_status` (and its deprecated alias `check_instance_loop`) lists an instance's recent runs without filtering by status, most of which finished hours or days ago. So most rows you see carry `ended`, and that is the expected reading rather than a sign something went wrong.

`ended` makes **no liveness claim in either direction**. It does not mean the run succeeded — a run that failed days ago is `ended` too. It is a statement that the liveness question no longer applies, and the answer to "what happened" is `status` and `stopReason`.

It is a word rather than an omitted field on purpose. Before it existed the classifier fell through to `working`, and a live measurement on 2026-08-15 found `health` reading `"working"` on all 89 runs across 7 instances, including runs that had failed days earlier. Leaving the field off instead was rejected for the same reason: a model reads an absent key as "fine".

## Neither Timestamp Speaks For The Engine

This is the most important limit on everything above, and the one that has caused real misreporting.

`lastAliveAt` is the **orchestrator's** heartbeat and `lastProgressAt` is its last advance. Neither is the engine's last output. A run's `health` describes the platform's own loop — and some runs have no engine at all.

The engine's own state lives behind `/capture`, on the coding surface. The two genuinely disagree: the run read (`coding_loop_status`) has reported `running` with a fresh timestamp at the same moment `coding_session_capture.runState` said `idle` and the terminal pane showed the CLI's own usage-limit message.

So a fresh heartbeat is not an all-clear about the engine. If the question is "what is the CLI doing right now", read the capture; `health` cannot answer it, and treating it as though it can replaces a false stall with a false all-clear.

## `repoCi` — The Repository's Pipeline, Not The Run

A coding instance can read perfectly healthy — idle, last run done — while its repository's CI on the default branch is red. So the two loop reads (`coding_loop_status`, and its deprecated alias `check_instance_loop`) also carry `repoCi` for an instance with GitHub repos: a separate verdict on each repo's latest **default-branch** CI and deploy workflows (#903).

- `state` is the worst across the instance's repos: `failing`, `unknown`, `pending`, `passing`, `none`. `attention` is set, naming the repo and workflow, whenever one is red.
- It counts `push`, `schedule` and `workflow_run` runs on the default branch. Per workflow, the newest **decisive** run decides: `success` passes; `failure`, `timed_out` and `startup_failure` fail. `cancelled`, `skipped`, `neutral` and `action_required` are passed over, never counted as failures, and manually triggered runs are ignored. A run still going is `pending`. A workflow with no decisive run in 30 days drops out.
- `unknown` means GitHub could not be read — no access, a rate limit, GitHub down. It is neither green nor red; `lastKnown` keeps the verdict before it.
- The verdict is refreshed by a background sweep, not by the read, so it costs no GitHub quota; `checkedAt` says how fresh it is. When a workflow turns red the owner gets **one** notification, not one per red push, and the next one only after it has been green again.

`repoCi` and `health` never speak for each other: red CI does not make a run stalled, and a stalled run says nothing about CI.

## Parks — What A Run Is Waiting For, And What Its Clock Means

A park is a run that is **not advancing on purpose**. `waitingReason` is a short platform enum, never free text, and `waitingUntil` is **the instant this park's clock runs out**.

What running out *means* is entailed by the reason, and the two kinds demand opposite actions from you:

<!-- generated:run-wait-reasons — rendered from `RUN_WAIT_REASONS` in `workers/api/src/lib/agent-loop-store.ts` and `PARKS` in `workers/api/src/lib/work-report.ts`. Do not edit by hand; `pnpm docs:drift` prints the expected text. -->

| `waitingReason` | What the run is waiting for | When `waitingUntil` runs out |
| --- | --- | --- |
| `engine_limit` | the coding CLI's own usage limit has to reset | **resumes** — the run continues by itself, and the owner does nothing |
| `human` | it is waiting for YOU to answer a handoff | **gives up** — the run stops waiting, and the owner has until then to act |
| `platform_interrupt` | it was interrupted by something other than the work and a retry is scheduled | **resumes** — the run continues by itself, and the owner does nothing |
| `engine_auth` | the coding engine is not signed in — sign it in with coding_engine_reauth, from any device | **gives up** — the run stops waiting, and the owner has until then to act |
| `decision` | it is PARKED, waiting for YOUR ANSWER to a question | **gives up** — the run stops waiting, and the owner has until then to act |
| `runner_away` | its PAGS runner connection is unavailable — it continues by itself when that connection recovers | **gives up** — the run stops waiting, and the owner has until then to act |
| `background_job` | it is waiting for a background job it started in this session to finish — no model turns are spent while it waits | **resumes** — the run continues by itself, and the owner does nothing |

<!-- /generated:run-wait-reasons -->

**Read the verb before deciding a parked run needs nothing from you.** "Resuming in 12 minutes" means sit still. "Gives up in 12 minutes" means go and answer it now — one park is waiting for a *person*, and its clock is running against them rather than for them.

Two consequences of the clock being one field with one meaning:

- **A park with no knowable instant still parks.** `platform_interrupt` often has no time attached, because journal replay finishes when it finishes. The run is parked; there is simply no deadline to state.
- **A deadline in the past renders as nothing.** "Gives up in −3m" is not a sentence, and the next tick either clears the park or closes the run.

**`decision` is a question, `human` is a takeover.** A `decision` park (the Pilot's `ask_owner`, or `request_user_info` for a value) carries `waitingAsk` — `{question, options, why, field, taskId}` — and is answered from a conversation: the console card's answer box, or `answer_instance_input` with that `taskId`. A `human` park needs someone at the session. The fleet reports the first as `decision_blocked` and the second as `hard_blocked`.

**An iteration-cap request justifies itself (#1261).** A run that spends its iterations without finishing parks on a `decision` that asks for more — and the request is the coder's own report, not a generic message. Out of steps, the coder gets one extra turn to report, not act: what it did (files changed, commands run, commit SHAs), the exact blocker quoted in full, a concrete plan for the next steps — or, plainly, "No concrete plan" — and how many more steps it asks for and why it thinks that is enough, or might not be. The number is the coder's, not a fixed default; the owner can still approve a different one (`answer_instance_input` with `approve 5`) or deny. The report appears whole, once, in the same words everywhere: `waitingAsk.fullQuestion`, `waitNote` (so `coding_loop_status` and `recent_instances`), the console card, and the comment on the linked GitHub issue. It is bounded at 4000 characters, shared between the four parts: a part over its share is cut and marked where it was cut, and a long account of what it did cannot push the blocker or the plan off the end. A run whose coder does not answer the extra turn falls back to the generic request.

A park also outranks the heartbeat test. A run parked on an interruption is mid-resume and has nothing ticking *by design*, so reading its silence as death would report a recovery in progress as a failure.

## When The AI Provider Fails Transiently (#1391)

A coding CLI talks to its provider itself, so an outage such as Codex's `Selected model is at capacity` reaches the platform as the CLI's printed
error and a non-zero exit. The runner reports the turn (exit code and its own last lines); the platform reads those words, whatever the exit code,
against a table of provider messages (`engine-provider-error.ts`) and decides:

- **A transient failure is resent once** — the Pilot is told the instruction was not at fault and to send the same one again. A **repeat parks**
  the run on a backoff: `attempts` waits (default 4), the first `baseMs` (2 minutes) and doubling up to `maxMs` (15 minutes), each spread by
  `jitter` (±20%). The spread comes from a hash of the run and the attempt, so a replay of the park lands on the instant the first pass chose, and
  two runs that met the same outage do not wake together. A turn that works in between ends the outage and restarts the ladder.
- **Out of attempts, the run ends `engine_error` and says so**: how many retries it made, every wait in order, and the provider's own output in full.
  It is continuable. It never sits `working` and silent.
- **Billing** (no credit or quota) ends the run at once; a **usage limit** parks until the window reopens, on its own budget.
- **The policy is per instance**: `PUT /v1/instances/:id/loop-limits { providerRetry: { attempts, baseMs, maxMs, jitter } }`, or `provider_retry`
  on `set_instance_loop_limits`. `GET` returns what was set and the `effectiveProviderRetry` a run will use, with its `scheduleMs`.

**An opt-in model fallback (#1392).** When the owner names a `fallbackModel` in the policy, the run does not stop at the end of the attempts: it
tries that one model, once. The model is rewritten in the session's stored launch command, the engine is ended and started on it, the instruction is
resent, and the fallback gets its own full ladder (with its own spread). Nothing is chosen for the owner: with no `fallbackModel` — the default — the
run ends exactly as above. If the fallback also keeps failing, the run ends `engine_error` with the whole chain: both models, every retry and wait, and
both errors. It is not tried for a usage limit or a billing failure, and not when the engine's command takes no model flag or the session already runs
that model: those are recorded as `provider_fallback_unavailable` with the reason, and the run ends as it would have. The switch lasts for the run: at
the end the session's own command is put back, and a session that outlives the run has its engine ended so the next use relaunches on the configured
model rather than inheriting the fallback. (If the workflow itself is lost before it can restore, the stored command stays on the fallback until the
session is next restarted.)

Every step is a **durable, structured event** on the run's unified trace (`agent_trace` with the run id; `coding.run.*`, 4 KB per row, kept 14
days), never only a line in a pane: `provider_error_classified` (kind, provider, the matched rule, exit code, the error text),
`provider_retry_decision` (resend, park, end or strike — and **why**: `first_transient_failure`, `repeated_transient`, `usage_limit`, `billing`,
`no_rule_matched`, or `tail_not_reported` when the runner is too old to send the turn's output), `provider_retry_scheduled` (attempt n of m, the wait,
the next attempt's time), `provider_retry_attempt`, and `provider_retry_exhausted` (the final status, the waits served, the whole error, and with a fallback the `chain` of both models). The fallback adds `provider_fallback_attempt` (from, to, after how many retries, the error), `provider_fallback_outcome` (`recovered` or `failed`), `provider_fallback_unavailable` and `provider_fallback_restored`.


## The Queue And A Runner That Goes Quiet (#1388)

A runner can hold its relay socket and still miss the relay's 1.5 second ping — a busy or reconnecting machine. That is "gone for now",
not a refusal: it heals on its own, and the platform treats it as a wait everywhere it can meet one.

- **A start** that meets it is refused with `reason: "runner_unresponsive"` (no socket at all is `runner_offline`). With `queue_if_busy`
  it is queued, not answered `refused`; without, the reply still names the reason so a caller can tell a stall from a structural no.
- **The queue** defers the entry instead of failing it, on the same timed backoff as `runner_overloaded` — 1, 2, 5, then 10 minutes by
  its deferral count — woken by the per-minute retry tick, or at once when the runner's relay connects (a runner that answers has
  recovered). An entry queued by the route for one of these reasons carries `deferReason` and `nextRetryAt` from the moment it exists.
- **Order is kept.** An entry that is backing off holds the line: nothing behind it on that repo starts until its time comes, and a
  `queue_if_busy` start that arrives meanwhile is queued behind it rather than started ahead. Objectives queued in order because
  each depends on the last stay in that order. Reorder the queue to change it; `queue_position: "next"` goes first by request.
  Only a *timed* backoff holds the line: it is guaranteed a wake, so nothing waits behind an entry nobody will ever drain.
- **A run's start-of-run sync check** that meets it waits for the runner (parked at zero compute past the poll) and reads again, in the
  same run, rather than ending it at iteration 0 as "could not be confirmed". A checkout that is genuinely not a git repository, or a
  runner too old to serve the route, is still blocked at once.
- **Structural refusals** — no repository, an unusable checkout, a diverged branch — still fail immediately and hold nothing.


## Before A Coding Run Starts: The Checkout Must Be Confirmed Current

A coding run builds on a local checkout, and a checkout that is behind its upstream plans a diff against code that has already changed. So before the Pilot's first instruction, the platform reads where the checkout stands against its upstream (the runner fetches remote-tracking refs — it never pulls on its own) and decides whether the run may start.

**In sync, ahead, or no upstream** — the run starts. Unpushed local commits do not make a base stale, and a local-only checkout has no remote to be behind.

**Behind** — the platform fast-forwards the checkout itself, on the runner, with `git pull --ff-only`, then re-reads to confirm before starting. Git's own guards are the safety: an uncommitted edit or untracked file the incoming commits do not touch rides along unchanged; one they would overwrite makes git abort, naming the file, with nothing written. Nothing is stashed, cleaned or committed on your behalf. The timeline, the trace (`coding.run.self_heal`) and the chat record what arrived and the undo (`git reset --keep <sha>`).

**Diverged, or a fast-forward that git refused, or a checkout that could not be checked** — the run is stopped before it starts (`stopReason: failed`, and a `coding:sync-gate` row in `list_errors`). The message says which case it is, whether a fast-forward was tried and what happened, and — for a behind or diverged checkout — how to have the agent fix it without anyone touching the machine:

> Or let the agent fix it: start a REPAIR run — `coding_loop_start` with `repair_checkout: true`.

A **repair run** is a normal run with one difference: the sync gate lets it through, and its objective is written by the platform — get onto the configured branch, in sync with upstream, with a clean tree. It may do nothing else: no ticket work, no pushes. Its one invariant is that nothing is deleted. Work that stands in the way is *parked* without ever creating a branch (an owner's no-branches policy is absolute, #1513) — uncommitted edits and untracked folders go into a named `git stash push -u` that is pinned at once as `refs/pags/recovery/<date>-<reason>`; local commits that diverged are pinned at that ref before the branch is moved with `git reset --keep`. The report names each ref; a normal run re-applies the work afterwards. Anything that would need a merge, a rebase, or a judgement about a conflict ends the run as `failed` with the reason, and the next block message tells you what is left. Anything you type as the objective rides along as a note and does not widen what the run may do.

**Checkout isolation and publication (#1670).** Each repository has two independent settings: *checkout* — the repo's one shared working directory (today's behaviour) or a runner-managed `git worktree` per run — and *publishing* — a direct push to the configured target (today's behaviour) or a run branch that the platform opens a pull request from. Three presets are supported: shared/direct, isolated/direct and isolated/PR. A repository with nothing stored resolves to shared/direct, so no existing repository changes and direct-to-main repositories are never moved to pull requests. In a shared checkout, admission and resume require a clean tree and name the blocking paths without touching them, and parking captures only paths whose ownership was verified (#1547); everything else stays in place and is reported. When no path can be shown to be the run's, a dirty shared checkout is not parked at all: nothing is stashed, cleaned, pushed or given a ref, the run keeps holding the checkout, and the message names the paths in the way. A clean checkout is still released. Only a managed per-run worktree, where nobody else can be writing, is set aside whole. An isolated run's worktree is created at the latest target commit under the runner's managed root, keeps its own edits when parked, and is removed automatically only once it is clean and its publication is read back from the remote; after a crash a leftover that holds edits is kept and attributed to its run. Direct pushes are serialized per repository and target, re-checked against the current target, never forced, and verified by reading the remote back. Discarding a run's worktree needs an explicit owner authorization, commits nothing, and pins any commit that exists nowhere else on `refs/pags/discarded/<run>`. The preset is stored per repository (`coding_repos.strategy`, migration 0350) and set only by the owner through `PUT /v1/instances/:id/coding/repos/:repoId` with `strategy` of `shared-direct`, `isolated-direct` or `isolated-pr` (`null` returns to the default); no agent tool can change it, and every change is audited as `repo.strategy_set`. Storing the preset does not yet change how a run starts — the runner still uses the shared checkout until admission is wired to it.

**A blocked repo holds its queue (#1515).** When a run is stopped at the pre-flight sync gate — a checkout that is dirty, behind upstream or on the wrong branch — the platform records that on the repo. That is a condition of the repo, not a verdict on the objective: every drain for that repo then holds, and reports `repo_blocked`, instead of starting the next queued objective only to fail it on the same blocker. Nothing behind it is started, failed or consumed, and `GET /loop/queue` lists the blocker in `repoBlockers` beside the entries, which stay pending in their order. The blocker clears when the checkout is put right — a repair run that finished, `stash_checkout` / `discard_checkout` that leaves it clean and current, or any run that passes the gate — and the queue then drains one entry at a time, in order, exactly as before. `requires` on `coding_loop_start` is a MACHINE-capability filter (#1312), not a prerequisite objective; explicit dependencies between objectives are not part of this.

**One automatic recovery per abandoned blocker (#1755).** When a drain finds a repo blocker and the leftover is provably an ended run's own work, the platform makes ONE attempt per blocker to clear it — maintenance, not delivery: no run, no budget, no branch or pull request, nothing committed, pushed, merged or deleted. The machine checks (in `checkout-recover.ts`) that no merge/rebase is in progress, that HEAD carries no unpublished commit, that every changed path was written during a recorded, ended run of this repo and not in the last minute, and that the tree is still the one the platform inspected (HEAD plus a content digest, re-read immediately before the act). It then saves the work with `git stash` pinned on a LOCAL ref `refs/pags/recovered/<stamp>` (never pushed), compares every saved blob with the one read before, and only then fast-forwards. The cloud holds a claim per `(repo, blocker)` — the database refuses a second attempt — and a lock per machine and folder, and refuses while a session owns the checkout. Anything unprovable stops and says why; an uncertain or failed result is never retried automatically. Whatever happened is one `checkout_recoveries` record, read by BOTH `coding_loop_queue` (`repoBlockers[].recovery`, `receipt`, `nextOwner`) and the Board (the held card's blocker line), and the manual tools (`stash_checkout`, `discard_checkout`, a repair run) are unchanged. Needs CLI 0.4.270. A refusal that provably changed nothing — no machine connected, a CLI too old (404 on the read-only inspect), or a machine that did not answer it — is recorded as `unavailable`, kept as the receipt, and does NOT use up the blocker's one attempt: it is re-evaluated when a machine is connected (free to check) or after a growing delay (5 min, doubling, at most an hour), then runs the one attempt it was owed, with the earlier receipt shown beside the outcome. Preserved, refused-as-unsafe, changed, uncertain, failed and in-flight (`claimed`) records are final for that blocker and never retried.

**Finished work is not queued again, and refusals are not failed runs (#1671).** Product-owner triage and auto-pickup consult the start guard BEFORE anything is queued: an issue a run finished `done` within seven days (still open, awaiting a person's acceptance), a closed issue, one already running, a quarantined one, or one whose queued objective the drain refused in the last six hours is reported as `excluded` with the reason and is never enqueued — so it cannot fail at the drain, over and over, as #814 did. An admission refusal (no run ever existed) and a run stopped at the pre-flight (marked `preflight_blocked`) stay on the record but are not coding attempts: only real unsuccessful runs count toward the failed-twice tally and the five-attempt quarantine, each traceable to its run id. Missing detail is judged on the issue's body plus its comments (the triage's own "needs detail" comment excluded), and an `## Acceptance`-style heading counts as acceptance criteria.

A runner too old to answer the sync check, or a machine that is offline, is reported as exactly that. A run cannot upgrade a CLI or wake a laptop; those two messages name the machine and what to do on it.

The gate can be stood down for an account's API Worker with `CODING_SYNC_GATE=off`; the observation and the error-log rows continue either way.

## Before A Coding Run Starts: The Engine Must Be Signed In

Before the first turn, the platform also asks the machine whether it can run the session's engine: is the CLI on the PATH `pags up` spawns with, and is the engine's own subscription login stored there? It asks for a brand-new session and for a reused one too, because a login can expire under a session that is still open. Only a definite answer refuses:

- **Not signed in**: the run is refused before any iteration is spent. The refusal carries `stopReason: engine_auth` and `needsReauth: true`, and the run is recorded, already finished with `stopReason: engine_auth`. That makes it look like a run that stopped on a login prompt: `coding_diagnostics` reports `needsReauth`, `coding_engine_reauth` lists it among the runs to continue once the sign-in lands, and `continue_instance_run` picks it back up.
- **Not installed**: the run is refused with the install command, and no run is recorded. Signing in does not fix a missing binary.
- **Could not tell** (a runner older than the check, or no answer in time): the run starts as it always did.

The check reads only whether a login exists, never its value. A login that is stored but has been revoked on the provider's side still gets through it and fails on the first turn.

### A Sign-In Waiting Unattended Is Flagged Before Its Code Expires

`codex login --device-auth` shows a one-time code that works for 15 minutes. If nobody enters it, the CLI times out in a pane nobody is watching, and the missing login only shows up later, when a run fails on it. So the platform watches that flow while the code still works:

- **Which flows.** A sign-in started with `coding_engine_reauth`, and one typed by hand into your own tmux session through the tmux tools. The second is recorded when a tmux tool's pane shows a Codex device code. The platform never closes that session. Only a method whose code lifetime is known is watched (today, Codex's device code). Claude's sign-in flows are not.
- **The warning.** At the 10-minute mark (5 minutes left), a per-minute check reads the login pane. If the code is still showing, one alert goes to your notification feed with the link, the code and when it expires. It is sent once per flow. If the pane shows the sign-in finished, failed or disappeared, nothing is sent and the record is closed. If the machine cannot be read, nothing is sent either, because the platform cannot tell whether anyone is still waiting.
- **The flag.** `coding_diagnostics` and `coding_session_capture` both carry `signInExpiry`: the flow's engine, session, `expiresAt`, `expiresInSeconds`, `expiringSoon` (5 minutes or less left), `expired`, and `warnedAt`. It is `null` when there is no pending sign-in with a known lifetime, which is the case for every ordinary session.

A flow noticed in a tmux session is timed from when the platform first saw its code, so its warning can come late but never early.

## Where You See This

- **`coding_loop_status`** (MCP; `check_instance_loop` is its deprecated alias until 2027-01-18, #1243) — an instance's recent runs, each with `health` and, when parked, a note saying what for and until when.
- **`check_work`** (agent tool) — how an agent reads back a run it started itself.
- The **recent work** block the agent receives automatically, which is rendered by the same code, so the tool result and the context block can never tell different stories about one run.

Quote `health` rather than re-deriving it. It is one verdict, produced in one place, and every surface that reports a run ships the same explanation of it.

The fleet snapshot separates active execution from pending work: `working` requires run health `working`;
a parked run is `waiting`, and pending objectives without an active run are `queued`. Automatic resume
or task pickup does not make either state active coding. Read the reason and `work.waitNote` for the blocker.

### Sleep prevention during owned work

On macOS, the runtime holds an AC-only system-sleep assertion while its requests,
owned coding turns, clones or other local jobs are active. Concurrent work shares
one assertion; it is released after work completes or the runtime exits. This
keeps network maintenance wakes from suspending an active job after a short wake
window. It does not change persistent power settings, keep the display lit, or
prevent idle sleep on battery. Explicit sleep, closed-lid restrictions and thermal
shutdown remain operating-system controls. External Actions worker execution is
not part of this runtime's owned-work inventory.
