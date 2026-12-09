/**
 * The shape of every Jobs and CV tool ProAgentStore calls, copied from the live manifests (proappstore-online/jobs
 * mcp.json at 8887111, proappstore-online/cv mcp.json at d8c5cfb; #1776). Test mocks answer through
 * {@link contractAnswer} so code under test sees exactly what the MCP endpoint sends, and
 * {@link contractCheck} refuses a call to an unknown tool or with a parameter the tool does not declare.
 *
 * - query / execute tools answer a flat JSON array of rows (or the text "No results found." for none).
 * - batch tools answer {results: [{rows, meta}, ...]}, one entry per statement; the answer is in `rowsAt`
 *   (a tool whose manifest names no shape is read through appRows only, so one empty statement stands for it).
 *
 * Regenerate the tables when a manifest changes; a contract change then fails the tests that call the tool.
 */
export interface ToolContract { op: "query" | "execute" | "batch"; params: string[]; statements?: number; rowsAt?: number[] }

export const JOBS_CONTRACT: Record<string, ToolContract> = {
	claim_next_application: { op: "batch", statements: 2, rowsAt: [0], params: ["agent_label", "lease_seconds", "status"] },
	claim_submit_authorization: { op: "batch", statements: 3, rowsAt: [0, 1], params: ["application_id", "cover_letter_sha256", "expected_version", "lease_id", "resume_sha256", "run_ref"] },
	find_my_application: { op: "query", params: ["company_name", "title", "url"] },
	get_application_policy: { op: "query", params: [] },
	get_decision: { op: "query", params: ["decision_id"] },
	get_my_application: { op: "query", params: ["application_id", "external_id"] },
	get_my_lead_by_url: { op: "query", params: ["source_url"] },
	list_decisions: { op: "query", params: ["application_id", "cursor_at", "cursor_id", "cursor_rank", "kind", "limit", "status"] },
	list_my_applications: { op: "query", params: ["company", "cursor_at", "cursor_id", "limit", "q", "since", "source", "status", "stuck"] },
	publish_lead: { op: "batch", params: ["category", "company_website", "description", "employment_type", "experience_level", "lead_id", "location", "location_type", "original_url", "salary_currency", "salary_max", "salary_min", "slug", "source_host"] },
	raise_decision: { op: "batch", statements: 5, rowsAt: [4], params: ["agent_label", "application_id", "context", "dedupe_key", "kind", "options", "recommended", "title"] },
	record_application_event: { op: "batch", statements: 2, rowsAt: [0], params: ["agent_label", "application_id", "at", "detail", "external_id", "kind", "summary"] },
	record_submission_result: { op: "batch", statements: 4, rowsAt: [0], params: ["application_id", "authorization_id", "note", "result", "submitted_url"] },
	release_application: { op: "batch", statements: 2, rowsAt: [1], params: ["agent_label", "application_id", "lease_id", "note", "outcome"] },
	renew_lease: { op: "batch", statements: 1, rowsAt: [0], params: ["application_id", "lease_id", "lease_seconds"] },
	resolve_decision: { op: "batch", statements: 2, rowsAt: [0], params: ["agent_label", "decision_id", "expected_version", "resolution"] },
	submit_leads: { op: "execute", params: ["leads"] },
	update_my_lead: { op: "batch", params: ["external_id", "location", "no_original_reason", "source_url", "verification_state", "verified_at"] },
	upsert_application: { op: "batch", statements: 9, rowsAt: [8], params: ["agent_label", "application_id", "block_reason", "company_name", "cover_letter_sha256", "external_id", "job_id", "lead_external_id", "lead_id", "lease_id", "location", "original_url", "posted_at", "questions", "resume_sha256", "run_url", "salary_max", "salary_min", "source", "source_url", "status", "submitted_at", "submitted_url", "title"] },
};

export const CV_CONTRACT: Record<string, ToolContract> = {
	get_career_book: { op: "query", params: ["include_private"] },
	get_document: { op: "query", params: ["external_id", "kind"] },
	get_facts: { op: "query", params: ["category"] },
	get_playbook: { op: "query", params: ["kind", "region"] },
	save_document: { op: "execute", params: ["book_revision", "company", "content_md", "external_id", "file_name", "generated_by", "job_url", "kind", "playbook_kind", "playbook_revision_ids", "position", "region"] },
};

const empty = { rows: [] as unknown[], meta: { changes: 0 } };

/** A tool's answer for `rows`, in the shape its manifest declares. A refused write is `rows = []`. */
export function contractAnswer(app: "jobs" | "cv", tool: string, rows: unknown[]): unknown {
	const c = (app === "jobs" ? JOBS_CONTRACT : CV_CONTRACT)[tool];
	if (!c) throw new Error(`${app}.${tool} is not in the manifest contract`);
	if (c.op !== "batch") return rows.length ? rows : "No results found.";
	const results = Array.from({ length: c.statements ?? 1 }, () => ({ ...empty }));
	results[c.rowsAt?.[0] ?? 0] = { rows, meta: { changes: rows.length } };
	return { results };
}

/** Throws when `tool` is not a tool of the app, or `args` names a parameter the manifest does not declare. */
export function contractCheck(app: "jobs" | "cv", tool: string, args: Record<string, unknown>): void {
	const c = (app === "jobs" ? JOBS_CONTRACT : CV_CONTRACT)[tool];
	if (!c) throw new Error(`${app}.${tool} is not in the manifest contract`);
	const extra = Object.keys(args).filter((k) => !c.params.includes(k));
	if (extra.length) throw new Error(`${app}.${tool} does not declare ${extra.join(", ")} (declared: ${c.params.join(", ") || "none"})`);
}

/** Shapes a mocked tool's flat rows (or an already-shaped answer) the way the endpoint would. */
export function shapedOutcome<T extends { ok: boolean; data?: unknown }>(app: "jobs" | "cv", tool: string, args: Record<string, unknown>, out: T): T {
	contractCheck(app, tool, args);
	if (!out.ok || !(Array.isArray(out.data) || out.data === "No results found.")) return out;
	return { ...out, data: contractAnswer(app, tool, Array.isArray(out.data) ? out.data : []) };
}
