# Coordinator decision records (#1743)

Every significant decision the coding orchestrator makes leaves two append-only rows on the session's timeline
(`GET /v1/instances/:id/coding/timeline`, MCP `coding_loop_trace`), joined by `decisionId`:

| Row | Written | Holds |
|---|---|---|
| `decision` | by the SAME journalled decide step that made the decision (no second model call; a replay or step retry writes nothing twice) | the selected action, a platform-derived `reasonCode`, the brain's own short `reason` (absent is recorded as absent), and the **evidence manifest** |
| `decision_outcome` | when the platform acts: at the delivery receipt for an instruction, else at the round's end | `ok` / `unconfirmed` / `failed` / `handed_off`, the receipt or the loop's result, the duration, and a classified, redacted error on failure |

Both also appear in the run trace as `coding.run.decision` and `coding.run.decision_outcome`. In the feed each row carries the parsed
`decision` / `decisionOutcome` object, or `decisionMalformed: true` for a row that cannot be read.

## Reading them: one joined view, in the Console and in MCP

`GET /v1/instances/:id/coding/timeline` (MCP `coding_loop_trace` and `coding_timeline`) returns, beside `events`, a `decisions[]` array for the decisions on the
page: each decision joined with its outcome by `decisionId` — whichever page the outcome is on — and the same object for `?decision_id=` (one decision).
The Console's run page shows the same decisions in its Action log. It does not depend on card lines having been written: it pages the session's own
decisions from `GET …/coding/timeline?session_id=…&decisions_only=1&since=<cursor>` (the same cursors, byte budget and owner check as the feed, decision and
outcome rows only), so a decision made before card lines existed is shown, with its outcome joined by id. Each decision is one row with a "Decision details"
toggle; the stored decision/outcome card lines (`ref` is `<sessionId>~<decisionId>`) are replaced by that joined row when the timeline holds the decision.
The page is for a coding run's own card (`csess-<sessionId>`); another kind of card names no session and shows its stored lines only. Another owner's
instance is a 404.

A joined decision has `state`: `running` (no outcome yet, run still going), `ok`, `failed`, `unconfirmed` (delivery could not be confirmed — not success),
`handed_off`, or `outcome_missing` (the run ended with no outcome recorded — not success). `gaps[]` names, from a closed vocabulary, what the record cannot say:
no outcome, no reason given, unknown evidence, an answer not in the prompt, no linkable MCP call, and always that the coordinator's own tool calls are not MCP calls.

## Evidence and the linked MCP call

Built from what the prompt is built from (the goal's own fields, the question store), not by searching the prompt text. Each item is `included`
(in this decision's prompt), `not_in_prompt` (it exists on the run but this prompt does not carry it), `absent`, or `unknown` (could not be read).
Kinds: `objective`, `standing_rules`, `owner_directives`, `scope_constraints`, `owner_answer`, `job_result`, `resume_note`.
Items carry ids, counts, sizes and a 12-hex digest — never text.

An owner answer also carries how it arrived (`via`) and the **API correlation id** (`X-Request-Id`) of the call that delivered it. `linkedCalls[]` resolves it
in the owner's own MCP audit by the event's `apiRequestId` — `mcp_audit_log api_request_id=…`, `GET /v1/mcp-audit?api_request_id=…` — and returns only the
tool, outcome, time, duration, failure class and the event's JSON-RPC id (a different id, shown so the two are not confused): never its arguments or result.
The JSON-RPC `request_id` filter is unchanged and does not answer for the correlation id. The lookup is bounded (a time window around the answer, three
ledger pages); past it the link says `mcp_audit_window_not_reached`, not "not found". Only the call that delivered an owner's answer, and only when the
owner answered through MCP, can be linked: the coordinator's own tool calls and the engine's are not MCP calls, and their record is the outcome's receipt.

## Never stored

Private reasoning, the prompt, the instruction text (a size and digest only), terminal text, or a secret. The `reason` is a bounded one-line summary
the brain gave with its tool call, passed through the secret and pane redactors.

## Compatibility

Additive. `coding_timeline.type` is free text, so there is no migration; older readers see two new row types. Seed briefs and the co-pilot's context skip them.
`coder_questions.history` lines gain an optional `rid`. The `send_message` pilot tool gains an optional `reason`.
