/**
 * Starting a `web.extract` run (#1751) — what `POST /v1/instances/:id/tasks` does with `type:
 * "web.extract"` instead of the generic runner-task path.
 *
 * Order matters and every step before the browser is a refusal that costs nothing:
 *   1. validate the input (caps in bytes, refused never cut; the schema must be one we can enforce);
 *   2. the instance must be active: a paused or cancelled one refuses (409 `instance_paused`, #1758);
 *   3. the account's spend pool must have room (429 `account_spend_limit`);
 *   4. a local runner must be attached — otherwise fail fast with `runner_offline`, never queue;
 *   5. the runner must know this task type and advertise the connect-time network guard (an older one would not sandbox it);
 *   6. claim the instance's single run slot;
 *   7. open the run's own spend pool and its `agent_loop_runs` row (what `stop_work` and pausing the instance reach), create the runner task and start the Workflow that drives it.
 *
 * No approval step exists on this path: `requiresApproval` is never read from the request. That is
 * only acceptable because of the sandbox (`sandbox.ts`, and the runner's own copy of it).
 */
import { createDiagnosticManifest, markRecordingGap } from "./diagnostic-store.js";
import { digest, diagnosticAttribution, diagnosticNames } from "./diagnostic-contract.js";
import { WEB_EXTRACT_COPY_SYSTEM_PROMPT, WEB_EXTRACT_SYSTEM_PROMPT } from "./decide.js";
import { WEB_EXTRACT_COPY_TOOLS, WEB_EXTRACT_TOOLS } from "./sandbox.js";
import { HttpError } from "../auth.js";
import { createLoopRun, finishLoopRun } from "../agent-loop-store.js";
import { accountCeilingRefusal, openBudget } from "../delegation-budget-store.js";
import { clipMarked } from "../clip-marked.js";
import { logEvent } from "../events.js";
import { touchInstanceActivity } from "../instance-config.js";
import { isActiveInstanceStatus } from "../trigger-eligibility.js";
import { callRuntime, isRecord, mirrorRuntimeTasks, requireLiveRuntime, runtimeJson } from "../../routes/instances-runtime.js";
import type { Env } from "../../types.js";
import { WEB_EXTRACT_LIMITS, WEB_EXTRACT_NETGUARD_CAPABILITY, WEB_EXTRACT_TASK_TYPE } from "./constants.js";
import { schemaProblem } from "./schema.js";
import type { WebExtractJob } from "./loop.js";
import { bindWebExtractRun, claimWebExtractRun, dropWebExtractClaim, finishWebExtractRun } from "./store.js";

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Validate the caller's `input`. Throws a 400 naming the field; never truncates. */
export function parseWebExtractInput(input: unknown): WebExtractJob {
	if (!isRecord(input)) throw new HttpError(400, "input must be an object with instruction, formatRules and schema");
	const L = WEB_EXTRACT_LIMITS;
	const { mode, instruction, formatRules, schema } = input;
	if (mode !== undefined && mode !== "copy") throw new HttpError(400, 'input.mode must be "copy" or absent');
	if (typeof instruction !== "string" || !instruction.trim()) throw new HttpError(400, "input.instruction is required");
	if (bytes(instruction) > L.instructionBytes) throw new HttpError(400, `input.instruction is over ${L.instructionBytes} bytes`);
	// Copy mode (#1780) returns page text, not a schema-shaped answer: formatRules and schema are ignored.
	if (mode === "copy") return { mode, instruction: instruction.trim(), formatRules: "", schema: {} };
	if (formatRules !== undefined && typeof formatRules !== "string") throw new HttpError(400, "input.formatRules must be a string");
	if (bytes(formatRules ?? "") > L.formatRulesBytes) throw new HttpError(400, `input.formatRules is over ${L.formatRulesBytes} bytes`);
	if (!isRecord(schema)) throw new HttpError(400, "input.schema must be a JSON Schema object");
	if (bytes(JSON.stringify(schema)) > L.schemaBytes) throw new HttpError(400, `input.schema is over ${L.schemaBytes} bytes`);
	const problem = schemaProblem(schema);
	if (problem) throw new HttpError(400, `input.${problem}`);
	return { instruction: instruction.trim(), formatRules: formatRules ?? "", schema };
}

export async function startWebExtract(env: Env, instanceId: string, userId: string, input: unknown, attribution?: {app?:string;grantId?:string;requestId?:string;attemptId?:string}): Promise<Record<string, unknown>> {
	const job = parseWebExtractInput(input);

	// Pause is the owner's emergency stop and covers new runs too (#1758). Read fresh; a failed read is not a pause (same rule as the driver gate). Anything not active, i.e. paused or cancelled, refuses.
	const row = await env.DB.prepare("SELECT status FROM agent_instances WHERE id = ?1 AND user_id = ?2").bind(instanceId, userId).first<{ status: string | null }>().catch(() => null);
	if (row && !isActiveInstanceStatus(row.status)) throw new HttpError(409, "instance_paused");

	// Refused before anything is opened or counted (#1754). The same account backstop every other autonomous run draws on.
	const spendRefusal = await accountCeilingRefusal(env, userId);
	if (spendRefusal) throw new HttpError(429, `account_spend_limit: ${spendRefusal}`);

	let runtime: Awaited<ReturnType<typeof requireLiveRuntime>>;
	try {
		runtime = await requireLiveRuntime(env, instanceId, userId);
	} catch (e) {
		if (e instanceof HttpError && e.status === 503) throw new HttpError(503, "runner_offline");
		throw e;
	}

	// An older runner does not know the task type and so would not enforce its sandbox: fail closed.
	// So does one without the connect-time network guard (#1759): it only has the by-name check, which DNS rebinding gets past. Advertised as a capability flag, not inferred from a version.
	let taskTypes: unknown = null;
	let capabilities: unknown = null;
	try {
		const res = await callRuntime(env, runtime, "/capabilities");
		if (res.ok) ({ taskTypes, capabilities } = (await runtimeJson(res)) as { taskTypes?: unknown; capabilities?: unknown });
	} catch { /* an unanswered probe is "not known to support it" */ }
	if (!Array.isArray(taskTypes) || !taskTypes.includes(WEB_EXTRACT_TASK_TYPE)) throw new HttpError(409, "runner_outdated");
	if (!Array.isArray(capabilities) || !capabilities.includes(WEB_EXTRACT_NETGUARD_CAPABILITY)) throw new HttpError(409, "runner_outdated");

	const claimId = await claimWebExtractRun(env, instanceId, userId);
	if (!claimId) throw new HttpError(409, "A web lookup is already running on this agent.");

	let taskId = "";
	const loopRunId = crypto.randomUUID();
	try {
		const res = await callRuntime(env, runtime, "/tasks", {
			method: "POST",
			body: JSON.stringify({
				type: WEB_EXTRACT_TASK_TYPE,
				// What the owner sees on the card. The schema and format rules stay in the run, not on the board.
				input: { instruction: clipMarked(job.instruction, 500, { within: true }) },
				title: "Web lookup",
				subtitle: clipMarked(job.instruction, 120, { within: true }),
				requiresApproval: false,
			}),
		});
		const payload = await runtimeJson(res);
		if (!res.ok || !isRecord(payload) || typeof payload.id !== "string") {
			throw new HttpError(502, isRecord(payload) && typeof payload.error === "string" ? payload.error : "the runner rejected the lookup");
		}
		taskId = payload.id;
		await bindWebExtractRun(env, claimId, taskId);
		await mirrorRuntimeTasks(env, instanceId, userId, payload);
		// Its own pool, so every model call reserves against the account ceiling; and the run row, so `stop_work` and pause can reach it.
		const budgetId = (await openBudget(env, userId, instanceId)).id;
		const made = await createLoopRun(env, { runId: loopRunId, userId, instanceId, objective: "Web lookup", maxIterations: WEB_EXTRACT_LIMITS.maxSteps, budgetId, startedAt: Date.now() });
		if (!made) throw new HttpError(500, "The lookup could not be started.");
		try {
		 await createDiagnosticManifest(env,{taskId,instanceId,userId},{version:1,workflowId:taskId,loopRunId,budgetId,apiBuild:env.API_BUILD??"unknown",runnerVersion:runtime.runner_version??null,runnerCapabilities:diagnosticNames(Array.isArray(capabilities)?capabilities.filter((x):x is string=>typeof x==="string"):[]),budgets:WEB_EXTRACT_LIMITS,platformPromptDigest:await digest(job.mode === "copy" ? WEB_EXTRACT_COPY_SYSTEM_PROMPT : WEB_EXTRACT_SYSTEM_PROMPT),toolSchemaDigest:await digest(JSON.stringify(job.mode === "copy" ? WEB_EXTRACT_COPY_TOOLS : WEB_EXTRACT_TOOLS)),attribution:diagnosticAttribution(attribution),nativeEvidence:"not_collected"},job);
		} catch {
		 await markRecordingGap(env,{taskId,instanceId,userId});
		 await logEvent(env,{source:"web-extract",event:"web_extract.diagnostic_gap",level:"warn",message:"Lookup diagnostic manifest could not be retained",userId,instanceId,traceId:taskId}).catch(()=>undefined);
		}
		await env.WEB_EXTRACT.create({ id: taskId, params: { instanceId, userId, taskId, job, budgetId, loopRunId } });
		void touchInstanceActivity(env, instanceId, userId);
		await logEvent(env, { source: "web-extract", event: "web_extract.start", message: "Web lookup started", userId, instanceId, traceId: taskId });
		return { ...payload, status: "running" };
	} catch (e) {
		// Not left holding the slot: closed with a reason, and the runner's task cancelled if it was made.
		if (taskId) {
			await finishLoopRun(env, loopRunId, "failed", "The lookup could not be started.", Date.now()).catch(() => undefined);
			await finishWebExtractRun(env, taskId, { status: "failed", sources: [], error: "failed", reason: "The lookup could not be started.", steps: 0, visited: [] }).catch(() => undefined);
			await callRuntime(env, runtime, `/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }).catch(() => undefined);
		} else {
			await dropWebExtractClaim(env, claimId).catch(() => undefined);
		}
		throw e;
	}
}
