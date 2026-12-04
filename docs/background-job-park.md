# Parking a coding run on a background job (#1736)

A coding run that has started a long background job (a test suite, a build) parks on it with the structured `wait_for_job` action instead of sending
"wait" messages. While parked it spends **no model turn and no iteration**; the session, process and checkout are untouched.

## What wakes it

| Wake | Source | Notes |
|---|---|---|
| The job's recorded result | The engine itself says the job ended; the runner queues it; the CLI posts it to `POST /v1/instances/:id/runtime/job-event`. | Authoritative. Recorded **first**, the run signalled second. Resumes the run once with the result. |
| A check-in | The platform asks the runner (`POST /coding/jobs`) and reads its own record. | Only a bounded fallback: 60 s, doubling to 10 min, 2-hour outer bound. A reported monitor interval or next-check time (`checkInSeconds`) sets the *first* interval (30 s–15 min) and is never a completion time. |
| A cancel | The run's own Stop. | Read at every check-in. |

A temporarily unavailable probe (runner away, older runner, job not listed) is `unknown` — never done, never failed. The run is handed back as
unverified only at the 2-hour bound.

## Identity

The park binds to the engine's immutable **launch identity**, `claude:<engine run id>:<task id>`, never to the brain's words. The brain names a job
by the task ID the CLI printed; one running job binds whatever it is called; with several running the brain is refused **once** with the list and picks
one; with none tracked it is refused once. A repeated unmatched name is parked unverified (timer only). A completion for another job, or delayed from a
prior engine run, is a different identity and resolves nothing.

## Which engines report jobs

Only an engine whose structured events say so, in the mode the runner drives it. Observed on Claude Code 2.1.322 (persistent stream-json):
`system/task_started`, `system/task_notification` (`status: completed` for exit 0, `failed` for a nonzero exit, with the engine's own summary) and
`system/background_tasks_changed`. A status not yet seen is `unknown`, never success.

Codex (one `exec` process per turn, which exits at the end of the turn) and the raw engines report nothing; the runner answers `supported: false` and the
platform keeps the bounded check-in. Nothing is inferred from terminal output, snapshots or the process table (which on Windows cannot see a job started
through Git Bash).

## Compatibility contract

- **Runner** (CLI 0.4.267+): `POST|GET /coding/jobs` (`{ sessionId }` → `{ supported, engine, alive, jobs[] }`), `GET /coding/jobs/ends?since=` (the queue of ends, with an `epoch` and a cursor). An older runner answers 404 to both; the platform reads that as "cannot report" and parks on the check-in alone.
- **CLI relay**: polls `/coding/jobs/ends` every 5 s (once a minute against a runner without it) and posts each end; at-least-once, first result wins on the platform.
- **API**: additive table `background_jobs` (migration 0352) and the `job-event` route. Older code ignores the table, so rolling the API back is safe. Deploy order: API first (already live), then the CLI/runner release.
- **Result**: `succeeded`, `failed`, `cancelled` or `unknown`, an exit code when the engine's summary states one, and a summary cut to 500 characters. It is handed to the run once (`delivered_at`).
- **Timeline** (`coding.run.*`): `job_park_entered`, `job_result_recorded`, `job_park_woke` (event, check-in, timeout or cancel), `job_result_delivered`.
