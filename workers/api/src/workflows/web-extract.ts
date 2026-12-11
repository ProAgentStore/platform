import { traceUrl } from "../lib/local-browser/contract.js";
import { diagnosticModelObserver } from "../lib/web-extract/diagnostic-observer.js";
import { recordDiagnosticStep } from "../lib/web-extract/diagnostic-store.js";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { withinBudget } from "../lib/apply-decide-budget.js";
import { browserRunTick } from "../lib/browser-run.js";
import { finishLoopRun } from "../lib/agent-loop-store.js";
import { clipMarked } from "../lib/clip-marked.js";
import { logError } from "../lib/error-log.js";
import { logEvent } from "../lib/events.js";
import { callRunner, getBoundRunnerConn, type RunnerConn } from "../lib/runner-client.js";
import { isTransientInfraError } from "../lib/transient-error.js";
import { decideWebExtract } from "../lib/web-extract/decide.js";
import { runWebExtract, type WebExtractJob, type WebExtractOutcome, type WebExtractPage } from "../lib/web-extract/loop.js";
import { finishWebExtractRun, getWebExtractRun, markWebExtractRunning, touchWebExtractRun } from "../lib/web-extract/store.js";
import type { Env } from "../types.js";

export interface WebExtractParams {
	instanceId: string;
	userId: string;
	/** The runner task id this run drives; also the `web_extract_runs` key. */
	taskId: string;
	job: WebExtractJob;
	/** The run's spend pool (draws on the account ceiling) and the `agent_loop_runs` row `stop_work` and pause reach it through (#1754). */
	budgetId: string;
	loopRunId: string;
}

const retry = { retries: { limit: 1, delay: "2 seconds" as const, backoff: "constant" as const }, timeout: "2 minutes" as const };
/** One browser action is read-only, so a repeat is harmless; it is still not retried, a failure is the model's to see. */
const once = { retries: { limit: 0, delay: "2 seconds" as const, backoff: "constant" as const }, timeout: "2 minutes" as const };

/** Pages recorded on the run row and the timeline; a run is capped at 20 steps, so this is headroom, not a limit anyone meets. */
const MAX_VISITED = 100;

/** How the run's `agent_loop_runs` row records the end. A step/time cap is `failed`, not the resumable `max_iterations`: nothing continues a lookup. */
const loopStopReason = (o: WebExtractOutcome) => (o.status === "completed" ? "done" : o.status === "cancelled" ? "cancelled" : o.error === "budget_spend" || o.error === "budget_pool" ? "budget" : "failed") as "done" | "cancelled" | "budget" | "failed";

const STOPPED_RE = /task was stopped|was cancelled|no further browser action is permitted/i;

/**
 * The `web.extract` brain (#1751): a durable Workflow that drives the owner's LOCAL runner through a
 * read-only lookup and records one schema-checked result.
 *
 * It uses exactly four things and no others: the runner's `/browser/act`, `/browser/snapshot` and (copy mode) `/browser/read-text`
 * (read actions only, each gated by `actionRefusal` inside `runWebExtract`), the model, the run
 * record, and the trace. It imports no tool registry, connector, memory, knowledge, credentials or
 * email module — `web-extract.sandbox.test.ts` fails if it ever does. Every dispatch carries a
 * `taskId` whose run row makes the cloud force an ephemeral profile (`browser-settings-dispatch.ts`).
 */
export class WebExtractWorkflow extends WorkflowEntrypoint<Env, WebExtractParams> {
	async run(event: WorkflowEvent<WebExtractParams>, step: WorkflowStep): Promise<WebExtractOutcome> {
		const { instanceId, userId, taskId } = event.payload;
		try {
			return await this.runInner(event, step);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// A deploy interrupting a step is replayed by the platform, not a failed run (#546).
			if (isTransientInfraError(msg)) throw err;
			await logError(this.env, { source: "web-extract", userId, status: 500, message: `web.extract workflow crashed: ${msg}`, context: { instanceId, taskId } }).catch(() => undefined);
			const progress = await getWebExtractRun(this.env,instanceId,userId,taskId).catch(()=>null);
			await recordDiagnosticStep(this.env,{taskId,instanceId,userId},{key:`crash:${crypto.randomUUID()}`,kind:"workflow.failed",metadata:{code:"workflow_crash",progressCoverage:"last_checkpoint",steps:progress?.steps??null}});
			const crashed: WebExtractOutcome = { status: "failed", sources: [], error: "failed", reason: "The lookup stopped unexpectedly.", steps: progress?.steps??0, visited: progress?.visited??[] };
			await this.close(await getBoundRunnerConn(this.env, instanceId, userId).catch(() => null), event.payload, crashed);
			return crashed;
		}
	}

	private async runInner(event: WorkflowEvent<WebExtractParams>, step: WorkflowStep): Promise<WebExtractOutcome> {
		const { instanceId, userId, taskId, job, budgetId, loopRunId } = event.payload;
		const env = this.env;

		const startedAt = await step.do("start", async () => { await markWebExtractRunning(env, taskId); return Date.now(); });

		const conn = await getBoundRunnerConn(env, instanceId, userId);
		if (!conn) {
			const offline: WebExtractOutcome = { status: "failed", sources: [], error: "runner_offline", reason: "No local runner is attached. Start it with: pags up", steps: 0, visited: [] };
			await step.do("close", () => this.close(null, event.payload, offline).then(() => true));
			return offline;
		}

		let n = 0;
		const visited: string[] = [];
		let steps = 0;
		const outcome = await runWebExtract({
			now: () => Date.now(),
			onEvidence: async input => { await recordDiagnosticStep(env,{taskId,instanceId,userId},input,{visited,steps}); },
			// The decision crosses the step boundary as JSON text: its `result` is arbitrary model JSON, which the step's `Serializable` type cannot follow.
			decide: async (p) => {
				steps++;
				await touchWebExtractRun(env,taskId,visited,steps).catch(()=>undefined);
				// Reserve, call, settle in ONE step (see `withinBudget`): the run draws on the account's spend pool like every other autonomous run.
				const text = await step.do(`s${n++}-decide`, retry, async () => JSON.stringify(await withinBudget(
					env,
					{ userId, instanceId, budgetId },
					() => decideWebExtract(env, userId, p, { kind: "chat", instanceId, traceId: taskId }, diagnosticModelObserver(env,{taskId,instanceId,userId},steps)),
					(message) => { const reason = message ?? "This lookup hit its spend limit."; return { decision: { kind: "refused" as const, reason }, budgetRefusal: reason }; },
				)));
				return JSON.parse(text) as Awaited<ReturnType<Parameters<typeof runWebExtract>[0]["decide"]>>;
			},
			// Also the run's heartbeat, so the stale sweep does not close a live lookup.
			stopRequested: () => step.do(`s${n++}-stop`, async () => browserRunTick(env, loopRunId)),
			act: (action) => step.do(`s${n++}-act`, once, async () => {
				try {
					const r = await callRunner<{ url?: string; websiteAccess?: unknown }>(conn, "/browser/act", { ...action, taskId, screenshot: false });
					// The owner's own website policy is honoured, never prompted on: a blocked site is a failed action.
					if (r.websiteAccess) return { url: "", error: "this website is not permitted by the owner's website access policy" };
					return { url: r.url ?? "" };
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					return STOPPED_RE.test(msg) ? { url: "", cancelled: true } : { url: "", error: clipMarked(msg, 200, { within: true }) };
				}
			}),
			snapshot: () => step.do(`s${n++}-snapshot`, retry, async (): Promise<WebExtractPage> => {
				const r = await callRunner<WebExtractPage & { websiteAccess?: { url?: string } }>(conn, "/browser/snapshot", { taskId, screenshot: false });
				if (r.websiteAccess) return { url: r.websiteAccess.url ?? "", title: "", snapshot: "(this website is not permitted by the owner's website access policy)" };
				return { url: r.url, title: r.title, snapshot: r.snapshot, challenge: r.challenge, ...(r.cancelled ? { cancelled: true } : {}) };
			}),
			// Copy mode (#1782): rendered text of the picked elements. An old runner has no route (the call throws) and the loop falls back to the snapshot copy.
			readText: (refs) => step.do(`s${n++}-readtext`, once, async () => {
				try {
					const r = await callRunner<{ texts?: Array<string | null>; websiteAccess?: unknown; cancelled?: boolean }>(conn, "/browser/read-text", { taskId, refs, screenshot: false });
					return r.websiteAccess || r.cancelled || !Array.isArray(r.texts) ? refs.map(() => null) : r.texts;
				} catch { return refs.map(() => null); }
			}),
			onVisit: async (url) => {
				if (visited.length < MAX_VISITED && !visited.includes(url)) visited.push(url);
				await step.do(`s${n++}-visit`, async () => {
				await touchWebExtractRun(env, taskId, visited, steps);
				await logEvent(env, { source: "web-extract", event: "web_extract.visit", message: traceUrl(url), userId, instanceId, traceId: taskId, context: { url:traceUrl(url) } }).catch(() => undefined);
				return true;
			});
			},
		}, job, startedAt);

		await step.do("close", () => this.close(conn, event.payload, outcome).then(() => true));
		return outcome;
	}

	/** Record the terminal state, close the runner's task (which releases its throwaway profile), and trace it. */
	private async close(conn: RunnerConn | null, p: WebExtractParams, o: WebExtractOutcome): Promise<void> {
		const env = this.env;
		await recordDiagnosticStep(env,{taskId:p.taskId,instanceId:p.instanceId,userId:p.userId},{key:"terminal",kind:"task.finished",metadata:{status:o.status,code:o.error??null,steps:o.steps,visitedCount:o.visited.length},payloads:{outcome:o}});
		await finishLoopRun(env, p.loopRunId, loopStopReason(o), o.reason ?? o.status, Date.now()).catch(() => undefined);
		await finishWebExtractRun(env, p.taskId, {
			status: o.status,
			...(o.result ? { result: o.result } : {}),
			sources: o.sources,
			...(o.error ? { error: o.error } : {}),
			...(o.reason ? { reason: o.reason } : {}),
			steps: o.steps,
			visited: o.visited,
		});
		if (conn) await callRunner(conn, "/browser/complete", { taskId: p.taskId, outcome: o.status === "completed" ? "completed" : o.status === "cancelled" ? "cancelled" : "failed", detail: clipMarked(o.reason ?? o.status, 300, { within: true }) }).catch(() => undefined);
		await logEvent(env, { source: "web-extract", event: "web_extract.end", level: o.status === "completed" ? "info" : "warn", message: `Outcome: ${o.status}${o.error ? ` — ${o.error}` : ""}`, userId: p.userId, instanceId: p.instanceId, traceId: p.taskId, context: { status: o.status, error: o.error ?? null, steps: o.steps, visited: o.visited.length } }).catch(() => undefined);
	}
}
