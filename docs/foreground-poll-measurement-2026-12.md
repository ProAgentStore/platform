# Foreground coding-turn polling: measured cost and next-step latency (#1741)

Date: 2026-12-07. A **measurement pass only**: no timing, setting, billing, queue, checkout or #1736 behavior changed. The numbers come from replaying the shipped schedule on a fake clock in `workers/api/src/lib/coding-idle-poll-measurement.test.ts`, which fails if they drift.

## What was checked on current main first

- The wait is `awaitEngineIdle` in `workers/api/src/lib/coding-idle-poll.ts`: a 1.5 s settle, then 2 s / 5 s / 10 s polls as the turn ages (steps at 30 s and 120 s), bounded at 480 s of sleeping. It is durable by default (#814) and runs in `workflows/coding-session/workflow-run.ts`.
- Each poll costs 3 subrequests (relay DO fetch, session-status read, cancel-flag read) plus the activity heartbeat, throttled to once a minute (#523). Polling spends no model turns.
- The console terminal viewer polls separately (its own `GET …/capture`); it is not part of this wait and is untouched.
- No earlier measurement or receipt for #1741 exists; the issue's own figures (~52 captures / ~156 requests for a five-minute turn) are source arithmetic.

## How to read the numbers

| Kind | Meaning here |
|---|---|
| **Observed** | A count produced by running the shipped loop shape on a fake clock. Exact and repeatable. |
| **Assumed** | A capture takes zero time; a durable step adds no latency; turn lengths are a uniform sweep (1 s to 480 s), **not** a sample of real runs. |
| **Estimate** | The issue's arithmetic, or anything about cost in money. **No Cloudflare billing was measured.** |

Nothing below is production traffic. Failure rates in production are **not measured** by this pass.

## Observed vs estimated: the shipped schedule

| Turn length | Captures | Requests (3 per capture + heartbeat) | Detection latency |
|---|---|---|---|
| 20 s | 11 | 34 | 1.5 s |
| 45 s | 19 | 58 | 1.5 s |
| 90 s | 28 | 86 | 1.5 s |
| 180 s | 40 | 124 | 1.5 s |
| **300 s** | **52** | **162** | 1.5 s |
| 480 s (the window) | 70 | 219 | 1.5 s |

- **Five-minute turn:** the issue estimated about 52 captures and about 156 requests. Observed: **52 captures (the estimate holds)** and **162 requests**. The 6 extra are the throttled activity heartbeat, which the 3-per-capture arithmetic leaves out.
- **Detection latency over a uniform sweep of turn lengths:** p50 3.5 s, **p95 9.5 s**, max 9.5 s. The slowest case is a turn ending just after a 10 s poll.
- **Bound:** an engine that never goes idle stops at the same 480 s window and reports it (asserted), so the bounded timeout is unchanged.

## Hypothetical unattended schedules (not adopted, not wired)

The issue names a first check around 10 s, then 20–30 s, up to 60 s. Two candidates were replayed on the same clock, only to size the trade:

| Schedule | 300 s turn | Mean over the sweep | Latency p50 / p95 / max |
|---|---|---|---|
| shipped 2 s / 5 s / 10 s | 52 captures, 162 requests | 44.6 captures, 138.4 requests | 3.5 s / 9.5 s / 9.5 s |
| A: 10 s, then 20 s after 60 s, then 30 s after 180 s | 17 captures, 57 requests | 14.7 captures, 49.0 requests | 11.5 s / 27.5 s / 29.5 s |
| B: 10 s, then 30 s after 10 s, then 60 s after 120 s | 9 captures, 33 requests | 8.0 captures, 29.2 requests | 23.5 s / 55.5 s / 59.5 s |

Reading it: A cuts mean requests by about 65% for about 18 s more p95 latency; B cuts them by about 79% for about 46 s more. Both sit inside the 30–60 s the owner said is acceptable, but **this does not choose a default**. That needs real turn-length distribution and real request volume, which this pass does not have, and a decision on what a saved request is worth, which is a cost question this pass does not answer.

## Completion event as a faster path (investigated, not built)

The runner already knows a structured turn end for engines that stream structured output: `turn_end` in `engine-adapter.ts` / `headless.ts` (Claude, Codex, Grok). Raw-mode engines have no such event, and `runState` comes from the runner, not from output quiet. A push or long-poll path would have to be tied to the current input and the engine/session checkpoint, keep durable polling as the recovery path, and never infer completion from terminal quiet. Not implemented; nothing here depends on it.

## Not covered (still to do before any default changes)

- Real captures and request counts per completed turn from production runs, and p95 next-step latency measured end to end (including durable step overhead).
- Failure-rate comparison and the regression checks the issue lists for the changed schedule: cancellation, sign-in handoff, disconnect, engine restart, stale idle, missing or duplicate events, exactly-once same-turn handoff. This pass changed nothing, so none of those paths moved; they would need tests when a schedule or event path is actually built.
- The #1736 background-job wait and detached jobs are unchanged.
