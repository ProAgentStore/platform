# What a resumed run is told it already has (#1389)

A coding run that resumes — a new workflow start, a fresh engine, a new round — is told what the **platform itself verified**, and nothing it merely
resembles. The step log is fresh each round and the shared platform rules still contain "FIRST STEP … `git pull --ff-only`"; the run context now says
what is already true, with its limits.

## What counts as a completed prerequisite

Only platform-observed facts, stored in `run_prerequisites` (migration 0354, additive, at most 20 per run, summaries clipped):

| Kind | Written when |
|---|---|
| `base_verified` | At a run's start the platform's own read found the checkout **clean, on its configured branch, fetched, and level with its upstream at one head**. Any other state — dirty, behind, ahead, diverged, unverified, no upstream, a head that is not the remote's — verifies nothing. |
| `job_result` | A background job's terminal result the platform recorded and handed to the run (#1736). |

Never written: anything inferred from a topic, from words that resemble finished work, or from engine output no platform check confirmed.

## How it reaches the prompt

`VERIFIED BY THE PLATFORM, from this run's own records` in the per-round block. When the base is verified it says start-up is done — a reading of that moment,
not live — so the pull is not repeated; if it is not verified the FIRST STEP rule stands, unchanged. Each receipt is stated against the checkout verified
**now**: `current` (same head), `stale` (the checkout has moved since), `unbound` (it never named a head), or `unverifiable_now` (the checkout is not
verified now). Nothing here authorizes anything: the sync gate, the dirty-checkout rules and every approval question still run.

## Owner answers are for the checkout they were given on

A bound answer is reused (#1389, `lib/coding-answered-questions.ts`) only when the question's text, options and action/target/environment/scope binding are
identical **and** it was asked on the same verified head. A moved head, a dirty or unverified checkout, an empty question (a no-field input), or an answer
given with no verified head means the owner is asked again, with the earlier answer shown as context. The head is the one verified at the run's start, so a
run that restarts on an unchanged checkout reuses its answers and one that restarts after the checkout moved asks.

## Compatibility

Additive: older code ignores the table, and a run that started before this has no verified base and behaves exactly as before. No durable workflow step
name changes.
