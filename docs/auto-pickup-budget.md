# Auto-pickup: what the daily allowance counts (#1334)

Three different things used to be one number.

| Thing | What it is | Counted against |
|---|---|---|
| **Attempt** | A queue entry auto-pickup committed (`auto_pickup_log` row `started`, written by the #1315 trigger in the same statement as the entry). | `maxPerDay × 3` per rolling 24h — a ceiling that pauses an endless loop and says so (`capped`). |
| **Run** | An attempt that was not refused before a run existed. A log row whose queue entry ended `failed` with no `run_id` is *not* a run. | `maxPerDay` per rolling 24h. |
| **Started** (reported) | The queue drain returned `started: true` with a `runId`. Enqueue succeeding is not a start. | — |

Both limits are enforced twice: by the picker before it reads GitHub, and inside the single atomic admission statement
(`admitAutoPickup`), so overlapping wakes cannot exceed either. #1315's guarantees are unchanged: one statement commits the
allowance, the objective and the receipt together; a crash leaves a normal pending objective that the next wake recovers.

## Eligibility before enqueue

After ranking, the picker runs each candidate through `checkStartIdempotency` — the same check every coding start passes
(#1253): a run on it now, a closed issue (cached state), or a run that ended `done` within 7 days. A refused candidate is passed
over and the next one is tried; nothing is queued for it. The refusals are named in the started row's `detail`
("passed over #3 (already_done)") or, when nothing qualifies, in the `none_eligible` reason. The seven-day window and `force`
are untouched; auto-pickup never forces.

## Reporting

`runAutoPickup` returns `started: true` only when the drain made a run. A drain that refused the entry returns
`started: false` with the drain's reason; one that kept it waiting says it is waiting; no evidence either way is not claimed
as a start.

## Not in this change

Counting null-run admission failures toward the per-issue failure quarantine, a configurable five-attempt quarantine, and
fleet-wide history are the linked follow-ups on #1334.

## Model roles

Coding never uses Haiku: the Pilot uses Sonnet, and coding engine selections and launch commands
reject Haiku aliases and model ids. Obsolete saved Pilot canary selections resolve to the default
coding policy; the API refuses new Haiku Pilot selections. The coding CLI's other model choices
remain independent of the Pilot and advisory Brain.

Ticket pickup, issue classification, priority ordering and queueing currently use deterministic
rules and make no model calls. Haiku is allowed for non-coding ticket selection/queueing work
where a model is needed; no artificial model call or live benchmark is required for those roles.
Provider usage still reports actual calls and models; this policy does not claim measured savings.

## What wakes the picker (#1740)

The picker (`runAutoPickup`) runs when it is woken, and there are three wakes. All three call the same code, so every guard below applies
to each of them the same way:

| Wake | When | Notes |
|---|---|---|
| **A run ends** | A coding run finishes and nothing is queued behind it (`wakeIdleCoder`). | The original wake (#1232, #1233). |
| **A new issue is opened** | The GitHub App sends an `issues` `opened` event for a repository bound to an auto-pickup coder. | Signature-verified webhook (`POST /v1/github/webhook`). Needs the App to be subscribed to **Issues** events — an App setting, not part of this repository. |
| **The idle sweep** | A timer, for coders with auto-pickup on that have nothing to do and did not just find nothing eligible (30 minutes). | The backstop for a missed event; unchanged. |

A new-issue event is a **hint to run the picker, not an instruction to run that issue.** The event's own issue number is never passed on;
the picker chooses exactly as it would after a run, by priority, exclusions, failures and age. So:

- The one switch (`autoPickup.enabled`) decides; there is no second toggle. With it off, an event does nothing.
- Only an active instance with a repository bound to the event's repository **and** an owner with a verified GitHub installation binding for
  that installation id and that repository owner is woken. A delivery for an installation nobody here is bound to wakes nobody, and nothing about
  who was woken is returned to GitHub.
- Triage takes precedence when the coder brain's product-owner layer is on, as it does after a run.
- Explicitly queued work goes first, and a busy, parked or paused coder is never interrupted: the picker refuses to pick while the coder has queued or running
  work, exactly as it does for the other two wakes. Pause, question, runner-readiness and budget gates, the daily and attempt caps, the start guard and
  the admission cooldown are the picker's own and are unchanged.
- A replayed delivery, an overlapping run end or sweep, and a simultaneous manual queue meet the same atomic admission claim, so the same issue
  is admitted once. A later wake that finds an entry an earlier one admitted only nudges that entry again.
- One delivery wakes at most 25 coders; the sweep reaches any beyond that.
- The trigger and the picker's answer are written to the platform event log (`auto_pickup.issue_opened_wake`) without the issue's title or
  body. The picker's own `auto_pickup_log` rows are written as before.
