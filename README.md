# ProAgentStore Platform

Marketplace for server-powered AI agents. Creators build agent templates, clients subscribe and run them on their own data.

**Store:** https://proagentstore.online
**API:** https://api.proagentstore.online
**MCP:** https://mcp.proagentstore.online/mcp
**Console:** https://proagentstore.online/console/
**GitHub:** https://github.com/ProAgentStore
**Free pair:** https://freeagentstore.online
**Brand:** [`brand/BRAND.md`](brand/BRAND.md) — identity, vendored kit assets and usage rules

## What's in here

```
platform/
├── packages/sdk/     Internal TypeScript SDK for agents
├── packages/cli/     @proagentstore/cli — init, check, publish, MCP proxy, local runtime
├── packages/browser-runner/ ProAgentStore Playwright + terminal/coding runtime bundled into the CLI
├── workers/api/      Hono API worker (auth, agents, instances, coding, apply, keys, analytics)
├── workers/host/     Marketing site + console + widget
├── workers/mcp/      MCP server for Codex, Claude Code, Cursor, and VS Code
├── store/            Source HTML for all pages
├── skills/           Open Agent Skills source files
├── plugins/          Codex and Claude plugin wrappers
├── agents/           Tier-0 first-party agent sources kept in this repo
└── templates/        Agent scaffolding (worker, cron, api)
```

## Agent types

| Type | Template | What it does |
|---|---|---|
| **Agent** | `worker` | Full AI: conversation, memory, knowledge base, core tools, Workers AI |
| **Worker** | `cron` | Scheduled tasks: daily digests, monitoring, batch processing |
| **Tool** | `api` | Stateless endpoint: transform, generate, analyze |

## Quick start

### Use an agent
```bash
# Try any published agent — no sign-up needed
curl -X POST https://api.proagentstore.online/v1/public/agents/chatbot/try \
  -H "Content-Type: application/json" \
  -d '{"message":"Hello!"}'
```

### Build an agent
```bash
npx @proagentstore/cli init my-agent --template worker
cd my-agent
pnpm install && pnpm dev
npx @proagentstore/cli publish
```

### SDK
```typescript
import { initPro } from '@proagentstore/sdk'

const agent = initPro({ agentId: 'your-id', token: 'your-token' })
const { response } = await agent.chat('Hello!')
```

### Embed widget
```html
<script src="https://proagentstore.online/widget.js"
  data-agent="chatbot" data-theme="dark"></script>
```

### MCP
```bash
codex mcp add proagentstore --url https://mcp.proagentstore.online/mcp
codex mcp list
# If the server shows "Not logged in":
codex mcp login proagentstore

claude mcp add --transport http proagentstore https://mcp.proagentstore.online/mcp
claude mcp list

npx mcp-remote https://mcp.proagentstore.online/mcp
npx @proagentstore/cli mcp
```

MCP has two runtime modes:

- `chat_with_agent` calls the public trial endpoint. Use it for discovery and smoke tests.
- `subscribe_agent` creates your private instance, then `chat_with_instance` runs that instance with your own state, knowledge, and caller-provided AI credentials.

Typical user run:

```text
list_agents -> subscribe_agent -> my_instances -> add_instance_knowledge -> chat_with_instance
```

The expected response when user-owned AI credentials are missing is:

```text
Add your Cloudflare Workers AI account ID and API token before running this agent.
```

That means the instance runtime path is working and correctly refusing to bill the platform AI account. See [MCP Instance Runtime](docs/mcp-instance-runtime.md) for the full tool map, live test record, and OAuth troubleshooting.

The full MCP-first developer surface is documented at:

- https://proagentstore.online/docs/mcp/
- [MCP](platform-docs/mcp.md)
- [server.json](server.json)
- [.mcp.json](.mcp.json)
- [AGENTS.md](AGENTS.md)

MCP safety is enforced server-side. OAuth supports `read`, `write`, `runtime`, and `destructive` scopes; `MCP_READ_ONLY=1` forces read-only mode; mutating tools support `dry_run` where useful; overwrite/destructive tools require exact `confirm` values; and `mcp_audit_log` exposes recent MCP write, runtime, dry-run, denied, and destructive events.

## Architecture

The current system map, runtime boundaries, data ownership rules, risk assessment, and refactor roadmap live in [Architecture](docs/architecture.md).

### Browser runtime (`pags up`)

Browser- and coding-capable agents use PAGS as the control-plane brain and a local **ProAgentStore browser runtime** (`runtimePlane: "pags"`, Playwright + terminal/coding capabilities, bundled into the CLI) as the hands. One public package, one command — no monorepo and no tunnel binary.

```text
PAGS control plane / MCP / Workflows
  -> task, auth, approval, audit, the LLM brain
ProAgentStore browser runtime (pags up)
  -> Playwright, local files, real browser profile, terminal/coding engines
Real browser / real repo
  -> job boards, uploads, receipts, coding sessions
```

```bash
npm i -g @proagentstore/cli
pags login
pags up            # one runner for every active runtime-capable instance
```

**Signing in over SSH or on a headless machine (#1157).** `pags login --device` shows a link and a short code
(`BCDF-GHJK`); open the link on your phone or any device where you are signed in to ProAgentStore, check that the
page names this machine, and approve — the machine signs in within seconds. It is chosen by itself in an SSH session
(any OS) and on Linux with no display; `pags login --browser` forces the browser. A running `pags up` keeps its own
sign-in alive: in a session's last 7 days it refreshes it, and if it cannot it says so in the `pags up` window and
`list_runner_nodes` warns about the machine — while there is still time to run `pags login --device` over SSH.

**Install once per machine, ever.** Since CLI 0.4.63 the `pags` that npm installs is a small bootstrap stub (#862): every `pags up` asks npm for the latest `@proagentstore/cli`, fetches a newer release into `~/.config/proagentstore/cli/<version>/` and runs it — so a machine never needs `npm i -g` again, however far behind it falls or whether it has ever heard of `runner_update`. `runner_update` (#859) updates the same cache remotely while `pags up` keeps running. A machine on 0.4.62 or older gets the stub from one last `npm i -g @proagentstore/cli` (or, on 0.4.62, from `runner_update`). `PAGS_NO_SELF_UPDATE=1` turns the check off; a source checkout is never self-updated.

**Remote updates restart everything, not just the runner (#860).** After `runner_update` installs a release, `pags up` restarts itself — supervisor included — with the same flags, and every agent re-attaches (an older `pags up` restarts only the runner, and `runner_update`'s answer says so in `supervisor`). A runner started without `pags up` can be updated remotely too, once something will start it again:

- **launchd / systemd** — run `pags runner connect <any-instance-id> --watch-instances` with `PAGS_SERVICE=1` and restart-on-failure (launchd `KeepAlive` → `SuccessfulExit: false`; systemd `Restart=on-failure`). The runner exits with code 75 after an update, and the service manager starts it on the new release. It signs in with the saved `pags login` session.
- **anything else** (a tmux script, `nohup`) — set `PAGS_RESTART_COMMAND` to the shell command that starts it; the runner runs it, detached, as it exits.

With neither, `runner_update` refuses rather than stop a runner nothing would bring back. Either way a coding engine mid-turn is waited for first.

`pags up` is the canonical runner: **one process serves every active instance whose `capabilities.runtime` is non-null**. Cloud-only chat/RAG/connector agents (`runtime: null`) are skipped — they never need a local runner.

Membership is **live**, not a startup snapshot. `pags up` passes `--watch-instances` (CLI ≥ 0.4.30), so the runner re-reads `/v1/instances/my/instances` every 20s and attaches newly eligible agents — and detaches ones that stopped being eligible — without a restart. Subscribing to a coding agent while the runner is up just works. (Polling, not push: a brand-new instance has no socket to push over; #83 tracks the push path.) A scoped `pags up --instance <id>` deliberately does *not* watch — it means that one agent and nothing else.

Transport is a **WebSocket relay**: the runner connects outbound to a per-(instance, node) `RelayDO` — no cloudflared, no public server, no inbound port. Cloud -> `callRunner()` -> `RelayDO` -> WebSocket -> runner. There is no `--tunnel` flag or tunnel fallback in the current CLI. The runner mints a short-lived, instance-scoped relay token for the handshake; the 30-day account JWT is never put in the WebSocket URL.

- Coder can run multiple machines against the same instance at once. Each coding session is pinned to the runner node that owns it; different repos can run on different machines concurrently.
- `pags up --force` — replace the current relay socket when debugging stale local connections
- `pags up --instance <id>` — pin to one agent (debug)
- `pags up --headless` — headless mode

Job applications have two supported browser paths: the `JOB_APPLY` workflow (below) and the Scout → Tailor → Runner pipeline. The **Coder** agent runs its chosen engine (Claude Code, Codex, Gemini CLI, Grok, or a local command) on the session's assigned runner node; Claude uses a persistent structured session, while other engines run one-shot turns.

### Legacy job application agent (`JOB_APPLY`, supported)

"Legacy" names its age, not its status: the Cloudflare `JobApplyWorkflow` brain driving the `pags up` browser is a supported way to run browser-based job applications, alongside the Scout → Tailor → Runner pipeline (#1062). Start one with `POST /v1/instances/{id}/apply`, the chat `submit_job_application` tool, or MCP `apply_to_job`. Every start needs a Job Application Assistant instance, a live runner and a résumé on file; one application runs per instance at a time, candidate values come only from your Profile, and each run opens a spend pool and a run row you can stop. The pipeline is the other path, and it runs on the Jobs queue: the Scout adds postings, the Application Tailor makes the documents, and the Application Runner fills the form and submits only after Jobs grants its single-use claim ([Jobs pipeline](platform-docs/jobs-pipeline.md)).

PAGS holds agents, instances and runs only (#1768). Job applications, their questions and approvals, and the auto-submit rule are the Jobs app's (`jobs.proappstore.online`); the résumés, cover letters and answers made for them are the CV app's, keyed by the Jobs application id. An Application Tailor or Runner takes its work from the Jobs queue on a schedule trigger and keeps only its runs, each with an opaque Jobs application reference; the Applications tab links to the Jobs board and lists those runs. Auto-submit is the owner's rule in Jobs and is claimed there once per submission — never a PAGS setting. Upload source files in the Application Tailor's uploaded sources card, select the exact résumé and profile, and check readiness. Applications created before the move were migrated with the owner-triggered `migrate_legacy_applications` operation (dry run first).

### Skills and plugins

ProAgentStore publishes skills through platform-specific plugin marketplaces so users can find them from both Codex and Claude Code.

Codex:

```bash
codex plugin marketplace add ProAgentStore/platform
codex plugin add proagentstore@proagentstore
```

Claude Code:

```text
/plugin marketplace add ProAgentStore/platform
/plugin install proagentstore@proagentstore
/reload-plugins
```

See [Skill Publishing](platform-docs/skill-publishing.md) for the publishing layout, marketplace files, and dual Codex/Claude release checklist.

Public discovery pages:

- https://proagentstore.online/skills/
- https://proagentstore.online/skills/proagentstore-mcp-operator/
- https://proagentstore.online/llms.txt
- https://proagentstore.online/llms-full.txt
- https://proagentstore.online/skills.json

## Catalog agents

### Where the catalog actually lives

**The authoritative catalog is the `agents` table in D1**, read through `GET /v1/agents`. Nothing
in this repo is a mirror of it. A file in this repo is either a *source* for one catalog row or
it is not part of the catalog at all — those are different things, and conflating them is what
this section exists to prevent.

| Source | What it is | Authority |
|---|---|---|
| `agents` table in D1 | Every published agent, its capabilities, settings schema and pipelines. | **Authoritative.** Read `GET /v1/agents`, or the MCP `list_agents` tool. |
| `workers/api/migrations/*seed*.sql` | How a first-party agent gets *into* that table on a fresh database. Idempotent `INSERT OR IGNORE`. | Authoritative for the agents it seeds. Editing a seed does not change an already-seeded row — that needs a follow-up `UPDATE` migration. |
| `agents/<slug>/agent.json` | The manifest for a **Tier-0** agent whose code the platform itself builds or imports. | Source only. It does **not** create a catalog row. |
| `store/registry.json` | Dead. See below. | None. |

An agent can therefore be in the catalog with no file in this repo, and have a folder here with
no separate catalog row of its own. Both are normal.

### Tier-0 agents — the only ones with source in this repo

`agents/` holds exactly three, enforced in CI by `scripts/check-agents-allowlist.mjs`:

| Folder | Why it is Tier-0 |
|---|---|
| `agents/coder` | `agents/coder/web` is a pnpm workspace member imported by the console. |
| `agents/job-application-assistant` | Manifest for the apply agent. (Its `src/` Worker is legacy and undeployed — see that folder's README.) |
| `agents/repo-chat` | Reference source for the Repo Chat agent. |

Everything else is a standalone org repo under [ProAgentStore](https://github.com/ProAgentStore),
cloned locally to `~/dev/stores/pags/agents/<slug>/`. Adding a fourth folder here fails CI on
purpose (epic #50) — the monorepo previously accumulated ten stale vendored copies that were
never built or deployed.

### What ships today

13 agents are published. Grouped by where each one comes from:

**Seeded by a migration** — reproducible on a fresh database:

| Slug | Name | Seed | Source in repo |
|---|---|---|---|
| `coder` | Coder | `0021` | `agents/coder` |
| `repo-chat` | Repo Chat | `0032` | `agents/repo-chat` |
| `site-builder` | Small Business Website Builder | `0057` | none — fully declarative (`lib/pipelines/*.json`) |
| `coder-repo` | Repo Coder | `0063` | none — declarative capabilities |
| `coder-lead` | Coder Lead | `0063` | none — declarative capabilities |
| `local-repo-chat` | Local Repo Chat | `0066` | none — declarative capabilities |
| `tmux-operator` | tmux Operator | `0072` | none — declarative capabilities |
| `job-application-assistant` | Job Application Assistant (`JOB_APPLY`) | `0185`, `0189`, `0233` | `agents/job-application-assistant` |

**Created through the API/console by the operator** — they exist only as D1 rows, so a fresh
database will not have them. Treat this as known drift, not a design:

| Slug | Name | Notes |
|---|---|---|
| `language-buddy` | Language Buddy | Migration `0041` sets its `settingsSchema` if present; it does not create it. |
| `doc-chat` | Doc Chat | |
| `small-business-website-lead-finder` | Small Business Website Lead Finder | Standalone org repo, cloned to `pags/agents/`. |
| `lead-outreach-tj6qrr` | Lead Outreach Assistant | The middle link of the lead chain. |
| `facebook-friend-confirmer` | Facebook Friends | Browser-runtime agent. |

The three-agent lead chain is `small-business-website-lead-finder` → `lead-outreach-tj6qrr` →
`site-builder`, wired with `agent_connections` rather than code.

Publishing is gated: `PUT /v1/agents/:id` and `POST /v1/batch/bulk-visibility` both refuse to
publish a smoke-test fixture (#65, #64), which is what stopped the catalog from re-accumulating
the 16 fixtures and scaffold seeds an audit removed.

### `store/registry.json` is intentionally empty

It is the input to `store/build-details.js`, a static agent-detail-page generator. Neither is
wired to anything: `build-details.js` has no `package.json` script and no CI workflow calls it.
Agent detail pages are served dynamically at `/agents/:slug/` from `GET /v1/public/agents/:id`.
The file is kept as an empty stub so the dead generator does not crash if someone runs it. It is
**not** a public discovery artifact — for that, use `GET /v1/agents`, `store/llms.txt`, or
`store/skills.json`.

### Agents removed from this list

Earlier revisions of this README listed ten agents — `site-monitor`, `lead-qualifier`,
`content-pipeline`, `competitor-intel`, `support-escalator`, `data-analyst`, `meeting-notes`,
`seo-auditor`, `invoice-parser`, `email-drafter`. They were vendored seed copies under `agents/`,
removed in platform `main` commit `f9980a8`. None of them has a seed migration or a published
catalog row today. Do not re-add them here.

One of them survives as a lookup key, not as an agent: the seed migrations resolve the operator
account with `SELECT owner_id FROM agents WHERE slug = 'data-analyst' AND owner_id LIKE 'google:%'`.
That is a way to find the operator's user id on the production database, and it falls back to
`'system'`. It does not mean `data-analyst` is a catalog agent.

### Other capabilities

- **Two-way voice** in the **Assistant** chat and the **Coder Co-pilot** (shared `useVoice` hook) — pick **Dictation** (browser, real-time live words) or **Whisper** (OpenAI via the key proxy, most accurate) STT; browser or OpenAI TTS with a voice/speed picker; a single segmented **Chat · Tap-to-talk · Hands-free** mode control (Mute is a Hands-free sub-control; icon-only on mobile); a spoken **"repeat"** command; and per-turn **replay** of any voice message's saved recording (R2) from its speaker button — beside a **Show what was heard** toggle that compares the live dictation with the transcript that was sent, and counts the words the transcript lost. Adaptive VAD + pause/sensitivity/language settings; iOS gesture handling.
- **First-class Markdown documents** in Knowledge — create/read/edit; the agent reads and updates them via the Assistant.
- **Observability** — browser + server errors flow to a durable log (`client:voice*`, `keys-proxy`, `job-apply`, …) surfaced via MCP `list_errors`; a unified per-run timeline via `agent_events` + MCP `agent_trace`.
- **Agent-configurable work board** — one board per instance; columns are declared per agent (`capabilities.boardColumns`), one card per job, with move / retry / attempts. Driven from MCP via `instance_board`. (Replaces the old two-board / "runtime board" design.)

## Developing

### Tests — two projects, not one pool

`pnpm test` runs everything. Underneath it is split (`vitest.config.ts`):

| Project | What | How it runs |
|---|---|---|
| `unit` | ~3100 tests, pure functions and mocked I/O | parallel fork pool |
| `integration` | `packages/browser-runner/**` — a real Chrome per test over CDP, bound sockets, spawned tmux panes, real `git clone` | one file at a time, after `unit`, alone |

Ten tests in `integration` take longer than the other ~3100 combined. They are also the
only ones people see flake locally — so it is worth being precise about why.

```bash
pnpm test               # both, integration last and alone
pnpm test:unit          # the fast ~3100 — what you want in a tight loop
pnpm test:integration   # the real-browser / real-socket set
```

**These tests are sensitive to CPU availability, not to anything in the code under test.**
There is no race, no port collision, no leaked browser between files. Every failure ever
observed was `Test timed out in Nms` on code that passes whenever the machine is quiet.
Measured: the same passing browser test took 11.4s alone, 20.6s inside the suite, and 39.3s
with a second full suite running beside it. And when the box was fully saturated, the run
that failed failed in `rate-limit.test.ts`, `publish.test.ts` and `storage-tools.test.ts` —
three *pure unit* files with no browser and no socket in them. Browser tests starve first
because they are the heaviest, not because they are browser tests.

So if this flakes for you, do not weaken an assertion — look at what else is running.
CI is not affected and never has been: it executes the suite alone on a dedicated runner,
which is exactly why it is green. The split exists for the shared dev machine, and mostly
to give real-I/O tests a timeout budget sized for real I/O instead of vitest's 5s default.

If you add a test that launches a browser or binds a listening socket, put it under
`packages/browser-runner/` so it inherits that budget; `scripts/check-test-isolation.mjs`
fails CI if it lands anywhere else.

> **Orphaned Chromes.** Playwright's cleanup does not run when a test runner is SIGKILLed,
> so aborted runs leave whole browsers behind — measured on this repo's dev machine: 174
> live browser profiles, the oldest 26 hours old, ~1000 processes, load average 190. They
> are invisible and they make every later run slower, which is most of why "flaky" feels
> random. If local tests feel inexplicably slow:
> `ps ax | grep -c playwright_chromiumdev_profile`.

### Docs artifacts — what is a source and what is generated

| Artifact | Status | How to update |
|---|---|---|
| `platform-docs/*.md` | **source** | edit directly; add the page to `nav` in `zensical.toml` |
| `store/docs/**` | **generated, not committed** | `pnpm docs:build`; never hand-edit, never `git add` |
| `store/openapi.yaml` | source | edit when you add or change a route |
| `store/llms.txt`, `store/llms-full.txt` | source | edit by hand; they are what an agent reads first |
| `workers/mcp/README.md` tool table | source | add a row whenever you register a tool |
| `workers/mcp/src/tool-count.ts` | source of truth for the count | bump when you add or remove a tool |

`store/docs` is build output in the same sense as `workers/host/src/pages.ts`: both
`ci.yml` and `deploy-host.yml` run `pnpm docs:build` before anything reads it, so a
committed copy could only ever be stale — and was. Run `pnpm docs:build` once on a fresh
checkout before `pnpm test:e2e` or `node workers/host/build.js`; both read `/docs/*`.

### Drift checks

Prose is the one part of this repo that nothing else validates, so it rots quietly and
then teaches an agent something false. Two commands catch the classes that have actually
bitten us (#209, #210):

```bash
pnpm docs:drift        # nav ↔ pages, MCP tool table + count, removed commands, docs links,
                       # and (delegated) the route/spec check below
pnpm openapi:coverage  # every Hono route is documented or explicitly excluded, and every
                       # documented path resolves to a real handler
```

Both run in CI. When one fails it names the file and the number it expected — fix the docs,
or fix the code they describe, but do not silence a check without moving the thing it was
watching. Deliberately-undocumented routes go in the `EXCLUSIONS` array in
`scripts/openapi-coverage.mjs`, each with a reason.

**When you add a route**, update `store/openapi.yaml` (or add an exclusion).
**When you add an MCP tool**, add its row to `workers/mcp/README.md` and bump
`workers/mcp/src/tool-count.ts` — `index.test.ts` asserts that constant against a real
registration run, and `/health` plus three docs quote it.
**When you add a docs page**, add it to `nav` in `zensical.toml`.

### Quality scan (VCQA)

```bash
pnpm vcqa              # the canonical score: pinned CLI, --skip-tests, repo root
```

Two things in that one line are load-bearing.

**It builds the SDK first**, for the same reason `pnpm typecheck` does: the console and
the agent UIs import `@proagentstore/sdk` as built `dist`, so on a checkout that has not
built it, `tsc` reports "Cannot find module '@proagentstore/sdk/client'" across three
packages. VCQA's `types` check shells out to `tsc` and scores that **0/100**. Measured
here: `types` 0 → 100 and the composite 65 → 71, from `pnpm --filter @proagentstore/sdk
build` alone, with no source change. That is exactly what #288 reported as "typecheck
fails" — an unbuilt dist, not broken code. Without the prefix this command manufactures
that false alarm on every fresh checkout.

**`--skip-tests` is deliberate** and is what the score is quoted against. VCQA's `testing`
check otherwise executes the suite itself, which here means the `integration` project —
real Chromes over CDP, bound sockets, a real `git clone` — inside a scan that already
runs ~35 other checks. `pnpm test` is how you run the tests; this command measures
everything else. The CLI version is pinned in the script so two people comparing scores
are comparing the same scanner.

**Three files decide what the scan sees, and they are not interchangeable.**

| File | Applies to | Why it can't be merged into the others |
|---|---|---|
| `.vcqa.json` | VCQA's own file walker | `ignore` patterns, read by the in-process runners |
| `.gitleaks.toml` | the `secrets` check | `gitleaks` is a **subprocess**; `.vcqa.json` never reaches it |
| `biome.json` | the `lint` check and `pnpm lint` | Biome resolves its own config before any ignore list applies |

That split is the whole point, and it is why the obvious one-file fix does not work.
Measured at the repo root on 2026-08-06, on a machine with live agent worktrees:

- **`pnpm lint` was not noisy, it was dead.** Biome refuses to start when it finds a
  nested *root* config below the root config it loaded — and `.claude/worktrees/<agent>/`
  contains a copy of this repo's `biome.json`. It exited 1 with "Found a nested root
  configuration" and linted nothing. Fixed by `!.claude` in `files.includes` — and it has
  to be spelled that way. Every neighbouring entry is `!**/x`, but `!**/.claude` matches an
  *ancestor* when you are working inside a worktree (which lives under `.claude/`), so it
  excludes the whole checkout from itself: "Checked 0 files", exit 0. Lint reporting
  success having read nothing is worse than the crash. `!.claude` is resolved against the
  config root; verified at 891 files from the repo root and 807 from inside a worktree.
- **462 gitleaks findings, 451 of them (97.6%) from `.claude/worktrees/**`** — the same
  three files re-reported once per agent session, 338 MB scanned in 25.4s. `secrets`
  scored 25/100, the worst check in the report, almost entirely on duplication. With
  `.gitleaks.toml`: 11 findings, 17.5 MB, 1.7s. Those 11 are real paths in real source
  and are deliberately left visible.

**Lint is a gate, and every tree is now in it (#326).** Getting `pnpm lint` to *run* still
left every rule advisory — it was in no workflow, which is how 300 findings accumulated
without ever being a regression anyone was told about. `ci.yml` runs `pnpm exec biome
check --error-on-warnings packages workers store agents/coder`, all measured at 0 errors
**and** 0 warnings. `--error-on-warnings` because every finding those trees ever had was a
warning, so a gate that ignored warnings would protect nothing; `pnpm exec` rather than
`npx` so it is the pinned Biome and a new upstream rule cannot redden a green `main`
without a commit here.

The step began on `packages` + `workers/mcp` only, because a gate can be turned on only
where the count is already zero. The rest arrived on 2026-08-07: `workers/api`'s last
finding was one `useOptionalChain`, and the `any` debt that looked much larger was all 184
in `*.test.ts`, which this repo's tsconfig excludes — so it had never been typechecked
either. `workers` now covers api, host and mcp, so a NEW worker is in the gate from its
first commit rather than accruing a backlog nobody is told about. **A new tree must arrive
at zero or arrive with its own step; do not widen early and reach for `continue-on-error`,
which is this step with the teeth removed.**

**What is deliberately still in scope.** `agents/coder` and `agents/job-application-assistant`
are Tier-0 — pnpm workspace members that CI typechecks and builds — so they are scanned.
The inert vendored seed copies that used to sit beside them were deleted on 2026-08-01
(`f9980a8`) and `scripts/check-agents-allowlist.mjs` keeps them out; there is nothing
stale under `agents/` left to exclude, and an `agents/**` ignore would now only hide
shipping code. `scripts/check-qa-config.mjs` fails CI if one is added.

**Before you add an ignore pattern**, note that VCQA is not a glob engine. It understands
`prefix/**`, `*suffix`, and a plain path prefix — nothing else. `**/dist/**` reads as
correct, matches nothing, and fails silently; VCQA already excludes `dist` (and
`node_modules`, `.claude`, `coverage`, …) by directory name at any depth, so most patterns
you reach for are already covered. The guard rejects a pattern that can never fire.

## Part of the FreeStore ecosystem

| Store | URL | Product |
|---|---|---|
| FreeAppStore | freeappstore.online | PWA apps |
| FreeGameStore | freegamestore.online | Browser games |
| FreeWebStore | freewebstore.online | AI-built sites |
| FreeAgentStore | freeagentstore.online | Browser AI tools |
| ProAppStore | proappstore.online | Paid apps |
| **ProAgentStore** | **proagentstore.online** | **Server AI agents** |

## License

MIT
<!-- Verification timestamp: 2026-09-19T06:53:16Z — throwaway comment for issue #818 auto-close test -->
