#!/usr/bin/env node
// CI guard (#302): a size RATCHET over the known-large source files.
//
// ── Why this exists
//
// `packages/sdk/src/voice/use-voice.ts`, measured over one day (#302):
//
//     1127  when #138 was filed
//     1441  the morning of the refactor
//     1315  after f194a72, the refactor itself — 126 lines removed, with tests
//     1532  hours later, larger than when the ticket that asked for it was filed
//
// f194a72 was good work: it measured why the three sub-hooks the ticket imagined were the
// wrong seams and extracted what genuinely separates instead. None of it survived contact
// with the next feature, because nothing held the ground it took. That is the gap this
// closes. It is the same shape as the #231 guard that greps for raw `UPDATE
// agent_instances SET config` — a reviewer cannot be expected to catch the seventeenth by
// eye, and "we should refactor that someday" is not a mechanism.
//
// ── What it enforces, in three directions
//
//   OVER the pin      -> fail. Split the file, or raise the pin ON PURPOSE in the same
//                        commit, which makes growth a decision someone signed.
//   UNDER pin - SLACK -> fail. This is the half that makes it a RATCHET rather than a
//                        ceiling. Without it, f194a72's 126 lines stay available as
//                        headroom and the file walks straight back up to its pin — which
//                        is precisely, numerically, what happened. Shrink the file, record
//                        the new floor.
//   NEW file > LIMIT  -> fail. A new file this size needs an entry, so adding one is a
//                        decision rather than a default.
//
// SLACK exists so ordinary editing does not trip the shrink arm on every deleted line. It
// is deliberately smaller than any refactor worth the name: 126 lines would be caught, a
// dozen lines of cleanup would not.
//
// ── Two deliberate exclusions
//
//   Tests. `*.test.ts`, `*.spec.ts` and `e2e/**` are not counted. #302's own observation is
//   that "the largest files are also the untested ones" — a guard that fires when you ADD
//   TESTS would punish the only thing that fixes the problem it is about.
//
//   Untracked files. The list comes from `git ls-files`, not a directory walk. That gets
//   generated output (`workers/host/src/pages.ts`, `store/docs/`), `dist/`, and the
//   per-session `.claude/worktrees/*` checkouts for free, rather than by maintaining a
//   fourth copy of the same ignore list.
//
// Lines are counted the way `wc -l` counts them, including blanks and comments. This
// codebase explains itself at length and that prose is genuinely load-bearing, so a
// "code lines only" metric would reward deleting the explanations. Size is a proxy for how
// much a reader must hold at once, and comments are part of that.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { stagedContents } from "./lib/staged-contents.mjs";

/** A new file above this needs a PINS entry. */
const LIMIT = 800;

/** How far a pinned file may shrink before the pin must be lowered. */
const SLACK = 40;

/**
 * file -> maximum lines. Measured at ee819e3 (main) on 2026-08-07.
 *
 * Lower one whenever you shrink the file — that is the normal case and the point of the
 * exercise. Raising one is allowed, but it is a statement that the file got bigger and
 * nobody split it, so say why in the commit message.
 */
const PINS = {
	"packages/browser-runner/src/coding/cleanup.ts": 820, // +12 at #1747: the manager takes an optional home, cache-command runner and platform and forwards them to pruneCaches (absent in production, so unchanged), which is how a test builds a HARSH manager that can only touch owned fixtures. NEW at #1565: engineEnv exports a short socket-safe TMPDIR (/tmp/pags-tmp-<hash>) and the session end and sweeps remove only the dirs this manager created, re-verified by dev+ino; the filesystem logic is cleanup-fs.ts.
	// The five worst, and the two the #302 evidence is actually about.
	//
	// `workers/mcp/src/instance-tools/base.ts` was the largest of them at 1871 lines and 67
	// tool registrations. #305 split it along the registration boundaries it already had into
	// nine group modules (base/runtime/knowledge/observability/board/settings/triggers/
	// composition/account), the largest of which is under 300 lines — so its entry is gone
	// rather than lowered, which is what this guard asks for when a file drops under LIMIT.
	//
	// `workers/api/src/routes/coding.ts` was the largest that remained, at 1778 lines and 39
	// routes. #305 split it along the same kind of boundary — coding-repos.ts (what the agent is
	// pointed at), coding-brains.ts (the three routes that call a MODEL), coding-diagnostics.ts
	// (the reconcile-and-explain view), coding-shared.ts (the tenant gate and the four things all
	// four modules need). Each sibling is registered from the exact position its block occupied,
	// and coding.contract.test.ts derives the route table, the order and each module's ownership
	// by driving the handlers — the evidence that the split moved no behaviour.
	//
	// #305 left the session lifecycle here at 684 lines and deleted the entry; it drifted back to
	// 814 and the entry came back at #738. #775 took the seam #738's own comment had named —
	// attach-and-observe versus drive-and-end — and cut it: coding-sessions-open.ts (list, engine
	// presets, create, /start, /capture, /signin, /status) and coding-drive.ts (/message, /run,
	// /resume, /end, /restart), with the session-scoped conversation in coding-timeline-routes.ts.
	// `coding.ts` is now 71 lines and holds no route bodies at all, so the entry is gone again.
	//
	// Two placements are forced by registration order rather than chosen, and both are commented
	// where they land: `system-message` stays at the end of coding-sessions-open.ts because it is
	// registered BEFORE the copilot block, and `/restart` sits in coding-drive.ts (not with
	// attach-and-observe, where #738's comment grouped it) because it is registered after `/end`.
	// Hono matches in registration order, so moving either past a sibling would be a behaviour
	// change — which is the thing coding.contract.test.ts exists to catch.
	//
	// 1696 → 853 at #305. Three contiguous route blocks left for sibling modules along the seams
	// the registrations already had — instances-tasks.ts (the board/ticket surface and the
	// instance_runtime_tasks mirror it all reconciles against), instances-chat.ts (the AgentDO
	// message log), instances-knowledge.ts (the subscriber's own KB). All three are under LIMIT,
	// so they get no entry; this one is lowered rather than deleted because what remains —
	// subscribe/cancel, runtime + node binding, voice, settings, trace — is still over it.
	// +33 for #372/#373: the voice-settings response gained two read-only companions to
	// `vocabulary` (the account words this agent unions with, and the ones the platform derived),
	// and GET/PUT/DELETE now build it through one `voiceSettingsBody` instead of three literals —
	// which is a net reduction in the ways those three can disagree. The derivation itself is a
	// separate module (lib/voice-vocabulary.ts) with its own tests; what is here is the wiring.
	// +47 for #379/#380, and most of it says WHY rather than doing anything. `/runtime/status` had
	// resolved the pin correctly and then overridden itself: the fallback row's node was fed to
	// `relayConnected` and to `diagnoseAttachment`, so the endpoint answered "Connected." about a
	// machine the pin excludes while every tool call on the same instance answered "no runner". It
	// now derives liveness from the pin-aware resolution alone and, when that fails, names the dead
	// pin AND the machine that is up. `/runner-node` gained the same vocabulary: the picker folds
	// one machine's several hostnames into one tile and reports where a stale pin resolves. Raised
	// rather than split — three of the four blocks are one expression plus its paragraph, and every
	// decision behind them is pure and lives elsewhere with tests (lib/machine-identity.ts,
	// lib/runtime-attachment.ts, lib/runner-client.ts), which is where a split would have put them.
	// +4 for #468, all of it comment: this route is the THIRD construction site for
	// `diagnoseAttachment` and the only one with no adapter in front of it, so the next input the
	// diagnosis grows has to be added here by hand. That is exactly how #468 happened at the other
	// two sites, and the four lines are what a reader needs to not repeat it a fourth time.
	// +29 at #491: two terminal-session routes (GET + PUT) with their inline handlers and the
	// `removeInstanceConfigKey` call — same pattern as runner-node, not splittable into a sub-module
	// for two handlers. Growth is comment + two handler functions; the decision is sessionless.
	// +17 at #587, of which 15 are comment. The `/runtime/status` probe now passes the node it
	// actually probed to `updateRuntimeStatus` (two call sites) and stops stamping `last_seen_at`
	// at `now` on a FAILED probe — an always-fresh timestamp made `heartbeatFresh` true by
	// construction, so the more thorough call was the only one that could not report a machine
	// offline. Raised rather than split: the change is three expressions inside an existing
	// handler, and the decision it feeds is pure and already lives in lib/runtime-response.ts.
	// +2 for #496 AC2: the owner-initiated resync-identity route is mounted from a new sub-module
	// (instances-identity.ts) to keep this file's size honest; the two new lines are the import
	// and the register call. Raised rather than split: the whole change is a mount and an import.
	// +82 at #815: `GET /my/activity`, the dashboard's one call for what every instance is doing.
	// It sits HERE rather than in its own routes file because Hono matches in order and the literal
	// has to precede `/:instanceId/...`, which lives in this file — the same ordering constraint
	// `/loop/queue` paid for in #788. What is NOT here is the composition: `lib/instance-activity.ts`
	// folds the two query results and maps `runHealth`, so the handler is a fetch and a shape.
	// +8 at #847: flags stay with this shared list handler and the site-builder mount stays at the contract-locked composition point; route bodies already live in siblings.
	// +5 for #319: the send path now hands the live capture to the consumer alongside the audio
	// key, so the two readings of a turn can be compared on the message. Raised rather than
	// split — the whole change is one `storedDictation` call and the two `onSend` sites that
	// already carried `audioKey`; the decision it makes is pure and lives in machine.ts.
	// +12 for #331/#332: the dictation gate is handed the caller's own echo/paused predicate (so it
	// cannot vouch for a turn made of the agent's TTS), the send gate is handed the bias prompt, and
	// "stop" silences the agent immediately rather than after the teardown await. Raised rather than
	// split — all three are one expression each at a call site that must stay where it is; the
	// decisions themselves are pure and live in gate.ts, audio.ts/prompt.ts and convo.ts.
	// +58 for #342 ("scrap that"), and most of that is prose rather than logic. The code is one
	// option, two refs, one words ref threaded through the five existing matcher call sites, and
	// two dispatch branches. The rest says WHY three of those five call sites deliberately
	// withhold the flag that enables the command: they judge INTERIM transcripts, and a partial of
	// "scrap that idea and let's move on" is momentarily exactly "scrap that". That reasoning has
	// to live at each site it constrains — a reader deleting the "missing" branch is the failure —
	// and the matching rule it depends on is pure and lives in convo.ts.
	// 1608 → 1602 at #305, and the small number is the honest one: this slice moved the last two
	// inline DECISIONS out (voice/turn.ts — what a finished hands-free turn IS, and whether a
	// transcript may be released as a message) and left the sequencing, which is what this file is
	// for. Both chains are order-sensitive and every ordering in them is a bug someone shipped, so
	// what changed is that a unit test can now adjudicate them; the dispatch that replaced each
	// chain is nearly as long as the chain was. `commandStateFor` is the same trade at the five
	// matcher call sites: the interim/final distinction is now stated at each site and enforced on
	// the way in, rather than being an omission plus a paragraph explaining the omission.
	// +7 for #364, and all of it is the note explaining a rename. `interim` became `notice`: it
	// stopped carrying speech at #281 and kept a name that said otherwise, which is how both
	// consumers went on binding it to their composer's `value` for three releases. The rule the
	// rename enforces is pure and lives in voice/composer.ts.
	// +15 for #372/#373: the bias prompt is no longer whatever the consumer passed — the user's
	// vocabulary and the platform's derived terms arrive with the voice config and are joined onto
	// it. One `biasPrompt()` computes the string all three call sites use, because the echo guard
	// (#332) has to compare against the list that was actually SENT. The joining rule is pure and
	// lives in voice/prompt.ts; the ref plumbing is what a hook is for and could not move.
	// +39 for #377, raised late: f38367f grew this file and did not move the pin with it, which
	// is the omission this ratchet exists to make loud. The growth is right and stays. A noise
	// rejection used to `clear`, and three sites decided that on their own; the verdict is now
	// pure (`planNoiseRejection` in voice/turn.ts) and each site spends lines on what a rejection
	// COSTS — keeping the bubble as `failed`, handing the two recover paths to the composer, and
	// a `client:voice` breadcrumb at each, because the defect's worst property was leaving no
	// record anywhere. `gateSnapshot()` is the one extraction: both flags now read together at
	// every decision point instead of separately at each.
	// +29 for #385/#386/#387, and none of the three DECIDES anything here. The precedence rule
	// (#385) is one field threaded into the five matcher call sites — the stop-speech keyword is now
	// visible to the matcher, because a phrase the user bound is what has to outrank a built-in — and
	// it is decided in convo.ts's `commandPhrases`. #386 costs the control listener its `isFinal`
	// argument, an echo snapshot read from the existing `readGuard()`, and the paragraph saying why
	// this one listener raises its bar instead of dropping results like its three siblings do: it is
	// the only one that runs while the agent speaks, which is the capability #153 built it for. #387
	// is the largest slice and the whole point of the ticket — a bail used to be three statements
	// that said nothing, and is now a durable `client:voice` row plus a notice that deliberately does
	// not expire; both come out of `planRestartBail` in convo.ts, so what landed here is the dispatch
	// and the reason the notice outlives the ones above it.
	// +64 for #279, and the change is a net simplification wearing extra length. `nextFromCommand`
	// was one callback that both TORE THE SESSION DOWN and told the consumer where to go; it is now
	// `leaveForSwitch` (the teardown, returning the mode to carry) plus two two-line callbacks that
	// name a destination. That seam is what lets a THIRD trigger — the agent-mediated transfer,
	// which arrives on a chat response and so is not a command at all — take the identical path
	// rather than reimplementing the TTS cut, the #175 recovery and the hands-free slot release.
	// The rest is the `back` command threaded through the five existing matcher call sites, with
	// each site saying whether it may judge the word (only a final may) — the same shape `canScrap`
	// already has, and for the same class of reason.
	// +56 for #420, and roughly forty of them are the reasoning rather than the code. The code is:
	// one parameter on `muteFromCommand` (`pendingTurn`), one timestamp ref beside the two this file
	// already keeps, a `mutedRef` check in `maybeSpeakResponse`, and a report on the `ignore` branch.
	// Every DECISION moved OUT — `planMuteTeardown`, `isMutedTurn` and `pendingUtterance` are pure
	// and live in machine.ts, which is why the 800ms lottery is now a table in machine.test.ts
	// instead of a paragraph here. What could not move is the prose saying WHY the two `"send"` call
	// sites differ from the other four: that is #228's carve-out, it is invisible from either site,
	// and a reader tidying them into consistency would delete the fix that made "run the tests, mute"
	// still run the tests. Same for the conditional echo-tail stamp, which looks like a line someone
	// forgot to make unconditional and is the whole of leg 1.
	// +59 for #421 — a watchdog effect, a `retryDictation` callback, and the reasoning for both.
	// Neither could be moved out: a deadline needs a timer and a timer needs the hook. What DID move
	// out is every judgement they make — `transcribingAt` and the `retry` event are in machine.ts,
	// `isRetryableVoiceError` is in convo.ts, and both network deadlines are in stt.ts, so what is
	// left here is scheduling. The prose that stayed is the part a reader would otherwise undo: why
	// the watchdog is set LONGER than the network deadlines (so the specific message wins the race),
	// and why a transcription timeout is exempted from the `isConnectivityError` skip — that helper
	// matches /timed? ?out/, so the one failure this ticket exists to count would have been filtered
	// out by the thing that hides network noise.
	// +31 for #425, and this is the entry where the prose IS the deliverable. The code is four
	// statements in a handler that used to be `() => { /* mic denied — onEnd re-arms */ }`. What
	// the length buys is the reason the two verdicts differ: REPORT covers a missing device because
	// that is diagnostic, STOP RE-ARMING covers only the two codes a browser can produce by
	// refusing — because `audio-capture` can be two recognizers contending for one microphone, and
	// latching on it would disable the always-on control listener, i.e. delete mute-by-voice for
	// the rest of the session. A reader tidying those two conditions into one would cause the ADR
	// 0001 M1 failure this handler was changed to expose. Both predicates are pure and in convo.ts.
	// +19 for #388's last open item — the decision about ADR 0001's known hole. Four lines of code
	// (a latch ref and a notice when `ensureControlStt` returns null) and fifteen of why the OTHER
	// two options lose: a Whisper-based control channel would continuously upload the room's audio
	// to OpenAI on the user's own key so a mute button can be spoken to, and silence leaves a user
	// unable to tell "this browser cannot" from "the app is ignoring me". That belongs at the null
	// check, which is the only place a reader would consider building the fallback.
	// +5 for #458, and four of the five are the comment. The change itself is `onInterim: (text,
	// phrase)` and one identifier swapped at the matcher call — but WHICH argument goes where is
	// the entire fix: the bubble takes the accumulated utterance, and the command scanner must NOT,
	// because a single-word command only fires when it IS the whole transcript, so handing it an
	// accumulator deletes mute-during-capture (#228, ADR 0001 M1). The accumulation itself is a
	// pure reducer in machine.ts (`reduceHeard`) with the gate as its adapter, so what landed here
	// is the wiring and the reason a later tidy-up must not collapse the two arguments into one.
	// +4 for #443: one ref, one assignment, and its paragraph. The five `words` literals gained a
	// field rather than a line each. They are still five literals and that is worth naming — one
	// of them (the control listener's) omits `repeat`, so a user's custom repeat phrasings do not
	// reach the path that runs while the mic is closed. Left exactly as found: it predates this
	// change and fixing it silently inside an unrelated one is how a behaviour change ships with
	// nothing pointing at it.
	// +18 for #457 step 3: one ref, one assignment at the gate's dispatch, one reset, one field on
	// the turn plan — and eleven lines saying that the call site's OWN comment claimed the word was
	// "stripped by finalize" and was wrong for the exact example it names. The fact has nowhere
	// else to live: only this file knows the gate fired, and only `finalize` can act on it. The
	// decision is pure and lives in convo.ts/turn.ts; the wiring is asserted structurally in
	// send-handoff.test.ts, because dropping any one of the three statements leaves the pure tests
	// green and puts the word back in the message.
	// +17 for #469, and the file got SIMPLER: five hand-written copies of the matcher's word set
	// became one assembly in `applyConfig` (net -6 lines of code), plus a paragraph explaining that
	// the copy which omitted `repeat` did not merely lose a command — it un-RESERVED a phrase the
	// user had bound, so "stop" meant repeat everywhere and tore hands-free down on the one listener
	// that runs while the agent speaks. Raised rather than split: the prose is the deliverable, and
	// `use-voice-words.test.ts` now fails if a sixth field is added to only some of the call sites.
	// +44 at #291 (third pass), and 36 of them are comment: the seven `catch {}` sites in this file
	// were the last untriaged block on that issue, and criterion 3 asks each surviving silence to
	// state why it is right. Six are right — `stt.start()` never rejects because both start paths
	// route to `onError`; `tts.ts` reports and falls back before it gives up; the config catch is
	// the revalidate half of stale-while-revalidate. Naming that IS the deliverable, because the
	// obvious "fix" (an error state per swallow) would file the same event twice, less accurately.
	// The seventh was not right and now reports: a failed audio monitor silently disables the VAD,
	// which is survivable only because `maxDictationMs` ends the turn — a mechanism nobody could
	// see from the empty braces.
	// +3 at #571: an import, and three lines saying why hands-free BAILING is a failure rather than a
	// decision. The classification itself cost nothing — the twelve `client:voice` reports in this
	// file swapped a string literal for one of two named constants (voice/report-source.ts), which is
	// what lets `report-sources.test.ts` assert the whole set instead of one example.
	// +25 for the second half of #469, and 20 of them are comment. The code is three statements: the
	// control listener finally DISPATCHES `repeat` (it had been matching it and dropping it, so "say
	// that again" did nothing in the one phase where the mic is closed — the agent talking), a
	// `tts.cancel()` in `repeatLast` because `speak` queues and this is the first call site that can
	// arrive mid-sentence, and one shared generation counter so the cancelled `speakAndResume` stops
	// reopening the microphone underneath the utterance that replaced it. That last one is the whole
	// reason this is not a one-liner, and it has nowhere else to live: `speak` already carried the
	// guard, `speakAndResume` did not need one until something could interrupt it, and a mic opened
	// during playback is the self-transcription loop every pause in this file exists to prevent.
	// +45 for #744: the dictation gate and the always-on control listener merged into one device
	// owner. `controlCallbacks()` is the shared error/result/end handler used by both the gate's
	// `startAsControl` path (Whisper mode) and the VoiceStt fallback (browser-dictation mode).
	// `ensureControlStt` shrank by losing its inline error handler but `startListening` and the
	// reconcile effect gained the gate-vs-ctrlStt branches. The merge removes one of the three
	// `SpeechRecognition` construction sites and one re-arm cycle at every turn boundary. +8 at #457 step 2: finalize's `park` branch (mute, then the composer), which has to sit beside the send it pre-empts.
	"packages/sdk/src/voice/use-voice.ts": 2102,
	// New entry at #385/#386/#387 — 689 → 845, crossing LIMIT, and it is prose that crossed it.
	// This file is the vocabulary and the RULES over it: which phrases are in force for a command,
	// which transcript may be judged for one, what a failing restart loop means. All three tickets
	// are rules of exactly that kind, so the alternative to growing it is a second file that owns
	// half a decision — `commandPhrases` and `matchVoiceCommand` must agree by construction, and
	// `commandStateFor` exists precisely because the interim/final distinction was once spread over
	// five call sites. The added length is the reasoning: why an explicit binding outranks a built-in
	// and what the deliberately-unfixed half of #385 would cost (a backfill, and freezing
	// language-derived words into user config), why the echo bar goes UP for one listener instead of
	// the door closing, and why a bail needs both a notice and a durable row. A split along
	// "commands" / "session control" is available later if this keeps growing; today it would put the
	// restart guard on one side of a line and the thing that reports its failure on the other.
	// +64 for #279 ("go back"), and about fifty of them are the reasoning. The code is one phrase
	// table, one union member, one field, two matcher branches and one derived flag. The prose is
	// why this command takes `scrap`'s whole-utterance/final-only treatment instead of `next`'s:
	// every phrase for it — "go back", "take me back", "previous agent" — is ordinary English in
	// the middle of a sentence, so BOTH of the rules the rest of this file uses fire on ordinary
	// speech, including the whole-utterance rule applied to a partial. That reasoning has to live
	// beside the table it constrains, because the failure it prevents is a reader "fixing" the
	// inconsistency between this command and its neighbour.
	// +23 for #421's `isRetryableVoiceError`, which belongs beside `classifyVoiceError` because it
	// is the same question asked one level further on: that one decides whether to REPORT a failure,
	// this one whether the user should be offered another attempt at it. Splitting them would put
	// two readings of the same error string in two files. Most of the addition is why the refusal
	// check runs FIRST — every one of these strings contains the word "error", so a 4xx would
	// otherwise be read as retryable and charge the user to discover it was not.
	// +36 for #425's two mic-error predicates, which are eight lines of code and thirty of why they
	// are TWO and not one. They sit here beside `classifyVoiceError` because all three read the same
	// error string and answer different questions about it — report? stop retrying? stop re-arming?
	// — and splitting them would put three readings of one vocabulary in three files, which is the
	// drift this file was consolidated to prevent. The reasoning that had to stay is the negative:
	// `audio-capture` is deliberately NOT a permission verdict, because two recognizers contending
	// for one device produce it, and treating it as terminal would silently disable mute-by-voice.
	// +67 for #456, and the split it asks for happened first: `collapseRepeatedRuns` and its thirty
	// lines of reasoning went to normalize.ts, which is where a reader would be tempted to fold the
	// repetition into the SHARED normaliser — and where the reason not to therefore has to be. What
	// stayed is the part that is only meaningful here: `foldedReading` and `boundByUser`, because a
	// FOLDED reading must never outrank an explicit binding. That is not an edge case — without it
	// the fold reopened #385's exact collision (`stopSpeechKeyword: "stop stop"` folds to `"stop"`,
	// which is still a built-in EXIT phrase, so the destructive reading the user never chose comes
	// back through the door the fold just opened), and #385's own tests caught it. `boundByUser` is
	// also what `reservedElsewhere` now delegates to, so the two readings of "the user bound this"
	// cannot drift apart — the consolidation this file's entry keeps being about.
	// +38 for #443, of which the code is TWO lines: an optional `disabled` list on
	// `VoiceCommandWords` and one early return in `commandPhrases`. That is the entire feature,
	// because every path — the matcher, and all three of the splitter's branches — asks that one
	// function for its phrases, so a single empty answer switches a command off everywhere and the
	// two sides cannot disagree about whether a command EXISTS. The rest is the negative: this
	// file's docstring previously RECOMMENDED the blank-means-off backfill that #443 rejects, and
	// leaving that in place would send the next reader down a path measured to be unrepairable —
	// built-ins are resolved here, at match time, against the caller's language, so writing them
	// into a user's config freezes ten languages' worth of data into one.
	// +18 for #457 step 3 — the one signal in this whole area that is KNOWN rather than inferred.
	// If the app muted because of a word, that word WAS a command, so the single-word trailing rule
	// may be relaxed for THAT command and nothing else. The prose is the deliverable: the pass
	// returns `command: null` on purpose, because firing has already happened, and that asymmetry
	// (fire cheaply, strip only on certainty) is the structural point #457 makes — a reader tidying
	// it into "return the command like every other branch" would fire mute twice per turn.
	// +14 at #469, and 13 of them are the comment above `matchVoiceCommand`'s last two checks. The
	// change is that `mute` is now tested before `repeat`, which is one line moved and would read as
	// a tidy-up; what it actually is, is ADR 0001 M1. A phrase the user bound to BOTH resolved to
	// `repeat`, and the always-on control listener had no repeat branch, so the word did nothing in
	// three of the five phases the ADR says may never be dead zones. The comment carries why the
	// reorder is a no-op for everyone else — the built-in tables are pairwise disjoint, asserted with
	// its denominator in convo.test.ts — because the next person to reach for an ordering change
	// needs that fact, and re-deriving it means reading twenty language tables. +7 at #457 step 2: the park branch and verdicts on every return; the verdict type and park rule moved out to command-intent.ts.
	"packages/sdk/src/voice/convo.ts": 1112,
	// +2 for #319: an import and the one-line swap of the user-bubble body for `SpokenMessage`.
	// The toggle, the divergence count and their prose live in that component, not here.
	// +6 net for #335/#336: `loadMessages` now says whether it is OPENING a conversation or
	// REFRESHING one (the loop watcher's 3s poll is the latter, and scrolling on it is the bug),
	// which costs the flag, the guard and the pinned-flag reset. Paid for in part by the system
	// message's 18-line render block leaving for components/SystemMessage.tsx; the scroll rule
	// and the timestamp arithmetic are pure and live in lib/chatScroll.ts + lib/messageStamp.ts,
	// which is where a split would have put them anyway.
	// +11 for #342: a per-turn delete button beside the copy button, and the `dropMessages`
	// callback that removes exactly the ids the SERVER reported deleting. Raised rather than
	// split — the button, its confirmation and its request live in components/DeleteTurnButton.tsx,
	// and what a turn DID (the sentence the confirmation is really for) is pure and lives in
	// lib/turnEffects.ts, which is where a split would have put them anyway.
	// +13 more for the voice half of #342: the `onScrap` option and the ref indirection it needs
	// (the handler wants the thread and the delete callback, both defined below the useVoice call
	// — the same shape `voiceRef` already uses here). The staging, the last-turn rule and the
	// quoted confirmation live in lib/deleteTurn.ts + lib/turnEffects.ts.
	// 1276 → 1274 at #305, and the honest reading of that number is that this slice was not about
	// length. Four DECISIONS left for lib/ where a test can reach them — the splat parse
	// (instanceRoute.ts), who narrates the end of a loop run (loopNotices.ts), the `[Context: …]`
	// strip (chatExport.ts) and the composer placeholder (composer.ts) — and the prose that used to
	// stand in for those tests stayed here, next to the call sites it explains.
	// +35 at #365: the composer moved BELOW the thread and is hidden outside text mode. The move
	// itself is free — it is the same JSX in a different order — but three things around it are
	// not. The thread gains a wrapper so the jump button and the voice pill keep resolving
	// `bottom-3` against the thread's bottom edge rather than the composer's; the mic-level meter
	// is rehomed onto the pill, because its old host is exactly what disappears in the modes where
	// it matters; and both the gate and the re-pin need saying out loud, since "only in text mode"
	// taken literally would delete a `recover`ed turn (#175) at the moment it arrives. The rule
	// itself is pure and lives in lib/composer.ts with the tests, which is where a split would
	// have put it anyway.
	// +17 more for #364: the composer stopped displaying voice text at all, so the notice it used
	// to hide inside its own `value` needs somewhere to be — its own line above the box — and the
	// comment beside the binding says which surface is the live one, which is the confusion that
	// let a dead binding survive three releases. The binding rule itself is pure and lives in the
	// SDK (voice/composer.ts), shared with the Coder Co-pilot rather than restated here.
	// +51 at #376: the Stop button gained the state it never had. A loop run has THREE states —
	// running, settling the step it was asked to stop at, and ended — and the middle one was
	// invisible, so a pressed Stop looked for minutes like a button that did nothing. The DECISION
	// is pure and lives in lib/loopStopState.ts with its tests, which is where a split would have
	// put it; what landed here is the state that carries the server's `cancelRequested` into the
	// header (one `useState` written from the poll, the adopt path and the press), two phase→class
	// records, and the comments explaining why the button now refuses a second press rather than
	// escalating to a hard abort.
	// +6 at #264: the pending-MCP-input panel is mounted above the thread, with the paragraph
	// saying why it is HERE and not in a settings tab — the pause happens mid-conversation, and a
	// form nobody finds inside the 30-minute deadline is the same as no form. One import, one
	// conditional element; the card, its controls and every rule they follow live in
	// components/McpInputRequests.tsx + lib/mcpInputRequests.ts, which is where a split would
	// have put them anyway.
	// +13 at #378: the shell already polled `/runtime/status` for the header dot but kept only the
	// boolean, so no surface below it could render an offline state and the Terminal tab learned
	// the runner was gone by failing a relay round-trip. What landed is the attachment REASON
	// beside the boolean (one `useState`, written on both branches of the same poll) and the
	// presence object handed to every surface through `SurfaceContext`. Not split: this is the
	// page's existing runner poll gaining one field, and moving the poll out would put the header
	// dot's own data source in another file. The decisions it feeds are in lib/tmuxView.ts.
	// +7 at #389: comments, not code. Three of the seven explain why the chat bubble's Copy button
	// grows its HIT AREA rather than its box, and four explain the same for the 11×11 replay
	// button in the message header — the arithmetic that says a wide overlay on the destructive
	// Delete would swallow a third of Copy is exactly the kind of thing that gets "tidied" away
	// and re-broken. The classes themselves are three words on lines that already existed.
	// +1 at #388: one comment line, above the Mute button, pointing at ADR 0001. The ADR's own
	// enforcement section asks for exactly this — the constraint is not discoverable from the code
	// that would break it, so the pointer has to sit where someone adding a condition would read
	// it. A line of prose bought against a 1,400-line pin, and the cheapest of the three things
	// that keep this invariant true.
	// +37 at #279: the chat response may now carry a destination, and the page acts on it. Three
	// slices — the `onBack` handler (the mirror of `onNext`), reading the destination off the
	// awaited POST, and the switch itself. Not split, and the reason is the guard in
	// lib/transfer.test.ts: the destination must be read in exactly ONE place and that place must
	// be the send path, because a second reader would silently remove the property the whole design
	// rests on. Every decision it makes is pure and lives in lib/transfer.ts with its tests.
	// +4 at #406: a retracted answer must not render identically to a real one. Three of the four
	// lines are the ternary arm that gives a stamped bubble a red edge and the `{m.fabricated && …}`
	// that puts the label above its text; the fourth is the import. The words themselves live in
	// components/FabricatedNotice.tsx, because a message that says "nothing in this reply was
	// fetched" is the kind of sentence that gets softened by whoever edits the file next, and it is
	// easier to see what it says when it is not one line inside a bubble's class expression.
	// +10 for #421: a Retry button beside Dismiss on the failed dictation bubble, and the two lines
	// saying why it is conditional (a 400/401 fails identically and bills the user's own OpenAI key
	// to find that out). Ten lines for a whole recovery affordance, because everything that decides
	// whether it appears is `voice.canRetryDictation`.
	// +20 for #426, and 16 of them are the comment. The code is four things: `pr-12 sm:pr-0` on the
	// two message header rows, a `title`/`data-msg-stamp` on the two stamps, the `stampTitle` +
	// `useAccountTimeZone` imports, and the one line that reads the zone. The prose is the part
	// worth the pin: the padding is a bare number whose correctness comes from `right-8` + a 24px
	// box + `px-3` in three other files, and a reader who cannot see that derivation will "tidy"
	// it back to nothing. The measurement it replaces was 42px of overlap in WebKit.
	// +21 for #428: the "Load older messages" cursor. The state (`olderCursor`), the echo of the
	// server's cursor instead of a self-minted one, the dedup on prepend, and the catch that now
	// SAYS a page failed rather than looking identical to "there is nothing older" — which is how a
	// feature that returned the newest page every time went unnoticed. The rule itself is in
	// lib/messagePaging.ts with its tests; what is here is the three lines of wiring plus the
	// comments naming the UUID cursor that could never have worked.
	// +3 at #492: `isRepo` const beside `isApply`, and `isCoding`+`isRepo` passed in `active.render()`.
	// Both booleans feed the Settings tab's "Where things live" card only; no behaviour change elsewhere.
	// +4 at #291, all prose: the system-message persistence POST stays swallowed, and the note
	// says why — the line is already in `messages` synchronously, so the user has read it, and
	// reporting a failed system message would require emitting a second system message that
	// might equally fail. That recursion is the reason, and it is not visible from the code.
	// +1 at #509: one property. The shell already computes `surfaceCaps` for `visibleSurfaces`;
	// it now also hands it to `render`, so a COMPOSITE surface can ask the registry the same
	// question the registry asked about it. Knowledge was gated as a whole and its sub-tabs were
	// a static array, which is how the Index panel stayed reachable after the Indexing tab was
	// hidden. The seam here is unchanged and still the right one: this file is the shell, and the
	// next split is the chat/voice state it owns inline, not the surface plumbing.
	// 1504 → 1477 at #514: `CopyButton` left this file for `components/MessageActions.tsx`, which
	// is where the message-corner cluster now lives together with the reason there are two layouts
	// of it. Banked rather than left as headroom — the seam named above (this file is the shell)
	// only stays true if the pieces that leave it stay gone.
	// +1 at #366, and it is one `import Button` line. Three controls here stopped spelling their own
	// padding and radius; the JSX came out even, so the whole cost is the import. Raised rather than
	// paid for by collapsing the call sites onto single lines — compressing code to clear a ratchet
	// is the mirror image of lowering a pin to make room for it, and both leave the number honest
	// while making the file worse.
	// +12 at #518, and eleven of them are the paragraph. The code is `setInput((cur) => cur.trim() ?
	// cur : msg)` in the send catch: the composer cleared the text before the POST, so the platform
	// told a voice user to "send the message again" with nothing left to send, and the server-side
	// resume behind it is gated on byte equality with that exact string. The prose has to say why it
	// only fills an EMPTY box and why re-speaking is not a substitute, or the next reader deletes it
	// as a stray restore.
		// +14 at #979: the retirement badge in the header, the banner on every surface, the Loop
	// starter gated on it, and one read of the server's verdict. The markup and the wording live in
	// components/RetiredNotice.tsx + lib/retirement.ts; what is here is the three places a person
	// looks at this instance.
"store/console/src/pages/InstanceDetail.tsx": 1521, // -10 (#187): the tool-call row is blocks/ToolCallRow now. +1 (#187): the @proagentstore/blocks MessageHeader import; the two bubble header strips it replaces were already one line each. +3 (#1115): surfaceCaps carries the server's sourceMode verdict, so the Gmail Scout section is gated on source_mode, not on the Gmail read tools the Application Runner also declares. +5 (#1060): redirect an old /settings?focus=permissions push link to the new Permissions tab (rule: lib/instanceRoute.ts legacyTabRedirect; SettingsTab.tsx shrank by ~175 lines in the same change). +1 (#934): the SecureInputBanner import and its one-line mount; the banner itself is components/SecureInputBanner.tsx. +5 (#931): the busy-refusal hold — its state, the catch branch that routes a busy refusal to it, a clear on the next start, and the render; parsing, the link and the notice live in agents/coder/web/src/coding-loop-run.ts + BusyHoldNotice.tsx. +1 (#930): the coder-web import for the loop watcher's parked/stalled badge; the logic lives in agents/coder/web/src/coding-loop-run.ts. +5 (#929): a start that is queued or not yet confirmed is said as such instead of watched as a run with no id, and the busy notice can queue it — the start itself is coder-web's postLoopStart.
	// +7 for #338: a deploy notification deep-links to the repo's Builds view, so the tab accepts
	// the repo id and both layouts (solo and multi-repo) open on Builds when it is set. Not split
	// — it is one prop threaded into two `useState` initialisers and two existing call sites.
	// 1230 → 1196 at #305, and the small number is the honest one: what is left in this file is
	// JSX and fetch, which this repo's own coverage config says is e2e's job. What moved is the
	// DECISIONS — the repo/session status vocabulary the row phrase, the header badge and the
	// terminal poll each reconciled separately (repo-status.ts), what the add-repo box accepted
	// (repo-input.ts), which session opens by itself and which repo a session is in
	// (session-open.ts), and the timeline→conversation mapping that was written out twice
	// verbatim (timeline-chat.ts). Each replaced a prose paragraph with a test that executes it.
	// +7 at #405: the unusable-repo diagnosis and its remedy, rendered beside the repo row.
	// Raised rather than split — the phrase itself is the server's, the reconciliation that
	// decides when it outranks `active` is already extracted into repo-status.ts (with tests),
	// and what is left here is the JSX that displays it. A split would have moved the seven
	// lines and left the seam in the same place.
	// +15 at #401: the Pulls panel joins the solo tab row (Terminal · Issues · Pulls · Builds) and
	// each repo card. Raised rather than split — what lands here is the tab wiring and the panel's
	// mount; the panel itself is PullsPanel.tsx and every decision it renders (badge set, ordering,
	// attribution) is pure in pulls-view.ts, with tests. A split would have extracted the fifteen
	// lines that are least worth extracting.
	// +3 at #408, all comment: the Fresh button now sends `fresh: true`. Same reason as
	// workers/mcp/src/index.ts above — a default introduced in the API would otherwise have made
	// this button hand back the exact state the user pressed it to escape, silently, and the note
	// is what stops the flag being tidied away as redundant.
	// +68 at #408's second half, and ~50 of it is prose. The `active ? openTerminal : startSession`
	// fork disappeared from four call sites into ONE `openRepoSession`, which also holds the
	// opening state (a spawn takes seconds; silence reads as a hang, #378) and an inline error
	// where an `alert` used to swallow the server's runner diagnosis; and the one-repo surface now
	// opens its own session. Raised rather than split BECAUSE of the paragraphs: what this change
	// removes is a two-verb affordance that three separate earlier tickets (#241, #257, #411)
	// deliberately put there, so a reader who finds the single "Open" button without finding why
	// it is single — a session is a cache, not a thing to manage — will restore the fork as a
	// courtesy. Both DECISIONS are pure and tested in repo-open.ts (which label, and whether the
	// solo surface may auto-open), which is where a split would have put them anyway.
	// +13 for #431, and 11 of the 13 are prose. The solo tab row went icon-only below `sm` by
	// copying the Co-pilot/Terminal toggle 80 lines above it — two attributes, a `<span>` and two
	// responsive classes — plus two `id`s the WebKit guard measures through. Raised rather than
	// split because the prose IS the deliverable, twice over: `title`/`aria-label` look redundant
	// beside a label that is visible on the reviewer's desktop, and `h-6` looks like arbitrary
	// spacing. Deleting the first re-creates the four unlabelled icon buttons #389 removed from
	// this surface; deleting the second drops the buttons to 21px, under the same ticket's 24px
	// floor, because hiding the label takes a 16px line box out of a 13px icon's button. Both
	// numbers are measured in the `#431` block in e2e/console.spec.ts.
	// +7 for #440: this tab now carries the server's own answer to "did that list actually
	// re-check these paths, and if not why not" (`recheck` on `GET …/coding/repos`) and threads it
	// to `ReposList`, plus the callback that refreshes ONE row after an on-demand re-check.
	// Raised rather than split because deriving it here instead would be the bug: the repos
	// route's resolver honours the instance's "Runs on" pin and the runner status dot does not, so
	// a component guessing from `runnerOnline` reports "checked" for a list that checked nothing —
	// which is exactly how a healthy checkout stayed marked broken for five days.
	// +5 for #454, and all five are prose: the fix itself is two utility classes and a `title` on
	// the line that was already there. Raised rather than split because `truncate min-w-0 flex-1
	// basis-0` reads like four ways of saying the same thing, and the one that matters is the least
	// obvious — `basis-0`. Without it a `flex-wrap` row assigns the caption to its own line from its
	// HYPOTHETICAL main size, before anything is asked to shrink, so `truncate` never fires: the
	// header measured 65px with `scrollWidth > clientWidth` FALSE, a live ellipsis doing nothing.
	// Anyone tidying `flex-1 basis-0` away as redundant re-creates the defect, and the comment is
	// the only thing between them and it. The measurements are in the `#431` block in
	// e2e/console.spec.ts, which now asserts the one-line invariant rather than only recording it.
	// +19 for #291: three writes on this tab reported success they had not earned — the work-mode
	// PUT, the session `start` POST and the clear-history DELETE each `catch {}`-ed and left the
	// optimistic UI standing, so the toggle showed a mode the server refused, a session with no
	// Engine looked like an Engine that had not spoken, and an emptied pane meant nothing. What
	// they now need is a revert, an error slot and a system line apiece. The SENTENCES were pulled
	// out to ./coding-write-failures.ts (with tests) precisely so this pin would move as little as
	// possible, which is why it is 19 and not 27; what is left is per-site state and render, and
	// moving that would mean a component whose only job is to hold one string. Raised rather than
	// split because the alternative to these lines is the silence they replace: this tab's whole
	// defect class is that an optimistic update is indistinguishable from a confirmed one, and
	// every line here exists to make one of the three distinguishable.
	// +14 at #291 (second pass), and all fourteen are prose. Three reads on this tab stay
	// swallowed ON PURPOSE — two polls (1.5s terminal, 4.5s summary) and the issue-body
	// enrichment — and the comments say why each is the correct behaviour rather than an
	// oversight: keeping the last good pane IS the truthful response to a dropped poll, since
	// the terminal did not change because we failed to read it. Without the note the obvious
	// "consistency" edit is to give them error states, which would flash faster than they can
	// be read and would blank a live thread. #291's third criterion is exactly this: the
	// remaining silences are only reviewable if each one states its reason.
	// +20 at #291 (third pass), and note it is the OPPOSITE half of the paragraph above. That one
	// records why three POLLS are correctly silent — they re-run in seconds, so an error state
	// would flash faster than it could be read. `loadCoding` is the mount read behind them, and
	// its silence was the harmful kind: repos, sessions and engines all come from that one call,
	// so a dropped request renders a working four-repo agent as one that has never been pointed
	// at a repository, complete with a live "Add a repo" form. The two are not inconsistent —
	// they are the same rule applied to a fallback that can be mistaken for an answer and to one
	// that cannot. Raised rather than split: the added lines are one state slot, one banner and
	// the reason, and the seam this file actually wants (the landing view vs the session view)
	// is #305's, not something to take under a bug fix.
	// +25 at #549: one state slot, one banner declared once and rendered at the TWO places a
	// session view exists (solo and multi-repo), and the reasons — which are the deliverable here,
	// not the code. `POST …/coding/sessions` has returned `reused: true` since it was written and
	// nothing ever rendered it, so pressing start after changing the CLI engine gave back the OLD
	// engine with no message; that is half of how "I switched to Codex" and "Claude is still
	// burning" were both true. Two paragraphs have to survive: why the notice is not an ERROR
	// (reuse is correct — one engine per checkout, so folding it into the `openError` span beside
	// it would colour a correct outcome red), and why it is NOT on that strip at all (a reuse
	// always returns a session, so `openTerminal` unmounts the strip in the same tick and the
	// notice would be written where nobody is looking — the first placement here, caught by
	// reading the JSX rather than by a test). The seam this file wants is still #305's
	// landing-view/session-view split, not a slice taken under a bug fix.
	// +43 at #545: the engine's own verdict on its last turn. It is a hoisted `const` beside
	// `reusedEngineBanner`, not inline JSX, and the extra lines are what that costs: this file has
	// TWO session views — the single-repo surface returns ~120 lines above the multi-repo one — and
	// the first attempt put the banner in the multi-repo view only, where most Coder subscribers
	// would never have seen it. The phone spec for the solo surface is what caught it. The part
	// worth testing, the WORDING and the four cases where it must say nothing, is outside the file
	// in ./engine-turn-view.ts. The seam this file wants is still #305's landing/session split —
	// which is also what would stop a third notice repeating this.
	// +34 at #537: the offline banner stopped being a boolean. Two state slots (the session
	// diagnosis from `/capture`, the instance one from `/runtime/status` — which this file was
	// already fetching and throwing away), their doc comments, the pairing that drops each
	// diagnosis when the verdict it explains clears, and the render. The DECISION is outside the
	// file in ./runner-offline-notice.ts, where it is enumerated in both directions; what stays
	// here is wiring, and the comments are the larger half of it because the trap is invisible in
	// the code — every reading behind that boolean was truthful, and the sentence it produced told
	// an owner running `pags up` on the connected machine to run `pags up`. Still #305's
	// landing/session split as the seam; a THIRD notice on this strip should take it.
	// +9 at #738: `openTerminal` stops discarding the `/start` response. That call is the console's
	// dominant path into a relocation — a repo whose session is still `active` in D1 on a machine
	// that has gone away short-circuits straight to it — and the server now answers it with what
	// the engine came up holding. Six of the nine lines say why the assignment is ADDITIVE rather
	// than a plain `setOpenNotice(openNotices(d))`: `openRepoSession` sets the create-path banner
	// immediately BEFORE calling this, and a warm re-attach reports nothing, so the obvious form
	// blanks a correct banner on every open that has one. That is invisible in the diff and it is
	// the exact tidy-up a later reader would make. Still #305's landing/session split as the seam.
	// +12 at #731 (1e038c43, pin raised after the fact): the invocation-mode strip — a second piece
	// of state on the session header and the JSX that renders it beside the existing engine badge.
	// The badge and the invocation line are deliberately ONE block with a shared `warn` tone rather
	// than two independent notices, which is what the extra nesting buys: an engine that is signed
	// in but running raw is one situation, and reporting it as two adjacent warnings is how the
	// strip #549 already widened would keep widening. The reading itself is not here — it is
	// `engine-invocation-mode.ts`, with its own tests. Still #305's landing/session split as the seam.
	// 1490 -> 1424: `AgentStatusBadge` and `RepoHistory` were module-level components at the foot
	// of this file, reachable only through it. Both are leaf renderers over a verdict some pure
	// module already reached (`sessionBadge` in ./repo-status, `groupRepoHistory` in ./repo-history),
	// so neither had a reason to live inside the 1400-line component that happened to render it.
	// 1424 -> 1401: the engine-turn banner and the repo settings sheet were JSX built inside this
	// component and then read past by its three render branches. Both are now components with the
	// selection logic they needed (./EngineTurnBanner, ./SelectedRepoSettings), so the branches
	// render them instead of a local the reader has to scroll back for.
	// 1401 -> 1276: the multi-repo session header — 130 lines of JSX pushed UPWARDS into the console
	// shell through `onHeaderOverride` — is ./use-coding-tab-header. A hook, not a component, because
	// the effect, its cleanup and its dep array are one mechanism: that dep list is what stops the
	// header re-rendering its own parent forever, and it only guards JSX it sits beside.
	// 1276 -> 1194: runner reachability and per-repo engine state are ./use-runner-status. It OWNS
	// its five pieces of state rather than taking setters, which is the difference between a hook
	// and a function: a second writer to `relayOnline` is how the header dot and the tab body came
	// to disagree (#241/#537). The session-lifecycle half of this region did NOT move — measured at
	// 48 values crossing that boundary, 15 of them setters, which is a bigger thing to hold than
	// the lines it would remove.
	// 1194 -> 1136 (refs #776): three leaf slices of the multi-repo session view — the signed-out
	// CTA (written out twice, once per session view), the credential strip and the sign-in prompt —
	// are ./ClaudeSignedOutBanner, ./EngineCredentialStrip and ./EngineSigninPrompt: 2, 2 and 3 props,
	// no setters. The two render branches themselves did NOT move: counted at ~39 and ~36 values
	// read, and ten assertions in repos-list.test.ts slice the solo branch out of this file by name.
	// 1136 -> 972 (closes #776): three EFFECT-side seams, each one a mechanism rather than a slice
	// of a render. ./use-engine-capture is the open session's `/capture` poll and the four engine
	// reports it carries (auth, invocation, last turn, sign-in prompt) — one response read once,
	// whose ORDER is the load-bearing part: all four are written before `applyCapture`'s
	// unchanged-pane early return, which is a property of the sequence and unreviewable when the
	// sequence is buried in a 1100-line component. It takes ./use-runner-status's three setters
	// rather than owning that state, for the reason that hook's own comment gives.
	// ./use-engine-finish-watcher is the post-delegation watch: a timer to cancel, a voice handle
	// to speak with and the session id the summary belongs to, three refs that only ever run
	// together and each of which exists for a bug this has already had (#122, and a summary spoken
	// into the wrong session's thread). ./use-session-commands is end / restart / fresh / copy —
	// one control group, and `freshStart`'s `fresh: true` is only readable beside the `endSession`
	// it otherwise duplicates. The four functions stay UNMEMOISED, as they were: memoising them in
	// passing would be a behaviour change smuggled into a move.
	// The last 21 lines are two more `settingsModal`s — the terminal pane and the engines sheet
	// were each written out twice, eleven props and five props, identical in both places. Two
	// copies of eleven props is exactly how the engine-turn banner came to render in one session
	// view and not the other (#545).
	// Still NOT moved, and measured again rather than assumed: the two render branches (~39 and
	// ~36 values read, with ten repos-list.test.ts assertions slicing the solo one out of this file
	// by name) and the Co-pilot thread — `setSummaryHistory` has four writers outside its own
	// region and the hook would have to sit between `voice` and `useCodingLoop`, which each need
	// the other. That is a deferred-binding ref, not a seam.
	// +8 at #67: the unusable-checkout notice, which this surface did not render AT ALL — a
	// `coder-repo` owner saw the two truncated words "Path unusable" in a header caption beside an
	// Open button that would fail, and no way to reach the folder field that fixes it. One line of
	// JSX; the other seven are the comment saying which surface was blind and why that is the one
	// that mattered (it is the surface the duplicate-instance incident happened on). The decision,
	// the wording and the control are ./repo-repair + ./RepoUnusableNotice, shared with ReposList
	// so the two surfaces cannot report one directory differently — which is why this is +8 and
	// not the +30 an inline banner would have cost.
	"agents/coder/web/src/CodingTab.tsx": 990, // +3 at #869: the import and the two call sites of RunnerSetupChecklist (the card itself is its own file). +7 at #894: a link to a deleted session says so above the repo list; the load records that it succeeded.
	// +18 for #425: two Chrome launch flags, the args array reformatted one-per-line to fit them,
	// and the paragraph saying why they are a PAIR. `--use-fake-ui-for-media-stream` on its own
	// auto-GRANTS the real microphone to any page the agent drives — strictly worse than the prompt
	// it removes — so the second flag is not belt-and-braces, it is the point. That sentence has to
	// live next to the flags, because removing "the redundant-looking one" is the obvious tidy-up.
	// +51 for #627/#629: the commit guard's two probes and the act-boundary hook. The RULES are in
	// `commit-guard.ts` (a new file, pure and unit-tested); what is here is what cannot leave — the
	// `browser_evaluate` call that asks the live DOM about the element, and the refusal placed
	// immediately before `callBrowserTool`. That placement is the whole fix: every guard before it
	// ran in the cloud and read a label the model wrote, while this file clicks by `ref` and never
	// reads that label. Splitting the hook out of the method it must precede would put the ordering
	// back in the reader's head.
	// +29 at #847: bounded capture receipt updates one LocalRunner task, its durable store and its event log; splitting that command would fragment the state transition.
	// +19 at #944: constructs the local browser research runtime and picks its browser per profile (the shared signed-in one, or a throwaway one in the run folder); the runtime itself is local-browser/runtime.ts.
	// +27 at #896: `liveWork()` — what a restart would destroy — and `requestShutdown`, which is
	// how `--replace` asks instead of killing. The counts exist so a replace can REFUSE while a
	// Codex turn, a research run or an application fill is live; `pkill` destroyed them silently.
	"packages/browser-runner/src/runner.ts": 1353, // +4 at #1759: the web.extract.netguard capability line, the engine check call in requireWebExtractProfile and its import; the rule itself lives in web-extract-sandbox.ts. // +1 at #1753: the armed guard is handed a report callback that records refusals on the task timeline; the proxy is web-extract-proxy.ts. // +34 at #1751: the read-only web.extract task — its profile/arming helpers, the pre-browser action/URL checks in browserAct, and the guard hand-off to the mcp policy; the rules themselves live in web-extract-sandbox.ts. // #1486: owned-work power lifecycle wiring; assertion logic and timers live in work-power.ts. // #1490: route automatic uploads through the verified chooser and live task checks; remove first-input fallback. // #1487: expose subject-bound call pages and observed state; sampling and HTTP validation live in separate modules. // #1480: bind website policy to browser tasks and retain native browser.open approval state; parsing and decisions live in browser-website-access.ts. // #1433: freeze owner screenshot policy per task and apply it to action and handoff captures. #1431: native launch and takeover extracted into browser-launch.ts and takeover-native.ts; ratchet lowered. #1429: per-instance browser state wiring; session lifecycle lives in browser-sessions.ts. +21 at #1409: the commit-guard refusal and the raw-mouse scroll both record through `McpRuntime` (`refused`/`recordExternal`), the three evaluate probes and the dialog auto-clear are marked `internal`, and `browserAct`/`browserSnapshot` set the call-recorder subject from `taskId`. +7 at #1420: the 0.0.84 dialog-detection comment and dropping `res.isError` from the modal-state check — a dialog the action itself opens now rides on a successful response, not an error one. +3 at #1105: the live view's browser controls — the takeover-nav import, its one dispatch line in takeoverInput, and `url` on the frame (the controls themselves live in takeover-nav.ts). // +10 at #1100: the post-run sign-in runtime (field, its why, construction, live work, shutdown) — the runtime itself is local-apply/sign-in-runtime.ts. // +24 at #841/PR842: the Website Builder's local author — its broker credential taken out of the task on arrival, constructed, launched when its task is created (a failed launch marks the task failed with the reason), refined as one more turn, and counted as live work; the worker itself is site-builder/runtime.ts. // +4 at #1087: the runtime's crash log, held beside its store (the field, its why, and its construction). +3 at #957: the localApply runtime (field, construction sharing the research browserFor, shutdown). +6 at #956: the local-artifact runtime is constructed, advertised and shut down beside local-browser's.
	// New at #953: the four-line read-only email-lead preflight route belongs beside the existing
	// local-apply routes. Splitting a single ordered route registration would add indirection without
	// reducing its ownership; the page validation itself stays in local-apply/runtime.ts. +3 at
	// #1013: a separate reconciliation dispatcher keeps an ended uncertain attempt out of the
	// mutable application runtime; its policy and evidence logic live in reconciliation-runtime.ts.
	"packages/browser-runner/src/local-apply/bridge.ts": 1188, // #1623 (second pass): sessionGate takes the page's own sign-out evidence (INSPECT_PAGE.signedIn) so an already-signed-in profile with an empty ledger records the site instead of looping at login_required; it amends the gate beside the click path it guards (+9). #1626: holdAccountDeletion asks the owner (missing_answer pause) before a stored-account delete reaches the native dispatch; it needs pauseFor, which is private to the bridge (+27); the classifier lives in full-tools.ts. #1623: finish_sign_in(true) on an already-signed-in page records the site in the session ledger, beside signedIn() it reuses (+10). #1619: dispatch request_new_password / request_sign_in_link and the host hooks they call (+8); the tools live in full-tools.ts. CLI 0.4.231: wire bounded Full review wait and authenticated submission grant; validation stays in review-approval.ts. // #1570: carry verified source/PDF metadata and bind native upload path resolution. // #1539/#1511: expose assessed deferred questions and direct image/recovery helpers; implementations extracted. // #1532: native full-mode dispatch delegates implementation to full-tools.ts. // #1511: list and dispatch the policy-controlled screenshot tool; image capture lives in ApplyReplay. // #1508: bind scoped preference fills to native field labels; validation and source precedence live in instance-preferences.ts. // #1501: pass typed source authority to the extracted citizenship-option validator at the guarded click boundary. // #1484: preserve checkpoint authority only for a page-bound native chooser opened by the approved click. // #1480: route website admission by explicit owner mode beside the existing pause/checkpoint transitions; shared policy evaluation lives in browser-website-access.ts. // #1478: expose existing domain pause to the native dispatch guard (admitDomain). // #1474/#1475: preserve witnessed automatic auth returns across return navigation, reconcile stale actions, and refuse incomplete owner questions beside the guarded transitions they govern. // #1438: native form/origin checks and observed authentication transitions; DOM predicates extracted into sign-in-policy.ts. +1 at #1409: `refuse()` takes an `args` param and calls `this.browser.refused?.()`; the commit-guard, navigate-back and confirmation-wait probes are marked `internal`. +2 at #1419: `page?(): MaskablePage | null` on the host, and the capture call site reads it instead of the MCP tool interface — Playwright-native masking needs a real `Page`. +6 at #1420: `browser_run_code_unsafe` added to REFUSED alongside the retired `browser_run_code` name, with the comment explaining the allowlist below is the real boundary. +104 at #1412: the agent-driven sign-in substate — a `login_required` pause the cloud answers with secret NAMES becomes the CLI's job: names are forwarded for the browser to substitute, anything else into a credential field is refused, the wall's own buttons are session clicks (only while the wall is on screen, so the commit guard keeps the application's submit), `request_sign_in_code` waits for the emailed code, and the wall going away ends it. The rules read best beside the pause and click paths they amend. +12 at #1133 (second pass): `review` records a run that entered nothing, with no sign-in and no other blocker, as `incomplete` with its reason instead of review.ready count 0. +8 at #1133 (crossed 800 from 799): a page-changing click follows a tab it opened — `clickAndFollow` and its import; the tab counting and its why live in follow-tab.ts.
	"packages/browser-runner/src/server.ts": 986, // +9 at #1755: the /coding/checkout-recover route dispatch (the logic is coding/checkout-recover.ts). +4 at #1736: the background-job route dispatch (the routes live in coding/job-routes.ts). +9 at #1714: the dispatch of the checkout-strategy routes (admit, worktrees, publish, finish) and the reconcile of leftover worktrees at runner start; the logic is coding/isolated-routes.ts. +3 at #1709: the worktree-discard route dispatch (logic in coding/worktree-routes.ts). +8 at #1700: the branch route dispatch (logic in coding/branch-routes.ts). +2 at #1673: the /local-browser/frame and /local-browser/input owner-view routes (logic in local-browser/runtime.ts). #1486: acquire/release owned-work assertion at authorized request dispatch; implementation lives in work-power.ts. // #1480: pass trusted website metadata and register exact-pause browser.open resume. // #1468: authenticated completed-run document export route; implementation in local-artifact/documents.ts.  +12 at #1465: the /coding/push-capability route — whether the identity plain `git push` over HTTPS resolves can actually push to the named repos; the logic is coding/https-push-identity.ts. // #1444: preserve the typed uncertain-start refusal across the HTTP boundary. #1431: read-only browser session evidence endpoint. #1429: request browser scope wrapper; routing decisions live in browser-request.ts. +13 at #1409: the one `/browser-calls` pull route, dispatched by subject kind, plus `taskId` threaded onto `/browser/act`. +1 at #1412: the `/local-apply/sign-in-secrets` route line. // +23 at #1406: /tmux/run now wraps the command in start/end markers and waits for the end one (with its exit code) instead of just the pane going quiet, and /tmux/capture dispatches to the cursor-based `since` path — the logic for both is coding/tmux.ts. +3 at #1131: the /secure/sudo route and its import beside /secure/type — the logic is coding/secure-sudo.ts. +1 at #1230: the account-creation route. +3 at #1057 slice 3: the native act routes share the read routes' dispatch (their logic is native/act-route.js). +3 at #1358: /coding/capture reads the cloud ack cursor (record-cursor.ts). +10 at #1324: the /coding/checkout-clean route (stash/discard a checkout with a backup); the logic is coding/checkout-clean.ts. +1 at #1229: the /local-apply/vault-sign-in dispatch; the logic is local-apply/vault-sign-in.ts. +4 at #1178: the /coding/capture route reads the run-ownership lease (`platformRun`) a platform run sends; the lease itself is CodingRuntime.holdForRun. +3 at #1272: the Windows runner routes (readiness, legacy-install migration) are async and answered before the synchronous actions-runner router — the logic is in coding/windows-runner-routes.ts. +4 at #1265: the dispatch of the /coding/cleanup/* routes (their logic is handleCleanupRoute in coding/cleanup-routes.ts). +8 at #1057 slice 2: the native READ routes' dispatch (the reads themselves live in native/read-route.ts). +6 at #1209: the /coding/actions-runner/* dispatch (its logic is routeActionsRunner in coding/actions-runner.ts). +10 at #1077: the /coding/park-snapshot and /coding/park-restore routes (the verbs live in coding/park-snapshot.ts). +1 at #1106: the /local-apply/email-code dispatch. +3 at #1100: the /local-apply/sign-in* dispatch beside reconciliation's; the routes live in sign-in-runtime.ts. // +3 at #841/PR842: the bridge forwarder also serves Website Builder runs, and POST /tasks/:id/site-builder/refine. // +13 at #1087: the request boundary records a 5xx as a crash report (the recorder itself lives in request-failure.ts), and `listen` REJECTS on a bind failure instead of emitting an unhandled `error` that left the runtime neither started nor exited. +7 at #1057: the read-only /native/preflight route — its two-line reason and one dispatch; the probe lives in native/preflight.ts. // +6 at #1063: the /local-browser/shots and /local-apply/shots replay pulls, beside each runtime's /status.
	"packages/browser-runner/src/local-apply/runtime.ts": 1095, // +1 at #1194: instanceOfRun, the one-line read of a run's instance that the request guard (request-instance.ts) refuses another agent by. #1619: the sign-in request wait generalized to code/new password/link, the mailbox-link route validation and in-page open, and the frozen authorization on the host (+39); the tools live in full-tools.ts. CLI 0.4.231: exact-page review lease, expiry and scoped directive lifecycle wiring; grant validation lives in review-approval.ts. // #1570: abortable async PDF preparation, injected renderer, and exact native upload path binding. // #1538/#1526: bind current sources, recovery callback and terminal execution evidence; implementations extracted. // #1532: configure accepted tools and preserve unverified external outcomes; helpers extracted. // #1530: carry the frozen escalation level; decision logic lives in separate helpers.  // #1511: propagate explicit local model configuration and bounded identity evidence; adapters and metadata reader remain separate. #1508: project owner-instance preferences into working sources and retain exact application-answer question metadata. // #1501: validate whole resumed answers before applying the batch; preserve source labels and separate actual owner answers from question text through launch and resume. // #1484/#1488: unify early/waiting terminal directives and truthful zero-progress outcomes; #1487 adds subject-bound diagnostic reads. // #1480: bind owner website policy and verify exact website decision before releasing a paused run. // #1478/#1479: install the native domain guard and validate exact per-run grants against the current pause before applying answers. // #1468: move cloud staging and existing artifact validation into documents.ts.  +1 at #1419: the bridge host's `page` getter, reading the run's own `handoffPage`. +13 at #1412/#1422: a test-only gate (`refuseIfMacrosDisabledForTest`, env `PAGS_TEST_DISABLE_SIGN_IN_MACROS`) on the three retired-in-#1422 macros, so a fixture can prove the agent-driven path alone clears a sign-in wall. +81 at #1412: `signInSecrets()` (the sign-in-secrets route: validation, the run's browser map, the result redaction list, the release into `signing_in`), the code wait and the wipe on every exit, and the three host hooks handed to the bridge; the typing rules are bridge.ts. +9 at #1230: accountCreation(), the account-creation step's entry beside vaultSignIn(). +9 at #1229: vaultSignIn(), the vault sign-in's entry on a run paused for a sign-in (its checks, its own browser, its release); the typing is local-apply/vault-sign-in.ts. +21 at #1121: a question pause parks the run (ends it blocked, frees the machine slot) — the PARKABLE_PAUSES set and the branch in pause(), each with its why. +13 at #1079: the envelope's optional `ownerAnswers` (parsed within a resume's bounds, dropped never cut) grounded as an `owner answers` source at launch. +9 at #1106: `emailCode` — the run paused for a sign-in hands its own browser, trace and release to the email-code step (the step itself is email-code.ts), plus its two imports. +1 at #1098: the preflight reads the live page's title, which names a posting the owner pasted with none. // +10 at #1094/#1069: every trace and pause URL is reduced to origin and path before it leaves the machine (emit + pause), and the run browser's site-session ledger is handed to the bridge. // +1 at #1064: the screenshots-off note beside the zero-cap recorder. #1063: crossed 800 with the run's replay recorder and its /shots page; the recorder itself is local-browser/replay.ts.
	"packages/browser-runner/src/test-job-server-auth.ts": 847, // NEW at #1422 (735 -> 847): the sign-up-with-code synthetic fixture — two routes (/register/code, /register/code/verify) and their two pages, so a registration that must be confirmed by an emailed code (not an instant /register) can be driven end to end through the agent-driven sign-in path, the same way the two-step and emailed-code shapes already are.
	// New pin at #946: the local browser capability is validated at the three agent write doors (#945) and served back resolved by both capabilities routes (#946) — four lines over the line; splitting the agents router is its own change.
	"workers/api/src/routes/agents.ts": 822, // #1480: validate and return creator website-access defaults alongside existing browser capabilities. // #1431: engine/profile validation and creator readback; logic in browser-settings.ts. #1429: validate and expose the browser-mode default at existing creator endpoints. +2 at #1237: the template operator-manual routes registered (their own module, agents-operator-manual.ts).
	// +45 at #263: `probeMcpSurface`, so the connection test can ask about resources and prompts
	// on the one guarded path out of this Worker. Raised rather than split — the network belongs
	// with the rest of the transport, and the reasoning it feeds is pure and lives in
	// mcp-connection.ts, which is where a split would have put it anyway.
	// +107 at #264, and most of it is prose rather than logic. A call that hits a server→client ask
	// now PAUSES instead of failing: `pauseForUserInput` parks the call and `elicitationRound`
	// bounds how often that may happen. Raised rather than split, because the paragraphs are the
	// point — the header note and the one beside `pauseForUserInput` say why answering an
	// elicitation in band is impossible on this transport (three independent reasons), why the
	// resume is a RETRY through `mcp_call_tool` rather than a direct dispatch (it re-checks #262
	// consent and re-resolves the #286 credential), and why a pause that cannot be completed must
	// fall back to the honest refusal instead of promising a form that never appears. A reader who
	// finds the code without those will eventually "simplify" the fallback away. The decisions
	// themselves are pure and live in lib/mcp-elicitation.ts, and the storage in
	// lib/mcp-input-requests.ts — which is where a split would have put them.
	// +6 at #563: one `mutates:` line per tool. `scope` answers "does the write-consent gate
	// apply", which is not "does this change anything" — six lines is the whole cost of the six
	// MCP tools answering the second question too, and it belongs beside each declaration for the
	// same reason `scope` does.
	// +46 at #752: six `untrustedOutput:` lines, plus the FENCING note in the header rewritten to
	// record a reversal rather than a tidy-up. This file wrote the fencing rule down (#263) and then
	// broke it twice in its own body — `mcp_call_tool` returned a remote payload bare thirty lines
	// below a fenced sibling (#748), and the catalog tools were excused on a size argument that does
	// not answer a content question. Both misses were invisible to the guard of the day, which asked
	// only whether this MODULE ever called `fenceUntrusted`. The prose is what stops the next author
	// re-deriving the excuse; splitting the file would move it away from the six declarations it
	// explains, which is the same defect one file over.
	// -24 at #847: the pure result-envelope parser moved to mcp-result.ts, where its runtime-artifact consumer shares the boundary; transport stays here.
	"workers/api/src/lib/connectors/mcp.ts": 1426, // +55 at #1267: per-account probe/call support — accountId/accountLabel resolution (ambiguous / pinned_account_gone) threaded through connect/probe/call for a generic MCP endpoint that now holds several labelled accounts.
	// New at #883: the no-repository refusal gained the coding_repo_add / coding_repo_remove remedies an
	// MCP caller can act on. The refusal's branches are asserted together, so they stay in one place.
	"workers/api/src/lib/connectors/repo-local.ts": 839, // +18 at #1070: repo_find globs — the old-runner fallback filter and its lower-bound note (the matcher itself is lib/path-glob.ts). +13 at #898: truncation made visible (paging, marked cuts, refused over-length writes). +1 at #954: `startColumn` on repo_read_file.
	// New at #847: GitHub binding uniqueness is repo persistence, so findExistingRepoBinding stays with the D1 repo store rather than creating a one-query sibling. +12 at #579: retireDisplacedRuns announces the runs it closes as `run.stalled`; the read of which rows it closed belongs beside the write that closed them.
	// +35 at #883/#879: `effectiveCloneStatus` (a folderless binding is `needs_path`, derived where rows are
	// mapped so every reader agrees) and `claimFreeSessionDriver` (apply-now's never-steal claim, beside
	// the claim/release pair it must not diverge from). Both are repo/session persistence.
	"workers/api/src/lib/coding-pause.ts": 845, // +16 at #1389: a question the run already has an answer to is not parked on again (the ask step reports it; this continues with that answer and closes the takeover it had opened), and a `needs_input` with no field name delivers its answer verbatim; the matching rule is lib/coding-answered-questions.ts. +2 at #1743: the verdict names the answered question and the job result it handed over, so the next decision's record lists the evidence it had. +2 at #1736: the bind dep and its import. +1 at #1736: deliver on the jobPark dep. +17 at #1736: the jobPark dep, its dispatch and its stopReason row (the loop itself is lib/background-job-park.ts). #1621: crossed 800 with the engine fallback's hook (the import, the `switchEngine` dep and its doc, one early return in resolvePause); the fallback itself is engine-fallback.ts.
	"workers/api/src/lib/coding-store.ts": 957, // +8 at #1621: setSessionEngine, the writer of a session's launch command AND client type together (the engine fallback switches CLI). +9 at #1670: the strategy column read and its guarded write.+11 at #1392: setSessionLaunchCommand, the one writer of a session's launch command (the model fallback rewrites its model flag for a run and puts it back), with its doc. +7 at #1379: the repo row/view carry the folder's resolution trail (three columns on RepoRow, three on toRepo); the recorder itself is coding-workdir-resolution.ts. +1 at #1142: deleteRepo also deletes the binding's per-machine checkouts in its batch (the FK would otherwise refuse). +38 at #1178: the orphan reconcile and `endSession` take the NOT_DRIVEN guard (a live driver claim or a ticking run owns a session), and `reassignSessionNode` reactivates a suspended one in the same UPDATE; both are SQL that has to sit beside the statements they guard. +1 at #1077: a runner reconnect does not reactivate the session of a run that released its checkout. +2 at #1076: the orphan reconcile skips a session whose run is parked on a question (it stopped that engine on purpose). +1 at #1015: deleteRepo clears the sessions' directives (FK child of coding_sessions). +7 at #1012: the binding's numeric GitHub id, version and last-retarget columns on RepoRow/toRepo, and deleteRepo clearing its retarget audits (FK child); the retarget itself lives in coding-repo-retarget.ts.
	// NEW at #981: the Applications control surface crossed 800 adding the post-fill approval stage —
	// the action table entries that offer it on `awaiting_review` and at a supervisor checkpoint, and
	// the four-line branch that performs it. The decision, the continuation and the reply shape all
	// live in `lib/local-apply/approve-continue.ts`, which is why this is +23 and not +190; what is
	// here is the queue's own vocabulary (which actions a status permits), the four-line branch, and
	// `isIdempotentApprovalRepeat` — the one rule that cannot live in the apply domain because it is
	// about this file's own permitted-action check. That vocabulary belongs with the rest of the
	// lifecycle table rather than in a second file nobody reads beside it.
	// +4 at #991: the `blocked` branch split in two. A tailoring block has no form and no final
	// control, so it keeps `retry_tailoring`; a block whose FILL ran offers the same one-job
	// approval the other post-fill states do. That is the live gap the issue was filed from — the
	// record said "approve this application to let it be sent" while no action could.
	// NEW at #993: the Runner's dispatch/settle module crossed 800 teaching the queue to decide the
	// submit mode when a run reaches the machine rather than when it was parked. The two rules that
	// carry it — claim the approval at dispatch, hand it back when the run ends having sent nothing
	// — were extracted to `local-apply/approval-at-dispatch.ts` first (913 → 826), because they are
	// a different subject from the dispatch plumbing and read better alone. What is left here is
	// this file's own: the gate's counting options, the release call on each path that ends a run,
	// and the comments explaining why the mode could not be trusted from the queued row.
	"workers/api/src/lib/loop-drivers.ts": 812, // +6 at #1728: the coding driver hands a queue entry's recorded approval to the start guard (which validates it) and marks a repair run as maintenance; the logic itself is in start-idempotency.ts. // #1402: write-scope admission — an objective naming a repo outside this instance's scope is refused right after pickLoopRepo resolves the repo, before the idempotency check; the check itself (writeScopeAdmissionRefusal) lives in write-scope-admission.ts, this file only wires it in and carries its reason/detail in LoopStartResult.
	"packages/browser-runner/src/local-apply/contract.ts": 938, // #1619: mirrored PAGS_NEW_PASSWORD, link, newPassword/link requests and frozen accountOperations (+8). CLI 0.4.231: mirrored review deadline and exact-run submission-authorization wire types. // #1560: mirrored bounded final-answer pause metadata; execution lives in extracted helpers. // CLI 0.4.225: mirrored positive preflight receipt, frozen command timeout and explicit owner-pause wire types. // #1538/#1526: identical dependency-free source/evidence wire types and bounded parser. // #1532: mirrored acceptance and submission-verification wire types. // #1530: self-contained mirrored wire contract adds escalation and model assessment types.
	"workers/api/src/lib/local-apply/contract.ts": 938, // #1619: byte-identical mirror of the runner contract (+8). CLI 0.4.231: byte-identical review deadline and scoped authorization wire types. // #1560: mirrored bounded final-answer pause metadata; execution lives in extracted helpers. // CLI 0.4.225: mirrored positive preflight receipt, frozen command timeout and explicit owner-pause wire types. // #1538/#1526: identical dependency-free source/evidence wire types and bounded parser. // #1532: mirrored acceptance and submission-verification wire types. // #1530: must remain byte-identical to the runner wire contract.
	"workers/api/src/lib/local-apply/apply.ts": 1045, // #1527: an ended runner is drained of its remaining status pages before the run settles (+8). // CLI 0.4.231: project live review and reconcile approval delivery; authority logic is extracted. // #1570: independent PDF-upload runner compatibility gate for new and queued fills. // #1538: refresh exact-run owner identity at immediate/queued dispatch with version gate; snapshot helper extracted. // #1532: direct and queued accepted-tool gates; policy helper extracted. // #1530: carry the frozen escalation level; decision logic lives in separate helpers.  // #1511: propagate explicit local model configuration and bounded identity evidence; adapters and metadata reader remain separate. #1508: read fresh owner-instance preferences before direct and queued dispatch and record answer-free provenance. // #1503: connect input attention to run reads and scheduled reconciliation; logic stays in its helper. // #1487: ingest durable browser evidence during application sync through the shared evidence module. // #1480: carry frozen website settings and compatibility gates, connect durable website questions, and forward exact-pause answers; helpers own request state. // #1478/#1479: require the exact-domain runtime contract before persisting answers or forwarding a domain grant. // #1468: hydrate verified PAGS documents before immediate and queued dispatch; helper owns storage validation.  #1439/#1444: active-time and at-most-once dispatch transitions; helpers live in active-clock.ts and approval-at-dispatch.ts. +12 at #1412: the agent-driven sign-in runs first in the `login_required` chain (the macros only when it had nothing to give or the runner is older), the emailed-code / signed-in follow-up while the runner reports `signing_in`, and the status `signIn` parse — each line beside the chain it amends. // +3 at #1230: account creation after the email-code and vault sign-ins, and its alert suppression. +29 at #1079: a question pause records an owner decision; resume stores answers FIRST (an ended run keeps them for the next fill instead of refusing); both dispatches carry the application's kept answers and mark them applied — the store is lib/owner-decisions.ts. +10 at #1106: the sign-in pause is not the owner's while the email-code sign-in will try it, and each sync advances it and alerts the owner only if it fails (the state machine lives in email-code-sign-in.ts). +2 at #1094/#1069: a sign-in pause URL keeps origin and path only — the `traceUrl` import and its why. // +8 at #1073: both fill guards honour an unspent owner assertion, the start spends it before the claim, and the run's trace names it. +2 at #1068: the uncertain-submit owner notice call (notifyUncertainSubmit lives in handoff-notification.ts). +5 at #1064: the owner screenshot switch read at fill start, recorded on the run policy + trace, and the gated frame pull. +7 at #1063: the fill run's replay frames pulled beside its trace (ingestRunnerShots in lib/browser-artifacts.ts). // +6 at #1022: ownerFillEvent — an owner start after any fill gets a per-attempt key; +31 at #953: durable CLI result receipt/reconciliation belongs beside the dispatch and settlement CAS operations, so its evidence cannot diverge from the application outcome. +25 at #953: terminal-outcome notification must stay directly after the same CAS projection that makes it idempotent, while the factual copy/deep-link builder keeps the policy-aware delivery in one place.
	// +12 at #988: the control surface now attaches the single redacted execution projection to
	// application queue items. Projection construction itself lives in execution-projection.ts; the remaining lines are the queue's typed field and its one construction boundary. +4 at #997: a runnerless Gmail Scout is classified from its durable Apply handoff, so its intentionally null runtime cannot hide private leads from this queue.
	"workers/api/src/lib/gmail-scout/scan.ts": 841, // e055301d pages the lead reader past the 200-record clamp (pin raised in the 1667 push, main failed the ratchet). #1606: store() applies the search-page, employer-inference and repost rules (lead-hygiene.ts).
	"workers/api/src/lib/applications/control.ts": 824, // CLI 0.4.231: live owner-review actions; ended uncertain runs remain non-retryable. // #1540: route ended answer saves to dedicated atomic helper. // #1532: preserve frozen full-tool verification in projections. // #1498: extract browser-safe response DTOs. // #1478: carry bounded per-run domain approval through the application version check to resume. // +2 at #1464: preserve sanitized navigation URL in the application trace projection. // +22 at #1073: the action table reads the owner's not-submitted assertion (attemptBlocks / assertable, and start_fill/request_review no longer offered when an attempted submit blocks them), the input fields it carries, and the three-line dispatch — the handler itself lives in local-apply/owner-assertion.ts. +2 at #1066: retry_tailoring passes the owner's answers to retryTailoring and reports how many were saved. // +1 at #1022 (live cc90cd13): a closed card shows no current run. // +3 at #1022: the queue's `health` field, its import and doc line; the logic is pipeline-health.ts; +1 at #1022: owner starts dispatch from ownerFillEvent, never the spent ready event; +4 at #1022: a materials_ready card stops presenting its finished (spent) fill run as current — the projection belongs beside currentRun.
	// -1 at #325: the JSON-string coercion create_agent and update_agent each had inline moved
	// to `http.ts` as `parseJsonArg`, which is where the two copies could stop disagreeing about
	// what a MALFORMED string means (create silently dropped it, update refused). Pin lowered so
	// the ground is kept, per this ratchet's own rule.
	// +4 at #375, raised late: c9ea1eb grew this file and did not move the pin with it. The
	// growth is four lines of comment and nothing else — the zod enum LOST a member
	// (INSURANCE_QUOTES, which no `[[workflows]]` binding backs) and gained a note naming
	// `agent-workflows.ts` as the canonical table plus the drift test that now holds this mirror
	// equal to it. This worker builds standalone and cannot import the catalog, so the comment is
	// the only thing at this call site that says where the truth lives.
	// +3 at #408, all comment: `coding_session_fresh` now sends `fresh: true`. Raised rather than
	// split because the three lines ARE the change — the POST body gained one field, and the reason
	// is that a policy in another Worker (a new session continues the repo's recent conversation)
	// would otherwise have deleted this tool's entire contract without touching this file. A reader
	// who finds the flag without finding that sentence will drop it as redundant.
	// +4 at #593: `coding_session_capture` now projects the four fields that make `runState`
	// FALSIFIABLE — `runnerConnected`, `alive`, `ready`, `authPrompt`. The API answers `idle` on
	// three different paths and disambiguates with exactly those, so without them "the engine is
	// idle", "the machine is gone" and "the probe failed" arrived over MCP as one answer. Raised
	// rather than split because the lines ARE the fix: the projection is the defect, and the
	// paragraph beside it records what `git log -L` established — the three-field shape came from
	// the tool's original commit and was never a payload decision, which the ticket had inferred it
	// was. The vocabulary those fields describe is rendered from a constant in `state-vocabulary.ts`,
	// which is where the growth would otherwise have been.
	// +8 at #595: `my_agents` served 66,013 bytes against a calling host's 64 KiB limit — measured
	// in production, already compact, so #586 did not help it — and now takes `offset`/`limit` and
	// pages. The eight lines here are the two arguments, their descriptions and the call; the
	// SHAPING is in `src/agent-listing.ts`, a new pure module, precisely so that this file did not
	// absorb it. That is the split this ratchet asks for, taken in the same commit as the growth.
	// +11 at #681: `agent_deploy_status` was the sole GitHub-backed tool with no `token` and no
	// `ownsAgent()` check, reaching GitHub with the worker's own credential for any repo name in
	// the org. It now carries the same guard chain as its sibling `trigger_agent_deploy` — token
	// param, `requirePermission("read")`, and the ownership check. Raised rather than split: the
	// eleven lines ARE the security fix, inline handler logic that mirrors the tool directly above
	// it in this file and cannot be extracted without separating the guard from what it guards.
	//
	// −247 at #696: the ten coding-surface registrations moved verbatim to `src/coding-tools.ts`,
	// where the eleventh (`coding_session_open`) joined them. The file was at one line of headroom
	// against its pin, so the ratchet's own instruction decided the shape of the fix: split rather
	// than raise. Recorded at the new floor in the same commit, which is the half that makes it a
	// ratchet — #138's 126 reclaimed lines were back inside hours.
	// −11 at #703: `PLATFORM_GUIDE` moved verbatim to `src/platform-guide.ts`. Recorded at the new
	// floor in the same commit, for the reason the #696 note above gives. SLACK would have tolerated
	// leaving it at 933, but that keeps 11 lines of headroom on a file already split twice.
	//
	// +11 at #702: a per-call `token` argument set `subject: undefined`, and `audit()` no-ops
	// without a subject — so a scripted caller wrote NO audit row from any tool, mutating or
	// not, including the one that runs code on the owner's machine. Split rather than absorbed:
	// the resolver, its one-entry `exp`-aware memo and the rationale all went to the new
	// `src/audit-subject.ts`, which is also what keeps `safety.ts` importing only `./http.js`
	// the way the other OFO stores vendor it. The eleven lines that stayed are the cache field
	// and the `safety()` branch that hands the thunk over — the wiring cannot leave the class
	// that owns `this.env` and the per-connection state.
	//
	// The two landed in the same batch and cancel to the pin's previous value. Both notes stay:
	// the number is the ledger's conclusion, not its content, and a net-zero that erased the
	// shrink would leave #703's eleven lines silently available — which is the case the #696
	// note above exists to name.
	// +24 for #783: the pinned session. `init()` branches to `initPinned` before any
	// platform-wide registration (so a pinned DO registers nothing it should not), the
	// pipeline installer takes a metadata resolver instead of hardcoding the platform one, and
	// `apiHandler` is wrapped so `/mcp/i/<id>` reaches the same transport. The work itself —
	// the URL parse, the row filter, the registrar, the three fixed tools — is `pinned.ts` and
	// `json-schema-zod.ts`; what stayed here is the wiring that needs `this.env`, `this.token`
	// and `this.safety`, which cannot leave the class that owns the per-connection state.
	// +5 for #787: the `touch` hook on the registration pipeline — one import, one memo field,
	// and the two-line wiring that hands `touchedInstance(input, pinned)` to the recorder. The
	// recorder, the throttle and the storage shape are `recent-instances.ts`; the tool that reads
	// them back is `instance-tools/recent.ts`. What stayed here is, again, only what needs
	// `this.safety` and the pinned id.
	// +52 at #759: `userGroups` gains one bounded retry, and forty of those lines are why. An empty
	// group set here is not a small failure — `init()` latches `toolsRegistered` and registers ONCE
	// per Durable Object, so a single blip removes the entire coding/apply/repo surface from
	// `tools/list` for that DO's whole life. The comment also records the trap that made the old
	// shape unreachable (`apiCall` RETURNS a non-2xx as `{error}` rather than throwing, so the
	// `catch` never fired for the failure it was written for) and states what the retry does NOT
	// fix — the latch — so the next reader does not mistake a narrowed window for a closed one.
	// +23 at #803: the latch the #759 note above said was NOT fixed. `userGroups` now THROWS after
	// its bounded retry instead of returning the empty set a user with no surfaced agents also
	// gets, and `init()` resolves it BEFORE `toolsRegistered` and before the pipeline install, so a
	// refused `initialize` leaves nothing latched or registered and the next request starts over.
	// Seven of the lines are code (the error carried, the throw, the pinned branch's own latch);
	// the rest say why the order latch → pipeline → registrations must not change.
	// +16 at #771: the `/mcp/t/<agentSlug>` session's props field, its init branch and method, and
	// the risk→annotations helper both pinned surfaces now share; the surface itself is type-pinned.ts.
	"workers/mcp/src/index.ts": 1110, // +2 at #1752: the provider also protects /v1/instances/ (the outside-app grant surface), split by grant kind, with the FreeAppStore client registered from its secret; the logic is oauth-app-grant.ts. +6 at #1749: the session a call authenticates with is read from the current props, not copied at start (the grant's props are renewed per request, and the embedded session is now short-lived). +4 at #1749: the provider is built with the shared one-hour/renewal-window token options and wrapped so the token-exchange callback can read the signing key per request; the logic is oauth-retention.ts and oauth-token-exchange.ts. +1 at #1743: mcp_audit_log takes api_request_id (the audit lookup by the API correlation id a decision's linked call names). +4 at #1732: withOauthDiscovery wraps the provider; the document rewrite lives in oauth-discovery.ts. #1431: creator engine/profile schema enums. #1429: browserMode enum in the shared creator capability schema. +14 at #1111: PagsMcp.onConnect refuses a JSON-RPC id already in flight in the session before the transport dispatches it (the rule lives in request-isolation.ts). +4 at #1090: mcp_audit_log takes action + since/until (the shared args import, the spread, and refusing an unparseable time). +1 at #1016: mcp_audit_log `receipt` (exact correlation by event/run/queue/session id); +8 at #1016: mcp_audit_log takes cursor + tool and reports a failed ledger read as an error instead of a short page — the ledger itself lives in audit-ledger.ts; +6 at #951: update_agent declares the local_browser runtime and the localBrowser block, with why; +2 at #898: truncation made visible (paging, marked cuts, refused over-length writes).
	// First entry, at #806: the 0.1.48 record took it from 786 to 802. Pinned rather than split
	// because it is an APPEND-ONLY ledger — one hash per published version plus why the surface
	// moved — and `check-surface-lock.mjs --require-history` reads THIS path's git history to prove
	// no published entry was edited; moving old entries to a second file would read as deleting them.
	// +18 at #792: the 0.1.49 record — two new tools and one moved inputSchema, with why. This pin
	// moves with every published version by construction; that is the ledger working, not drift.
	// +16 at #192 (proappstore-online/platform): the 0.1.50 record — recent_instances gains `limit`
	// and a working-first order; the entry says why the cap had hidden a live run. Ledger, not drift.
	// +59 at #847: 0.1.51–0.1.57 are published append-only surface records; moving them would defeat the history check that protects this ledger. +5 at #849: the 0.1.58 record. +5 at #854: the 0.1.59 record. +5 at #856: the 0.1.60 record. +4 at #857: the 0.1.61 record. +4 at #858: the 0.1.62 record. +4 at #859: the 0.1.63 record.
	// +3 at #990: a new lock entry for 0.1.97 (runner_update_status) and the two lines saying why.
	// +5 at #991: the 0.1.98 record (set_account_preferences gains `attention.pushOff`, the
	// per-event push control for the generic owner-attention policy) and the four lines saying why
	// an argument — not a tool name — moved the published surface. Append-only ledger, not drift.
	// +6 at #992: the 0.1.99 record (the three notification-policy tool names) and the five
	// lines saying what moved the published surface. Append-only ledger, not drift.
	// +6 for #324: the "Runs on" machine picker had a <label> that named nothing — a label can
	// only name one control and what it labels is a GRID of tiles — so it becomes a named group,
	// which costs a useId, the two lines saying why, and the ignore explaining why not <fieldset>.
	// Not split: three of the six lines are the explanation, and the rest is one hook call.
	// +13 for #351: the write-consent chip on each tool row. The listing said `allowed` and meant
	// two different things, so the row now states the consent verdict beside the switch that reads
	// as its opposite. Raised rather than split — the verdict itself is computed and tested in
	// workers/api/src/lib/instance-tool-policy.ts, and what is here is one pure label function plus
	// the span that renders it, which only means anything next to the row it annotates.
	// +3 more: the write-access checkboxes are built from `per_call` tools as well, so the
	// connector a chip tells you to grant actually has a switch. Three lines, all of them the
	// explanation of why a read-scoped tool belongs in a WRITE list.
	// #357 extracted the Drive/WorkDrive blocks — one <FileConnectorPanel/>, rendered twice —
	// so the tab shrank while gaining the reconnect affordance and the blast-radius line.
	// +2 at #326: the focus re-check listed `instanceId` alongside the `refreshRunner` callback
	// that is already keyed on it, so one id change re-subscribed the listener twice. Removing the
	// redundant dep is one character; the two lines are the note saying why it is not a missing dep.
	// `store/console/src/tabs/SettingsTab.tsx` was 1015 lines. #355 had already moved the ACCOUNT
	// half out (connect/disconnect was never a property of an agent) and left a note saying the
	// shrink was recorded, not banked — the split was still owed. #305 paid it: two blocks with
	// their own data and their own writes left for components/RunnerPanel.tsx (three endpoints, a
	// refresh cycle, the node pin) and components/ToolPermissions.tsx (the tool switches, the
	// write-consent checkboxes and the MCP grants — three views of one allow-list that had drifted
	// apart while spread across the file). Every phrase either renders now comes from a tested
	// module: lib/runnerPanel.ts, lib/toolPolicy.ts and lib/voiceSummary.ts. 629 lines, so its
	// entry is gone rather than lowered — which is what this guard asks for under LIMIT.
	// +6 for #319: the voice turn's live capture is accepted and stored on the message beside
	// `audioKey`. Raised rather than split — it is one field on the record that handleChat
	// already builds, and putting it anywhere else would give it a second retention rule.
	// +19 for #337: the DO task store gets the treatment memory already had — a create-time
	// ceiling, provenance pinned on update (an owner edit takes ownership; nothing on the HTTP
	// path can move it back), and a delete that 404s instead of claiming success on a key that
	// was never there. Raised rather than split: each is two or three lines inside a handler
	// that must stay with its siblings, and every DECISION they encode — staleness, the
	// injection cap, the ceiling, the read shape — lives in lib/agent-tasks.ts, which is where
	// a split would have put them anyway.
	// +36 for #342: deleting ONE turn. The handler is the clear-messages handler's shape applied to
	// a span — list, delete the keys, return the audio ids for the route to drop — plus the prose
	// saying which of the three things a delete removes and, more importantly, which it cannot.
	// Raised rather than split: it belongs beside the clear it must not diverge from, and the
	// DECISION it encodes (what a turn IS) is pure and lives in lib/chat-turns.ts.
	// +6 for #279: the chat turn's response now carries the destination the user asked to be moved
	// to. Raised rather than split, and the six lines are five of comment and one of code — the
	// spread onto the existing `json(...)`. The comment is the load-bearing part: it says the field
	// is attached HERE and on no broadcast, no system message and no poll, which is the property
	// that makes a move nobody asked for impossible rather than merely discouraged.
	// +6 for #406, five of them comment. `/messages` now STAMPS an assistant message that wrote its
	// own tool results instead of serving it as an ordinary answer. The prose is the part worth the
	// lines: it says the stamp is computed on every read and never persisted, which is the whole
	// reason it reaches rows written before #395's guard existed — including in a DO that has been
	// asleep since — and it says this route marks rather than redacts, because the user acted on
	// that text and the record of what they acted on is the one thing that must not be edited.
	// +19 for #428, and almost all of it prose. `/messages` now seeks with an exclusive cursor and
	// reports a MEASURED `hasMore`. The rule — the key format and the cursor vocabulary — lives in
	// lib/message-page.ts with its tests, precisely so this file keeps only the wiring; the lines
	// that stayed here are the ones that say WHY, namely that the fabrication stamp (#406) is
	// decided per message and therefore applies to every page, not only the newest one.
	// +22 for #429: `handleChat` submits its turn through a gate, so two turns cannot run against
	// one agent, sample the same run at different instants and contradict each other. Thirteen of
	// the lines are the paragraph explaining that the user message is durable and broadcast BEFORE
	// the gate sees it — the gate decides when an arrival is answered and never whether — because
	// that is the sentence a future reader needs before they are tempted to move the gate earlier.
	// The queue itself is pure and tested in lib/chat-turn-gate.ts.
	// +25 for #442: ~+40 of feature less ~−15 of tidy-up. `runTurn` reads a stored round before
	// thinking and stores one when a turn that ran tools fails, so a retry continues from results
	// already paid for rather than re-fetching them — and where those tools were writes, does not
	// commit the side effect twice. Decisions are pure in lib/resumable-round.ts; the −15 is the
	// fourth copy of one five-field system-message literal collapsing into `systemMessage()`.
	// +6 for #514, four of them comment: the user message and the assistant reply both carry the
	// turn id the caller minted. Raised rather than split — it is one optional field on the two
	// message literals `handleChat`/`runTurn` already build, exactly like `dictation` above, and
	// moving it elsewhere would separate it from the messages it identifies. The lines that matter
	// are the prose: before this the ONLY join from a transcript to its trace was a timestamp, and
	// the trace's `chat.in` timestamp was stamped at the END of the turn (measured 7.8s late).
	// +27 for #518, of which the executable part is one call: `think` now runs through
	// `thinkWithAutoResume`, so a retryable failure that carried a round is retried ONCE from that
	// round instead of being handed to a user who cannot reproduce the sentence it is keyed to. The
	// rest is the `chat.auto_resumed` event (a recovery nobody can count is one nobody trusts) and
	// the paragraph naming why the platform retries rather than the person. The decision, the
	// bound and the consumption are pure and tested in lib/resumable-round.ts — the same split #442
	// took, which is why this raise is wiring and prose rather than logic.
	// +1 for #724: a `type RepoAuthContext` import, so `handleIngestRepo` parses the ingest body
	// with the exact type `addRepo` accepts rather than widening it at the seam. Signed rather than
	// dodged — `Parameters<typeof addRepo>[2]["auth"]` would have bought the number by making the
	// line harder to read, which is the opposite of what this ratchet is for.
	// +5 for #754: accept assignedBy:"trigger" from the request body (1 line), cap title (1) and
	// description (1) at ingest, the updated comment (1), and the AgentTask type annotation (1).
	"workers/api/src/agent-do.ts": 1328, // +3 at #1608: the Original Finder's result route; the rule is pure in lib/original-finder/match.js. #1468: exact owner-scoped Files document transport route and import.  +3 at #1403: the internal POST /activity/push-timeout route, naming the third case beside runner-attach/write-refused the one guarded `if` already carried — the handler lives in agent-do-storage-routes.ts, which also gained the type. // +3 at #1114: the internal POST /activity/runner-attach route, so an attach attempt and its outcome reach instance_activity (handler in agent-do-storage-routes.ts). +26 at #1086: the WebSocket handlers separate a client's unparseable frame (answered, not logged) from a server failure (recorded under the socket's pinned user and the DO's name), and gain the `webSocketError` handler there was none of — the socket's own handlers, which cannot live outside the DO class. +2 at #1085: the DO request catch names its own agentId so logError can verify an owner and instance (the line and its why) — the alarm catch carries it on its existing line.  +2 at #1030: routes POST /job-leads/:id/browser-verification to the storage route that applies a verification outcome (applyJobLeadBrowserVerification). // +2 at #1004: the internal, owner-scoped exact-version Tailor-source materialization route is placed before the generic file GET to keep its narrower semantics reachable. +3 at #953: the lead's application-status writeback route (application_* fields only). +1 at #852: `modelChosen`, recorded only with a validated brain pick. +13 at #898: the `truncated` flag on the chat reply, the omitted-history window, and refusing an over-length owner task. +4 at #955 (b547ec47; pin raised at #954): the job-lead triage dispatch — its own DO operation, never a side effect of the generic record update.
	// +11 at #980: the `scan` card field a Job Search Scout's run writes, passed through the way
	// #978's `application` is — a leaf payload module (local-browser/scan-card-payload.ts) so the
	// GENERIC board still imports nothing from the local-browser domain, plus its parse at read time.
// +19 at #987: the read-time join for application cards — an application card reported
	// `attempts: 1` for an application with four correlated fill runs, because `attempts` counts
	// card rows. Mirrors the coding join above it (#592) and, like it, cannot be a write-through.
		"workers/api/src/lib/board.ts": 899, // +14 at #1097: board order is run order — three card fields (position, queueEntry, runQueue) with their why, the overlay's position, a column move clearing it, and the queued objectives + sort + marker hook; the rule and placement live in board-order.ts / board-reorder.ts. // +1 at #953: application cards bypass generic manual lanes so a completed runtime cannot mask the durable application outcome. +16 at #978: the `application` field a run card carries and the one line that passes it through — its TYPE and parser live with the domain that writes them (applications/application-board.ts), which is why this is +16 and not +60. // +37 at #895: the card's issue fields (lane, issueRun, closingCommit, priority, codingSessionId) with their meaning, the repo filter, and the #682 link keeping its repo; the derivation itself lives in board-issues.ts. #898 crossed 800: a job key is REFUSED past its limit (an id cut would merge two cards), and card text is cut visibly.
	"workers/mcp/src/instance-tools/runtime.ts": 812, // +1 at #1383: list_runner_nodes forwards include_paused. #924 crossed 800: runner_resource_history, the machine's two-tier history.
	// +3 for #308: an import plus the two lines saying why three steps unwrap the fence that the
	// connectors now apply at the source. Raised rather than split — the growth is a comment and
	// one import, and splitting the step catalog to absorb three lines would be the tail wagging.
	// +2 for #326: fan_out's `concurrency` option is gone (schema property, description clause, and
	// the local that read it — nothing ever used the value), replaced by four lines saying why it
	// must not come back. The knob is the kind of debt the deleted code cannot record: a model that
	// sets it believes it tuned throughput. Net is code removed, prose added.
	// +16 for #396: three DECLARATIONS (geocode/fan_out `dispatches`, enrich `dispatchesFromInput`)
	// and the paragraphs saying why each one is where it is. Raised rather than split, and this file
	// is the only correct home: the whole bug was that "what a step dispatches" lived apart from the
	// handler that dispatches it, so the pre-flight read step NAMES while `geocode` quietly needed
	// `http_request`. A separate table would be the same defect one file over. The rule that reads
	// them is pure in lib/pipeline-tool-policy.ts, and step-dispatch.test.ts derives the same table
	// from this source so a declaration cannot be forgotten.
	// +33 for #563: twelve `mutates:` declarations and the paragraphs for the five that are not
	// obvious from the scope beside them — `dedupe_upsert` (scope:"read" because there is no
	// connector to consent to, and it writes the instance's collection anyway), `fan_out` and
	// `enrich` (they run a request or a tool supplied as INPUT, so they mutate whenever what they
	// were handed does), `geocode` (a POST that is a search) and `ai_generate` (spends tokens,
	// changes nothing). Raised rather than split for the reason #396 raised it: a step's own facts
	// belong beside the handler, and a separate mutation table would be the same defect one file
	// over. The set is pinned with its denominator in lib/tool-mutation-report.test.ts.
	// +66 at #630/#640: `dedupe_upsert` now tells a failed write apart from a deliberate skip —
	// its own counter, the DO's error message read off the response body it used to discard, a
	// refusal when EVERY attempted write failed, and the pump's other counters kept instead of
	// only `delivered` — and `fan_out pages` reports `hasMore` so a cap is not read as a complete
	// sweep. Raised rather than split for the same reason as the raise above: a step's facts
	// belong beside its handler, and the parts that COULD move already did — the shortfall
	// sentence and the partial-failure lift both live in lib/pipeline.ts, which is where the run
	// reads them.
	// +12 at #752: one `untrustedOutput:` line per step tool. The answer is `false` for the pure
	// transforms and it is NOT a shrug — a transform re-emits data an ingress already produced, and
	// the re-fence for that belongs where the value meets a model (`lib/prompt-interpolation.ts`,
	// #750), not on a step whose output the binder unwraps. Twelve lines is the whole cost of every
	// step having answered, which is what makes a NEW step unable to ship without answering.
	"workers/api/src/lib/steps.ts": 1082, // +37 at #1634, +12 for its offset-ceiling report (hasMore + offsetCap, never a silent complete sweep): fan_out's "pages" mode gains offset/limit paging (offsetParam/pageSize/limitParam/totalPath) alongside cursor mode, plus the Workday 2000-offset wrap-guard constant and schema/description updates.
	// First entry at #752, crossing LIMIT from 800. The addition is `renderToolContent` — the ONE
	// place a registry tool's result is fenced from its `untrustedOutput` declaration — and the
	// paragraphs saying why it is one place, why `head`/`tail` sit outside the block, and why a
	// bare failure is read as the platform's own refusal. Not split: this is the dispatcher, and
	// the fence rule is a property OF the dispatch. Moving it to a `tool-result-render.ts` would
	// put the rule one import away from `runRegistryTool` and one review away from being forgotten,
	// which is the whole failure mode #752 exists to close. The parts that could genuinely leave
	// already have — `withFraming` is in `untrusted-fence.ts` beside the anchoring rule that makes
	// the head/tail split necessary, and `work-stop.ts`/`work-report.ts`/`terminal-label.ts` are
	// earlier extractions from this same file.
	// +34 for #739: `read_operator_manual` ToolDef (BASE tier, mutates:false, untrustedOutput:true)
	// + its handler, + comments explaining the fence/no-write-path decisions.
	// +20 for #722: the write-consent gate gains its `ask` branch — a connector write the owner set
	// to "Ask each time" goes to the board instead of out. It is TWENTY lines rather than a hundred
	// because everything that could leave did: the card's wording is in `tool-approval.ts` (pure),
	// writing it is in `tool-approval-queue.ts`, and approving one is in `tool-approval-run.ts`,
	// which lives on the route's side of the import graph so this file does not close a cycle
	// through the tool policy. What stayed is the branch itself, and it stayed for the same reason
	// the fence rule above did: this function is the single point every surface passes through —
	// chat, the /tools invoker, MCP and the pipeline runner — and a gate anywhere else is a gate on
	// one surface, which is the same as no gate.
	// +6 at #847: artifact forwarding is part of this dispatch result envelope, beside transfer and render; a second wrapper would only hide that propagation.
	// New entry at #878: 797 → 808 for the repo-less terminal path in coding_session_capture/_message — an import, a bound caller and one branch in each; the logic is src/terminal-fallback.ts, not here.
	"workers/mcp/src/coding-tools.ts": 860, // +2 at #1710: the repo listing documents and types effectiveStrategy (read-only). +19 at #1142: coding_repo_mirror registers beside coding_repos_list/coding_repo_add whose surface it extends (one registration, the work is an API route). +9 at #1262: coding_session_restart succeeds only on ok:true and says what to do when no runner is connected. +5 at #1243: system_status became a deprecated alias registered beside coding_diagnostics, which now resolves a slug as system_status did. // +3 at #881: import + registration of `coding_engine_reauth`, whose body lives in its own coding-reauth-tools.ts. +14 at #1528: coding_session_fresh ends the REQUESTED repo's session (not the first active one) and acts on an unconfirmed stop and a reused reply; the two answers live in coding-fresh.ts, the rest is the tool's own control flow.
	// Pinned at #878 at its size on main: #874 (2b0ca68) grew it past the 800-line default without an entry, which left this ratchet failing for every commit after it. Recorded as it stands — not grown here.
	// +3 at #893: `runCloudflareAi` redacts Cloudflare's error body before it becomes `details` — an import and one call with its two-line why. The redaction is lib/cloudflare-redact.ts.
	// +11 at #914: a system block may ask for the 1-hour cache, and the longer-TTL-first rule is
	// enforced where the blocks are built; the 1-hour write count is read for its 2x price.
	// New entry at #914, crossing LIMIT by 6: the Pilot's prompt split into a 1-hour-cached run prefix
	// and an uncached round tail, with the measurement that justified it in its doc comment.
	// +3 at #878: the terminal record hook — an import and a one-line call with its comment after the handler. It belongs HERE for the reason the gates do: every surface dispatches through this function, and recording anywhere else would record one surface. The storage is lib/terminal-record.ts.
	"workers/api/src/lib/tool-registry.ts": 910, // +1 at #1195: a terminal connector's result is masked at the registry (maskConnectorResult). +1 at #719: the ask-gate condition also queues a tool declaring `approval.everyCall` (gmail_create_filter has no standing authority); the per-call prepare/card lives in tool-approval-queue.ts. +1 at #1015 (target binding): stop_work reads its runs before the target check and narrows to the runs the owner named — the binding itself lives in lib/control-intent.ts (stopTarget/sessionTarget). +5 at #1015: stop_work and end_coding_session refuse without the owner's own request, and a stop that took effect is attributed to the owner — the rule and the attribution live in lib/control-intent.ts. +3 at #898: truncation made visible (paging, marked cuts, refused over-length writes).
	"workers/api/src/lib/connectors/gmail.ts": 962, // +80 at #1279: the per-instance identity gates wired into each tool — identity lookup, verified-sender resolution, scope check, Reply-To recipient, bounded read window and search paging (the logic itself lives in gmail-identity.ts and connectors/gmail-identity-guard.ts). // new at #719 (783 → 881): `gmail_create_filter` — its grant, its per-call approval `prepare` (validate, bind the mailbox, compose the card) and its handler, beside the other Gmail tools they share the token/mailbox/refusal helpers with. The filter rules and card text are pure in lib/gmail-filter.ts.
	// +8 for the #312 stats prompt block. Deliberately not split: the block is two statements
	// and its comment, and it must sit inside the existing config read (`instanceCfg`/`agentCfg`
	// are already in hand) or the prompt costs an extra query per turn. Everything else about
	// stats lives in `lib/stats-*.ts`.
	// +6 more for #318: the recent-work block now also reads the runs this agent DELEGATED, since a
	// supervisor's runs are never on its own instance and the block therefore never fired for one.
	// Not split — the change is one `Promise.all` inside the existing selfModel section, and the
	// rendering it feeds already lives in `lib/work-report.ts`.
	// +26 for #329 (a clock and whose it is) and #340 (the voice channel it does not own). Raised on
	// purpose, and the split it looks like it wants is the one that was already done: every WORD of
	// both lives in `lib/agent-clock.ts` and `lib/agent-style-prompt.ts`, where a unit test can
	// assemble and adjudicate it. What is left here is what only this function can do — one field on
	// the config join it already performs, the turn's instant, and two `systemPrompt +=` lines. Moving
	// those would put a read next to nothing that reads it.
	// +20 for #330's `## Your Agents` block — the standing direction a Lead holds for each agent it
	// supervises. Raised rather than split, and the split it looks like it wants is again already
	// done: the block's every word is rendered by `lib/agent-direction.ts` and its rows come from
	// `lib/supervision.ts`, both unit-tested. What is left here is the gate (only an agent that
	// declares a supervision tool pays for the read) and one `systemPrompt +=` — and the gate has to
	// be here, next to the capabilities it reads.
	// +63 at #395, and the split it looks like it wants is the one that was already done: what a
	// reply CLAIMS, what the turn actually ran, the correction handed back and the answer that
	// replaces a second fabrication are all pure and live in lib/invented-results.ts with their
	// tests. What landed here is the one thing only this function can do — `deliver`, the single
	// exit every model-authored reply now leaves through, closing over the turn's own execution
	// record and the message array a correction round has to be appended to. It is raised rather
	// than split because the prose is the point: a reader who finds the audit without finding "the
	// final answer after the loop was never parsed at all, and that is where three invented GitHub
	// issues reached the user" will eventually restore a raw return. security-invariants.test.ts
	// holds the ground the pin cannot.
	// +21 for #279: a registry tool may now hand back a destination for the CLIENT as well as text
	// for the model, so the loop accumulates the two halves separately and `deliver` — #395's single
	// exit, which is exactly the seam this needed — reads the destination back out. An accumulator
	// rather than a flag, because a transfer resolved in one round must still travel when a later
	// round calls no tools and returns early. The tool result handed on to the model and the
	// `tool_call` broadcast is rebuilt field by field, so a client directive cannot ride out on a
	// push channel. Picking the destination is pure and lives in lib/conversation-transfer.ts.
	// +25 at #397, and it is a NET SIMPLIFICATION of the thing it grew: four hand-written
	// `runUserWorkersAi(env, userId, effectiveModel, …)` argument lists became one `chatComplete`
	// wrapper, so the file has fewer provider calls in it than before, not more. What it gained is
	// the cap they all now name and the `stop_reason` read they all now share — the fact the
	// platform had in the response body and threw away, which is why a Repo Coder reply that
	// stopped mid-`import` was stored and shown as the whole answer. It cannot be split out: the
	// wrapper closes over `effectiveModel`, `userId` and the turn's own truncation flag, and the
	// flag has to be readable at BOTH delivery exits. The decisions that can be pure — the cap, the
	// provider-verdict test, the sentence the user reads — are, in lib/reply-truncation.ts with
	// their tests, and agent-think.test.ts asserts over this source that there is still exactly one
	// call site.
	// +8 at #399 (two imports, one consent read, five lines of why): the connector list states the
	// RESOLVED write consent instead of the rule that a gate exists, which is what made a tmux agent
	// with four granted write tools refuse the work and send its owner to enable a setting that was
	// already on. The rendering — every label, and the one sentence saying what to do when a tool
	// genuinely IS blocked — is pure and lives in lib/connector-tool-prompt.ts with its tests. What
	// is left here is the one thing only this function can do: read the instance's consent rows at
	// the moment the prompt is built, which is exactly what a cache would have got wrong.
	// +50 at #398, and about two thirds of it is prose about a protocol change that is invisible in
	// the diff: a tool result now arrives as the PLATFORM's `tool_result` block on a `user` turn,
	// answering the model's own `tool_use` turn, instead of as an assistant paragraph that narrated
	// them while the `tool_use` turn was dropped entirely. That old shape is the convention #395's
	// fabrication imitated — the model reproduced the format it was shown every turn — so a reader
	// who finds the branch without finding WHY will eventually simplify it back to two string
	// pushes, which is the bug. The decisions are pure and live in lib/anthropic-tool-turns.ts with
	// their tests: which ids must be answered, the turn that answers them, the merge that cannot
	// bury a result, and the pairing that stops an orphan 400ing the whole chat. What is left here
	// is the part only this function can do — recording each call's outcome against its id as the
	// round executes, choosing the branch from whether the completion carried blocks at all, and
	// `proseOnly()` — the provider requires `tools` to be DEFINED whenever the messages contain tool
	// blocks, so the two completions that deliberately send none (the final answer, and #395's
	// correction round) declare them with `tool_choice:"none"` instead. Omitting them is a 400 on
	// the whole turn rather than a worse reply, which is exactly the kind of constraint that has to
	// be written down beside the call that would otherwise look fine.
	// +1 at #416, and the line is an import. The ten-line ternary that rendered a repo's clone status
	// left every state it did not enumerate — `needs_attention`, `unknown` — printing as the raw enum
	// token, so #405's diagnosis ("the configured checkout … is EMPTY") was stored and never said. It
	// is now one call to lib/repo-status-prompt.ts, where the phrase table is `satisfies
	// Record<CloneStatus, string>`: adding a seventh status without giving it prose is a compile
	// error, which is the actual defence — the old chain was type-safe against exactly this leak. The
	// decisions that can be pure all are (the table, the diagnosis budget, the truncation of a
	// runner-supplied error string) with their tests, so this file got smaller in logic and longer by
	// one import.
	// +7 at #406, one of code and one an import. Stored history passes through
	// `redactFabricatedHistory` before it becomes the prompt, because #395's guard protects the turn
	// it is on and a fabrication written before it shipped was still being read back — one turn on
	// the reporting instance restated an invented ticket list as "as I just fetched" fifteen hours
	// later, having run no tools at all. The five comment lines say what is withheld (the model's
	// reading) and what is not (the stored row, which the console still gets), since a future reader
	// finding a redactor on the context path will otherwise assume the transcript was edited.
	// +6 at #427: one import and a five-line note on `record`, the single seam where a tool result
	// re-enters the next round's prompt. The note is the point — the cap sits ABOVE every deliberate
	// per-tool cap, and a reader who does not know that will read it as a policy about context
	// budgets and start lowering it. The logic itself is one call in lib/tool-result-cap.ts.
	// −1 at #453 (`resolveResponseStyle` hoisted above the repo block so `indexedReposPrompt` knows
	// whether plain speech was asked for; the stale comment at the old site went with it) and +10 at
	// #459 — prompt PROSE, not logic: a HONESTY clause covering asserted FAILURE, where everything
	// already there guarded only false success. A live agent called a working run "stalled … nothing
	// I can do" while the engine was mid-edit. A prompt module beside agent-style-prompt.ts is the
	// better home (#315 did this for the capability literals), but that is not a bug fix's business.
	// +37 at #442, WIRING only: the resume option, the seeded dedup/tool-log/round state, the replay
	// of stored rounds into the transcript, and the `resumableNow()` closure both provider-failure
	// exits hand to the error. Every DECISION is pure in lib/resumable-round.ts, where a split would
	// have put them; what is left is closure over this function's own loop state and cannot move.
	// +21 at #482: terminal_send_message and tmux_send_message dispatch paths in the tool loop.
	// Multi-step handler, same closure-over-loop-state argument: the call and the context are one.
	// +8 at #494 — one import and a six-line call site, which is the whole of the change that lives
	// here. `config.githubRepo` had exactly one reader (`instances-deploy.ts`, for the console), so
	// an Operator asked which repository it worked on answered from memory, and answered "was it
	// deployed?" from a scraped terminal pane while GitHub Actions held a green run. Every part
	// that could move did: the wording, the owner's-zone timestamp, the 3s bound on the lookup and
	// the three outcomes it has to keep distinct are all in lib/deployment-prompt.ts with their own
	// tests. What is left is the call, which needs this function's `instanceCfg`, `userId`,
	// `turnStartedAt` and `ownerTimeZone` and so cannot be lifted out with them.
	// +17 at #291 (third pass). The two `catch {}` here were the "2 of 3 are real" the issue's own
	// re-count named, and the fix could not be a log line: omitting a prompt block is not neutral,
	// because the model then answers "I don't see any repositories" — a confident claim about the
	// account produced by a DO read that failed. Both catches now append the block anyway, marked
	// UNAVAILABLE, reusing the exact vocabulary the terminal grounding rules already use for an
	// unreadable pane. Raised rather than split: the added lines are two prompt strings and the
	// reason they are strings, and they need this function's `systemPrompt` accumulator.
	// +14 for #514, seven of them comment: the paragraph naming FEEDBACK as a third destination
	// beside MEMORY and BEHAVIOUR. Raised rather than split, and it sits directly under the
	// MEMORY-vs-BEHAVIOUR paragraph it extends because the two are one table — subject → memory,
	// manner → behaviour, "you got this wrong" → feedback — and separating them is how a reader
	// stops seeing that. Moving prompt prose into a module was considered and rejected for the
	// same reason the block above gives: these lines need this function's `systemPrompt`
	// accumulator, and a paragraph in a helper is a paragraph nobody reads next to its siblings.
	// +8 at #517, of which three are code: `resolveAgentCapabilities` returns WHICH of its two
	// joins matched instead of discarding it, and the second one IS the agent-template surface —
	// where every tool of a connector in `CONNECTOR_CONSTRAINTS` is refused by decision (#441,
	// `docs/capability-constraints.md`), so they are withheld there rather than offered and then
	// explained. A prompt rule had already been tried and measured: 5/5 replies invented a console
	// path before it, 4/14 after, because `listConsents` is keyed by instance id and returns
	// nothing here, so every write tool rendered "consent NOT granted" and CONSENT_RULE licensed
	// the false remedy. Raised rather than split because the three lines ARE the seam: the surface
	// is only knowable where the two queries are, and it has to reach the one `capabilities` object
	// every downstream gate already reads. Everything that can be pure is — the filter, the empty
	// case that must not fall through to FULL, and the sentence that replaces what was withheld —
	// in lib/template-preview-tools.ts with its tests, which pin the no-op for every other agent by
	// reference equality rather than by inspection.
	// +10 at #528, of which three are code (an import, a turn-scoped ledger of the paths this turn's
	// tool RESULTS contained, and one call that checks a sink's arguments against it before folding).
	// It has to live here because it spans ROUNDS — the read and the issue it gets written into are
	// usually different rounds of one turn — and this loop is the only place that owns a turn. All of
	// the thinking is pure and sits in lib/path-corroboration.ts with its tests: what counts as a
	// path, why a basename collision is the signal (a model creating a new file picks a name; one
	// mis-remembering keeps the name and loses the directory), and why the notice is appended to a
	// SUCCESSFUL result instead of failing the call.
	// +5 at #564, of which ONE is code: a failed tool call writes its own trace row, at `warn`, from
	// the one place `success` still exists as a boolean. One line below it the outcome is a `✅`/`❌`
	// inside a joined string, and the route that logs that string cannot classify what it was handed
	// — which is why `agent_trace(level:"error")` on a live agent showed the last failure as three
	// days older than the ones that broke the session. Every decision the row embodies is in
	// lib/events.ts's `logToolFailure` and NOT here: why one row per FAILURE rather than per tool
	// (this table has no retention cron), why `warn` rather than `error`, and why its message keeps
	// the 600 characters #517 preserved instead of the 200 the summary row cuts to.
	// +31 for #739: the operator manual notice block — a D1 query + conditional prompt injection.
	// +13 at #732 (d5701824, pin raised after the fact): the chat call site now hands the usage
	// ledger a per-section prompt breakdown (system / messages / tools) so `llm.prompt_sections`
	// can say WHICH part of a prompt is the expensive one. Twelve of the thirteen lines are the
	// literal that splits the body it already had; the estimator and its logging are
	// lib/prompt-section-estimates.ts. Raised rather than split: the labels have to be produced
	// where the message array is assembled, and moving them out would hand that module the prompt.
	// −394 at #777: the middle of `runAgentThink` — 371 lines gathering what the agent IS and what
	// it can SEE, and folding that into the messages — moved to `agent-think-prompt.ts`. The file
	// was 1,250 against this pin and 1,071 of those were ONE function, so the ticket's "split along
	// distinct pipeline stages" had exactly one seam wide enough to cut: the stretch on either side
	// shares `allToolLog`, `mutations` and the resumable closure with the tool loop and cannot be
	// lifted without dragging the loop with it.
	//
	// Recorded at the SHRINK arm's insistence, which is the half of this guard that matters here:
	// leaving the pin at 1251 would hand the 394 lines straight back as headroom, and that is
	// numerically how #138's refactor was undone within hours. The new file is 541 and needs no
	// entry (LIMIT is 800) — deliberately, so it has to earn one before it grows.
	"workers/api/src/agent-think.ts": 894, // +5 at #1015: the turn's author (owner vs Loop/supervisor) computed once and handed to registry tools as `ctx.turn` — the authority a control tool reads; the rule is lib/control-intent.ts. +1 at #768: `turnContext`, the per-turn half kept out of the cached prompt. +18 at #851: the Workers AI `tool`-role round and its one act-or-answer re-ask; the protocol itself lives in lib/workers-ai-protocol.ts. +1 at #852: the owner's brain pick passed to the provider seam. +10 at #853 finding 4: a call with unreadable arguments answered in its result slot, shown and traced, with one round to resend it; the parsing and the answer text live in lib/parse-tool-calls.ts. +2 at #853 finding 9: the turn's provider, read off its first completion and passed to every later one; the pinning lives in lib/user-ai.ts.
	// +44 at #379, and roughly two thirds of it is prose. A machine's identity stopped being its
	// hostname: the registration body accepts a stable `machineId` plus the hostnames that machine
	// has worn, the node upsert stores the id (with the COALESCE that stops an OLDER CLI erasing
	// one), and `claimMachineNames` adopts the rows left behind under a dead name — the one thing
	// that migrates a pin already stranded before any of this existed. Raised rather than split
	// because all of it belongs to this module's subject (the runtime tables and the statements
	// that write them); the DECISIONS — what a machine id is, which names are one machine, and
	// what may therefore be claimed — are pure and live in lib/machine-identity.ts with their
	// tests, which is where a split would have put them anyway.
	// -50 at #570. The two response serialisers moved to lib/runtime-response.ts (pure functions of
	// a D1 row: no Hono, no env, no I/O) and `RuntimeRow` to lib/runtime-nodes.ts. The type had to
	// move too: with it here, the new lib module imported a routes module back and
	// `import-graph.test.ts` failed on the cycle — which is the guard doing its job on a split that
	// looked finished. Both are re-exported from here, so no importer moved. Lowered rather than
	// banked, per this guard's own rule: headroom left behind is how a removal gets silently spent.
	// +17 at #587, of which 14 are comment. `updateRuntimeStatus` scopes its `instance_runtimes`
	// write to the node it heard from — that UPDATE had no node filter while the per-node one did,
	// so on a multi-machine account the shared row became one machine's liveness under another's
	// identity and capabilities — and stops advancing `last_seen_at` when the write is `offline`,
	// because "last seen" must mean contact and not the moment we concluded there was none.
	// Raised rather than split: this is two SQL strings in a function that is already the single
	// choke point for the write, and splitting a choke point is how the bypass gets built.
	// +18 at #609, 13 of them comment. The clear-finished status set left the SQL string and became
	// `CLEARED_RUNTIME_TASK_STATUSES`, because a value set that exists only inside a query is one no
	// other file can check itself against — and the MCP tool that drives this endpoint had been
	// publishing `done`, a status no file in this repo declares, for six months. It stays HERE
	// rather than moving to lib/: it is the endpoint's own filter, and the SQL two lines below is
	// its only consumer in this worker. Raising 17 to delete a whole class of drift is the trade
	// this ratchet exists to make visible, not to prevent.
	// +14 at #653, all comment on ONE function. `mirroredTaskEvents` kept the OLDEST 200 events of
	// a ticket and dropped the rest, so a long thread froze and the model answered from a window
	// that had stopped moving. It is now DESC + reverse — invisible at both call sites, which get
	// the order they always did, and therefore exactly the line someone "tidies" back to ASC. Not
	// split: another lane holds this file and a structural move would collide for no gain.
	// +1 for #344: one import. The board link it builds is now `instanceBoardLink`, because a
	// console link a Worker writes by hand is a link nothing checks against the router — two were
	// found broken that way. The line it replaced was the same length; the import is the cost.
	// +8 at #358 (two imports, one capability lookup, five lines of why): the run_browse skip
	// notification is derived from what the agent DECLARES instead of unconditionally naming
	// `pags up`, which for a cloud-only agent is a command that cannot help. Raised rather than
	// split — the sentences themselves are pure and tested in lib/trigger-capability.ts, so what
	// is left here is the one lookup that feeds them.
	// `workers/api/src/lib/triggers.ts` was pinned here at 853 until #412 moved the schedule
	// arithmetic — `normalizeSchedule`, `nextRunAt`, `previewRuns`, `applyJitter` and the new
	// `advanceCron` — into `workers/api/src/lib/cron-schedule.ts`. That took it to 771, under the
	// 800-line threshold, so the entry is gone rather than lowered. The split was forced by the
	// ratchet doing its job: #412 needed one more scheduling function, the file had one line of
	// headroom, and "raise the pin" would have meant defending time arithmetic living in a
	// dispatch module. It could not be defended, so it moved.
	// +30 at #754: cap title (1) + description (1) at ingest in create_task, pass assignedBy:"trigger"
	// (1), and 27 lines of why — the security rationale for the cap and the assignedBy provenance
	// that stops a stranger's text being stamped as the owner's standing instruction.
	// Raised rather than split — the growth is a comment and two small string operations, and
	// splitting the dispatch module to absorb them would hide the rationale from the mechanism.
	// +16 at #847: runtime selection is the trigger adapter that preserves delivery/retry/idempotency; workflow creation already owns the runtime mechanics.
	"workers/api/src/lib/triggers.ts": 845, // +5 at #1608: the find_original_posting dispatch arm and its success line; the queue is lib/original-finder/finder.ts. +8 at #1138: the cron dispatch carries the trigger's scheduled `slotAt`, and the PO triage keys its window on it rather than the wall clock (two windows due together each fired when the minute turned over mid-sweep). +4 at #1027: the `run_po_triage` dispatch branch, its import and its event summary — the wake itself lives in po-triage-wake.ts. +5 at #968: the `start_loop` dispatch — the action that was missing, delegating to run-wake-start.ts (the ~55 lines of it that could have landed here were SPLIT out, which is why this is +5 and not +68). // +3 at #957: the start_application_fill action (dispatch + summary line), mirroring generate_application_materials. +3 at #898: truncation made visible (paging, marked cuts, refused over-length writes).
	// +55 at #391 (a constant, a config field, a timer, and the paragraphs saying why): one-shot
	// turn boundaries moved from three inferred timers to the process's own exit, and the
	// 15-minute backstop had to become an ENFORCED ceiling — a timer that ends the turn — rather
	// than a rule that relabels a live process as idle. Raised rather than split BECAUSE of the
	// prose: the timers looked correct for years, and a reader who finds the new rule without
	// finding "a one-shot engine's exit is the exact boundary, so a quiet timer can only ever fire
	// early" will eventually restore one. The mechanics that could be extracted (the ceiling, the
	// abort note) are four lines each and belong beside the spawn they guard.
	// +12 at #417 (one import, one call, ten lines of why): `settleAct` now takes an unnumbered
	// `pr.open`/`pr.merge` target from the tool_result it already reads the outcome from, so a PR
	// opened with `gh pr create --fill` gets a badge. Eleven of the twelve lines are the doc
	// comment, and it is the point: the scan looks exactly like the temporal pairing
	// `pull-attribution.ts` refuses, and the only thing distinguishing them — that this result is
	// correlated by `tool_use_id`, so it is the command's own answer — lives in that comment.
	// Raised rather than split BECAUSE the mechanics already were: `fillTargetFromResult` and
	// `resultText` are pure, tested, and in engine-acts.ts. What is left here is the one call and
	// the reason a future reader must not "simplify" it into a transcript regex.
	// +31 at #408, and 26 of them are prose. Two additions: a `resumeFrom` config field (the cloud
	// may nominate a PREVIOUS coding-session id whose conversation to adopt, consulted only when
	// this session's own id has no entry) and a `resumedConversation` getter reporting what
	// actually happened. Raised rather than split BECAUSE of the paragraphs. The resume store is
	// four private functions at the bottom of this file keyed by our session id, and that keying is
	// the entire subject of #408 — it meant a reaped session came back cold and silent, while this
	// file's own header says the engine "survives a runner restart", which is true only for the
	// same row. A reader who finds the field without finding why it exists will "simplify" the
	// lookup order, or drop the getter for the cloud's own intent, and the product will start
	// telling users it remembers things it does not. The DECISION — when continuing is still
	// appropriate — is not here at all: it is pure, tested, and in
	// workers/api/src/lib/coding-session-continuity.ts.
	// +41 at #545: the last turn's outcome stops being prose. The exit code was already in this
	// file — pushed into the transcript as `[codex exited with code 1]` and then discarded — so a
	// session whose every turn exited 1 reported alive/ready/idle three times running. What lands
	// here is only the CAPTURE (the per-turn last line, the two recording sites, the getter); the
	// TYPE and the rule that turns an exit into a verdict were split into coding/engine-turn.ts,
	// beside engine-usage/engine-acts/engine-auth, where they are unit-tested without spawning a
	// process. The raise is the residue after that split, not an alternative to it.
	// +45 at #693, and 38 of them are prose. The mechanics are three lines and one field: a `seed`
	// config value, a `pendingSeed` cleared in the expression that reads it, and the first turn
	// sending brief-then-instruction. What justifies the raise is that this file is where ADR 0005's
	// guarantee is actually KEPT — "no code path may hand a user a cold engine when coding_timeline
	// holds content for that repo" is enforced by the two lines here that prefer `--resume` and
	// spend the brief only when there is nothing to prefer. Both are one edit away from being wrong
	// in a way that still passes: seeding a resumed engine duplicates a conversation it is already
	// in, and re-sending the brief on every turn is the unbounded context the ADR names as the cost
	// of owning the conversation. A reader who finds `pendingSeed` without finding why it is
	// consumed once, and why the cloud does not decide it, will do one of those. The COMPOSITION —
	// what a brief says, what it must never claim, and its budget — is not here at all: it is pure,
	// tested, and in workers/api/src/lib/coding-seed-brief.ts.
	// +40 at #889: a failed turn's own output — the per-turn tail, `pushUnframed` (a structured engine's non-JSON lines, where Codex wrote its 401) and the `engine_error` case. They are the stream handlers' own branches, so they live where the stream is read; the bounds and the report are in engine-turn.ts.
	"packages/browser-runner/src/coding/runtime.ts": 969, // +6 at #1755: checkoutRecover() and its import; the logic is checkout-recover.ts. +21 at #1736: the job outbox, the end callback, jobs() and jobEnds(). +3 at #1717: start() takes `trackShellEdits` from the cloud and hands it to the session (logic in shell-edits.ts). +25 at #1714: parkSnapshot resolves ownership from the session's engine-written files (kept past end() in a bounded map), isolatedRouteDeps/reconcileWorktrees hand the checkout-strategy routes their deps, and the coding.worktrees capability; the logic is coding/isolated-routes.ts and edited-paths.ts. +2 at #1709: worktreeRoot, where the managed per-run checkouts live. +13 at #1708: start() puts an isolated-strategy session in a managed worktree and reports it (logic in isolated-start.ts). +5 at #1700: repoWorkDir (the confined checkout folder for a session-less repo call) and the coding.branches capability. +2 at #1493: the message action carries `whenBusy` (queue by default, `interrupt` only when deliberate) and a human takeover input says it interrupts. // +5 at #1459: CloneJobs needs `reposBaseDir` (for its durable receipt path) before it can be constructed, so it moves from a field initializer into the constructor body — one import and the explicit construction call; the reconciliation logic itself lives in repo-clone-job.ts/clone-receipt-store.ts/clone-evidence.ts. // #1457/#1458: reserve a validated clone target for native case identity and expose background clone work; policies remain in dedicated helpers. // +16 at #1446: dispatch fresh-checkout preflight and clone/status through the separate provisioning guard; inspection stays confined. +10 at #1379: start() takes its folder from home-path.ts and reports how it resolved it, and checkRepo() reports the home-relative spelling (the rules live in home-path.ts). +19 at #1358: the capture cursor - snapshot takes an ack, records() reads or drains, and the coding.capture-ack capability. +3 at #1316: import and invoke the leaf model policy before any managed directory, clone or engine spawn. // +6 at #1324: checkoutClean() and the `coding.checkout-clean` capability; the logic is checkout-clean.ts. +6 at #1350: endAfterActs(), `end()` after any GitHub lookup for a just-completed `gh pr merge` has finished, so a merge's evidence is in the final act drain (the lookup itself is merge-evidence.ts). crossed 800 at #1178 (+48): the run-ownership lease — holdForRun / releaseRun / ownedByRun, the `platformRun` field of list(), and the owned-idle blocker in liveWork — which the update guard reads between a run's turns. Next cut: the session registry (owners, leases, takeovers) into its own class.
	"packages/browser-runner/src/coding/headless.ts": 1319, // +28 at #1736: the job tracker field, three engine-event cases, jobsSupported and the stop() close (the logic is session-jobs.ts). +9 at #1717: the session attributes the files its shell commands provably changed (begin on a tool_use, end on its result, clear at turn end) when the cloud asked - the evidence a shared-direct park accepts beside the Edit-tool files; the rule is coding/shell-edits.ts. +9 at #1714: the session records the repo-relative files its engine wrote (`editedPaths`, noteEdit) - the ownership evidence a shared-checkout park accepts; the extraction rule is coding/edited-paths.ts. +70 at #1493: a busy-turn guard (instructions wait behind a running one-shot turn instead of killing it, with a visible queue) and a progress-aware turn watchdog (silence limit + absolute cap, each with its own stated reason) replace the absolute 15-minute kill that ended healthy long turns. // +6 at #1197: the end event's reported session id is read at turn end and handed to the continuity decision, with the pane line when it is adopted; the rule is pure in grok-continuity.ts. +13 at #1350: settleAct hands a completed `gh pr merge` to merge-evidence.ts (trackMergeLookups) instead of publishing it bare, settleActs() lets the run end wait for that lookup, and `config.gh` lets a test inject the `gh` it reads through; the logic lives in merge-evidence.ts. +14 at #1265: the engine is spawned in its own process group with a session marker and per-run TMPDIR, and stop/timeout/abort end what it started — two spawn sites, three kill sites and a small env getter; the logic (planning, escalation, sweeps) lives in coding/cleanup.ts. +1 at #1187: a turn's argv takes the adapter's structured-output flags (Grok's streaming-json), so a refused flag goes with the adapter on the raw retry; the stream itself is read in grok-adapter.ts. +25 at #1156: Grok's runner-owned conversation — its two fields, reading the stored id at construction, `-s`/`-r` on the turn's argv, and the turn-end decision with its one retry without the flags; the rules themselves are pure in grok-continuity.ts. +6 at #1076: the `fresh` flag — a park resumed past the resume window starts without its saved conversation. +4 at #1006: a `pas mcp-auth exec --` preset spawns the wrapper and drives the engine after `--` — the field, its use in the two spawns and the unwrap; the rule is coding/launcher-wrapper.ts. // +11 at #1019 (second pass): the session records the input ids it accepted (bounded) and exposes them, so a retry after a lost reply is reconciled instead of run twice. +5 at #1019 (run objective): input() places the run's objective block between the brief and the instruction and marks it in the pane; the block itself lives in coding/run-objective.ts. +14 at #1019 (third pass): every stdout/stderr handler is fenced to the process that installed it, and the line buffer is cleared for a new process, so a replaced process's late result cannot credit, report or idle its replacement. +41 at #1019: correlated input consumption — the FIFO of written input ids, the one-shot turn's own id, and `consumedInputs`, which credits an input only to the turn that read it (never to the turn it was queued behind). It must sit where inputs are written and turns end. +13 at #898: the transcript counts what it trims, and says when it drops an oversized line. +5 at #924: the engine pid getter that per-session attribution reads.
	// New entry at #687 — 629 → 964, crossing LIMIT by 164. The repo-detail slice
	// (#687) adds three new types (GithubIssueEntry, GithubPullEntry, GithubBranchEntry),
	// their input/output interfaces, an in-process LRU cache, three projection helpers
	// (toIssueEntry, toPullEntry, toBranchEntry), and the public getGithubRepoDetail
	// function — all reading from `gh api GET` endpoints. Growth is additive: the three
	// functions it joins (#685 listGithubRepos / listGithubOrgs, #686 searchGithubRepos)
	// are each distinct read surfaces with no shared state except the spawnSync helper,
	// so splitting by feature would produce three files that all import spawnSync and
	// nothing else from each other. The file header now names all three issue anchors.
	// The implementation is covered by isolation-clean tests in github-browse.test.ts
	// (which tests are excluded from this ratchet by design — the comment at line ~38 says
	// "adding tests would punish the only thing that fixes the problem").
	// +131 at #688: assertReadOnlyGhApiArgs (runtime guard, 55 lines incl. doc), the WRITE_METHODS
	// constant, GithubCredentialScope interface, getGithubCredentialScope (57 lines incl. doc), a
	// 16-line module-header paragraph explaining the enforcement strategy, and the matching updates
	// to the two call-site comments in runGhApi and runGhApiOnce. All additions are in the same
	// file because the guard is a single-chokepoint design: splitting it out would let a future
	// call site import spawnSync directly without going through the guard.
	"packages/browser-runner/src/coding/github-browse.ts": 1097,
	// +22 at #263: the two read-surface probes and their gate lookup on /mcp/test.
	// +6 at #354 (one import, one lookup, three lines of why): the supervision POST now refuses a
	// supervisor whose agent declares no delegation tool, instead of answering 201 for an edge
	// the runtime can never use. Raised rather than split — it belongs with the cycle/tower/
	// fan-out rejections it stands beside, and the RULE it applies is pure and tested in
	// lib/supervision-capability.ts, which is where a split would have put it anyway.
	// +46 at #330: PUT and DELETE for a subordinate's standing direction, and the paragraph saying
	// why they exist at all. Raised rather than split BECAUSE of that paragraph — this pair of
	// handlers is the only place `setBy: "user"` is ever written, which is what stops a prompt
	// injection from becoming a standing instruction, and a reader who finds the routes without
	// finding that sentence will eventually add a third writer. The rules themselves are pure and
	// tested in lib/agent-direction.ts; the store's compare-and-swap is in lib/supervision.ts.
	// +8 at #374: `POST /:id/loop` accepts an optional `repoId`, so the Coding tab's Loop can name
	// the session it is looking at instead of the coding driver taking `repos[0]`. One field, one
	// coercion, and five lines saying why a generic verb carries a driver-specific target — which
	// is the part a reader has to be told, because the obvious reading is that it does not belong
	// here. The choice it feeds (and its two refusals) is pure and tested in lib/loop-drivers.ts.
	// +25 at #352 (three imports, a six-line handler, sixteen lines of why): the connector catalog
	// resolved for ONE instance. Raised rather than split, and it belongs here specifically: this
	// file already owns `/tools`, which is the same question asked about the eleven connectors that
	// HAVE tools — putting the tool-less three somewhere else would be the split that let the two
	// answers disagree. The RULE is pure and tested in lib/instance-connector-policy.ts; what is
	// left at this call site is the one thing only a route can do, resolving the instance's allowed
	// tool names from its capabilities and its owner's off-switches.
	// +106 at #264: the two routes that make a paused outbound-MCP call answerable — list the asks,
	// and submit or cancel one. Raised rather than split BECAUSE of the paragraph above them: the
	// resume goes back through `runRegistryTool("mcp_call_tool")` rather than dispatching the stored
	// call directly, and that is the entire security argument for the design — it means a grant
	// revoked, a tool switched off or a credential deleted while the ask sat in the console stops
	// the retry. A reader who finds these routes without that sentence will eventually "optimise"
	// the re-entry away and turn this into a way to spend a permission the owner took back. The
	// rules the handlers apply are pure and tested in lib/mcp-elicitation.ts, and the one-shot claim
	// is in lib/mcp-input-requests.ts.
	// +8 at #381 (one import, one lookup, six lines of why): PUT …/pipelines/:name now refuses a
	// definition naming a tool the agent does not declare. Raised rather than split, and it belongs
	// at this call site specifically: `validatePipeline` is pure and knows only the registry, so it
	// cannot ask WHOSE agent a definition is being attached to — the capability join is the one
	// thing only a route can do. The RULE is pure and tested in lib/tool-refusal.ts, and the
	// whole-definition check in lib/pipeline-tool-policy.ts, which is where a split would have put
	// it anyway; the enforcing gate is in `runRegistryTool`, not here.
	// +2 at #477: `resolveAccountCeilings` imported and called in the loop route so the per-account
	// loop-iterations ceiling is passed to `sanitizeMaxIterations`. One import, one await, one arg.
	// +12 at #525: one import and one net line of code; the rest is why. Three gates on this route
	// each answered "which tools does this cover", and two of them answered the registry when the
	// listing above them claimed to answer for the agent — so `write_memory` and `fetch_url` could
	// be run by chat, could not be switched off by their owner, and did not appear in the audit an
	// operator is told to trust before handing an agent sensitive data. The rules and the wording
	// went to `lib/builtin-tool-policy.ts` (that is why this is +11 and not +26); what has to stay
	// here is the record of which surface each gate actually covers, because the defect was
	// precisely a route-level guarantee being described as an agent-level one.
	// +8 at #569: the listing route reads a second query flag (`schemas`) and hands both to
	// `projectToolListing`, plus the paragraph saying why the schemas are off by default — the
	// default response was 89 KB and a calling host refused it. The decision and its measurements
	// live in lib/instance-tool-policy.ts, which is where a split would have put them; what is
	// here is the route's own contract, which is what a reader of the route needs.
	// +28 at #580: the two loop-read routes now ship the platform's own verdict — `health` and
	// `waitNote`, from `runHealth`/`waitClause` — beside the raw columns. Four of those lines are
	// the helper and the import; the rest is why, and the why is the whole ticket. A run parked for
	// 4.35 hours reported `running` with a 3.5-minute-old timestamp on every surface, and the fix
	// that split liveness from progress left the READING of the new fields on the agent-facing work
	// report only. So an MCP client still got counters and had to judge for itself, which is
	// measured (`work-report.ts:136-141`) to produce a model calling a mid-edit run stalled. The
	// verdict is NOT computed here — that is the point of the raise: it is imported from the module
	// that defines it, because two surfaces deriving health independently is the defect #580
	// documents rather than the cure. A split would move a four-line decorator away from the two
	// routes that are its only callers.
	// +69 at #715: two routes that let an agent be pointed at ONE of the owner's several connected
	// accounts (GET reports what a call would resolve to and why it might not; PUT stores the
	// choice). Raised rather than split — both are ordinary instance-scoped handlers that belong
	// beside the tool-policy routes they are read with, and the decision they encode is pure and
	// already lives in lib/connector-accounts.ts, which is where the resolver and its tests are.
	// +15 at #632: the PUT pipeline route now rejects a new definition that declares a `sink`
	// (the only path that can emit is dedupe_upsert). The check is a single if-block with comment.
	// +30 at #726: the POST /:id/tools/:name invoker now writes one agent_events row when
	// entry.mutates || entry.reach==="internet". The predicate comment + the logEvent call +
	// the redactSecrets import total ~30 lines.
	// +29 at #788: `POST /:id/loop` gains the `queue_if_busy` branch — enqueue instead of 409 when
	// the refusal is `reason: "busy"`, answered 202 with the queue entry — plus the two imports and
	// the `registerLoopQueueRoutes(toolRoutes)` call, which must sit ABOVE `GET /:id/loop/:runId`
	// because Hono matches in registration order. The queue's own two handlers are NOT here: they
	// are in `routes/loop-queue-routes.ts`, which is what keeps this at +29 instead of +90.
	// +9 at #804: `repairCheckout` on `POST /:id/loop` — three lines of wiring (the body field, the
	// default objective label, the flag on `driver.start`) and one refusal for a non-coding driver,
	// which has no checkout to repair. The brief the flag stands for, and every sentence about it,
	// live in `lib/repo-sync-gate.ts`; what is here is the one fact only this route knows, which is
	// that an objective is required EXCEPT on a repair run.
	// +1 at #806: `registerLoopContinueRoutes(toolRoutes)` and its import — `POST
	// /:id/loop/:runId/continue`, which carries a stopped run's objective onto a fresh run with a
	// new ceiling. The handler is NOT here: it is `routes/loop-continue-routes.ts`, for the same
	// reason the queue's is not, which is what keeps this at +1 rather than +100.
	// +43 at #820: the per-instance iteration bounds. Two are the clamp the loop-start handler
	// applies before it REPORTS a number (the driver clamps again; this one exists so the value
	// returned is the value that will run), and the rest are the `GET`/`PUT /:id/loop-limits`
	// pair. They sit here rather than in their own routes file because they are four lines of
	// handler each over `lib/loop-limits-store.ts` — the arithmetic and the D1 access are both
	// already out of this file, which is what keeps the raise at +43 and not +150.
	// +55 at #722: the write-consent PUT gains a third position (off · ask · always). Most of the
	// raise is prose on two decisions that are each a way the gate could be lost. One: an
	// unrecognised mode is a 400 rather than a coercion to `always` — a typo'd "Ask" stored as
	// "dispatch everything" leaves the owner believing in a gate that is not there. Two: the legacy
	// `{ enabled: true }` body creates a missing row and does NOT reset an existing one's mode,
	// because MCP's `set_instance_connector_consent` sends exactly that body and the alternative
	// lets an agent restore dispatch-without-asking on a connector its owner put behind approval.
	// The storage is in `lib/connector-consent.ts` and the gate in `lib/tool-registry.ts`, so this
	// file took the route and none of the mechanism.
	"workers/api/src/routes/tools.ts": 1627, // +5 at #1728: both busy-queue paths record the owner's approval of a forced start on the entry (the validation and shape are start-idempotency.ts `approvalToRecord`), so the drain can honour it. // +2 at #1612: the not_connected link on mcp/accounts. +19 at #1404: the LIVE issue-closed check made only at the enqueue decision (a stale cache used to let an already-closed issue get queued, failing admission only once the repo freed up with the owner told nothing in between) — hoisted githubRepo, the shared helper and its two call sites; the check itself lives in lib/start-idempotency.ts. // +5 at #1392: PUT /loop-limits refuses a malformed `fallbackModel` (an opt-in safety setting must not lose a typo silently); the check is lib/provider-retry.ts fallbackModelProblem. +5 at #1391: PUT /loop-limits refuses a malformed `providerRetry` and both loop-limits answers carry `effectiveProviderRetry` (the view and the policy are lib/provider-retry.ts). +13 at #1388: POST /loop queues a `queue_if_busy` start BEHIND an earlier entry that is waiting out a timed backoff (so objectives queued in order stay in order) and hands the refusal to the queue as its deferral (reason + first retry); the SQL and the rule live in lib/objective-queue.ts (backingOffAhead, enqueueObjective). // +14 at #1385: POST /loop parses/validates `questions` and passes it to the driver and the queued entry; PUT loop-limits validates it; GET loop-limits and GET run return effectiveQuestions/decisions. The policy lives in lib/question-policy.ts. // +5 at #1312: coding_loop_start accepts and validates `requires`. // +3 at #1185: both loop reads fold the run's session into its verdict (reconcileRunWithSession) — an import and one line per route; the logic lives in lib/coding-run-session.ts. +4 at #1263: a comma-list array is joined before validation (coerceListFields). +1 at #1275: coding_loop_status carries `runnerGate` (the machine's limits and verdict) beside `autoPickup`. +83 at #1267: GET/PUT /:id/mcp/accounts (list accounts on an endpoint, read the resolved/pinned/blocked state) and PUT/DELETE /:id/mcp/credentials gaining account_id (add/rename/remove a labelled account) — the account resolution itself lives in lib/connectors/mcp.ts. +22 at #1253: the start route's repo-resolved duplicate check on every path and the force/forceReason pass-through. // +1 at #1233: coding_loop_status says whether brain-free auto-pickup is on, which picker an empty queue wakes, and its last decision. +2 at #1231: coding_loop_status reads which runs have an answer recorded and unapplied, and says `answerPending`. +15 at #1071: GET /:id/loop/starts/:requestId — the poll for one start, beside the loop routes it answers for. +8 at #1080: GitHub in GET/PUT /:id/connector-accounts — its verified installation bindings listed (chosenBy repository_owner) and a pin refused with the reason; the account source lives in lib/connectors/app-accounts.ts. // +3 at #1097: POST /loop's queuePosition (end | next) — its field, its check, and passing it to the queue. // +1 at #1019: POST /:id/loop marks its objective account-submitted (it proves the account, not the author). +4 at #1009: an owner-liftable refusal (a declared tool switched off) answers with the request's structured blocker instead of a bare 403 — the flow lives in lib/instance-permission-recovery.ts. +1 at #1015: a direct tool invoke is marked an explicit owner act (`turn`). +5 at #1017: GET /loop takes keyset `cursor` / `starts_cursor` beside the legacy offsets and returns `nextCursor` + `complete`; the readers live in agent-loop-store.ts / loop-start-receipts.ts. +4 at #1017: the start route is wrapped by trackStartOutcome (verified actor + claimed client, lifecycle + run/queue links); the logic lives in lib/objective-lifecycle.ts. +1 at #984: `startRefusalIsWaitable` replaces the hand-written `reason === "busy"` on the queue_if_busy branch, so a second waitable refusal (a repo mid-handover) queues instead of failing — one import line, one predicate call, two comment lines for one removed. // +7 at #895: coding_loop_start's `issue`, validated and passed to the driver. +3 at #958: the listing names the instance's runtime, so a pinned session knows a Tailor/Runner gets the application tools. +3 at #886: a busy refusal carries what holds the repo — the import and two lines (the lookup lives in lib/loop-busy.ts). +5 at #925: POST /loop hands back the same-issue entry or run it already has instead of queueing a duplicate — the import, the lookup and its two answers (the matching lives in lib/objective-dedupe.ts). +4 at #903: the two loop reads carry `repoCi` beside `health` — an import and one line per route plus its why; the verdict, the sweep and the reader live in lib/repo-ci-health.ts. +1 at #891: POST /loop answers an engine_auth refusal with its stopReason and recorded runId (the refusal itself lives in lib/engine-auth-refusal.ts). +5 at #877: POST /loop reads `requireRepoChoice` and hands it to the driver (the decision lives in pickLoopRepo). +1 at #854: the per-instance objective cap check (the arithmetic lives in lib/loop-limits.ts). +4 at #771: the invoke route's opt-in `?agent=` type check (the check itself lives in routes/agent-type-tools.ts). +4 at #868: a coding run's start is Pro-gated before its budget pool opens — the import, the gate and its two-line reason. +5 at #898: truncation made visible (paging, marked cuts, refused over-length writes).
	// New entry at #722, crossing LIMIT from 799 to 810. The addition is the approval-time re-check
	// on `runActionableTicket`: a `call_tool` ticket is re-validated against LIVE permissions before
	// it is claimed, because the gate was evaluated when the card was written and the human clicks
	// later — a ticket that outlives its consent would be a stored, approvable, un-gated write.
	// Nine of the eleven lines are the comment saying so, and the check itself is one call into
	// `lib/tool-approval-run.ts`; the dispatch it guards is there too. Splitting this file is worth
	// doing on its own terms (it is the board/ticket surface AND the runtime-task surface), but
	// doing it inside a security fix would bury the fix in a move diff.
	// +8 at #987: the reconciliation call in front of the board read, and the paragraph saying
	// why a bounded idempotent backfill belongs in the generic route (both surfaces are this route).
	// #896: crossed 800 when the duplicate-`pags up` verdict joined the health remedy — a stale
	// relay link with two processes competing is not fixed by re-attaching, so the cause leads.
	"workers/api/src/routes/coding-diagnostics.ts": 840, // +4 at #1714: the machine's retained worktrees for isolated repositories ride the diagnostics answer; the read is lib/isolated-run.ts retainedWorktrees. +23 at #1465: calls the runner's new /coding/push-capability endpoint alongside the existing SSH/gh identity probes, and surfaces its issues (pushCapabilityIssues) beside sshIdentityIssues — the pure attribution logic lives in lib/push-identity.ts. // +5 at #1086: 'runner not connected' on close-sessions is recorded as a warn where the 502 is returned. +3 at #1032: the runner's four-fact statusView (one import, one call); the view is lib/runner-health.ts.
	// #896: crossed 800 when each machine's row gained the duplicate-`pags up` verdict — the
	// platform could not say "there are two" before, because nothing identified a runner process.
	"workers/api/src/routes/instances-tasks.ts": 879, // +8 at #1751: the web.extract branch of POST /tasks and its answer on GET /tasks/:taskId (imports plus two guarded returns); the work is lib/web-extract/. // #1433: replace model-supplied screenshot settings with owner policy. +3 at #1231: task-events takes `task_id`, so a ticket's page reads its own events and an old question cannot fall out of the instance's newest 500. +6 at #1086: the ticket thread's two returned 502s (model failure, empty answer) are recorded where they are built. +14 at #895: the on-demand issue sync route and the board's repo filter. +4 at #868: the no-runtime branch resolves the agent's capabilities so a coding agent's setup card names its GitHub and repository steps. +25 at #898: truncation made visible (paging, marked cuts, refused over-length writes).
	// First entry at #477: Usage.tsx crossed 800 lines as BudgetPanel expanded to cover per-tree
	// run knobs (perTreeCostMicros, perTreeDelegations, perTreeMaxDepth, loopMaxIterations) and
	// their edit fields. The page is one coherent screen — usage data + the limits that bound it —
	// so splitting it would put the two halves of the same user action in separate files.
	// +12 at #486: BudgetPanel adds an observe-only notice (renders when enforced===false from the
	// new API field), reflecting that daily circuit-breaker ceilings are stored but not yet enforced.
	// +60 at #543: every breakdown row now prints TWO figures — notional value and the charged part
	// of it — so `CostCell` joins `TokenCell`, and the four cards get a stacked column header and
	// one shared legend. The prose and the three-state rule (charged / measured-zero / never
	// measured) are NOT here: they are pure in lib/usageFigures.ts with their own tests, which is
	// what keeps this file to the JSX. The rest is the paragraph on `Breakdown` recording why the
	// three column widths are written out at each call site instead of shared through a constant —
	// `truncation.test.ts` reads them as source text, and a constant hides the width from it, which
	// is a guard defeated silently. The seam if it grows again: BudgetPanel and its three helpers
	// (~370 lines) read a different API and answer a different question, and moving them to their
	// own file would not split the SCREEN, which is what the note above is actually about.
	// +10 at #547: the chart's token metric becomes the ceiling's metric (all four token columns,
	// not just I/O) and the tooltip states the split. Two call sites and the paragraph saying why a
	// 4.2M bar was drawn for a day that tripped a 250M ceiling at 268M. The arithmetic itself is
	// pure in lib/usageFigures.ts (`dayTokens`, `tokenSplitLabel`) with the measured day as its
	// fixture.
	// +14 at #551: the "Payer not established" row now states the remedy — the call count, the
	// value, what to store and where — for an account that HAS the gap. Rendered next to the payer
	// notes but styled as an action rather than a caveat, and gated on the bucket existing, because
	// a notice everyone sees is a notice everyone learns to skip. The sentence itself is pure in
	// lib/usageFigures.ts (`unknownPayerRemedy`); what is here is the JSX, the router Link and the
	// paragraph saying why it is an action.
	// +23 at #526: a fourth breakdown card, "By agent instance". `byAgent` groups by the TEMPLATE a
	// creator published, so an owner running seven Repo Coders against seven repositories saw one
	// row carrying all seven — the page could show a five-figure total and not attribute a cent of
	// it to a workspace. The card reuses `Breakdown` verbatim (no new row shape, so the mobile
	// widths and the two money figures come along unchanged); what is here is the card, its
	// interface field, and the paragraph distinguishing the two axes at the point of comparison,
	// which is the only place a reader can confuse them. The gate — show it only when there is more
	// than one instance to compare, since with one it repeats "By agent" — is pure in
	// lib/usageFigures.ts (`showsInstanceBreakdown`) with its own tests.
	// +13 at #544: the note under the charged headline stops hedging and states its own coverage —
	// the earliest call in range we could attribute, and the count and value of the calls before it
	// that therefore cannot be in the figure. `Est. billed` had read $36.35 at 7d, 30d AND all-time.
	// The sentence, the date formatting and the four cases in which it must say NOTHING are pure in
	// lib/usageFigures.ts (`chargedCoverageNote`, `coverageDate`); what is here is the span, its
	// test id, the fallback to the old prose for an API that cannot report coverage, and the
	// paragraph saying why the two differ.
	"store/console/src/pages/Usage.tsx": 983,
	// First entry at #291, crossing 800 by 5 lines. Recorded rather than squeezed, because the
	// alternative on offer was deleting the paragraph that says why the change exists — and the
	// change is the one that stops a dropped GET from arming "Save All Settings" over an empty
	// Personality / Goal / Welcome Message on a PUBLISHED agent. Compressing an explanation to
	// stay under a threshold is how a guard starts producing worse code than it prevents.
	//
	// The seam, when someone takes it (#305): this file is two screens. Everything from
	// `AgentBuilder` down — buildPlan / execute / the plan editor, ~110 lines — is the "describe
	// an agent and have the model scaffold it" wizard, and it shares only `navigate` with the
	// seven-tab editor above it. Splitting there takes this back under LIMIT without a pin.
	// +52 at #793: `saveSettings` re-reads the server on every exit path, and offers the
	// test-fixture guard's own override (#65) instead of relaying advice the console could not act
	// on. Forty of those lines are the WHY: the reported bug was a Library that disagreed with the
	// settings form, and the cause was neither a schema mismatch nor the listing query — it was this
	// form keeping the user's REJECTED selection on screen with nothing to contradict it. That is
	// the kind of defect a future reader deletes as defensive noise unless the incident is written
	// next to it.
	// +98 at #797: the creator's own subscribe path. A template is a definition, not a runnable
	// thing — subscribing is what produces the INSTANCE you chat with — and the only subscribe
	// control in this console has always lived in Browse, which lists the PUBLIC catalogue. So an
	// agent missing from that listing (#793) was unreachable by its own author, which is how one
	// bug presented as two. The decision is a pure `subscribeActionFor` with its own tests rather
	// than a condition in JSX, because this console has no component harness and a verdict embedded
	// in markup is a verdict nothing checks.
		// +3 at #979: `Instance.retirement`, and the first import this file has ever needed — the
	// retirement SHAPE belongs beside the helpers that read it (lib/retirement.ts), not inlined here.
// +6 at #980: `schedule`/`scheduleSummary` on the local-browser settings response and
	// `telemetry` on one run — the SHAPES live in lib/scanSchedule.ts beside the helpers that read
	// them, so what is here is four fields and their reasons.
	// +6 at #986: the card's fillProgress — stage, the sentence the server wrote, the field and
	// attachment counts, the checkpoint phase and what the claim rests on. A copy of the Worker
	// shape by design (check-console-types); without the counts the console could only repeat a
	// status word, which is how "Filled — waiting for your review" came to be shown for a run that
	// had filled nothing.
	// +16 at #991: `AttentionEventSpec` (the owner-attention vocabulary the Preferences controls
	// render from, named rather than another anonymous inline shape — #616's rule), plus the
	// `attention` section on the stored preferences and `attentionEvents` on the GET response.
	// +43 at #992: the notification-policy response types — `NotificationPolicyRule`,
	// `NotificationVocabulary`, `NotificationChannelDecision`, `InstanceNotificationPolicy` and
	// the three new fields on the preferences response. Named rather than inline `api<{…}>`
	// shapes (#616's rule, and `check-console-types.mjs` would otherwise require ledger entries
	// for each), and this is the file that holds every console-visible Worker shape.
	// +3 at #988: the Console imports the named Worker execution projection rather than copying its
	// privacy-sensitive shape. The compile-time parity guard is the intentional boundary.
	"store/console/src/lib/types.ts": 981, // +2 at #1616: Instance.originalFinder (the server's Original Finder verdict) and its why. +2 at #1595: InstanceNotificationPolicy.applicability, the rows an agent cannot raise (GET only). +1 at #1608: the find_original_posting action name. #1532: accepted full-tool settings and frozen run evidence. // +4 at #1131: SecureInputView gains `command` and `commandApproved` (the sudo request the owner approves), two documented fields. +1 at #1230: the accountCreation runner setting. +9 at #1326: KeyVerifyResponse, the console copy of the Verify answer, asserted against its worker leaf in types.test.ts. // +3 at #1237: the operator-manual response types, re-exported from the worker rather than copied. +13 at #1226: Credential gains the vault's has*/updatedAt/lastUsedAt fields the console's credential panel now renders, and CredentialSecrets types the audited reveal. +4 at #1217: the release-notes + Slack response types re-exported from the Worker (imported, not copied) and the account preferences' releaseNotes field. +5 at #1115: Instance.sourceMode, the server's Gmail Scout verdict (the same source_mode rule its mailbox routes gate on). +1 at #1106: ApplicationRunnerSettingsView.signInEmail, the SEEK account address for the email-code sign-in. // +2 at #1100: RuntimeTask.application — the card's lifecycle and block reason, which RunDetail reads to offer the post-run sign-in. // +4 at #1065: the saved local-browser brief on the settings values, and the owner's memory entry offered as one. // +1 at #1068: re-exports the Worker reconciliation response types (no hand-copied mirror). +1 at #1059: the permission-request view carries its `control`, so the card offers tool-specific choices for tool_enabled and write access only for connector_consent. +9 at #1022: ApplicationPipelineHealth, the queue's health block; +5 at #1013: the named reconciliation-handoff resume response replaces an anonymous API shape, so the Console type guard continues to reject unreviewed response contracts. +21 at #1009: the owner-safe permission-request view plus named detail/decision envelopes replace inline API shapes and are held against the import-free Worker contract in types.test.ts. +2 at #975: the card's run diagnostic (cause, counts, signal ids) — why nothing reached the page. +2 at #974: the card's queue view (position, attempts, next attempt, reason) — why a run is waiting rather than failed. +2 at #973: the card's submitAuthorization (the owner's per-application approval, its state and the run that spent it). // #953: crossed 800 with the Applications surface's copies of its Worker shapes (#958) and the Runner settings view; these are copies by design (check-console-types), so the file grows with the surface.
	// New entry at #978 — 801, one line over LIMIT. The application-execution face and its controls
	// were SPLIT OUT first (components/ApplicationRunFace.tsx, following BoardIssueFace), which took
	// the file from 900 to 801; what is left is the board itself. Lowering it further means splitting
	// the card renderers, which is a change to the generic board, not to this ticket.
	// +1 at #981: the application controls pick the POST-FILL confirmation when the card is past
	// `materials_ready`, which is one ternary — the wording itself lives in ApplicationRunFace's
	// table beside the labels, where the rest of the card's vocabulary already is.
	// +2 at #980: the scan card's face, rendered beside the other two — the vocabulary itself is in
	// components/ScanRunFace.tsx, so the board gains an import and a line.
	"store/console/src/tabs/BoardTab.tsx": 850, // +4 at #1698: the four-lane view is wired in (view type, client-only guard, toggle button, render branch, one import); the view itself is components/ExecutionLanes.tsx. +2 at #1308: the column editor takes useModalLock (ref + call) so the page behind it stops scrolling. +1 at #1129: the agent-text markdown import. +1 at #1108: every card's inline action log (CardActionLog, components/ActionLog.tsx) — its import; the prop and render ride existing lines. +38 at #1062: the apply board's Retry (Kanban card + List row) and its single-flight state are back — JOB_APPLY is supported again (they left at #970).
	"workers/api/src/lib/storage-tools.ts": 816, // #1062: re-pinned — the JOB_APPLY chat start is supported again; #969 unpinned it when the retirement shrank it below 800.
	"store/console/src/pages/AgentDetail.tsx": 983, // +7 at #1302: Chat owns one vertical scroll (the chat-tab flags and the short-screen rules, with why). +2 at #1237: the template operator-manual card (its own component, OperatorManualCard). +1 at #1129: the agent-text markdown import. +2 at PR839/#826: the Open-vs-Use lookup reads the roster WITH paused instances (an import and its why). // +1 at #1057: the local_native option in the runtime picker. // +1 at #957: the local_apply runtime option. +1 at #956: the local_artifact runtime option. +6 at #894: a link to a deleted agent says so (MissingSubject) instead of loading forever.
	// First entry at #477: supervision.ts crossed 800 lines before this PR — the ratchet did not
	// catch it because it was not tracked. Adding the entry to record the current state; the right
	// split is the connector-level supervision vs. the agent-direction store, when this file grows
	// again and the split has a natural seam.
	// +20 at #589, and every line of it is the file paying a debt it created. This module holds
	// TWO of the five readers of `agent_loop_runs` (`subordinate_status`, `check_delegation`) and
	// neither applied the platform's own health verdict: for one run parked 4.35 hours they
	// reported `activity:"working"` while `check_instance_loop` (now `coding_loop_status`) reported `waiting` about the same
	// row at the same instant, so a Coder Lead kept waiting on a subordinate that had stopped.
	// The lines are `health`/`waitNote`/`healthLegend` on the drill-down payload plus the two tool
	// descriptions, which had to change because the vocabulary they sell did: `activity` used to
	// mean "a run row says running" and now means "the platform's verdict", and only `idle` still
	// means an agent is free. A description left describing the old field is #585 exactly.
	//
	// NOT split: the seam named above is connector-supervision vs. the agent-direction store, and
	// #589 lands in the FIRST half — splitting there moves the other half out to make room, which
	// is a pin raise wearing a diff.
	// +5 more at #594/#597: `check_delegation`'s `actsLegend` now names WHICH acts carry `ok`.
	// `ok` is obtainable for consequential acts and not for an ordinary tool call — the runner
	// computes `block.is_error` and drops it before it leaves the machine (#597) — and an unscoped
	// promise is how a legend outlives its data, which is the defect #594 was filed about.
	// +6 at #752: one `untrustedOutput:` line per supervision tool. Five are `false` — every field
	// in those payloads is the platform's own record about the owner's own instances — and
	// `check_delegation` is `true`, because its `acts` carry branch names, PR titles and commit
	// subjects observed from a repo. That split is the argument for asking per TOOL rather than per
	// module or per connector reach.
	"workers/api/src/lib/connectors/supervision.ts": 898,
	// First entry at #580/#583, crossing LIMIT from 799 — a file that had been sitting one line
	// under it, which is not a coincidence: work kept being pushed out (`coding-pause.ts`,
	// `coding-wait.ts`, `coding-run-report.ts` are all extractions from here) precisely because
	// there was no room. Both issues put back what only the workflow can hold:
	//
	//   #580 — the run's LIFECYCLE trace. Its `logEvent` count was zero while its four peer
	//          workflows averaged five, so a coding run that stopped without crashing left no
	//          durable record at all. The event vocabulary went to `lib/coding-run-trace.ts`; the
	//          call sites cannot leave, because only the workflow knows where a run's start and end
	//          are.
	//   #583 — the teardown had to become conditional, so a run interrupted by our own deploy is
	//          replayed instead of torn down. That is +1 level of nesting over ~135 existing lines
	//          and a dozen lines of catch. The DECISION is in `lib/coding-failure.ts`; what stayed
	//          is the obedience.
	//
	// The seam, when the next raise makes it worth taking: `closeDelegation` (~80 lines) is a
	// self-contained terminal writer over `{outcome, acts, mergePolicy, ownerTurns}` — a factory
	// taking those as arguments would take this back under LIMIT and would also make the
	// "loop-run row and board card cannot disagree" invariant unit-testable without a Workflow,
	// which is the same argument that moved the pause machine out.
	//
	// +1 at #505, for one assignment: `goal.ownerTurns = ownerTurns`. The counter already existed
	// here and the report stamp already read it; the instruction stamp in `runCodingLoop` read
	// `goal.userHint` instead, which is one round's message and is cleared on the next resume — so a
	// run the human answered in round 1 was told in round 3 that nobody had spoken to it. Only the
	// workflow holds the run-scoped count, so the line cannot live anywhere else, and the file sat
	// EXACTLY on its pin, so there was no line to spend. The reason is carried in `CodingGoal`'s
	// docblock rather than here, and the seam above is unchanged and still the right one.
	// +37 at #676: a SECOND authority gate in the Pilot loop — merge policy bounds what a run may
	// make irreversible, write scope bounds WHERE. They are independent (run csess_f686f1ff was
	// inside its merge policy the whole time and in the wrong organisation), so the gate is wired
	// at both places acts are drained — the capture tick, which can still halt, and the final
	// drain, where a run that ends WITH its pull request lands and only the record is left to
	// write. Splitting the file was considered and rejected here: the two gates read the same
	// drained acts in the same step, and separating them would put the halt further from the
	// thing it halts.
	// +4 at #674: two appendEngineUsageTimeline calls alongside the two existing recordEngineUsage
	// drains in the Pilot loop — one per capture tick, one at the closing drain. Each is one new
	// local variable (pilotUsageRecords / closingUsageRecords) plus the call, both to avoid calling
	// sanitizeEngineUsage twice. The growth goes beside the code it observes, not in a helper file,
	// for the same reason the authority gates in #676 stayed here.
	// +46 at #785: the run reads where its checkout stands against UPSTREAM at start and at end —
	// the `repo-state-start` step now also fetches and counts ahead/behind (one Promise.all beside
	// the existing state read, and a second briefing paragraph in the same specialInstructions
	// block), and a `repo-sync-end` step reports the final position to the timeline and the chat.
	// Beside the state read rather than in a helper, because the two reads are one question ("what
	// base is this run building on") answered in one step, and the sentences are `repo-sync.ts`'s.
	// +21 at #788: the objective-queue drain, as its own terminal `step.do` after `closeDelegation`
	// — one call plus the fourteen lines of why it must be LAST, inside `if (!resuming)`, and why it
	// carries no `.catch`. The decision it triggers lives entirely in `lib/objective-queue-start.ts`;
	// what is here is the one fact only this file knows, which is when the lock is actually free.
	// +12 at #523: the resume note. A run the platform cut off loses its action log with the
	// invocation, so its successor re-does work that is already pushed — the ticket's own run closed
	// ten issues and pushed fifteen times. Two lines of wiring (a `resume-note` step and the
	// assignment) plus one timeline line, and six lines of why: the composition and both durable
	// reads live in `lib/coding-resume-note.ts`, and what is here is the one fact only this file
	// knows, which is that a run is STARTING on this session right now.
	// +24 at #801: the sync GATE. #785 put the upstream verdict in the timeline and left it
	// advisory, and twice a run built on a base nobody had confirmed — #800, and this platform's
	// own coder six commits behind. Four lines of wiring (a `repo-sync-gate` step, the `result`
	// assignment, the loop guard, four lines of telling the owner) and the rest is why: why the
	// gate SETS `result` instead of throwing (a thrown gate reads as a crash through
	// `codingCrashReport`, the confusion #523 had just closed, and would be replayed against the
	// same unconfirmed base), and why the refusal is posted to chat and trace rather than left
	// in the outcome field. The decision, the sentence and the operator's record are all in
	// `lib/repo-sync-gate.ts`; what is here is the one fact only this file knows, which is that
	// a run is about to start against this verdict.
	// +25 at #802: the self-HEAL. The gate above did its job the day it deployed — and stopped
	// this platform's own coder twice in a row, 19 commits behind, for not running a pull the
	// platform could have run. One `repo-self-heal` step between the read and the gate, the
	// `syncAtStart` re-read the gate now decides on, and five lines telling the owner a pointer
	// moved on their checkout (timeline, trace, chat — with the undo). Eligibility, the ask, the
	// independent confirmation and every sentence live in `lib/repo-sync-gate.ts`; the machine
	// re-checks every precondition at the hands in `repo-write.ts`.
	// +12 at #804: the REPAIR run. Four lines of wiring (`repair` read off the goal, the brief
	// swapped in for the objective, the advisory notes withheld from a run they would tell to stop,
	// `repair` handed to the gate) and the trace/timeline label so the record does not carry the
	// whole brief. Eligibility, the brief and the hint live in `lib/repo-sync-gate.ts`.
	// +9 at #814: `waitIdle` becomes a two-branch expression behind `CODING_IDLE_DURABLE` — five lines
	// of wiring and four saying what the flag is NOT known to do (save subrequests). The branch has
	// to be HERE because its two effects are `step.sleep` and the runner guard, which only exist
	// inside the Workflow; the naming, the flag and the cost are `lib/coding-idle-poll.ts`, tested.
	// +2 at #814: `waitIdle` became a block so the step label is derived ONCE above the branch
	// (both arms used to spell the counter-incrementing label for themselves, which was correct only by
	// coincidence). Two lines of structure for a whole class of replay bug; the argument lives in
	// the wiring test, not here, which is why this is +2 and not +10.
	// +1 at #820: the Pilot's per-round default stopped being the literal `40` written twice here
	// and became `PILOT_DEFAULT_MAX_STEPS`, which the coding driver has to clamp by name — an
	// unnamed delegation is the one path where a configured ceiling would otherwise be ignored.
	// The import is the whole line; both use sites are unchanged in length. +1 at #693 slice 2: the `withTurnReplay` import; the Pilot's act site carries its reason inline.
	// This file, crossing its own LIMIT at #456 — and it is not an oddity, it is the guard working.
	// A pin entry is REQUIRED to carry the reason its file grew, so this list is an append-only
	// ledger of decisions: it can only get longer, and the one thing it must never do is get shorter
	// by deleting reasons. The entry is the ledger admitting it is now one of the files it is about.
	// The right split, when the next raise makes it worth doing, is the PINS map into its own data
	// module — the ~50 lines of enforcement above and below are stable and are not what is growing.
	// +4 at #442, which is three pin raises' worth of reasons (agent-think, agent-do, and this) —
	// exactly the "can only get longer by adding reasons" growth the paragraph above predicts.
	// +N again at #456/#443, from the same cause and by a different lane on the same day. Two
	// commits raising this one number independently is the clearest evidence yet that the PINS map
	// wants to be its own data module — see the paragraph above for the split when it is worth it.
	// +5 for #468: the two pins above, and the note saying why they moved.
	// +7 for #469 (the pin above and its note).
	// +13 at #477: three new PINS entries (Usage.tsx, supervision.ts, tools.ts raise) + their reasons.
	// +3 at #486: Usage.tsx raise + its note (the BudgetPanel observe-only notice) + this self-ref.
	// +6 at #491+#482: agent-think + instances raises + their notes + this self-ref.
	// +3 at #492: InstanceDetail raise + its note + this self-ref (one extra for the self-ref updating the count).
	// +12 at #291: the CodingTab raise carries an unusually long reason because the triage IS the
	// deliverable on that issue — it has to record which three writes were silent and why the
	// sentences moved to a sibling module rather than the pin moving further. Plus this self-ref.
	// +14 at #291 (second pass): the CodingTab and InstanceDetail raises above, both of which
	// are pure comment prose recording why a swallow is CORRECT — plus this self-ref. The
	// ledger growing to hold "why this silence is right" is the same growth as "why this file
	// is bigger"; both are reasons, which is the only thing this list is allowed to accumulate.
	// +11 at #494: the agent-think raise above, whose reason has to record what DID move out
	// (wording, timestamp, timeout, the three lookup outcomes) so the next reader can tell a
	// six-line call site from a file nobody split — plus this self-ref.
	// +11 more at #291 (third pass): the CodingTab raise above and its reason.
	// +18 more at #291 (third pass): the use-voice and agent-think raises above, and their reasons.
	// +12 at #291 (third pass): AgentDetail's FIRST entry above, whose reason has to carry both the
	// decision (3 lines over, recorded rather than squeezed) and the seam the next person should
	// take — plus this self-ref. Naming the seam is the part that stops a pin from becoming
	// permanent: an entry that says only "it got bigger" is a number, and this list is a ledger.
	// +7 at #509: the InstanceDetail raise above, whose reason has to say why a one-property
	// growth was recorded rather than squeezed out — plus this self-ref.
	// +8 at #514: the agent-do raise above (a trace id on both messages of a turn) and its reason,
	// plus this self-ref.
	// +6 more at #514: the InstanceDetail entry above is now a LOWERING with its reason, banking
	// the lines `CopyButton` took with it — plus this self-ref.
	// +9 more at #514: the agent-think raise above (the FEEDBACK paragraph) and its reason, plus
	// this self-ref.
	// +8 at #366: the InstanceDetail raise above is ONE line of code (an import), and its reason is
	// longer than the growth it explains — because the interesting part is what was refused, not
	// what was added: collapsing three call sites onto single lines would have cleared the ratchet
	// and made the file worse. Plus this self-ref.
	// +15 at #517: the agent-think raise above — three lines of code that carry WHICH join matched
	// out of `resolveAgentCapabilities` — and a reason longer than the growth, because the part
	// worth reading is the measurement that rejected the cheaper fix. Plus this self-ref.
	// +15 at #518: the agent-do and InstanceDetail raises above — one is a call, one is a line — and
	// both reasons are mostly about a user who speaks rather than types, because that is the fact
	// that turned #442's stored round into a feature nobody could reach. Plus this self-ref.
	// +12 at #543: the Usage.tsx raise above, whose reason names the seam (BudgetPanel) so the next
	// raise has a cheaper option than this one. Plus this self-ref.
	// +7 at #547: the Usage.tsx raise above (the chart's token metric now counts cache, which is
	// 98% of what the ceiling beside it counts). Plus this self-ref.
	// +12 at #549: the CodingTab raise above. Its reason is far longer than the code because the
	// code is one state slot and one banner — what a later reader needs is why a CORRECT outcome
	// (a reused session) gets a notice at all, why it must not be folded into the error span, and
	// why it is not rendered on the strip that span lives on. Plus this self-ref.
	// +9 at #551: the Usage.tsx raise above (the unattributed bucket states its own remedy). Plus
	// this self-ref. Landed the same hour as #549 above, on the same number, which is the third
	// time this map has been raised twice concurrently — the split named at the top (PINS into its
	// own data module) is what stops it.
	// +12 at #525: the routes/tools.ts raise above, whose reason has to name all three gates rather
	// than the one that grew — the listing, the owner's off-switch and the invoker were three
	// answers to one question, and a pin note that mentioned only the listing would leave the next
	// reader thinking the other two were always right. Plus this self-ref.
	// +9 more at #528, landing beside it: the agent-think raise above, whose reason has to say what did NOT move here (the
	// path rules, the wording, the sink table — all in lib/path-corroboration.ts) so the next reader
	// can tell a two-line call site from a file nobody split. Plus this self-ref.
	// +11 at #537: the CodingTab raise above. Its reason is longer than the diff because the diff is
	// two `useState`s and a render — the thing a later reader cannot reconstruct is that the boolean
	// being replaced was not WRONG, it was under-specified, which is why "simplify this back" reads
	// as a tidy-up. Plus this self-ref.
	// +15 at #526: the Usage.tsx raise above (a fourth breakdown card, per agent INSTANCE). Plus
	// this self-ref. Worth noting WHY the raise is only ten lines for a change that also added a
	// 128-line module and a 160-line test: usage.ts crossed the 800-line threshold during it and
	// was SPLIT rather than pinned — the id-resolution concern (its SQL, its label rules) moved to
	// lib/usage-ids.ts, which is a different job from aggregation and the one with the sharp edge.
	// That is the outcome this ratchet is for, so it produced no PINS entry at all.
	// +13 at #544: the Usage.tsx raise above (the charged figure states its own coverage). Plus this
	// self-ref. Same shape as #526 an hour earlier — the coverage computation went to its own module
	// (lib/usage-coverage.ts, 127 lines) rather than into usage.ts, which is 52 lines under the
	// threshold and would have crossed it.
	// +8 at #570: the self-ref for LOWERING the instances-runtime pin above. A pin coming down costs
	// this file the same lines a pin going up does, which is the price of recording why.
	// +12 at #564: the agent-think raise above, whose reason has to say what did NOT move here — the
	// row's level, its 600-character budget and the write-amplification argument all live in
	// lib/events.ts beside the function, because the pin note is read when the FILE grows and those
	// are read when the ROW is questioned. Plus this self-ref.
	// +12 at #563: the two raises above (mcp.ts, steps.ts) and their reasons. The reasons are the
	// artefact — a pin moved without one is the ratchet reading as a formality.
	// +5 at #569: the routes/tools.ts raise above (schemas became opt-in, so the listing fits a
	// response) and this self-ref. Recorded on the way through a three-way rebase, where the two
	// pin lines conflicted and the reasons were the only thing distinguishing them.
	// +14 at #580: the routes/tools.ts raise above (the loop reads now carry `health`/`waitNote`)
	// and this self-ref. The reason is longer than the code it accounts for on purpose — a raise
	// whose note is shorter than "because it grew" is the ratchet reading as a formality.
	// +13 at #587: two raised entries and their reasons. Both are in the same file pair and both
	// say the same thing — a status column was published without the derivation that makes it
	// true — which is the case the split named above (PINS into its own data file) would make
	// cheaper to read. Still not worth doing for two entries.
	// +22 at #589 and #594: the two supervision.ts raises above and this self-ref. It is the THIRD raise in a row
	// (#580, #587, #589) whose reason is the same sentence in a different file — a status column
	// published without the derivation that makes it true — which is now evidence rather than
	// coincidence, and the strongest argument yet for the PINS-into-a-data-file split named above.
	// +11 at #593: the `workers/mcp/src/index.ts` entry above. This file's own pin moves when its
	// PINS comments grow, which is the ratchet applied to itself — those comments ARE the record of
	// why each number moved, so trimming them to stay under a number would delete the only thing
	// that makes a pin auditable rather than arbitrary.
	// +5 at #594/#597: the second supervision.ts raise above and this self-ref.
	// +9 at #609: the instances-runtime raise above plus this line. Recorded in a SECOND commit,
	// which is the honest note: 9bd2ed6 raised that pin and did not notice this file crossing its
	// own, because the run that would have said so was drowned out by other agents' uncommitted
	// work in a shared checkout. It was caught before pushing, by running the gate against the
	// COMMITTED tree in a throwaway worktree — the only place the check measures what CI will.
	// +6 at #595: the `workers/mcp/src/index.ts` raise above plus this line.
	// +22 at #469: the use-voice and convo raises above plus this line. Same honest note as #609 —
	// the two raises were made in a SECOND commit because the first ratchet run was read through a
	// `grep`, which hid two of its three findings behind a filter chosen before the output existed.
	// The gate prints everything it found for a reason; reading a guard's output selectively is the
	// same defect ADR 0002 is about, one layer up.
	// +4 at #537: the CodingTab raise above and its two-part reason (the entry, plus the self-ref
	// in the ledger below), which is what this map costs when a raise is recorded rather than
	// squeezed. Plus this note.
	// +9 at #505: the coding-session.ts raise above is +1 of code and eight lines of why, because a
	// file sitting EXACTLY on its pin makes every one-line wiring a pin decision — which is the
	// ratchet working, and is worth the ledger entry it costs. Plus this note.
	// +12 at #630/#640: the steps.ts raise above and this line. Recorded in a SECOND commit, the
	// same honest note #609 and #469 carry: the growth landed across two issue commits and the
	// ratchet was not run until the full bar before pushing. Caught before the push, which is
	// the point of running the bar there, but the pin and the growth did not travel together.
	// +10 at #627/#629: the runner.ts raise above is one number and seven lines of why the guard has
	// to sit inside the method rather than beside it. Plus this note.
	// +11 at #676: the coding-session.ts raise above and this note. The ratchet also caught
	// coding-store.ts crossing 800 in the same change, and that one was NOT pinned — the function
	// it had gained (`registeredRepoSlugs`) moved into `repo-write-scope.ts`, where the rest of the
	// same question already lived. A pin was the easy answer and the wrong one; the gate asking for
	// a decision is what produced the better placement.
	// +4 at #653: this file grows when a pin is raised, because a raised pin without its reason is
	// the thing this registry exists to prevent. Its own ceiling has to follow, or recording WHY
	// would itself be the violation.
	// +9 at #681: the index.ts raise above (agent_deploy_status's ownership guard, six lines of why)
	// and this note. Same self-referential growth #653 records — the ceiling follows the pins it
	// stores, because a raised pin without its reason is exactly what this registry exists to catch.
	//
	// +6 at #696: the mcp/index.ts entry above comes DOWN by 247, and a lowered pin costs this
	// file the same lines a raised one does — which is the price of recording that the split
	// happened rather than leaving the reclaimed headroom silently available.
	// +6 at #703: the mcp/index.ts entry above comes DOWN again, by 11. Same cost and same reason as
	// the #696 note directly above — SLACK would have let this shrink go unrecorded, and that is
	// exactly the case where the reclaimed headroom is silently available to the next commit.
	// +17 at #702: the `workers/mcp/src/index.ts` entry above (nine lines of why for eleven lines
	// of code, because the raise has to say what was split OUT before it can justify what stayed),
	// the note reconciling it with #703's shrink, and this line. The ratchet applied to itself,
	// again: these comments ARE the record, and two entries that cancel still cost two entries.
	// +12 at #712, +6 at #715, +3 at #725: this file grows by the reasoning for each entry, and one new entry was added.
	// +6 at #724: four lines of why for a one-line raise on agent-do.ts, plus these two. Recorded
	// rather than absorbed into SLACK, for the reason the #702 note above gives.
	// +29 at #738: one NEW entry (routes/coding.ts, which #305 had deleted and which has since
	// drifted back to one line under LIMIT) plus a raise on CodingTab.tsx, and both reasons are
	// longer than their diffs for the same cause — the reporting half of #694 shipped believing it
	// worked, so what each entry has to record is which reading was wrong, not what changed.
	// The ratchet applied to itself again: an entry costs its reasoning, and that is the price of
	// the growth being a decision rather than a side effect.
	// +8 more at #752/#751: the storage-tools.ts raise above (`read_terminal` fences its pane —
	// a built-in the registry declaration cannot reach) plus this line.
	// +29 at #752: four entries above — three raises (mcp.ts, steps.ts, supervision.ts) for the
	// per-tool `untrustedOutput` declaration and one NEW entry for tool-registry.ts, which crossed
	// 800 because the dispatcher gained the fence — plus this line. The ratchet applied to itself:
	// those comments ARE the record of why each number moved, so trimming them to stay under a
	// number would delete the only thing that makes a pin auditable rather than arbitrary.
	// +7 at #618: handleGetMemory annotates each entry with injected:boolean via selectMemoryForPrompt (1 import + 5 impl + 1 note).
	// +25 at #626: four raises (use-voice, InstanceDetail, agent-do, agent-think) for the suspect-transcript
	// marking — the signal the durable log already records now becomes data on the message so the agent can ask
	// rather than act. The agent-think raise is the largest (+12) because it injects a per-turn platform note;
	// the others carry the field through the stack. Plus this note.
	// +2 at #632: raises for tools.ts (sink rejection) and this self-referential entry.
	// +5 at #674: the coding-session.ts raise above (4-line note + pin bump) and this note.
	// +6 at #726: the routes/tools.ts raise above (3-line reason + pin bump) and this note.
	// +5 at #741: one NEW entry (scripts/docs-drift.mjs, which crossed 800 adding the skill-copies
	// check and wiring the operator skill into confirm-gate check 7) and this note.
	"scripts/docs-drift.mjs": 829,
	// New entry at #921 — the Pilot's run body, RESTORED verbatim. #912 "split" the 1,084-line
	// coding-session.ts by deleting ~700 lines of behaviour to get under LIMIT (end-of-run policies,
	// sync, closing drain, notify, endSession, the "running" card claim, the sync-gate stop). A real
	// split must MOVE code without changing it; until then this is the honest size.
	"workers/api/src/lib/coding-timeline.ts": 843, // +4 at #1743: the feed can be asked for only the decision rows (`types`), which is how the run page pages a session's decisions. +3 at #1743: a parsed decision row is the row, so its JSON is not carried twice. +26 at #1743: the `decision` / `decision_outcome` row types, their feed projection (a damaged row is flagged, not shown empty) and labels; the record itself is lib/coding-decision-record.ts. #1642: the terminal-retention sweep's worklist (appendTimeline marks a session whose terminal row it just wrote; the sweep visits only marked sessions through a capped per-session count) replaced a table-wide GROUP BY — the marking and the capped count sit beside the prune they drive.
	"workers/api/src/workflows/coding-session/workflow-run.ts": 1219, // +13 at #1389: the platform-verified base and the run's receipts are read and recorded inside the existing repo-sync-gate step (no durable step name moves, #1359) and handed to the goal; the rules are lib/run-prerequisites.ts. +36 at #1743: the decision's deterministic id on the decide step, its outcome settled once at the act or the round end (derived step labels, so no durable step name moves, #1359), and the round's evidence on the goal; the logic is lib/coding-decision-record.ts. +1 at #1718: the guard needs the repo id for the isolation check on a heal relaunch (the check is in runner-guard.ts and lib/isolated-run.ts). +7 at #1713: a run that ends its session publishes an isolated run's worktree and removes it once the publication reads back - inside the existing `end` step, so no durable step name changes (#1359); the logic is lib/isolated-run.ts. +12 at #1515/#1671 (kept inside the existing repo-sync-gate and objective-queue-drain steps so no durable step name changes, #1359): marking the pre-flight-blocked run so the failure tallies skip it (written as a block, not a comma expression). // +6 at #1515: the sync gate records (or clears) the repo's admission blocker so the queue holds behind it, and a finished repair run clears it before the drain; the rule itself is in lib/repo-admission-blocker.ts. // +1 at #1403: a push_timeout event posts to chat and records through recordPushTimeout, beside write_refused's identical two lines — the parsing and recording live in lib/write-scope-refusals.ts. // +5 at #1392: the switch to the fallback model is handed to the turn reducer, and the session's own model is restored before the session is ended. +3 at #1391: the `provider_*` loop events are also written to the run's durable trace beside the runner's event ring. +8 at #1388: the start-of-run sync read goes through the runner guard, and a verdict that is unverified BECAUSE the runner missed a ping is raised to it (waited out, parked at zero compute, read again) instead of ending the run at iteration 0; seven of the lines are the comment saying why. // +3 at #1358: getAck, the accessor that hands the capture the latest journalled record cursor. −293 at #1359 phase 4: the step-retry presets (step-retry-presets.ts), the runner guard (runner-guard.ts), the capture (coding-capture.ts) and the pause effects (pause-effects.ts) moved out unchanged. +3 at #1324: the pull-before-run heal asks the auto-stash wrapper (lib/checkout-actions.ts) with the owner's approval; the logic is there. +2 at #1363: question events and pauses carry the trusted linked issue; lookup lives in lib/coding-question-source.ts. +9 at #1364: every send refreshes the constraints in force in a journalled step (re-applied on replay), so a recovery turn to a replacement engine states the ones current at the send, not those read at the last decision. // +8 at #1362: the pause deps' journalled `stamp` (a park plans the same park on every replay), and the transient ladder restarted after a turn that worked. // +4 at #1344: the round loop holds the TurnCarry across rounds, and a transient provider park is filed as platform_interrupt, not engine_limit. // +8 at #1341: the runner guard's `healthy` check (a journalled /health), so a connected-but-wedged runner is waited out rather than re-sent into; the wait lives in runner-availability.ts. // +6 at #1319: the tree-state read is retried and its error kept, so an unreadable tree no longer vetoes the fast-forward. // +21 at #1177: the guard's probe, notices and heartbeat are journalled steps and its wait is written as run state (`runner_away` + deadline) — the wiring has to sit beside the guard it configures. +10 at #1178: the run sends its ownership lease (`platformRun`) on each capture and releases it with the closing drain, and RUN_OWNERSHIP_LEASE_MS says why 15 minutes. +2 at #1252: a refused write is recorded to the activity log and trace, riding the loop's event hook (its import shares the line budget). +4 at #1242: each park records the machine and checkout it parked on, and a resume keeps driving on the machine it resumed on (the affinity lives in lib/coding-park.ts). +7 at #1236: a run at its iteration cap asks the owner (the cap and the account ceiling, the granted steps sizing the next round, a park that keeps its checkout) instead of failing. +3 at #1216: the release-notes step — one import, one line of why and one call; the logic lives in lib/release-notes.ts. +3 at #1160: the runner guard parks a run whose machine went away — one import, the `park` deps line and its why; the park lives in runner-availability.ts (parkUntilBack) and runner-park.ts. +1 at #1129: the import of `askAnnouncement` (coding-ask.ts), which lists a multi-part question's decisions in the announced question. +15 at #1077: the park releases its checkout and drains the queue; a resume re-acquires it first (busy keeps waiting, blocked stops) — the logic is coding-park.ts. +26 at #1076: the park wiring — record the park and stop the engine, waitForEvent on the question, relaunch on resume, and the `decision` stop reason; the rules live in coding-pause.ts (parkOnQuestion) and coding-park.ts. +11 at #1075: the park reads its answer from the question row (codingPauseStatus) and marks it applied (markAnswerApplied); the logic lives in coding-answer.ts / coder-question-store.ts, this is the wiring and the imports. +59 at #1053: lost-turn recovery wiring — the turn checkpoint after each act, settleTurn after each wait (resume once or stop turn_lost), the guard's sessionLost check, and the turn_lost ending; the rules themselves are the pure lib/coding-turn-recovery.ts. +4 at #1025: the ask step also captures the question durably (coder-question-sweep.ts holds the logic) and returns its wait; the import. +56 at #1019 (second pass): every act carries its own id and a re-send is reconciled against the runner's accepted/consumed receipt first (sendAct), a reconnect re-reads the runner's capabilities for a new objective generation, and the objective receipt (digest, UTF-8 bytes, consumed id, runner, generation) is reported per state and generation; the state machine lives in lib/coding-objective-delivery.ts. +28 at #1019 (run objective): the first turn carries the objective, delivery is read off journalled captures (and the final drain's receipt), the runner's capability is probed once, and each state is reported in its own step; the state machine lives in lib/coding-objective-delivery.ts. +10 at #1019 (second pass): the Pilot's capture records owner directives the runner reports consumed, so a steer of a running Pilot can reach `processed` on evidence. +5 at #1019: the run-wide completion evidence, the decide outcome's constraints re-applied on replay, the driver claim heartbeated during long engine turns, and scope/evidence notes announced. +11 at #1015: the per-decision constraint refresh and the monotonic terminal settlement (no chat/card/notify over a cancellation that settled first); the rules live in coding-standing-constraints.ts and agent-loop-store.ts. +30 at #960: a question is published (agent.needs_input on its card, the ask on the run) and parks as `decision`. +1 at #894: the pause carries its session id, so "Coder needs you" opens the run, not the repo list.
	// +5 at #754: one new entry for triggers.ts (3 comment lines + 1 pin line) + agent-do raise comment + this.
	// +7 at #744: 6-line rationale comment for use-voice.ts raise + this note.
	// +4 at #739: two raised pins (tool-registry, agent-think) + this note + blank line.
	// +13 at #687: new entry for github-browse.ts (11-line rationale + pin) + this note + blank.
	// +7 at #688: raise of github-browse.ts pin (6-line rationale + pin bump) + this note + own pin bump.
	// +23 on the red-main fix-forward: three raises (routes/coding, CodingTab, agent-think) whose
	// growth landed on main WITHOUT the pin move this guard asks for, so CI went red at 50aecb9c
	// and stayed red for five days while nothing deployed. The reasons are written from the diffs
	// after the fact rather than by their authors, which is the cost of raising a pin late and the
	// argument for raising it in the same commit. Plus this note.
	// +2 at #785: the coding-session.ts entry's reason, and this line.
	// +8 at #787: the mcp/index.ts raise above (six lines of why for five lines of wiring) and
	// these two. Same self-referential growth every raise costs — the reason IS the record.
	// +11 at #788: the two raises above (tools.ts and coding-session.ts, five lines of why each)
	// and this note. Same self-referential growth every raise costs — the reason IS the record.
	// +13 at #777: the agent-think.ts entry above — eleven lines recording a SHRINK, which is the
	// arm of this guard that is easiest to skip and the one that decides whether a refactor holds
	// its ground — plus these two.
	// +9 at #759: the mcp/index.ts raise above (seven lines of why for one bounded retry) and these
	// two. The reason IS the record — a pin moved without one is a number nobody can audit later.
	// +9 at #793: the AgentDetail.tsx raise above (seven lines recording why a form that lies about
	// a rejected save is worth fifty lines of comment) and these two.
	// +9 at #797: the AgentDetail.tsx raise above (seven lines on why one bug presented as two) and
	// these two.
	// +7 at #523: the coding-session.ts raise above (six lines of why for three lines of wiring) and
	// these two. The reason IS the record — a pin moved without one is a number nobody can audit.
	// +13 at #801: the coding-session.ts raise above (ten lines of why for four lines of wiring,
	// because a gate that STOPS work has to justify itself more than one that reports it) and
	// these two. The reason IS the record — a pin moved without one is a number nobody can audit.
	// +10 at #802: the coding-session.ts raise above (eight lines of why for the self-heal step,
	// because a platform that MOVES a pointer on somebody's checkout owes more explanation than
	// one that refuses to) and these three.
	// +11 at #804: the tools.ts and coding-session.ts raises above (five and four lines of why)
	// and these three.
	// +8 at #803: the `workers/mcp/src/index.ts` raise above plus this line.
	// +6 at #814: the coding-session.ts raise above (four lines of why for two lines of structure)
	// and these two. Short on purpose — the argument for deriving the step label once lives in the
	// wiring test, which can assert it; a comment can only claim it.
	// +7 on the CodingTab split: the entry above comes DOWN by 66, and a lowered pin costs this
	// file the same lines a raised one does — four of why, plus these three. Same price and same
	// reason as the #696/#703 notes above: SLACK would have let the reclaimed headroom go unrecorded.
	// +8 on the second CodingTab split (refs #776): the entry above comes DOWN by 58; five lines of
	// why — most of it the boundary that was measured and left alone — plus these three. Same price
	// as the first split's note directly above.
	// +5 at #814: the coding-session raise above (four lines of why) and this one.
	// +6 at #806: the tools.ts raise above (four lines of why, naming where the handler went)
	// and these two.
	// +10 at #820: the two raises above (routes/tools.ts and workflows/coding-session.ts) and the
	// reasons they are each required to carry.
	// +29 on the third CodingTab split (closes #776): the entry above comes DOWN by 164, and a
	// lowered pin costs this file the same lines a raised one does — twenty-three of why, plus
	// these six. Long because three seams were taken and two were measured and REJECTED, and the
	// rejections are the half a later reader cannot reconstruct: without them the next person
	// re-measures the Co-pilot thread and the two render branches from scratch, which is what the
	// two notes directly above this one were written to prevent and did.
	// +12 at #67: the CodingTab raise above (seven lines of why for one line of JSX, because the
	// argument is about which surface was BLIND rather than about the code) and these three. The
	// self-reference is the usual price and is the record: a pin moved without one is a number
	// nobody can audit later.
	// +7 at #806: the first `workers/mcp/src/surface-lock.ts` entry above (four lines of why an
	// append-only ledger is pinned and not split) and these two.
	// +3 at #792: the surface-lock raise above (two lines of why) and these two.
	// +24 at #722: two raised pins and one new entry, each with the reasoning that justifies it.
	// +4 at #192: the surface-lock raise above (two lines of why) and these two — the same price
	// #792 paid for the same kind of raise.
	// This file grows by prose about other files, which is what it is for.
	// +9 at #847: seven intentional decisions and one parser extraction need their auditable record; this ledger is the ratchet's ownership boundary.
	// +3 at #771: the mcp/index.ts and routes/tools.ts raises above (two lines of why) and this one.
	// +6 at #878: the tool-registry raise and the coding-tools.ts and user-ai.ts entries above, each with its reason, and this line.
	// +7 at #879: the coding-store.ts raise and the new repo-local.ts entry above, each with its reason, and this line.
	// +3 at #889/#893: the headless.ts and user-ai.ts raises above (one line of why each) and this one — both landed without their raise and left CI red until this.
	// +5 at #921: the restored workflow-run.ts entry above (four lines of why + pin) and this line, less one line of slack.
	// +6 at #914: the user-ai.ts raise and the new coding-loop.ts entry above (two lines of why each) and this line.
	// +7 at #979: the InstanceDetail.tsx and console types.ts raises above (two reasons + two
	// pins), the applications/control.ts reason extended at #981, and this line.
	// +6 at #986: the console types.ts reason above (five lines), this line and its pin bump.
	// +8 at #987: the board.ts and instances-tasks.ts reasons above (five lines) and this one.
	// +13 at #896: two newly pinned files (terminals.ts, coding-diagnostics.ts) with their reasons,
	// the runner.ts reason, and this line.
	// +5 at #991: the applications/control.ts reason above (four lines) and this line.
	// +8 at #993: the newly pinned local-apply/apply.ts entry above (seven lines of why) and this line.
	// +4 at #991: the surface-lock.ts reason above (three lines) and this line.
	// +4 at #991: the console types.ts reason above (three lines) and this line.
	// +9 at #992: the console types.ts reason (five lines) and the surface-lock.ts reason (two
	// lines) above, plus these two.
	"workers/api/src/routes/coding-repos.ts": 854, // +16 at #1692: the read-only effective-playbook route beside the repo Instructions routes it mirrors; the resolution lives in lib/repo-coder-playbook.ts. +22 at #1670: the PUT accepts the owner-only checkout and publishing preset (validate, audit, store); the vocabulary lives in lib/checkout-strategy.ts.+14 at #1142: the list route returns each repo's per-machine checkouts and the mirror route sits beside the other per-repo routes it shares the tenant gate with; the logic lives in lib/coding-repo-checkouts.ts and lib/coding-repo-mirror.ts. crossed 800 at PR835/#829: the PUT move refuses a folder another binding holds — one call and its import; the rule and its why live in lib/coding-repo-folder.ts.
	"workers/api/src/routes/instances.ts": 1349, // +12 at #1762: the subscribe handler became the exported subscribeToAgent(env, session, ...) so the app-grant consent provisions the Web Lookup agent through the SAME path as POST /:agentId/subscribe (a signature, an options object and a thin route; no logic added). +2 at #1736: the job-event route registration. +4 at #1616: my_instances carries `originalFinder` (an import, one batched id read, one spread); the query lives in lib/original-finder/health.ts. +2 at #1608: the Original Finder routes register from instances-original-finder.ts. +3 heartbeat receipt graph: timestamp and best-effort recorder; storage/query logic lives in runner-heartbeat-history.ts. // #1487: register owner-scoped browser evidence routes; implementation lives in its own module. // #1480: register authenticated website request and remembered-decision routes. // +3 at #1456: the registration route ALSO passively reconciles a `scheduled` deferred runner_update the same way it already did for `unreachable` (#1432 below) — one more import name and one more call, right next to it; the logic lives in lib/runner-update-ops.ts (reconcileScheduledUpdateOp). // +7 at #1432: the registration route passively reconciles an `unreachable` runner_update operation when the machine re-registers on a newer version — an import and the one call, right after the node row upsert; the logic lives in lib/runner-update-ops.ts. // #1431: mount unified browser settings and session evidence routes. #1429: mount the separate browser-mode route module. +8 at #1401: GET /runner-node's nodesDetail carries a VERIFIED `responsive` per node (a waited-for probe, distinct from `connected`'s optimistic last-known pong) — an import and one field with its why; the probe itself lives in lib/runner-client.ts (verifyRunnerResponsive) and relay-do.ts. // +2 at #1404: /my/activity reads and merges the newest failed admission alongside the run and queue depth queries — the read lives in lib/instance-activity-read.ts, the merge in lib/instance-activity.ts. // +19 at #1383: my_instances carries the disabled record and disabled_only; account_activity hides inactive instances by default and counts what it hid; the Disabled list is mounted. +2 at #1335: mount the owner-wide coding-history route. +3 at #405: /my/instances echoes the pinned machine's OS/arch/shell/home — an import, one batched read and one spread, net of slack; the logic lives in lib/runner-resources.ts. +12 at #1312: machine capability record. // +2 at #1179 (an import and one field): GET /runner-node carries `failover` (the repin suggestion) when the pinned machine is down — the logic lives in lib/runner-failover.ts. +6 at #1173: the registration route asks whether the default runtime's holder is still connected before overwriting it. +1 at #1167: RUNTIME_PROBE_TIMEOUT_MS joins the import list the /runtime/status probes use. +9 at #1265: the heartbeat stores the runner's cleanup report and answers with the machine's resolved cleanup policy and any pending "clean now" (registration answers with the policy too) — the logic lives in lib/machine-policy.ts and lib/runner-cleanup-policy.ts. +21 at #1264: the heartbeat route re-judges the admission gate right after storing the sample, and fires one notification per overload episode (the accepting→rejecting transition) — the gate's own evaluate/notify logic lives in lib/runner-admission-gate.ts. +3 at #1242: a registering machine also wakes the answered runs parked on IT (the wake lives in lib/coding-park.ts). +25 at #1250: GET runner-node names the pinned machine (machineId, displayName, legacy flag) and each candidate's id + name; /my/instances resolves a machine pin to the hostname the CLI compares (resolution itself lives in lib/runtime-nodes.ts). +1 at #1160 (three lines in, net of slack): a machine registering wakes its runs parked on it — one import, the call and its why; the wake lives in lib/runner-park.ts. +2 at #1064: the browser-screenshot switch mount — an import and the registrar call; the route is instances-browser-screenshots.ts. // +2 at #1057: the local_native preflight mount — an import and the registrar call; the route is instances-native.ts. // +2 at #1063: mounts the replay screenshot routes (instances-browser-artifacts.ts). // +2 at #1031: mounts the browser takeover routes (one import, one registrar; the routes are instances-browser-takeovers.ts). +2 at #1031: mounts the browser verification routes (one import, one registrar) — mounted here, not nested, so openapi-coverage sees them; the routes are instances-browser-verification.ts. +4 at #1032: /runtime/status reports heartbeat, relay, health and eligibility apart (one import, one view per branch); the view is lib/runner-health.ts runnerStatusView. +2 at #1027 mounts the extracted coder-brain routes (one import, one registrar); the routes live in instances-coder-brain.ts. #1009 mounts the extracted owner permission-recovery routes (one import, one registrar); lifecycle work remains in instances-permission-requests.ts. #859 follow-up: runtime registration/heartbeat wires the owner policy and lifecycle telemetry; policy queries live in lib/machine-policy.ts.
	"workers/api/src/routes/instances-runtime.ts": 985, // +3 at #1763: import the authoritative mirror helper and shared task type, then reconcile after the runner mirror write to close the read/write race. // +8 at #1679: updateRuntimeStatus skips an unchanged online beat inside HEARTBEAT_WRITE_MIN_S (the constant, the guard and its why). // #1487: preserve runtime-task browser evidence during task synchronization. // #1480: mirror typed native browser website pauses into the shared owner-question service. // #1433: dispatch authoritative owner screenshot policy. #1429: propagate the authoritative browser-mode setting through the second runtime dispatcher. +12 at #1173: holdsDefaultRow, the sticky-placement decision for the default runtime row, beside the SQL it guards. +9 at #1167: RUNTIME_PROBE_TIMEOUT_MS and callRuntime's optional timeoutMs (a liveness probe asks the relay for 5s instead of waiting out its 120s deadline). +2 at #841/PR842: the runtime-task mirror strips a Website Builder broker credential (an import and the call; the rule is lib/runtime-builder/task-credential.ts). // #859 follow-up: runtime status exposes the resolved physical-machine policy; resolution lives in lib/machine-policy.ts.
	"workers/api/src/routes/terminals.ts": 1041, // +15 at #1383: each machine's instances and sessions list only active instances unless include_paused (the machine itself is never hidden). +8 at #1211: the forget preflight route also lists the CI runners a forget would orphan on GitHub (ciRunners); the lookup lives in lib/runner-forget-ci.ts. +3 at #1147: the node row carries rollback_available. +2 at #1150: the update route reads retryRolledBack and passes it to the durable operation. +2 at #1320: the watchdog routes are registered (they live in terminals-watchdog.ts). // +6 at #1312: machine capability record. // +17 at #1259: GET /resources, the whole fleet's history in one call (the work is in lib/fleet-resources.ts). +7 at #1167: the node list carries runtime_health (the runtime's own verdict, from the heartbeat sample; the logic is runtimeHealthOf in lib/runner-resources.ts). +24 at #1275: groupTerminalNodes takes the machines' stored thresholds and shared gate state (machineGateRows) and puts each node's `thresholds` view and effective session limit on it; the GET/PUT/DELETE routes live in terminals-thresholds.ts. +20 at #1265: the machine policy PUT accepts cleanup_mode / cleanup_overrides / cleanup_now and list_runner_nodes reports each node's cleanup view — validation and resolution live in lib/runner-cleanup-policy.ts, the node view in lib/machine-policy.ts. +8 at #1264: list_runner_nodes threads the admission gate's own stored state into resourcesView (gateStateFor beside sampleFor, and the SELECT's new gate_state column) — the gate's decision logic lives in lib/runner-admission-gate.ts. +29 at #1250: machines carry their display name, a machine pin binds/blocks by id (forget, unclaim), and the policy PUT takes display_name with a 409 on a duplicate; naming lives in lib/machine-names.ts, the unresolved-pin report in lib/runner-node-pin.ts. +3 at #1054: each list_runner_nodes row carries the runner's own last_error; +19 at #1032: POST /nodes/:node/restart — runner_restart, the durable single-flight restart that recovers an attached-but-unhealthy runner (the operation itself is lib/runner-update.ts with kind "restart"); #859 follow-up: ordered terminal routes own the stable machine detail and policy endpoints; D1 policy access lives in lib/machine-policy.ts.
	"workers/api/src/lib/gmail.ts": 930, // new at #1279 (799 → 930): send-as discovery (listSendAs), paged search with recipient headers (searchMessages), metadata reads for scope checks, From/Reply-To in the MIME builder and the bounded-retry read — the Gmail client in one place beside its MIME builder.
	"workers/api/src/lib/agent-loop-store.ts": 876, // +3 at #1736: the background_job park reason and its legend. +2 at #1728: createLoopRun writes `maintenance` for a repair run (migration 0351). // +10 at #1681: countLoopRuns is bounded (a LIMITed subquery, its cap and the why) so the listing stops reading one index entry per run on every request. // +18 at #1679: recordLiveness skips an unchanged beat inside LIVENESS_WRITE_MIN_MS (the guard in both statements, its constant and why). // +8 at #1385: the run row stores and the view returns the run's `questions` policy; the policy itself lives in lib/question-policy.ts. // +1 at #1384: the atomic repo lock takes the shared checkout-hold rule (and its away-machine bind). +2 at #1335: the run insert stamps issue_number. +8 at #1363: withQuestionSource re-reads a waiting ask's source issue and its freshness on every read (the stored one was judged when it was asked), and parseWaitingAsk keeps the validated freshness fields and the none/unavailable status; the lookup itself is coding-question-source.ts. +3 at #1363: old parked run reads recover their bound issue link; lookup lives in lib/coding-question-source.ts. +1 at #1336: a settled run feeds the per-issue attempt counter (the logic is lib/issue-attempt-hooks.ts). // #1318: the run row/view gained the auto-resume columns (state, successor, attempts, next try, note) and the successor's origin; the file was a few lines under 800.
	"workers/mcp/src/surface-lock.ts": 1306, // +1 at #1743: the 0.1.235 entry. +1 at #1731: the 0.1.234 entry. +1 at #1717: the 0.1.233 entry. +1 at #1703: the 0.1.232 entry. +1 at #1709: the 0.1.231 entry. +1 at #1712: the 0.1.230 lock entry. +1 at #1692: the 0.1.229 lock entry. +1 at #1701: the 0.1.228 lock entry. +1 at #1700: the 0.1.227 lock entry. +1 at #1697: the 0.1.226 lock entry. +1 at #1702: the 0.1.225 lock entry. +1 at #1640: the 0.1.224 lock entry. +1 at #1612: the 0.1.223 lock entry. +1 at #1633: the 0.1.222 lock entry. +1 at #1625: the 0.1.221 lock entry. +1 at #1619: the 0.1.220 lock entry. MCP 0.1.219: append immutable get_console_link Scans-section receipt (#1591).  MCP 0.1.218: append immutable get_console_link subtab receipt (#1614).  MCP 0.1.217: append immutable get_console_link section-argument receipt (#1600).  MCP 0.1.216: append immutable repair_job_leads scope receipt (#1611).  MCP 0.1.215: append immutable find_original_posting action-enum receipt (#1608).  MCP 0.1.214: append immutable repair_job_leads/rekey_job_applications surface receipt. MCP 0.1.213: append immutable create_instance_trigger action-enum receipt (#1581).  MCP 0.1.212: append immutable accountCreation capability-correction receipt.  MCP 0.1.211: append immutable exact handoff resume surface receipt. MCP 0.1.210: append immutable Tailor settings tool surface receipt. // MCP 0.1.209: append immutable waiting/queued status schema receipt. // MCP 0.1.208: append immutable schema lock for command timeout and explicit owner pause. // #1540: append immutable 0.1.207 surface receipt; schema unchanged. // #1532: append-only 0.1.206 acceptance schema fingerprint. // #1530: append-only MCP surface version evidence.  // #1511: append MCP204 local browser model/effort schema fingerprint. #1504: append MCP203 original-file reader fingerprint. // #1487: append MCP0.1.202 edge screenshot transport release. // #1487: append-only fingerprint for the four new browser diagnostic tools in MCP0.1.201. // #1480: append the MCP0.1.200 website-settings and owner-question surface fingerprint. // #1433: append MCP0.1.199 screenshot blur schema fingerprint. #1431: append MCP0.1.198 schema fingerprint. #1429: append the MCP0.1.197 schema fingerprint. +1 at #1392: the 0.1.196 entry for `provider_retry.fallback_model`. +1 at #1391: the 0.1.195 entry for set_instance_loop_limits `provider_retry`. +1 at #1131: the 0.1.194 entry for secure_input_sudo and the `sudo` scope with its `command`. +1 at #1385: the 0.1.193 entry for the `questions` parameter. +1 at #1383: the 0.1.192 entry for the disabled-instance tools. +1 at #1335: the 0.1.191 entry for coding_fleet_history. +1 at #1230: the 0.1.190 entry for accountCreation. +1 at #1367/#1209: the 0.1.189 entry for Actions recovery control and macOS service mode. +1 at #1316: append the 0.1.188 Sonnet-only coding policy fingerprint; published history stays intact. // +1 at #1343: the 0.1.187 entry (verify_provider_key). +1 at #1324: the 0.1.186 entry (stash_checkout, discard_checkout, set_auto_stash). +1 at #1238: the 0.1.185 entry (get/set_account_operator_manual). +1 at 0.1.184: coding_engine_install (#1156). +1 at 0.1.183: runner_update retry_rolled_back (#1150). +1 at 0.1.182: coding_repo_mirror (#1142). +1 at 0.1.181: the release-note delivery tools (#1348). +1 at 0.1.180: the release gate item gains jobName/stepName (#1346). +1 at 0.1.179: the exact-SHA release gate input schema gets an append-only fingerprint.  +1 at #1316: append-only 0.1.176 Pilot policy schema; the published Calendar 0.1.175 fingerprint stays intact. +1 at #1313: the 0.1.175 entry (calendar_connection_status, list/grant/revoke_instance_calendar_grant). +2 at #1268: the 0.1.173 entry (approval_status, get/set_approval_gate). +2 at #1279: the 0.1.172 entry (get/set_instance_gmail_identity). +2 at #1277: the 0.1.170 entry (worker-backed mail management tools). +2 at #1275: the 0.1.168 entry (get/set/reset_machine_thresholds). +2 at #1265: the 0.1.167 entry (set_machine_policy gains cleanup_mode, cleanup_overrides, cleanup_now). +2 at #1267: the 0.1.166 entry (list_instance_mcp_accounts, set_instance_mcp_account). +2 at #1253: the 0.1.165 entry (coding_loop_start force). +2 at #1218: the 0.1.164 entry (grant_instance_discord_channel purpose). +2 at #1225: the 0.1.163 entry (list_instance_tools gains cursor). +2 at #1243: the 0.1.162 entry (SERVER_INSTRUCTIONS gains the task map). +2 at #1243: the 0.1.161 entry (the four deprecated aliases take their survivors' schemas). // +2 at #1250: the 0.1.160 entry (set_machine_policy display_name). +2 at #1247: the 0.1.159 entry (gmail_scout_scan_log). +2 at #1241: the 0.1.158 entry (admin_mcp_audit summarize). +2 at #1237: the 0.1.157 entry (get/set_agent_operator_manual). +2 at #1233: the 0.1.156 entry (set_auto_pickup). +2 at #1208/#1209: the 0.1.155 entry (actions_runner_setup, actions_runner_status). +2 at #1217: the 0.1.154 entry (ten release-notes + Slack tools; set_account_preferences releaseNotes). +2 at #1156: the 0.1.153 entry (coding_engine_reauth client_type gains grok). +2 at #1140: the 0.1.152 entry (secure_input_inject hidden_prompt, terminal targets). +2 at #1135: the 0.1.151 entry (list_errors request_id). +2 at #1137: the 0.1.150 entry (fleet_snapshot include_paused). +2 at #1132: the 0.1.149 entry (eight native Discord bot tools). +2 at #1125: the 0.1.148 entry (allowed_origins enforced). +2 at #1124: the 0.1.147 entry (http profile strategy + strategy_config). +2 at #1071: the 0.1.146 entry (coding_loop_status request_id; coding_loop_start instance_id optional). +2 at #1123: the 0.1.145 entry (ten HTTP credential profile + binding tools). +2 at #1109: the 0.1.144 entry (get_instance_operator_manual context_offset). +2 at #1107: the 0.1.143 entry (application_trace cursor + limit). +2 at #1108: the 0.1.142 entry (task_action_log). +2 at #1090 (second pass): the 0.1.141 lock entry (MCP audit outcome/time/request filters) and its why. // +2 at #1097: the 0.1.140 lock entry and its why. // +2 at #1106: the 0.1.139 lock entry and its why. // +2 at #1065: the 0.1.138 lock entry and its why. // +2 at #1090: the 0.1.137 lock entry and its why. // +2 at #1085: the 0.1.136 entry (list_errors instance_id/run_id, error_summary run_id) and its note — append-only; +2 at #1084: the 0.1.135 entry (telemetry_health) and its note — append-only; +2 at #1081: the 0.1.134 entry (sync_github_installations) and its note — append-only; +2 at #1073: the 0.1.133 entry (assert_application_not_submitted) and its note — append-only; +2 at #1064: the 0.1.132 entry (get/set_browser_screenshots) and its note — append-only; +2 at #1066: the 0.1.131 entry (retry_application gains `answers`) and its note. // +3 at #1057: the 0.1.130 entry (native_preflight, local_native in the runtime enum) and its two-line note. // +2 at #1061: the 0.1.129 entry (set_coder_brain po_dry_run) and its reason — append-only; +1 at #1056: the 0.1.128 entry (job_lead_intake_url) — append-only; +1 at #1052: the 0.1.127 entry (gmail_scout_reprocess) — append-only; +2 at #1040: the 0.1.126 entry (usage_drivers, spend_alert_micros) and its reason — append-only; +1 at #1043: the 0.1.125 entry (set_coder_brain's `model` now names the coder's Brain model) — append-only; +2 at #1039: the 0.1.124 entry (auto-submit acknowledgement confirm) and its reason — append-only; +2 at #1030: the 0.1.123 entry (job lead browser verification tools) and its reason — append-only; +2 at #1031: the 0.1.122 entry (browser takeover tools) and its reason — append-only; +2 at #1031: the 0.1.121 entry (browser verification tools) and its reason — append-only; +2 at #1032: the 0.1.120 entry (runner_restart) and its reason — append-only; +2 at #1038: the 0.1.119 entry (mcp_audit_log request_id + session_id) and its reason — append-only; +2 at #1025: the 0.1.118 entry (set_coder_brain knobs, coder_questions) and its reason — append-only; +2 at #1028: the 0.1.117 entry (fleet_snapshot status `paused`) and its reason — append-only; +2 at #1027: the 0.1.116 entry (set_coder_brain, po_triage_reports) and its reason — append-only; +2 at #1009: the 0.1.115 entry (list_instance_permission_requests) and its reason — append-only; +2 at #1016: the 0.1.114 entry (mcp_audit_log receipt) and its reason — append-only; +2 at #1017: the 0.1.113 entry (loop listing keyset cursors) and its reason — append-only; +2 at #1016: the 0.1.112 entry (mcp_audit_log cursor + tool) and its reason — an append-only history, never split; #1018 appends the 0.1.111 capture-paging record (+2). #1017 appends the 0.1.110 objective-lifecycle record (+2). #1012 appends the 0.1.109 retarget_repository_binding record (+3); append-only and unsplit. #1009 appends the 0.1.106 permission-request deep-link schema record; this history-checked ledger is deliberately append-only and unsplit. #1004 appends the 0.1.105 owner-scoped instance-file upload surface record (and 0.1.104 uploaded-Tailor-source controls); this history-checked ledger is deliberately unsplit. #1003 appends the get_console_link files-upload inputSchema revision; this history-checked ledger is deliberately unsplit. #859 follow-up: append-only MCP ledger entries for get_machine_policy and set_machine_policy.
	"store/console/src/tabs/KnowledgeTab.tsx": 818, // #1003 keeps URL-addressable knowledge subtabs beside the existing capability-gated upload surfaces; splitting the tab would separate state from the controls it governs.
	"scripts/check-file-size.mjs": 2038, // +1 at #1621: the pin for coding-pause.ts. //+1 at #1642: the pin for coding-timeline.ts. // +1 at #1565: the coding/cleanup.ts pin. // #1530: two mirrored wire-contract pins.  // +1 at #1318: the agent-loop-store.ts pin. // +1 at #1279: the lib/gmail.ts entry. +1 at #1133: the bridge.ts pin. +1 at #719: the connectors/gmail.ts entry. // +1 at #1063: the local-apply/runtime.ts entry. // +1 at #1062: the storage-tools.ts entry (re-pinned). // #1013 records the three-line reconciliation route exception above, then raises this self-pin too. #1008 raises the correlated runner-update safety pin above. #1003 adds the reviewed KnowledgeTab URL-subtab pin above. #859 follow-up adds five explicitly reviewed policy/relay surface pins above; this ledger must describe its own deliberate growth.
};

/**
 * #240 (stale tab data / cross-agent save) lived in `InstanceDetail.tsx`; #241
 * (unrecoverable offline state) lived in `CodingTab.tsx`. Both were found by reading,
 * because at 1200+ lines with no test file nothing else could find them. Named here so the
 * failure message can say why the number matters.
 */
const TICKET = "#302 — split it, or raise the pin on purpose";

const isTest = (f) => /\.(test|spec)\.(ts|tsx|mjs)$/.test(f) || f.startsWith("e2e/");
const isSource = (f) => /\.(ts|tsx|mjs)$/.test(f) && !/\.d\.ts$/.test(f);

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf-8" })
	.split("\n")
	.filter(Boolean)
	.filter((f) => isSource(f) && !isTest(f));

// `--staged` (#1103, the pre-commit hook): measure the commit being made, not the working tree.
const staged = process.argv.includes("--staged") ? stagedContents(tracked) : null;
const lines = (f) => (staged?.get(f) ?? readFileSync(f, "utf-8")).split("\n").length;

const problems = [];
const measured = new Map();

for (const file of tracked) {
	let n;
	try {
		n = lines(file);
	} catch {
		continue; // deleted in the working tree but still in the index
	}
	measured.set(file, n);
	const pin = PINS[file];

	if (pin === undefined) {
		if (n > LIMIT) {
			problems.push(
				`${file} is ${n} lines and has no entry in scripts/check-file-size.mjs.\n` +
					`      A new file over ${LIMIT} lines needs one, so that adding it is a decision. Add\n` +
					`      "${file}": ${n},  — or split it now, which is cheaper than it will ever be again.`,
			);
		}
		continue;
	}

	if (n > pin) {
		problems.push(
			`${file} grew to ${n} lines, pinned at ${pin} (+${n - pin}).\n` +
				`      ${TICKET}. If the growth is right, raise the pin in the same commit and say why.`,
		);
	} else if (n < pin - SLACK) {
		const advice =
			n <= LIMIT
				? `It is now under the ${LIMIT}-line threshold — delete its entry entirely.`
				: `Lower its entry to ${n}.`;
		problems.push(
			`${file} is ${n} lines but pinned at ${pin} (-${pin - n}). Good — record it.\n` +
				`      ${advice} Leaving the pin high hands the ${pin - n} lines you just removed back as\n` +
				`      headroom, which is exactly how the #138 refactor was undone within hours.`,
		);
	}
}

// A pin for a file that no longer exists is dead config, and dead config in a guard is how
// the guard stops being believed. Deleting or renaming the file is the good outcome; the
// entry just has to go with it.
for (const file of Object.keys(PINS)) {
	if (!measured.has(file) && !existsSync(file)) {
		problems.push(`${file} is pinned but no longer tracked (deleted or renamed). Remove its entry from scripts/check-file-size.mjs.`);
	}
}

if (problems.length) {
	console.error("✗ File-size ratchet (#302):\n");
	for (const p of problems) console.error(`  - ${p}\n`);
	process.exit(1);
}

const total = Object.values(PINS).reduce((a, b) => a + b, 0);
const actual = Object.keys(PINS).reduce((a, f) => a + (measured.get(f) ?? 0), 0);
console.log(`✓ File-size ratchet OK — ${Object.keys(PINS).length} pinned files at ${actual}/${total} lines; ${tracked.length} source files scanned, none new over ${LIMIT}.`);
