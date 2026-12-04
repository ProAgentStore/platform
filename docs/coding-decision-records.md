# Coordinator decision records (#1743)

Every significant decision the coding orchestrator makes leaves two append-only rows on the session's timeline
(`GET /v1/instances/:id/coding/timeline`, MCP `coding_loop_trace`), joined by `decisionId`:

| Row | Written | Holds |
|---|---|---|
| `decision` | by the SAME journalled decide step that made the decision (no second model call; a replay or step retry writes nothing twice) | the selected action, a platform-derived `reasonCode`, the brain's own short `reason` (absent is recorded as absent), and the **evidence manifest** |
| `decision_outcome` | when the platform acts: at the delivery receipt for an instruction, else at the round's end | `ok` / `unconfirmed` / `failed` / `handed_off`, the receipt or the loop's result, the duration, and a classified, redacted error on failure |

Both also appear in the run trace as `coding.run.decision` and `coding.run.decision_outcome`. In the feed each row carries the parsed
`decision` / `decisionOutcome` object, or `decisionMalformed: true` for a row that cannot be read.

## Evidence

Built from what the prompt is built from (the goal's own fields, the question store), not by searching the prompt text. Each item is `included`
(in this decision's prompt), `not_in_prompt` (it exists on the run but this prompt does not carry it), `absent`, or `unknown` (could not be read).
Kinds: `objective`, `standing_rules`, `owner_directives`, `scope_constraints`, `owner_answer`, `job_result`, `resume_note`.
Items carry ids, counts, sizes and a 12-hex digest — never text. An owner answer also carries how it arrived (`via`) and the request id of the call
that delivered it; look that up with `GET /v1/mcp-audit?request_id=…` (the audit holds its tool, duration and outcome — it is linked, not copied).

## Never stored

Private reasoning, the prompt, the instruction text (a size and digest only), terminal text, or a secret. The `reason` is a bounded one-line summary
the brain gave with its tool call, passed through the secret and pane redactors.

## Compatibility

Additive. `coding_timeline.type` is free text, so there is no migration; older readers see two new row types. Seed briefs and the co-pilot's context skip them.
`coder_questions.history` lines gain an optional `rid`. The `send_message` pilot tool gains an optional `reason`.
