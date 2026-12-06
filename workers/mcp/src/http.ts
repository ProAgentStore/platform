import { apiRequestIdForCall, noteUpstreamStatus } from "./call-audit.js";
import { recordLatency } from "./latency.js";

const API = "https://api.proagentstore.online";

export type McpEnv = {
	GIT_COMMIT_SHA?: string;
	CF_PAGES_COMMIT_SHA?: string;
	DEPLOY_TIMESTAMP?: string;
	API_BASE?: string;
	AUTH_START?: string;
	GITHUB_ORG?: string;
	GITHUB_TOKEN?: string;
	MCP_READ_ONLY?: string;
	OAUTH_KV?: KVNamespace;
	SESSION_SIGNING_KEY?: string;
	/** The FreeAppStore backend's OAuth client secret (#1752): a worker secret, stored with `ops put`. Without it the app-grant flow answers invalid_client. */
	FAS_OAUTH_CLIENT_SECRET?: string;
};

export type TextResult = { content: { type: "text"; text: string }[] };

export const text = (value: string): TextResult => ({
	content: [{ type: "text" as const, text: value }],
});

export function authRequired(): TextResult {
	return text("Error: authentication required. Connect with browser sign-in or pass a PAGS session token.");
}

/**
 * JSON as a text result. **Always compact — there is no indentation option, deliberately (#586).**
 *
 * ── Why the knob is gone rather than merely inverted
 *
 * It used to indent by default, with `{compact:true}` as an opt-in, on the reasoning that "the
 * output is read by people as often as by models". That reasoning is wrong about who the reader
 * is — an MCP result is delivered to a host and a model, and neither benefits from two spaces —
 * and it cost two production misses in one day:
 *
 *   · **#569.** `list_instance_tools` on a 104-row instance was budgeted down until a test
 *     asserted its body at ~54 KB, and passed. Production served **66,042 bytes** and the host
 *     REFUSED the response, because `jsonText` indented it after the assertion had been taken.
 *     Compact, the same payload is **53,970** — the indentation alone was ~22%, and it was the
 *     entire difference between fitting the host's limit and being rejected by it.
 *   · **#581.** `coding_timeline` measured **44,313 bytes** on its first pass and **40,304**
 *     with `{compact:true}`. Caught only because that author had been told about #569; no guard
 *     would have said a word.
 *
 * A default is the case nobody thinks about, so the cost was invisible at the point a tool
 * author writes `jsonText(result)` — 112 of the 114 call sites took it without a decision. The
 * knob is therefore REMOVED rather than inverted: an opt-in nobody has ever needed is one more
 * thing for the next author to get wrong, and "pretty output is friendlier" is exactly the
 * intuition that produced the old default and will occur to the next reader too.
 *
 * If a result genuinely needs prose formatting, that is what {@link text} is for — but note that
 * the enforcement is on the WIRE, not on this function: `conformance.test.ts` calls every
 * registered tool through a real client and fails any result whose text is pretty-printed JSON,
 * however it was produced. Hand-rolling `JSON.stringify(v, null, 2)` does not escape it.
 */
export function jsonText(value: unknown): TextResult {
	return text(JSON.stringify(value));
}

/** A result that carries BOTH the JSON text every client has always read and the parsed
 *  object beside it (#561).
 *
 *  MCP 2025-06-18 pairs `outputSchema` with `structuredContent` so a caller can take an id
 *  out of one result and put it into the next call without parsing prose — and the spec is
 *  explicit that the serialized JSON stays in a text block for backwards compatibility, so
 *  this ADDS a field rather than replacing one.
 *
 *  Only for tools that declare an `outputSchema`: the SDK REJECTS a call whose tool has a
 *  schema and returns no structured content (`validateToolOutput`, mcp.js:197), and
 *  validates what it is given against that schema. */
export function jsonResult<T>(value: T): TextResult & { structuredContent: T } {
	return { ...jsonText(value), structuredContent: value };
}

/** Prose for the human, structure for the caller — for the paths where the useful English
 *  ("no instances yet, subscribe first") is not the useful data (`{instances: []}`). */
export function structuredText(message: string, value: unknown): TextResult & { structuredContent: unknown } {
	return { ...text(message), structuredContent: value };
}

/** What `parseJsonArg` returns for a string argument that is not valid JSON. */
export const INVALID_JSON = Symbol("invalid-json");

/**
 * Coerce an object/array-shaped tool argument that arrived as a JSON *string*. Models
 * routinely send one when a schema says "object", and rejecting that outright turns a
 * working call into a retry loop — so accepting it is deliberate.
 *
 * A string that is NOT valid JSON is a different case and must never collapse to
 * `undefined`. `create_agent` used to do exactly that, so a malformed `capabilities`
 * produced an agent with no surfaces, no runtime and no tools[] allowlist — the plain chat
 * agent its own description promises you avoid — and still answered `Created: <id>` (#325).
 * Callers compare against INVALID_JSON and refuse.
 */
export function parseJsonArg(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return INVALID_JSON;
	}
}

export function apiBase(env?: McpEnv): string {
	return env?.API_BASE || API;
}

export async function apiCall(
	path: string,
	opts?: RequestInit,
	env?: McpEnv,
	onResponse?: (response: Response) => void,
): Promise<unknown> {
	// Every API hop is an `api` latency sample (#198), named by path without its query so an
	// id or a cursor never lands in a log line. A thrown fetch is a failed sample and rethrows.
	const started = Date.now();
	// Inside a tool call, every API request carries the call's request id (#1135), so the API's error
	// and trace rows join this call's outcome event.
	const requestId = apiRequestIdForCall();
	let res: Response;
	try {
		res = await fetch(`${apiBase(env)}${path}`, {
			...opts,
			headers: { "Content-Type": "application/json", ...(requestId ? { "X-Request-Id": requestId } : {}), ...opts?.headers },
		});
	} catch (err) {
		recordLatency({ stage: "api", name: path.split("?")[0] ?? path, ms: Date.now() - started, ok: false });
		throw err;
	}
	recordLatency({ stage: "api", name: path.split("?")[0] ?? path, ms: Date.now() - started, ok: res.status < 500 });
	onResponse?.(res);
	const raw = await res.text();
	let json: unknown = {};
	try {
		json = raw ? JSON.parse(raw) : {};
	} catch {
		json = { raw };
	}
	// Never let a non-2xx pass as success — always return a visible error object,
	// whatever the body shape, so a tool can't silently format a failure as a result.
	if (!res.ok) {
		// The status, kept on the call being audited (#1089): the body below may replace `API <status>`
		// with the API's own `error` text, which the audit must not copy.
		noteUpstreamStatus(res.status);
		return typeof json === "object" && json !== null
			? { error: `API ${res.status}`, ...json }
			: { error: `API ${res.status}`, detail: json };
	}
	return json;
}

export async function authedCall(
	path: string,
	token: string,
	opts?: RequestInit,
	env?: McpEnv,
	onResponse?: (response: Response) => void,
): Promise<unknown> {
	return apiCall(path, {
		...opts,
		// The client CATEGORY, declared (#1017). The API records it as a claim beside the verified uid —
		// a session token does not prove which client sent it.
		headers: { Authorization: `Bearer ${token}`, "X-PAGS-Client": "mcp", ...opts?.headers },
	}, env, onResponse);
}

/**
 * A chat reply as MCP returns it (#898): the text, and — when the provider stopped at the output
 * cap — the platform's notice that it is not the whole answer. The API reports it as
 * `truncated`/`notice` beside `message`; without this an MCP caller read a reply that ended
 * mid-sentence as complete, because the console's notice lives in a separate tool-log message.
 */
export function chatReplyText(data: { message?: { content?: string }; error?: string; truncated?: boolean; notice?: string }): string {
	const reply = data.message?.content || data.error || "No response";
	if (!data.truncated) return reply;
	return `${reply}\n\n${data.notice || "[platform: this reply was cut off at the output length limit — it is not the whole answer. Ask the agent to continue.]"}`;
}
