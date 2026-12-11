/**
 * The `web.extract` loop (#1751): look at the page, ask the model for ONE read action, dispatch it,
 * repeat — until it returns a result that satisfies the caller's schema, or a budget runs out.
 *
 * Pure of I/O: the workflow injects `decide`, `act` and `snapshot`, so every guarantee below is
 * tested without a runner or a model. Those guarantees are the sandbox's, enforced here in code:
 *
 *  - an action reaches `act` only after `actionRefusal` passes it (read kinds, public http(s) URL,
 *    links only);
 *  - the page a navigation LANDED on is re-checked, so a redirect or a followed link cannot leave
 *    the public web unnoticed — the run stops and nothing from that page is read;
 *  - budgets (wall clock, steps, tokens) end the run with a named reason;
 *  - the result is validated against the caller's schema and the size cap, and `sources` is cut to
 *    the pages the run actually opened. There is no free-text fallback: a run that cannot produce a
 *    valid result FAILS with a reason.
 */
import { digest, type StepInput } from "./diagnostic-contract.js";
import { traceUrl } from "../local-browser/contract.js";
import type { BrowserAction } from "../browser-action.js";
import { checkPublicWebUrl } from "../ssrf.js";
import { WEB_EXTRACT_LIMITS, type WebExtractError } from "./constants.js";
import { resultProblem } from "./schema.js";
import { copyTextFromRefs, tidyCopiedText } from "./copy.js";
import { actionRefusal, type WebExtractDecision } from "./sandbox.js";

export interface WebExtractJob {
	/** Absent = the default mode (the model writes a schema-valid `result`). `copy` (#1780): the model points at refs, the platform copies the text. */
	mode?: "copy";
	instruction: string;
	formatRules: string;
	schema: Record<string, unknown>;
}

export interface WebExtractPage {
	url: string;
	title: string;
	snapshot: string;
	challenge?: string | null;
	cancelled?: boolean;
}

export interface WebExtractDeps {
	/** `budgetRefusal` is the account spend pool saying no (#1754): the run ends, and `decision` is not read. */
	/** A provider content refusal is terminal, never model feedback or a retry. */
	decide(p: { job: WebExtractJob; log: string[]; page: WebExtractPage | null; feedback: string | null }): Promise<{ decision: WebExtractDecision; usage?: { input: number; output: number }; budgetRefusal?: string; providerRefusal?: "content_filter" }>;
	/** Has the owner stopped this run (`stop_work`, pausing the instance)? Asked before every model call (#1754). */
	stopRequested(): Promise<boolean>;
	act(action: BrowserAction): Promise<{ url: string; error?: string; cancelled?: boolean }>;
	snapshot(): Promise<WebExtractPage>;
	/**
	 * Copy mode (#1782): the live page's `innerText` of each ref, in the order given, `null` for one that could
	 * not be read. Absent, throwing or any null = the snapshot copy is used instead (an old runner has no such route).
	 */
	readText?(refs: string[]): Promise<Array<string | null>>;
	now(): number;
	/** Called once per page the run lands on — the timeline's visited-URL record. */
	onVisit(url: string): Promise<void>;
	/** Optional observation only; errors cannot change browser/model execution. */
	onEvidence?(input:StepInput):Promise<void>;
}

export interface WebExtractOutcome {
	status: "completed" | "failed" | "cancelled";
	result?: Record<string, unknown>;
	sources: string[];
	error?: WebExtractError;
	/** A short human sentence for `error`. */
	reason?: string;
	steps: number;
	visited: string[];
}

/** A URL as compared for provenance: no fragment, no trailing slash, lower-case host. */
export function normalizeSourceUrl(raw: string): string | null {
	try {
		const u = new URL(raw);
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		u.hash = "";
		return u.toString().replace(/\/$/, "");
	} catch {
		return null;
	}
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

export async function runWebExtract(deps: WebExtractDeps, job: WebExtractJob, startedAt: number): Promise<WebExtractOutcome> {
	const L = WEB_EXTRACT_LIMITS;
	const visited = new Map<string, string>(); // normalized → as seen
	const log: string[] = [];
	let tokens = 0;
	let answerRetries = 0;
	let feedback: string | null = null;
	let page: WebExtractPage | null = null;
	let steps = 0;

	const out = (o: Omit<WebExtractOutcome, "steps" | "visited" | "sources"> & { sources?: string[] }): WebExtractOutcome => ({ sources: [], ...o, steps, visited: [...visited.values()] });
	const evidence = async (kind:string, metadata:Record<string,unknown>={}, payloads?:Record<string,unknown>) => { try { await deps.onEvidence?.({key:`loop:${steps}:${kind}`,kind,metadata:{step:steps,...metadata},payloads}); } catch { /* observation only */ } };
	const fail = (error: WebExtractError, reason: string) => out({ status: "failed", error, reason });
	const noteVisit = async (url: string) => {
		const key = normalizeSourceUrl(url);
		if (key && !visited.has(key)) { visited.set(key, url); await deps.onVisit(url); }
	};

	while (steps < L.maxSteps) {
		if (deps.now() - startedAt > L.wallClockMs) return fail("budget_time", "The time limit for this lookup was reached.");
		if (tokens >= L.maxTokens) return fail("budget_spend", "The spend limit for this lookup was reached.");
		if (await deps.stopRequested()) return out({ status: "cancelled", error: "cancelled", reason: "The lookup was stopped." });
		steps++;

		await evidence("decision.started");
		const { decision, usage, budgetRefusal, providerRefusal } = await deps.decide({ job, log, page, feedback });
		await evidence("decision.returned", {kind:decision.kind,providerRefusal:providerRefusal??null,budgetRefused:!!budgetRefusal});
		if (providerRefusal === "content_filter") return fail("provider_content_filter", "The AI provider blocked this lookup under its content filtering policy. No result was extracted.");
		if (budgetRefusal) return fail("budget_pool", budgetRefusal);
		feedback = null;
		tokens += (usage?.input ?? 0) + (usage?.output ?? 0);

		if (decision.kind === "refused") {
			await evidence("decision.refused", {}, {refusal:decision.reason});
			log.push(`refused: ${decision.reason}`);
			feedback = decision.reason;
			continue;
		}

		if (decision.kind === "finish") {
			if (decision.status === "blocked") return fail("blocked", decision.detail || "The lookup could not be completed.");
			const copied = job.mode === "copy" ? await copyAnswer(decision, page, visited, deps.readText, evidence) : null;
			const problem = copied ? ("problem" in copied ? copied.problem : null) : answerProblem(decision, job.schema, visited);
			await evidence(problem?"validation.rejected":"validation.accepted",{code:problem?.error??null,retry:answerRetries},{...(problem?{validation:problem}:{})});
			if (problem?.fatal) return fail(problem.fatal.error, problem.fatal.reason);
			if (problem) {
				if (answerRetries++ >= L.maxAnswerRetries) return fail(problem.error, problem.reason);
				log.push(`answer rejected: ${problem.reason}`);
				feedback = `Your answer was rejected: ${problem.reason}. Fix it and call finish again.`;
				continue;
			}
			if (copied && "result" in copied) return out({ status: "completed", result: copied.result, sources: [copied.result.url as string] });
			const opened = [...new Set(decision.sources.map(normalizeSourceUrl).filter((k): k is string => !!k && visited.has(k)))];
			// Past the cap the answer is refused, not cut: a source list that silently lost entries is not the one the model gave.
			if (opened.length > L.maxSources) { feedback = `List at most ${L.maxSources} sources.`; log.push("answer rejected: too many sources"); continue; }
			const sources = opened.map((k) => visited.get(k) as string);
			return out({ status: "completed", result: decision.result as Record<string, unknown>, sources });
		}

		const refusal = actionRefusal(decision.action, page?.snapshot);
		if (refusal) {
			await evidence("action.refused", {}, {action:decision.action,refusal});
			log.push(`refused: ${decision.label} — ${refusal}`);
			feedback = refusal;
			continue;
		}

		await evidence("action.dispatched",{action:decision.action.action},{action:decision.action});
		const actionAt=deps.now();
		const acted = await deps.act(decision.action);
		await evidence(acted.error?"action.failed":"action.completed", {cancelled:!!acted.cancelled,durationMs:Math.max(0,deps.now()-actionAt)}, {receipt:acted});
		if (acted.cancelled) return out({ status: "cancelled", error: "cancelled", reason: "The lookup was stopped." });
		if (acted.error) {
			log.push(`failed: ${decision.label} — ${acted.error}`);
			feedback = "The last action failed; the run log says why.";
		} else {
			log.push(decision.label);
		}
		// Where the browser actually IS now, not where it was asked to go: a redirect or a followed
		// link may have left the public web. Stop before reading anything from there.
		if (acted.url && acted.url !== "about:blank") {
			const landed = checkPublicWebUrl(acted.url);
			if (!landed.ok) return fail("blocked", `The browser reached an address that is not allowed (${landed.reason}).`);
			await noteVisit(acted.url);
		}
		const snapshotAt=deps.now();
		page = await deps.snapshot();
		await evidence("snapshot.acquired",{durationMs:Math.max(0,deps.now()-snapshotAt),url:traceUrl(page.url),snapshotDigest:await digest(page.snapshot),snapshotBytes:byteLength(page.snapshot),challenge:!!page.challenge,cancelled:!!page.cancelled},{snapshot:page});
		if (page.cancelled) return out({ status: "cancelled", error: "cancelled", reason: "The lookup was stopped." });
		if (page.url && page.url !== "about:blank") {
			const landed = checkPublicWebUrl(page.url);
			if (!landed.ok) return fail("blocked", `The browser reached an address that is not allowed (${landed.reason}).`);
			await noteVisit(page.url);
		}
	}
	return fail("budget_steps", "The step limit for this lookup was reached.");
}

type AnswerProblem = { error: WebExtractError; reason: string; fatal?: { error: WebExtractError; reason: string } };

/** Why a `finish(done)` answer is not acceptable, or null. A result that is too big is final, not retried. */
function answerProblem(decision: Extract<WebExtractDecision, { kind: "finish" }>, schema: Record<string, unknown>, visited: Map<string, string>): AnswerProblem | null {
	const result = decision.result;
	if (typeof result !== "object" || result === null || Array.isArray(result)) {
		return { error: "no_result", reason: "finish(done) needs `result` to be an object" };
	}
	const size = byteLength(JSON.stringify(result));
	if (size > WEB_EXTRACT_LIMITS.resultBytes) {
		const reason = `the result is ${size} bytes; the limit is ${WEB_EXTRACT_LIMITS.resultBytes}`;
		return { error: "result_too_large", reason, fatal: { error: "result_too_large", reason } };
	}
	const problem = resultProblem(schema, result);
	if (problem) return { error: "schema_mismatch", reason: problem };
	if (!decision.sources.some((s) => { const k = normalizeSourceUrl(s); return !!k && visited.has(k); })) {
		return { error: "no_source", reason: "`sources` must list at least one page you actually opened" };
	}
	return null;
}

/**
 * Copy mode (#1780): the result is built HERE from the current page's snapshot, never from model text.
 * A bad ref or empty text is the model's to fix (an answer retry); an oversize result is final.
 */
async function copyAnswer(decision: Extract<WebExtractDecision, { kind: "finish" }>, page: WebExtractPage | null, visited: Map<string, string>, readText: WebExtractDeps["readText"], evidence: (kind: string, metadata?: Record<string, unknown>) => Promise<void>): Promise<{ problem: AnswerProblem } | { result: Record<string, unknown> }> {
	const refs = [...new Set(decision.refs ?? [])];
	if (refs.length < 1 || refs.length > WEB_EXTRACT_LIMITS.maxRefs) return { problem: { error: "bad_ref", reason: `finish(done) needs 1 to ${WEB_EXTRACT_LIMITS.maxRefs} \`refs\` of elements on the current page` } };
	if (!page || !normalizeSourceUrl(page.url) || !visited.has(normalizeSourceUrl(page.url) as string) || !checkPublicWebUrl(page.url).ok) {
		return { problem: { error: "no_source", reason: "no page you opened is showing; open the page first, then point at it" } };
	}
	const copied = copyTextFromRefs(page.snapshot, refs);
	if (!copied.ok) return { problem: { error: copied.reason.includes("not on the current page") ? "bad_ref" : "no_text", reason: copied.reason } };
	// The snapshot has no `<br>`, so its text runs lines together. Read the same elements' rendered text off the live page; the snapshot copy stands when that is not possible.
	let text = copied.text;
	let source = "snapshot";
	let fallback = "readText unavailable";
	if (readText) {
		try {
			const read = await readText(copied.refs);
			if (read.length === copied.refs.length && read.every((t): t is string => typeof t === "string")) {
				const live = tidyCopiedText(read.join("\n"));
				if (live.trim()) { text = live; source = "innerText"; }
				else fallback = "empty innerText";
			} else fallback = "element not readable";
		} catch { fallback = "read failed"; }
	}
	await evidence("copy.source", { source, ...(source === "snapshot" ? { fallback } : {}), refs: copied.refs.length });
	const result = { text, url: page.url, title: page.title };
	const size = byteLength(JSON.stringify(result));
	if (size > WEB_EXTRACT_LIMITS.resultBytes) {
		const reason = `the copied text makes a result of ${size} bytes; the limit is ${WEB_EXTRACT_LIMITS.resultBytes}`;
		return { problem: { error: "result_too_large", reason, fatal: { error: "result_too_large", reason } } };
	}
	return { result };
}
