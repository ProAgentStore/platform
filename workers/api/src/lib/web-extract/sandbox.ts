/**
 * The `web.extract` sandbox (#1751): what the model may ask for, and the gate every action passes.
 *
 * ENFORCED IN CODE, NOT IN THE PROMPT. The model is handed exactly the tools below; a tool call it
 * invents is REFUSED here (it never becomes an action), and the only actions that can leave this
 * module are the four `READ_ACTIONS`. The runner enforces the same allowlist again at its own tool
 * boundary (`packages/browser-runner/src/web-extract-sandbox.ts`), so neither half is the only wall.
 *
 * What this task type can NEVER reach, by construction — nothing here imports any of it, and
 * `web-extract.sandbox.test.ts` fails if that changes: text entry, form controls, key presses,
 * uploads, downloads, memory, files, knowledge, connectors, MCP, the credentials broker, email.
 * That absence is the whole reason the task runs without a per-run approval (#1750 threat model).
 *
 * No site-specific code: nothing below names, matches or special-cases a website. The model chooses
 * where to go and how to read it (docs/browser-agent-design.md).
 */
import type { BrowserAction } from "../browser-action.js";
import { clipMarked } from "../clip-marked.js";
import { resolveSnapshotElement } from "../commit-guard.js";
import { checkPublicWebUrl } from "../ssrf.js";
import { WEB_EXTRACT_SEARCH_URL } from "./constants.js";

/** The only browser action kinds a `web.extract` run may ever dispatch. */
export const WEB_EXTRACT_READ_ACTIONS = ["navigate", "click", "scroll", "wait"] as const satisfies readonly BrowserAction["action"][];

/** The only tool names the model is offered, and the only ones a decision is built from. */
export const WEB_EXTRACT_TOOL_NAMES = ["search", "navigate", "follow_link", "scroll", "finish"] as const;
type ToolName = (typeof WEB_EXTRACT_TOOL_NAMES)[number];

function tool(name: ToolName, description: string, props: Record<string, Record<string, unknown>>, required: string[]) {
	return { type: "function" as const, function: { name, description, parameters: { type: "object", properties: props, required } } };
}

export const WEB_EXTRACT_TOOLS = [
	tool("search", "Search the web. Opens a search results page for the query.", {
		query: { type: "string", description: "what to search for" },
	}, ["query"]),
	tool("navigate", "Open a public web page.", {
		url: { type: "string", description: "absolute http or https URL" },
	}, ["url"]),
	tool("follow_link", "Follow a LINK on the current page, by its snapshot ref. Only links can be followed.", {
		ref: { type: "string", description: 'the link\'s ref from the snapshot, e.g. "e42"' },
		name: { type: "string", description: "the link's visible text" },
	}, ["ref"]),
	tool("scroll", "Scroll the page vertically to read more.", {
		dy: { type: "number", description: "pixels (positive = down)" },
	}, []),
	tool("finish", "End the run. status done: `result` holds the extracted data, matching the required schema, and `sources` the page URLs it came from. status blocked: you cannot do it truthfully; say why in `detail`.", {
		status: { type: "string", description: "done | blocked" },
		result: { type: "object", description: "the extracted data (status done only)" },
		sources: { type: "array", items: { type: "string" }, description: "URLs of the pages you actually read the data on" },
		detail: { type: "string", description: "one short sentence" },
	}, ["status"]),
];

/** Copy mode (#1780): the same tools, but `finish` carries element refs and no generated text. The platform copies the text from the page. */
export const WEB_EXTRACT_COPY_TOOLS = WEB_EXTRACT_TOOLS.map((t) => t.function.name !== "finish" ? t : tool("finish", "End the run. status done: `refs` points at the element(s) of the CURRENT page that hold the requested content (the platform copies their text; you never write it) and `sources` lists the page URL. status blocked: the content is not shown anywhere you could reach; say why in `detail`.", {
	status: { type: "string", description: "done | blocked" },
	refs: { type: "array", items: { type: "string" }, description: 'refs of the current page\'s elements holding the content, e.g. ["e42"] (1 to 20)' },
	sources: { type: "array", items: { type: "string" }, description: "URL of the page the refs are on" },
	detail: { type: "string", description: "one short sentence" },
}, ["status"]));

/** What a model-supplied `result` is typed as: JSON, so a decision survives a Workflow step boundary. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type WebExtractDecision =
	| { kind: "act"; action: BrowserAction; label: string }
	| { kind: "finish"; status: "done" | "blocked"; result?: Json; refs?: string[]; sources: string[]; detail: string }
	| { kind: "refused"; reason: string };

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * Map one model tool call onto a decision. A name outside {@link WEB_EXTRACT_TOOL_NAMES} is a
 * REFUSAL — never a default action — so a tool the model was not offered (a hallucinated `type`,
 * an injected "call send_email") cannot become anything at all.
 */
export function toolCallToDecision(call: { name: string; arguments?: Record<string, unknown> }, mode?: "copy"): WebExtractDecision {
	const a = call.arguments ?? {};
	switch (call.name as ToolName) {
		case "search": {
			const query = clipMarked((str(a.query) ?? "").trim(), 300, { within: true });
			if (!query) return { kind: "refused", reason: "search needs a query" };
			return { kind: "act", action: { action: "navigate", url: `${WEB_EXTRACT_SEARCH_URL}${encodeURIComponent(query)}` }, label: `search: ${query}` };
		}
		case "navigate": {
			const url = (str(a.url) ?? "").trim();
			return url ? { kind: "act", action: { action: "navigate", url }, label: `open ${url}` } : { kind: "refused", reason: "navigate needs a url" };
		}
		case "follow_link": {
			const ref = (str(a.ref) ?? "").trim();
			if (!ref) return { kind: "refused", reason: "follow_link needs a ref" };
			return { kind: "act", action: { action: "click", ref, role: "link", name: str(a.name) }, label: `follow link ${str(a.name) ?? ref}` };
		}
		case "scroll":
			return { kind: "act", action: { action: "scroll", dy: typeof a.dy === "number" ? Math.max(-3000, Math.min(3000, a.dy)) : 600 }, label: "scroll" };
		case "finish": {
			const sources = Array.isArray(a.sources) ? a.sources.filter((s): s is string => typeof s === "string") : [];
			const status = str(a.status) === "done" ? "done" : "blocked";
			// Copy mode never reads a model-written `result`: it points with `refs`.
			if (mode === "copy") return { kind: "finish", status, refs: Array.isArray(a.refs) ? a.refs.filter((r): r is string => typeof r === "string").map((r) => r.trim()) : [], sources, detail: clipMarked(str(a.detail) ?? "", 300, { within: true }) };
			return { kind: "finish", status, result: status === "done" ? (a.result as Json | undefined) : undefined, sources, detail: clipMarked(str(a.detail) ?? "", 300, { within: true }) };
		}
		default:
			return { kind: "refused", reason: `"${clipMarked(String(call.name), 40, { within: true })}" is not a tool you have. Use only: ${WEB_EXTRACT_TOOL_NAMES.join(", ")}.` };
	}
}

/**
 * The gate EVERY action passes before it is dispatched to the runner. A reason means "do not
 * dispatch"; null means go ahead.
 *
 * - the action kind must be one of the read actions;
 * - a navigation must be an http(s) URL on a public host (the same guard the server-side fetchers
 *   use: no private, loopback, link-local or metadata address, no `file:`);
 * - a click must target a LINK as the page's own snapshot describes it — not the model's claim about
 *   it — so a button, field or any form control is never clicked.
 */
export function actionRefusal(action: BrowserAction, snapshot?: string | null): string | null {
	if (!(WEB_EXTRACT_READ_ACTIONS as readonly string[]).includes(action.action)) return `the "${action.action}" action is not available in a read-only lookup`;
	if (action.action === "navigate") {
		const checked = checkPublicWebUrl(action.url ?? "");
		return checked.ok ? null : `navigation refused: ${checked.reason}`;
	}
	if (action.action === "click") {
		const el = resolveSnapshotElement(snapshot, action.ref);
		if (!el) return "that element is not on the current page";
		return el.role?.toLowerCase() === "link" ? null : "only links can be followed in a read-only lookup";
	}
	return null;
}
