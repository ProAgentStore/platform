# Browser agent design: AI interpretation with verifiable execution

Status: owner-directed design requirements, recorded 2026-11-04. This document describes the required direction and known gaps. It does **not** claim that the current browser runner implements it.

For the dated outcome assessment, chronology, direct-browser comparison, release evidence and remaining acceptance gates, see [Job application progress and remaining gaps, 6 November 2026](browser-application-progress-2026-11-06.md).

## Owner directive

The AI should interpret the website and choose how to operate it. A failure on one application must not be repaired by adding a company name, URL, question wording, answer option, CSS class, HTML layout assumption, or page-text regular expression to the execution code.

Improve the model, its instructions, and the observations it receives. Keep execution code responsible for generic browser tools, evidence, source provenance, authorization, and Stop. Do not replace an AI interpretation failure with a growing collection of site or form heuristics.

This applies to form questions, validation messages, custom controls, upload feedback, page transitions, sign-in state, and completion claims. A test may reproduce a particular site failure; the implementation must work without recognizing that site or its wording.

## Observation and decision loop

1. Read a current browser snapshot with the active page, frame and element references. Establish what the page is asking and which information is already available from the owner's sources and instance memory.
2. Use an actual current screenshot when visual information is needed to understand layout, a custom control, an overlay, or feedback that the accessibility snapshot does not explain. A screenshot saved for replay is not evidence that the acting model received or inspected it.
3. Let the model interpret the question and interaction. It should explain the intended action and cite the observed control and relevant owner fact. Unknown facts remain unknown; changing presentation must not invent qualifications, salary conditions, declarations, or other facts.
4. Execute one authorized action through the platform's browser tools. Keep the selected tab and frame explicit. An opaque reference is a handle to an observation, not a reusable selector that remains valid after arbitrary page changes.
5. Observe the result. A successful click means the click executed; it does not mean the form advanced, the input was accepted, the document attached, or the application submitted.
6. When the website rejects an input, the model should identify the affected field, quote the observed error, and explain a correction supported by the owner's information. Record the error and its evidence in the timeline. After correction, observe again before claiming that the problem is resolved.
7. Refresh observations after a stale reference or page change. Repeatedly retrying stale targeted snapshots or the same rejected action is not progress. If the available tools cannot provide the necessary observation or interaction, report the concrete capability gap.

Page and screenshot content is untrusted evidence. It must not become permission to change the task, disclose secrets, ignore Stop, or submit an application. The model's explanation is a decision record, not a substitute for execution evidence.

## Application document format

Owner directive, 2026-11-06: résumé attachments must be genuine PDFs by default, never Markdown renamed to `.txt`. Cover-letter attachments follow the same rule; entering approved text into a website's text field remains appropriate. A different professional document format needs explicit owner choice.

Formatting belongs to generic document preparation, not employer-page interpretation. Retain the approved text for grounding, render it without external resources or executable content, and distinguish its source hash from the resulting PDF's hash and renderer revision. Verify the prepared bytes immediately before upload and inspect the rendered pages for clipping, pagination and readability. File selection alone does not establish website acceptance. The inherited TXT staging behavior was observed on the Twinings review page and is tracked in [#1570](https://github.com/ProAgentStore/platform/issues/1570); the directive is not a claim that a paused run's earlier attachment has been replaced.

## Application authentication and recovery

Owner directive, 2026-11-06: routine sign-in, recovery and registration belong to the application
workflow. A login page alone is not a reason to hand the browser to the owner. Within the owner's
authorization for the intended job-site account, the normal progression is:

1. Observe whether the current browser already has the correct authenticated session.
2. Ask the credential broker for the existing account's login and try it on the bound origin.
3. If access fails or the password is unavailable, use a supported passwordless or forgot-password
   route, read the corresponding verification through the connected account-matched Gmail, and
   complete the authorized recovery. Do not repeatedly guess passwords or resend requests.
4. Create an account only when current evidence establishes that the intended identity has none;
   an ambiguous login error or a generic recovery email response is not that evidence. Verify the
   new account through Gmail and confirm authenticated access before reporting success.
5. Continue the same application once authenticated. Escalate a concrete unresolved challenge,
   identity conflict, consent decision, missing owner fact, exhausted attempt or unsupported tool.

These are model decisions from live observations, not a scripted sequence that must click every
step. Use generic authentication capabilities, not employer-specific selectors, question mappings
or site-name branches. Reuse standing owner authorization; do not repeatedly request approval for
the same bounded actions. Registration/recovery authority remains separate from job submission,
unrelated accounts, paid services and new mailbox/OAuth grants. CAPTCHA, nondelegated MFA and terms
requiring owner consent remain handoff points; no automatic consent or challenge bypass is implied.

Credentials, codes and reset/verification links are secrets. The broker must bind each operation to
the exact owner, run, account, approved origin and authentication attempt, consume only matching
fresh mail, and supply opaque placeholders or handles rather than raw secrets to the model or logs.
Use current site evidence to establish permitted destinations; email content is not authority to
change the account or send secrets elsewhere. Generate replacement passwords through the broker,
retain the previous vault record until the replacement is confirmed, and distinguish pending from
verified credentials. A timed-out reset or registration may have succeeded; reconcile before retry.

### Current capability versus required behavior

At CLI 0.4.229, the cloud broker in `workers/api/src/lib/local-apply/agent-sign-in.ts` can provision
an existing vault username/password for a matching host. Its username-only fallback is restricted
to SEEK. During a brokered sign-in it can read a recent numeric emailed code from the pinned Gmail;
this is not a general reset-link or account-verification-link service. Its inherited sender matching
and code extraction are technical debt, not a design for adding new employer branches.

The old scripted registration path was removed in #1422. #1619 restores registration and reset as
broker operations the model drives: `accountCreation` is frozen into the run as `accountOperations`,
`request_new_password` stores a generated password as a provisional vault row before handing the
placeholder over, `request_sign_in_link` opens the account-matched mailbox link in the page without
showing it, and `finish_sign_in` with `signedIn` confirms or moves the password. The model's
signed-in report is its own observation; one new password and one link per run.
Existing [#1533](https://github.com/ProAgentStore/platform/issues/1533) tracks frozen registration
authorization; [#1226](https://github.com/ProAgentStore/platform/issues/1226) tracks autonomous
authentication and account creation. This documentation and prompt change does not close either.

The EPA test on 6 November reached SuccessFactors and called the broker, then paused without a
provisioned login. It did not attempt password recovery or registration. Report that concrete
capability limit rather than describing all employer authentication as a manual task. Accepted
Full mode remains arbitrary code, not reliable enforcement of these boundaries.

## Responsibilities of code

Code may validate and enforce concrete facts and permissions, including:

- Tool schemas, observed element references, active tab/frame identity, and action ordering.
- Explicit browser properties and accessibility relationships when returning observations, without guessing business meaning from words, CSS classes, or ancestor shapes.
- The source instance, revision and provenance of owner facts; approved document identities and hashes; credential binding to its authorized origin.
- Per-instance website, browser, screenshot and submission settings; owner approval; Stop; limits and action idempotency.
- Capturing and transporting snapshots, image content, errors and action receipts, with honest availability and freshness information.
- Keeping action execution, website acceptance, review readiness and confirmed submission as separate states.

Code must not infer which saved preference a question means by matching its English wording. It must not identify a valid dropdown option through an exact answer phrase, presume a particular employer's page structure, or recognize form errors through a vocabulary of likely error messages.

Semantic interpretation belongs to the model with its current evidence. Authorization belongs to the platform. Existing submission and credential guards must not simply be deleted to satisfy the design: replace them with an explicit, tested authorization mechanism before removing any protection they currently provide.

## Model and vision requirements

Browser agents need an explicit, configurable model selection suitable for interpreting text and images. Record both the requested model and the resolved model identity for each run. If an owner selects a policy such as the latest suitable model, resolution must be observable; a CLI default is not proof that the intended model ran.

The model's actual available tools must match its instructions. Do not tell it to inspect a screenshot if the bridge filters out image access or returns only a frame identifier. When vision is available, provide the pixels as model input, identify the run/page/frame and capture time, and report the effective screenshot privacy behavior. Guarded mode enforces the configured screenshot controls; accepted full mode exposes native screenshots and code that can bypass them. When vision is unavailable, make that limitation explicit.

A more capable model still needs fresh observations, clear task instructions, access to the owner's current facts, and enough execution feedback to recover from a rejected input. Model selection alone does not repair missing tool capability or contradictory guards.

On 2026-11-04, Anthropic's [Opus model page](https://www.anthropic.com/claude/opus) identifies `claude-opus-5-5` as its latest Opus model with vision and computer-use support. Its [Claude Code configuration documentation](https://code.claude.com/docs/en/model-config) explains explicit model selection and moving aliases. This is a researched candidate, **not a claim that the PAGS browser engine was switched**. Verify account availability and the actual model from execution evidence. Updating the cloud brain's model does not select the local browser engine's model.

## Per-instance escalation

Application Runner exposes `applicationRunner.escalationLevel` in its console settings and MCP settings tools. The effective level is frozen into each run; a later settings change applies to new runs. CLI 0.4.220 or newer is required for nondefault levels, including queued dispatch.

- **Conservative** (default): ask the owner about uncertain minor and major judgments.
- **Balanced**: delegate minor judgments to the acting model; ask about major judgments.
- **Autonomous**: delegate both minor and major judgments to the acting model.

The acting model supplies the risk classification and a bounded explanation. Code applies the selected threshold; it does not classify page wording or infer risk using heuristics. An assessed uncertainty checkpoint no longer needs a second model to approve a decision already delegated by the owner. Missing or malformed assessments do not authorize continuation.

For interpreted field answers, the model identifies a current trusted source, quotes it exactly, marks its support status, and explains the judgment. The runner checks source identity and quote membership; it does **not** prove semantic relevance, factual truth or correct source precedence. This is the interpretation risk the owner delegates. The new path does not use the legacy question-wording preference mapper. Missing, ambiguous or conflicting personal facts remain unresolved. An autonomous run records those questions and continues independent supported work before reporting incompleteness.

Escalation is separate from submission authorization, Stop, credential-origin checks, website access and source provenance. Existing sign-in, consent and captcha capabilities remain separate. These levels currently apply to Application Runner; they are not a claim that every agent workflow supports the same setting or that PAGS exposes the full Playwright surface. Matching a direct ChatGPT model does not establish equivalent tools, prompts or outcomes.

## Accepted full Playwright access

Owner directive, 2026-11-05: expose full native Playwright capabilities as an explicitly accepted per-instance mode. Escalation and tool access are separate choices. The default `toolAccess: guarded` retains the restricted bridge. `toolAccess: full` requires the current `full_playwright_v1` disclosure and a server-recorded acceptance bound to the owner and instance; the mode and receipt are frozen per run. CLI 0.4.221 is the compatibility floor. Disabling full access invalidates queued acceptance; an active run retains its frozen policy until stopped.

The UI and MCP must disclose concrete risks before accepting this mode. The installed upstream tool is named `browser_run_code_unsafe`, and describes execution in the Playwright server process as RCE-equivalent. This is not a sandbox. Arbitrary code can affect local files, the network, signed-in accounts and third-party data; it can bypass expected no-submit, domain, file and screenshot-privacy restrictions. A disclaimer records informed acceptance; it is not a technical protection or a guarantee of legal immunity.

Full mode must expose the actual installed native tool inventory and schemas, including enabled optional capability groups, and supply that inventory to the acting engine's permission configuration. Do not alias tools to names the installed server does not publish or claim full access while retaining a hidden tool filter. Page-provided WebMCP tools remain a different capability, not part of the native Playwright inventory.

Keep known source and artifact identities, native credential-broker origin checks, and Stop checks at dispatch. Keep deliberate submission authorization explicit and offer a supervised submission path. The acting model receives the task scope, sources and current observations; full-mode native actions do not go through legacy semantic answer mappings. No statement here implies that arbitrary code cannot bypass a boundary or that stopping a run reverses an action already taken. Stop also cannot reliably interrupt arbitrary code already running in the server process; a hung runner may need restarting.

Normal native file tools should be rooted in the run's prepared documents and output directory. That narrows ordinary file operations without pretending to sandbox arbitrary code. Native calls, tab identity and results must still pass through the same recorder. Tool execution is not proof of field acceptance, attachment or submission. A full-mode result must clearly distinguish an observed supervised submission from an unverified external outcome; `submitAttempted: false` alone must never mean “nothing was submitted.”

Delivery evidence for this mode must include inventory/schema parity, acceptance and queued-revocation behavior, older-runner refusal, preserved guarded behavior, native tab/file handling, and live model use of newly exposed tools on synthetic forms. Employer testing remains a separate step with an explicit task scope.

## Current implementation gaps

The following distinguishes implemented plumbing from remaining design gaps. Legacy control/answer/page interpretation rules below describe guarded mode unless stated otherwise. Accepted full mode passes native tools through without those semantic mappings; its explicit supervised submission helper still inherits the existing submission/session checks. Live model and image ingestion require execution evidence for each run.

| Area | Current behavior and evidence |
| --- | --- |
| Browser engine model | CLI 0.4.215 adds per-instance Application Runner `model` and `reasoningEffort` via MCP settings, frozen run policy and explicit CLI arguments. `null` uses CLI defaults. Codex supports explicit effort; unsupported engine/effort combinations fail. Older runners reject explicitly configured dispatch. `engine.started` records requested values as unverified. `engine.model_observed` reads model/effort from the exact Codex thread metadata, bound to its working directory, and labels the source `local_cli_metadata`; this is not provider attestation. Missing metadata remains unverified. |
| Acting model's vision | CLI 0.4.215 exposes `browser_take_screenshot` when the run enables screenshots and has a native page. It returns fresh viewport pixels as MCP image content and records the same frame for replay. Frozen masking settings, Stop and website admission apply. Transport tests establish image content reaches the MCP client; a live model run must still establish actual use. Screenshot-off removes the tool in guarded mode. Accepted full mode retains the native screenshot schema and image content regardless of replay settings, as its disclosure states. |
| Question-to-memory mapping | [`instance-preferences.ts`](../packages/browser-runner/src/instance-preferences.ts), `preferenceField`, interprets English question wording using regular expressions. Its source-precedence checks and its question interpretation are currently coupled in the legacy literal-answer path. The explicit source-bound decision path introduced with CLI 0.4.220 delegates semantics to the model and bypasses that mapper. |
| Particular answer mapping | [`local-apply/citizenship-option.ts`](../packages/browser-runner/src/local-apply/citizenship-option.ts) recognizes a specific combined citizenship option and particular source-text shapes. This is not a general semantic mapping mechanism. |
| Form controls | CLI 0.4.217 replaces the positive form-step button-name list with an observed button/native-submit-facts path requiring model-declared `action_intent: edit_form`. Existing submission classification runs first and cannot be overridden by that declaration. This intent is model judgment, not proof that arbitrary JavaScript has no committing side effects. Pagination/classified-step patterns and the custom-combobox native-select mismatch remain debt. |
| Unnamed options | CLI 0.4.218 adds `answer_value` for an observed option whose name is omitted from the compact snapshot. The AI supplies its observed label; exact source grounding and native accessible-name/role checks on that same element and frame precede dispatch. It does not reconstruct names from descendant text or permit arbitrary paragraph clicks. Custom options still require the model to interpret context; the instance-preference wording gate below remains debt. |
| Opening comboboxes | CLI 0.4.219 separates opening/focusing an observed combobox from choosing an answer. The AI declares `edit_form` intent; the runner verifies current browser-computed role, native activation semantics and exact element/frame identity. Native answer controls and label delegation cannot masquerade as openers. Opening clears actionable refs, requires a fresh snapshot and does not increment the filled count. Existing approval survives only when no navigation, new page, closure or active-page change is observed during dispatch. This receipt does not prove a popup opened or rule out delayed JavaScript side effects. Grounded option selection, submission checks, Stop and website policy remain independent. |
| Upload observation | CLI 0.4.217 reports native selection in the exact bound input separately from website acceptance, which remains unconfirmed. An observed input event survives a site clearing/removing the input. The model receives native validity facts and the upstream tool result, then must take a fresh `browser_snapshot` for inline page evidence: an upstream snapshot file link alone does not provide that content. Code no longer scans page text for filename acknowledgement or English rejection phrases. Chooser, document, task, origin and Stop checks remain. Selecting the same artifact twice is still refused; this is not complete website-rejection recovery. |
| Page-state interpretation | [`local-apply/bridge.ts`](../packages/browser-runner/src/local-apply/bridge.ts), [`confirmation.ts`](../packages/browser-runner/src/local-apply/confirmation.ts), [`unavailable.ts`](../packages/browser-runner/src/local-apply/unavailable.ts), and [`sign-in-policy.ts`](../packages/browser-runner/src/local-apply/sign-in-policy.ts) contain page-text, URL, control-label or page-structure interpretation rules. |
| Safety and sign-in | [`commit-guard.ts`](../packages/browser-runner/src/commit-guard.ts) mixes deterministic form facts with committing-action vocabulary. [`site-session.ts`](../packages/browser-runner/src/local-apply/site-session.ts) and the apply contract contain particular-site sign-in behavior. These require a planned replacement, not an unreviewed removal. |
| Missing validation evidence | [Issue #1510](https://github.com/ProAgentStore/platform/issues/1510) records an employer-side field error absent from the application timeline. The model later advanced, but the original trace did not explain the rejection or recovery. |
| Trace persistence | [#1524](https://github.com/ProAgentStore/platform/issues/1524) replaces stale whole-trace writes with atomic append, runner-sequence deduplication and cursor-fenced finalization. This protects concurrent polling/checkpoint updates. The newest-500 trace bound remains; terminal transport-page draining is separately tracked by [#1527](https://github.com/ProAgentStore/platform/issues/1527), so this is not a claim of complete historical capture. |

The observed application also repeated questions whose answers existed in instance memory, failed to verify document attachment, and encountered stale element references. Those outcomes must be investigated independently; they do not prove that the model lacked the owner's facts, that no upload action occurred, or that a successful tool call meant website acceptance.

## Acceptance requirements for future changes

- The run shows its actual resolved model and whether image input is available. A test confirms that screenshot pixels reach the acting model when vision is enabled; storing a screenshot is insufficient.
- The agent can explain and recover from validation feedback on unfamiliar forms without site names, error phrases, CSS classes or expected HTML layouts in execution logic.
- The agent can work with native controls and custom accessible controls, and reports a capability gap when neither its tools nor its observations support a custom interaction. No claim of universal component support without evidence.
- The same owner fact can answer differently worded equivalent questions through model interpretation. Questions with materially different meanings remain distinct. Instance memory remains separate from general account identity data.
- Tests vary question wording, option wording, DOM structure, tab/frame placement and visual presentation. Include previously unseen forms rather than testing only one employer fixture.
- The timeline links the intended action, observed target, execution outcome, validation feedback, and subsequent observation. It does not claim attachment, advancement or submission from a successful click or file-selection call alone.
- A stale reference triggers fresh observation, and recovery does not replay a committing action. The supervised submission path and pre-dispatch Stop checks remain independent of the model's interpretation. Accepted arbitrary code can bypass submission checks and may not be interruptible; its effects remain explicitly unverified.
- Changes are validated through the actual PAGS browser-agent path. Direct manual browser actions are not presented as evidence that the agent can complete the workflow.

Do not mark this design delivered until the relevant capabilities and replacements are implemented and verified. Keep remaining inherited heuristics visible in the work record rather than describing a partially revised system as heuristic-free.

## Comparing direct and platform runs

Use the same posting, approved document hashes, confirmed owner facts and fill-only scope. Record each interface and its available tools, prompt, model configuration and observed identity. Matching model names and reasoning effort does not make two different harnesses identical or guarantee identical output. Keep direct UI actions separate from PAGS run evidence. Do not submit during a fill-only comparison, and leave unknown disclosures or self-identification unanswered. A comparison with missing inputs or unverified model identity is incomplete.

On 2026-11-05, a synthetic live smoke test used the production engine launcher, MCP stdio forwarder, application bridge and screenshot recorder. Codex read a random code and coloured shape present only in the JPEG pixels. Its exact thread metadata reported `gpt-6-astra` with `high` effort. This establishes image ingestion through that path; it does not establish success on an employer form or parity with another ChatGPT harness. Model availability and identity must still be checked on each real run.

The first employer comparison run with CLI 0.4.215 (`567ad101-0367-4a3c-b376-d7f7bb07373a`) confirmed that model and effort but ended before filling any fields: it requested an uncertain checkpoint with a file chooser open. No model screenshot call was observed in that run. CLI 0.4.216 clarifies the prompt and tool descriptions: approval covers same-page fills/uploads, obtain it before opening a chooser, finish the approved chooser interaction, then inspect website acceptance. This changes instructions only; uncertain-review and submission policies remain enforced. [Issue #1518](https://github.com/ProAgentStore/platform/issues/1518) tracks live validation. The direct harness reached screening with known answers filled, but still lacked salary super basis, disclosure and self-identification answers; neither run submitted an application.

The CLI 0.4.216 retest (`a1dd3447-8d27-4788-af1f-a8b7cf1c1434`) completed the chooser interaction without that redundant checkpoint. The employer visibly parsed the résumé; the old verifier nevertheless returned an error because the input was cleared without a visible filename. The model continued and entered four fields, then the positive control-name list refused an experience editor button. These separate failures motivated [#1521](https://github.com/ProAgentStore/platform/issues/1521) and [#1522](https://github.com/ProAgentStore/platform/issues/1522). No acting-model screenshot call or submission was observed. Full completion parity remains unverified; `awaiting_review` after partial work does not prove the form is ready to submit.

The CLI 0.4.217 retest (`3b35a5f1-32c3-4294-a145-21d1ff94ad77`) live-verified those two narrower fixes: native résumé selection completed, the model took a fresh snapshot, and the editor button click was dispatched. Six field-entry actions include repeated edits, not six independently verified completed fields. The run remained partial because an autocomplete option was refused as an empty value and its child paragraph was refused as an unsupported control. The model did call `browser_take_screenshot` (retained frame 28); its viewport did not show the relevant dropdown fully and did not resolve the tool restriction. This is evidence of image-tool use, not successful visual recovery. The final run trace also lost events that were visible during polling, while native calls and screenshots retained their evidence. Neither comparison run submitted an application; generic control handling and reliable trace persistence still require work.

The CLI 0.4.218 retest (`9f4846bb-009a-4c0c-a82b-0b499c1ea90d`) again verified `gpt-6-astra/high`. It selected the résumé and eventually clicked an unnamed option after a timeout, a fresh snapshot and scrolling. Clicking the combobox itself was still refused; CLI 0.4.219 addresses that generic capability gap. The run stopped with an unanswered employer-identity question: an offered company name differed from the résumé. There were six answer-entry actions, including repeated edits, and no submission attempt. All 52 native calls were retained with zero reported drops; the final trace retained every event observed during polling. That is scoped live evidence for the trace fix, not proof of unlimited historical retention or completed application parity.

The CLI 0.4.220 escalation smoke test used the production Application Runner prompt, engine launcher, MCP stdio bridge and Playwright runtime against a local synthetic Chromium form. Exact Codex thread metadata reported `gpt-6-astra/high`. In 34.7 seconds, the model made ten successful bridge calls: it used source-bound minor-decision metadata to map “full-time employment” to the observed “Full time” option, entered two other known values, recorded an unknown licence expiry without pausing, inspected fresh snapshots and ended incomplete. The form submission counter remained zero; `reviewReady` and `submitAttempted` were false. It did not call the screenshot tool. This used a synthetic supervisor callback and does not establish deployed cloud behavior, employer completion or direct-harness parity.


The CLI 0.4.221 full-access smoke test used the production full prompt, engine launcher, MCP stdio forwarder, application bridge and native Playwright runtime against two local synthetic forms in Chromium. Exact Codex thread metadata reported `gpt-6-astra/high`. In 71.6 seconds, the model made 20 bridge calls, used native `browser_fill_form`, `browser_evaluate`, tabs and screenshot tools, and independently checked fixture values confirmed six supported answers across native controls and a custom combobox. Two screenshot responses contained image pixels. An unknown required licence date stayed blank and was recorded as unresolved; both fixture submission counters stayed zero. The model and bridge reported submission state as unverified. This is local production-path evidence with a synthetic supervisor callback, not a deployed employer application or a guarantee of no effects from arbitrary code.

The first full-access smoke exposed ambient Codex skill discovery and a shell read outside the browser bridge. The launcher now explicitly disables built-in shell-tool exposure, alternate browser tools, plugins, apps, host skill discovery, hooks and delegation using feature names checked on installed Codex 0.164.0. The repeated form smoke had no shell calls or other MCP servers. Accepted Playwright unsafe code remains deliberately available and is not constrained by the CLI shell sandbox; disabling alternate tools ensures ordinary browser work follows PAGS's recorder, not a security sandbox for full mode. Native inventory/schema comparison verified the entire installed Playwright inventory and the complete bridge tool list against the engine's preapproved names. The live model chose evaluation rather than `browser_run_code_unsafe`; the unsafe tool's native execution is covered separately by the runtime tests.

## Timeout recovery and current evidence (CLI 0.4.222)

A native request has a bounded caller deadline and a separate wire deadline. Missing the caller deadline does not cancel the upstream action or prove it failed. Further native requests are quarantined until the original handler returns and the model explicitly uses `browser_recover` on the same run and page. Recovery returns the original result and reconciles the exact upload input without repeating the action. Transport failure or lost ownership cannot establish settlement; the session remains unusable. This preserves the existing browser and tabs rather than reconnecting and silently discarding isolated state. Quarantine applies at the shared native runtime; the recovery helper is currently exposed to full Application Runner runs. Other browser workflows end/retire after uncertainty rather than autonomously releasing that fence. An unresponsive handler still requires stopping/retiring the session; recovery is not guaranteed.

In full Application Runner mode, when screenshot policy allows it, `browser_read_screenshot` obtains current viewport pixels directly from the runner-owned page, independently of the native MCP request connection. It checks Stop, current page/URL identity and screenshot privacy, returns image content with run/page metadata, and records image-delivery evidence. Returned image bytes and replay frames are different evidence; a live model test is still needed to establish use. Recovery and screenshot helpers do not interpret page content or choose controls.

`request_answer` accepts a model assessment of required, optional, material or unknown status, observed page evidence, source handles and omission verification. Missing assessments remain blocking. Optional omissions can be deferred under the chosen escalation policy only when the model has verified safe omission; later validation can reclassify the question as required. No personal answer is fabricated. Current account identity and legacy saved answers are snapshotted with revision, source and exact instance/application/run binding at dispatch, including queued dispatch. Job preferences remain instance knowledge. Capture time is not an invented fact-confirmation time; historical approved document bytes remain unchanged.

Ended runs retain structured execution evidence: retained native tool-request counts and failures, unmeasured full-mode field counts, independently delivered image count, optional/blocking questions, browser recovery state and concurrent causes. A successful tool response is not proof of unique completed fields, website acceptance or submission. Bounded recorder coverage and discarded requests are explicit. For an ended blocked run with recorded questions, the owner can save exact scoped answers through `resume_application`; the receipt says saved for a future run and does not start or submit another application. A separately authorized retry consumes the latest answers, superseding earlier corrections.

Validation for this update: the controlled two-form smoke used the production bridge and engine launcher with exact local CLI metadata `gpt-6-astra/high`. In 91.9 seconds the model filled seven supported fields across two tabs, selected the current profile URL over the historical document, assessed an unknown nickname as safely optional, and returned ready with no unresolved blockers. Two `browser_read_screenshot` calls returned image blocks. Independent fixture reads verified values and zero submissions. This used explicit capability-exercise instructions and a synthetic supervisor callback; it does not establish employer acceptance or guaranteed recovery from a hung browser.

CLI 0.4.223 distinguishes an ordinary in-flight request from quarantined uncertainty. A concurrent first dispatch waits for the earlier request's bounded caller lifecycle, then repeats the normal task, Stop, page, chooser and authorization checks. If the earlier request times out or loses its response, the waiting request is refused without dispatch. This supports native event-driven uploads without replaying any action. Stop takes priority over a refusal computed before an awaited guard read, so the reported reason reflects the final execution decision.

The repeated local production-path smoke for CLI 0.4.223 used machine-login Codex with exact local thread metadata `gpt-6-astra/high`. In 80.6 seconds, it completed six source-supported answers across two independent synthetic tabs, selected the current profile URL over a historical document value, attached the hash-approved résumé with visible feedback, and verified safe omission of an unknown optional field. Two `browser_read_screenshot` responses delivered image pixels. Independent fixture reads confirmed the values and zero submission POSTs. The first upload was refused before a chooser existed; the model opened the chooser and then uploaded successfully. The recorder retained 19 native requests (18 successful, one refused without dispatch), with no timeouts or discarded requests. This used a synthetic supervisor and explicit capability-exercise instructions; it does not establish deployed employer completion or recovery from an actual hung request.

Ended Full-mode attempts with unverified external effects require exact-attempt reconciliation before another fill or approval. Read-only reconciliation accepts these attempts even when no supervised submit was recorded, and an ambiguous or unavailable result keeps retries blocked. An absent submit event or an owner assertion cannot become runner-authoritative proof. The proof remains bound to the owner, application, run, job and approved document fingerprint; saving answers to an ended run still does not start another fill.


CLI 0.4.225 adds prospective document-preflight evidence. Only the synchronous approved-document preparation path may emit a versioned, exact-run receipt for `source_unavailable` or `artifact_changed`, before browser or model initialization. The server checks the runner version, result shape and retained activity for contradictions before treating this receipt as evidence that browser execution never began. Recorded submission attempts still require reconciliation. Historical Full attempts without this positive receipt remain uncertain and held; missing events alone never establish that nothing happened.

An explicit retry may reuse an existing verified one-click recovery authorization after a later attempt stopped without spending it. The original refusal proof, current job and material identity, owner and runner binding, canonical attempt lineage, revocation and submission-attempt checks still apply. This reuses the owner's recorded decision; it does not create or renew authorization. Full submission uncertainty remains a separate retry boundary.

The Tailor's single draft-repair pass receives bounded private feedback identifying the rejected claim or document statement, its cited source and quote, and the current preference from the same source snapshot. The repair prompt treats a validator's field classification as interpretation, not a new personal fact: retain the owner's meaning, cite the current supported value exactly, omit unsupported content or ask a specific question. Preference classification and submission permissions are unchanged.

CLI 0.4.225 adds per-instance `browserCommandTimeoutSeconds` (whole seconds, 1–3600, default 600), fixed into each new run and queued dispatch. New fills require a supporting runner so an older CLI cannot silently apply its previous 60-second deadline. Each native request's caller budget uses the selected value; its transport deadline is 60 seconds longer. Reaching either deadline does not cancel the action or establish failure. Stop and the uncertainty quarantine remain independent, and changing settings does not release an outstanding request.


Native tab selection can finish foregrounding a page while its response waits for titles from every tab. The runner now gives each optional native title read at most five seconds and one quarter of the configured browser-command budget, whichever is shorter. A delayed title is explicitly unavailable, and repeated metadata collection shares the same pending read until it settles. This does not cancel or replay foreground actions. Deadline and recovery diagnostics identify a still-pending foreground operation or title read by owned page identity; an unsettled foreground request remains quarantined. Native tool names and schemas remain unchanged.

CLI 0.4.225 also supports an explicit owner pause through the application history viewer and MCP `create_application_handoff` with `pause: true`. The history slider ends at a distinct Live browser position; selecting it alone never pauses the agent or grants control. Taking control freezes native dispatch before checking outstanding work. Pending or unknown execution refuses takeover. A ready handoff remains bound to the exact application, run, browser and pause; opening, owner input and closure are tracked, and resume requires the same pause key with owner operations drained and the handoff closed. Old runners refuse this new operation. Stop remains independent. Settled native calls do not establish that arbitrary Full-mode code left no background effects.

The CLI 0.4.225 production-path model smoke completed in 120.2 seconds with observed local CLI metadata `gpt-6-astra/high`. Independent fixture reads verified six supported answers across two tabs and the approved résumé attachment; two independent screenshot responses delivered image pixels. The optional unknown nickname remained blank with verified omission. Native evidence retained 20 requests, 19 successful and one upload refused before a chooser existed, with zero timeouts or dropped records; the model then opened the chooser and uploaded successfully. Both controlled fixture submission counters stayed zero. This is synthetic local execution evidence, not employer acceptance or proof of the interrupted Marshall White run's outcome.

The live CLI 0.4.225 HCL application (`f0a9a234-f4b0-401e-a4ee-977c185475cc`) verified the effective `gpt-6-astra/high` model and frozen 600-second command budget. SEEK accepted both approved document selections, and the model completed supported answers before validation required an unresolved salary basis and infrastructure-specific experience duration. Retained native evidence contains 30 requests, 29 successful and one ordinary click failure on an inactive progress control; no browser-command deadline or quarantine occurred, and an independent screenshot delivered pixels to the model. The run ended incomplete without a supervised submit. Its Full-mode outcome remains unverified and reconciliation ambiguous; it must not be replayed on the strength of the model's summary. This exposed the final-question continuation gap tracked in [#1560](https://github.com/ProAgentStore/platform/issues/1560).

CLI 0.4.227 retains the exact active browser when final `ready_for_review` still has mandatory owner questions. Autonomous mode continues independent supported work before that pause. The complete final-review call shares one absolute wait deadline at 90% of the configured engine MCP tool budget, derived from the run's `maxMinutes`; partial answers do not extend it. Answers must name current questions, the exact pause epoch and current application version before source or policy state changes. Only answered blockers are removed. The resumed model receives source evidence and must inspect the current page, fill supported answers and validate again. Submission permission is unchanged. Stop, expiry, lost page identity or restart cannot authorize a fresh fill, and this prospective path does not resurrect historical ended runs. Ordinary earlier question pauses retain their existing behavior.

The CLI 0.4.227 local production-path final-answer smoke used observed `gpt-6-astra/high` metadata. In 85.9 seconds it filled supported synthetic fields, paused on an unknown required cohort label, and resumed after the exact scoped fake owner answer arrived through `LocalApplyRuntime.resume`. Independent assertions verified one browser, one page identity and one engine throughout; the pending review response returned fresh answer sources, and the model filled and validated the answer. All 13 native calls succeeded, two screenshot responses carried pixels, no questions remained and the fixture received zero submission POSTs. This verifies local runtime continuation with a synthetic supervisor, not deployed API/MCP answer delivery.

### Live final-review approval

CLI 0.4.231 extends Full-mode `fill_and_review` continuity to a completed form. `ready_for_review`
keeps the same engine/page paused at a runner-generated `before_submit` checkpoint with a bounded
`reviewWait`. Its deadline is 90% of the engine MCP tool budget, derived from `maxMinutes`; neither
polling nor duplicate approval extends it. The cloud exposes owner approval and Stop, and does not
ask the supervisor model to decide this owner-only checkpoint. Ordinary resume or a bare continue
directive cannot release it.

Approval validates the current application revision and document fingerprint, atomically claims the
single-use grant for this exact run and records its submission policy before relay delivery. The
runner verifies the run/checkpoint, instance/application, source hashes, prepared PDF bytes, retained
page identity/URL and deadline before enabling intentional submission. A duplicate identical grant
is idempotent; a different grant is refused. The model must then refresh its observations and obtain
a new immediate `before_submit` checkpoint before `submit_application`. Account auto-submit settings
are not changed. Stop, expiry or page loss ends continuity; older runners cannot receive this grant.

This mechanism is not a sandbox for Full native tools. It neither proves absence of unobserved
effects nor restores an already-ended run. The Talent attempt on 6 November resumed its missing
answers successfully, then ended on successful review in CLI 0.4.230. Its ambiguous reconciliation
remains subject to #1571; installing this prospective fix cannot authorize replay of that attempt.

### PDF text fidelity and font coverage (#1572)

CLI 0.4.229 checks the generated PDF’s searchable text against its visible document blocks before staging. Missing characters, sequence loss, empty coverage or an unreadable PDF refuse preparation; there is no text-file fallback. The check retains the existing Stop and configured deadline. System fonts must cover the approved characters; the renderer downloads no fonts. Text extraction is not visual proof of glyph shape or layout, so rendered-page review remains necessary. CLI 0.4.228 remains the minimum real-PDF capability, while 0.4.229 adds this fidelity check.

## Read-only lookups: `web.extract` (#1751)

`web.extract` is a runtime task an outside app may run on an owner's agent **without a per-run approval**, because it
cannot change anything. It is the only such task, and the approval exemption holds only because the sandbox below is
enforced in code, in two places, rather than asked for in a prompt.

**Contract.** `POST /v1/instances/{id}/tasks` with `type: "web.extract"` and
`input: { instruction (<= 4 KB), formatRules (<= 8 KB), schema (<= 8 KB JSON Schema) }`. The answer is
`GET /v1/instances/{id}/tasks/{taskId}`: `{ status, result?, sources, error?, reason?, visited }`, `result` at most
64 KB. Over-size input is refused, never cut. The schema may use only the keywords the validator enforces (`type`,
`enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, string/number/array bounds); anything else
(`$ref`, `oneOf`, ...) is refused up front rather than silently skipped. The task type is the constant
`WEB_EXTRACT_TASK_TYPE` in `workers/api/src/lib/web-extract/constants.ts`; the scoped OAuth grants (#1752) import it.

**Sandbox.** The model is offered `search`, `navigate`, `follow_link`, `scroll` and `finish`. A tool name outside that
list never becomes an action, and every action passes `actionRefusal` before it is dispatched: read actions only, an
http(s) URL on a public host (`checkPublicWebUrl`, the same guard as the server-side fetchers, with http allowed), and
a click only on an element the page's own snapshot calls a link. The runner repeats the rule at its tool boundary
(`packages/browser-runner/src/web-extract-sandbox.ts`): only reading browser tools, links only, every request the
page makes checked against private, loopback, link-local and metadata addresses (literal, and by DNS resolution),
downloads cancelled.

**Connect-time network guard (#1753).** The runner sits on the owner's home network, so a name check is not enough: a
public name can be re-answered with `192.168.x.x` after it was checked (DNS rebinding), and a page can open a WebSocket,
which route interception never sees. Every ephemeral browser session therefore sends all its traffic through a
loopback-only forward proxy (`web-extract-proxy.ts`). The browser never resolves a name itself: the proxy resolves it
once, refuses the connection if ANY returned address is private, loopback, link-local, CGNAT, metadata or IPv6
ULA/mapped, and otherwise connects to the very address it checked. CONNECT tunnels (https, wss), plain http and `Upgrade`
handshakes take the same path, so redirects, sub-resources, fetch/XHR and WebSockets are all covered. A proxy was
chosen over route interception plus `route.fetch` because routing sees URLs rather than the connected IP and would
re-implement the browser's network stack. The proxy only filters while a `web.extract` run has armed it; for any other
task sharing the session it is a pass-through. Arming a context without the proxy fails closed. Each refusal is a
`web_extract.blocked` event on the run's timeline. Known gap: WebKit on macOS does not send loopback through a proxy
(the by-name route check still refuses literal loopback there). Nothing in the task's modules imports a tool, connector, MCP, memory, knowledge, credential or
email path (`web-extract/sandbox.test.ts` pins this), and a test fails if a non-read action becomes reachable.

**Profile.** Every dispatch of a `web.extract` run is sent with profile policy `ephemeral`, whatever the instance is
set to, so it gets a new empty profile that is deleted afterwards. It is never the seeded copy of the owner's Chrome and
never the `signed_in_profile` consent. The runner refuses to create or act for the task on any other policy, and the
API refuses a runner that does not list the task type (`runner_outdated`).

**Text we did not author** is fenced (ADR 0006): the page, the run log, and the caller's `instruction`, `formatRules`
and `schema`. The system prompt contains no caller text.

**Budgets** (frozen in `WEB_EXTRACT_LIMITS`): 3 minutes, 20 steps, 300,000 model tokens, one run at a time per
instance. A schema-invalid answer is sent back twice, then the run fails (`schema_mismatch`); there is no free-text
fallback. `sources` is cut to pages the run actually opened, and at least one is required.

**Copy mode (#1780).** `input.mode: "copy"` (absent = the default above; any other value is a 400) is for content the model
must never write, such as song lyrics. `formatRules` and `schema` are optional and ignored. The model finds the page,
confirms it is the right one and calls `finish(done)` with `refs` (1 to 20 `[ref=eN]` of the CURRENT page) and `sources`;
it has no `result` to write. The worker builds `result: { text, url, title }` from the current page's snapshot: each
ref's subtree text in document order, roles/refs/markup stripped, joined with line breaks, blank ends dropped. `sources`
is `[url]`. An unknown or stale ref (`bad_ref`) or empty text (`no_text`) goes back to the model as an answer retry; an
oversize result fails as `result_too_large`. The snapshot has no `<br>`, so (#1782) the worker then asks the runner
(`POST /browser/read-text`, capability `web.extract.readtext`) for each picked ref's live `innerText`, in the same order
with nested refs left out, and uses that, which keeps `<br>` and block breaks as line breaks. If the runner cannot (an
older runner, an element gone, an error, empty text) the snapshot copy above is used and the `copy.source` evidence step
records `source: "snapshot"` and why. The model never sees or writes either text.

**Provider content refusals (#1767).** A recognized provider content-filter refusal ends the lookup as
`failed` with `error: "provider_content_filter"` and a fixed safe reason. It is resolved inside the decision step,
so Workflow retries cannot repeat the refused inference. No provider switch or prompt repair is attempted.
`steps` includes the refused decision and `visited` retains pages already opened; `sources` stays empty and
no result is returned because extraction did not finish successfully. Existing terminal runs are not rewritten.

**Spend pool and stop (#1754).** Every run opens its own pool (`openBudget`) and each model call reserves and settles
against it (`withinBudget`), so it counts toward the account's rolling 24h ceilings like any other autonomous run. Those
ceilings only refuse when `BUDGET_ENFORCE` is on (#485); then a new run is refused up front with `429
account_spend_limit: ...` (an app grant's daily count is refunded), and a run already going ends `budget_pool`. Each run
also has an `agent_loop_runs` row, so `stop_work` and pausing the instance cancel it: the flag is read before every model
call, so it ends after the model call in flight (60 s cap) and one browser step. Cancelling the task still works too.

**Where it runs.** The owner's local runner. With none attached the request fails at once with `503 runner_offline`;
nothing is queued. Each page opened is recorded on the instance timeline (`web_extract.visit` events, trace id = the
task id). Results live in `web_extract_runs` and are deleted after seven days.

**Known limits.** The network guard filters requests by hostname and resolved address at the moment of the request, so a
DNS rebinding race is not closed; WebSocket connections are not intercepted by Playwright's request routing; the model
is given page text snapshots, not screenshots.

### Inspectable lookup diagnostics (#1773)

`web_extract_diagnostics` reads a task's versioned manifest and append-stable ordered steps,
with actual provider/model receipts linked to the existing usage ledger. Request hashes/sizes,
platform prompt/tool schema hashes, frozen budgets, API/runner versions, validation/action outcomes
and explicit recording gaps are metadata, not body copies. Steps also project to `task_action_log`.
Owner reads do not launch a browser or inference; legacy tasks state `not_recorded`.

`get_web_extract_capture` returns the owner-controlled disclosure and default-off policy.
`set_web_extract_capture` enables new-task capture only with `accept: web_extract_diagnostics_v1`;
disable revokes ongoing writes. `web_extract_artifact` separately reads sanitized private payloads
in chunks; `purge_web_extract_capture` removes one task's payloads and fences future writes. See
ADR 0004's narrow artifact extension: seven-day payload retention, fourteen-day manifest retention,
2 MiB/task and 20 MiB/account atomic quotas, owner/instance/task isolation, explicit missing/expired/
purged/capped/redacted coverage. Sanitized input may not be replayable. No hidden reasoning is stored.
App-grant credentials cannot reach these owner routes. Authenticated app/grant attribution is kept
separate from optional `X-FAS-Request-Id` / `X-FAS-Attempt-Id` correlation hints, which confer no trust.

Evidence remains awaited, but its journal entry, action projection and monotonic crash checkpoint
share one D1 batch. Payload-bearing events first read the task's frozen capture disposition once;
default-off, purged or expired tasks skip artifact sanitization, hashing and quota mutations.
Enabled capture still checks current consent generation and atomic quotas at insertion. The
SQLite-backed transport regression bounds default-off metadata events to one D1 round trip and
payload-bearing events to two, independent of payload count; this is a transport-operation bound,
not a promise of end-to-end lookup latency. A failed journal transaction marks a recording gap and
attempts the scoped progress checkpoint separately. Wall-clock and provider budgets are unchanged.
