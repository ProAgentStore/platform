# Jobs pipeline: agents, instances and runs

ProAgentStore holds **agents, instances and runs**. Business data lives in the apps (#1768):

| What | Where |
|---|---|
| Postings, applications, statuses, the work queue and its leases | Jobs (`jobs.proappstore.online`) |
| The owner's questions and approvals (decisions) | Jobs |
| The single-use submit claim and the auto-submit rule | Jobs (owner-only there) |
| Career book, playbooks, résumés, cover letters, saved answers | CV (`cv.proappstore.online`), documents keyed by the Jobs application id |
| The Scout, Tailor and Runner agents, their instances, their runs and the lease a run holds | ProAgentStore |

Nothing in ProAgentStore keeps an application, a document or an approval for this work. A Tailor or Runner run
row holds an opaque Jobs application id, the lease id and the run's own state.

## The three agents

- **Job Search Scout** finds postings. It sends postings to Jobs (`submit_leads`, `publish_lead`, `update_my_lead`) and
  makes one Jobs application per kept lead (`find_my_application`, `upsert_application`, status `new`, label `pags-scout`).
- **Application Tailor** takes an `apply_requested` application from the Jobs queue (`claim_next_application`, label
  `pags-tailor`, lease 900 s), reads the career book and playbook from CV, has the owner's runner write the documents,
  saves them to CV (`save_document`, `external_id` = the Jobs application id) and sets `materials_ready` with their hashes.
- **Application Runner** takes a `materials_ready` application (`pags-runner`), pins the CV documents (their hashes must equal
  the ones Jobs recorded), fills the employer's form in the owner's browser, raises questions and approvals as Jobs decisions,
  and submits only after Jobs grants the claim.

Any other AI (Grok, ChatGPT, Claude) can work the same queue through the same leases.

## The gates

- **Nothing submits without `claim_submit_authorization`.** The Runner sends `continue` for a `before_submit` checkpoint only after Jobs
  answered an `authorization_id`. A refusal means no submit: the runner is told to stop and an `approve_submission` decision is raised
  for the owner. After the attempt it calls `record_submission_result`; a submit nobody could confirm is closed `unconfirmed`, and Jobs
  asks the owner "Was this sent?".
- **Auto-submit cannot be enabled in ProAgentStore.** A policy sent to the Runner settings (`autoSubmit.enabled`, an acknowledgement, or
  the old `auto_submit_real_submissions` confirmation) is refused. The owner's rule, its daily cap and each approval are set in Jobs.
- The `JOB_APPLY` agent (`apply_to_job`, `POST /v1/instances/{id}/apply`) is a separate, owner-started, `destructive`-scope path
  for one URL. It does not use the Jobs queue or its claim.

## Leases

A run holds the Jobs lease while it works and gives it back on every exit:

| Exit | What the platform does |
|---|---|
| Result delivered | The status write under the lease (`materials_ready`, `blocked`, `archived`) releases it; a submit is recorded and released `done` |
| Runner busy, offline, lost, restarted, or out of time | `release_application` `requeue` (tailoring goes back to `apply_requested`, filling to `materials_ready`) |
| Engine failed, bad result | `release_application` `failed` with the reason as the note |
| A question or approval was raised | Jobs releases the lease itself; a run that waits for the answer holds none, and if it later ends the platform writes the status (`failed` or back to `materials_ready`) while the application is still `filling` and unleased |
| A write Jobs could not take (an outage) | The run stays open and the next sweep retries it, bounded by the run's time limit |
| The lease was lost to another worker | The run stops and writes nothing |

A release Jobs refused, or answered with no row while the lease is still ours, is never silent: it becomes a pipeline problem
(`jobs_unavailable`, shown in pipeline health as `jobs_pipeline_paused`) with Jobs' own words. Jobs' `reclaim_expired_leases` schedule
(every 5 minutes) returns an expired lease to the queue.

## Activation (per instance; nothing runs until done)

1. **Connect the owner's accounts.** Under Permissions & Connections, MCP connections, connect `https://mcp.proappstore.online/mcp/apps/jobs`
   and `https://mcp.proappstore.online/mcp/apps/cv`.
2. **Grant tools per agent instance** (each tool on its endpoint):
   - Scout, on jobs: `submit_leads`, `update_my_lead`, `get_my_lead_by_url`, `publish_lead`, `find_my_application`, `upsert_application`.
   - Tailor, on jobs: `claim_next_application`, `renew_lease`, `release_application`, `upsert_application`, `record_application_event`,
     `get_my_application`; on cv: `get_career_book`, `get_playbook`, `save_document`.
   - Runner, on jobs: `claim_next_application`, `renew_lease`, `release_application`, `upsert_application`, `record_application_event`,
     `get_my_application`, `raise_decision`, `list_decisions`, `resolve_decision`, `claim_submit_authorization`, `record_submission_result`;
     on cv: `get_document`, `get_facts`.
3. **Add the schedule triggers** (a cron trigger on the instance):
   - Tailor: action `generate_application_materials`, for example every 5 minutes.
   - Runner: action `start_application_fill`, for example every 5 minutes.
   Once a Tailor has the schedule, the Scout's `job.lead.apply_requested` event starts nothing on it and the Scout to Tailor connection can be removed;
   the same holds for a Runner and the Tailor's `materials_ready` event.
4. **Leave auto-submit off in Jobs** unless you decide otherwise there.
5. **Move the legacy applications** (only if the Applications tab shows some): run `migrate_legacy_applications` as a dry run (MCP tool,
   `POST /v1/instances/{id}/jobs-pipeline/migrate-legacy`, or the console button) on an instance holding the jobs `upsert_application`,
   `get_my_application`, `raise_decision` and cv `save_document`, `get_document` grants; read the report; then run it with `dry_run: false`
   and `confirm: migrate_legacy_applications`. A PAGS row is deleted only after the Jobs application and the CV documents read back.
6. **Work the queue.** In Jobs, move an application to `apply_requested`; the Tailor's next tick takes it, and when its documents are ready the
   Runner's next tick takes it. Questions and approvals appear under Needs you in Jobs.

A missing grant, an unconnected account or an unreachable app pauses the instance with a named problem and a 10 minute back-off;
`jobs_pipeline_runs` lists the runs, each with the Jobs link.
