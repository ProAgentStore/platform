/**
 * `web.extract` (#1751) — the one locked-down, read-only runtime task an outside app may run on an
 * owner's agent without a per-run approval.
 *
 * The task type lives HERE and nowhere else in the API worker: the scoped OAuth grants that may only
 * create and read this task (#1752) import `WEB_EXTRACT_TASK_TYPE` instead of writing the string, so
 * a rename cannot leave the grant allowing one name while the route enforces another.
 */
export const WEB_EXTRACT_TASK_TYPE = "web.extract" as const;
/** The runner capability that says the connect-time network guard is present (#1759); a runner without it is `runner_outdated` for this task. */
export const WEB_EXTRACT_NETGUARD_CAPABILITY = "web.extract.netguard" as const;

export const WEB_EXTRACT_LIMITS = {
	/** Caller input, in UTF-8 bytes. Refused past the limit, never cut. */
	instructionBytes: 4 * 1024,
	formatRulesBytes: 8 * 1024,
	schemaBytes: 8 * 1024,
	/** The returned result. Fits under the FAS proxy's 100 KB response limit with the envelope. */
	resultBytes: 64 * 1024,
	/** Run budgets, frozen into the code — not the caller's to raise. */
	wallClockMs: 3 * 60_000,
	maxSteps: 20,
	/** Total model tokens (input + output) a run may spend. */
	maxTokens: 300_000,
	/** How many times a schema-invalid answer is sent back to the model before the run fails. */
	maxAnswerRetries: 2,
	maxSources: 20,
	/** Copy mode (#1780): how many element refs a finish may point at. */
	maxRefs: 20,
	/** Results are kept only briefly. */
	retentionDays: 7,
} as const;

/** Terminal and in-flight states of a run. */
export type WebExtractStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/** Machine-readable failure reasons — the `error` field on a failed run. */
export type WebExtractError =
	| "runner_offline"
	| "runner_outdated"
	| "budget_time"
	| "budget_steps"
	| "budget_spend"
	| "budget_pool"
	| "provider_content_filter"
	| "blocked"
	| "no_result"
	| "schema_mismatch"
	| "result_too_large"
	| "no_source"
	| "bad_ref"
	| "no_text"
	| "cancelled"
	| "failed";

/** The search page the `search` tool opens in the browser. A constant, not a site heuristic. */
export const WEB_EXTRACT_SEARCH_URL = "https://html.duckduckgo.com/html/?q=";
