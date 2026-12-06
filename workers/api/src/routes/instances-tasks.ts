import { withTaskScreenshotSettings } from "../lib/browser-screenshots.js";
import { overLimit, ticketOverLimit } from "../lib/write-limits.js";
import { clipMarked } from "../lib/clip-marked.js";
import { hitOutputCap } from "../lib/reply-truncation.js";
import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HttpError, requireUser } from "../lib/auth.js";
import { reconcileApplicationCards } from "../lib/applications/application-board.js";
import {
	type BoardItemMeta,
	boardConfigForInstance,
	buildInstanceBoard,
	clearFinishedBoardItems,
	columnsForInstance,
	linkBoardItemGithubIssue,
	liveBoardItemMeta,
	refreshBoardGithubIssues,
	setBoardItemStatus,
	setInstanceBoardConfig,
} from "../lib/board.js";
import { type BoardColumn, capabilitiesForInstance } from "../lib/agent-capabilities.js";
import { buildTicketAction, isRunnableStatus, readCallToolTicket, readTicketAction, validateTicketAction } from "../lib/actionable-ticket.js";
import { dispatchApprovedToolCall, recheckCallToolTicket } from "../lib/tool-approval-run.js";
import { logEvent } from "../lib/events.js";
import { heartbeatFresh } from "../lib/runtime-attachment.js";
import {
	MAX_TICKET_ANSWER_CHARS,
	TICKET_ANSWER_MAX_TOKENS,
	TICKET_ANSWER_EVENT,
	TICKET_QUESTION_EVENT,
	buildTicketChatMessages,
	normalizeTicketQuestion,
	ticketThreadFromEvents,
} from "../lib/ticket-chat.js";
import { executeTriggerAction } from "../lib/triggers.js";
import { runUserWorkersAi } from "../lib/user-ai.js";
import { readInstanceConfig } from "./instances-apply.js";
import { touchInstanceActivity } from "../lib/instance-config.js";
import { createTicketCard } from "../lib/tickets.js";
import { syncInstanceIssues } from "../lib/issue-sync.js";
import { sqlTime } from "../lib/sql-time.js";
import {
	callRuntime,
	clearFinishedRuntimeTasks,
	deleteMirroredRuntimeTask,
	getLiveRuntime,
	getRuntime,
	isRecord,
	mirrorRuntimeEvent,
	mirrorRuntimeEvents,
	mirrorRuntimeTask,
	mirrorRuntimeTasks,
	mirrorTaskLifecycleEvents,
	mirroredRuntimeEvents,
	mirroredRuntimeTask,
	mirroredRuntimeTasks,
	countTaskEvents,
	mirroredTaskEvents,
	normalizeRunnerTaskBody,
	requireLiveRuntime,
	requireOwnedInstance,
	runtimeJson,
	runtimeSetupTask,
	runtimeSetupTaskId,
	runtimeStatus,
	syntheticEventsFromTasks,
	updateRuntimeStatus,
} from "./instances-runtime.js";
import type { Env } from "../types.js";
import { logDirectResponse } from "../lib/on-error.js";
import { WEB_EXTRACT_TASK_TYPE } from "../lib/web-extract/constants.js";
import { startWebExtract } from "../lib/web-extract/start.js";
import { getWebExtractRun } from "../lib/web-extract/store.js";

/**
 * The work board and everything that puts a card on it (#305) — runner tasks, board layout,
 * board status overrides, board tickets (including the actionable ones), the per-ticket
 * conversation, and the task-event feed.
 *
 * WHY THIS IS ONE MODULE. These seventeen routes share one substrate that nothing else on the
 * instance surface touches: `instance_runtime_tasks`, the durable D1 MIRROR of the runner's task
 * list. Every one of them either reads the mirror, writes it, or reconciles it against a live
 * runner — which is also why the same two decisions (serve the mirror stale-while-revalidate;
 * dispatch at the LIVE node rather than the stale default row) recur across them. Splitting the
 * board from the tickets would put both halves of that reconciliation in different files.
 *
 * WHAT HOLDS THE BOUNDARY. `instances.contract.test.ts` mounts this function on a bare Hono and
 * asserts it registers exactly these routes and no others, and drives every one of them with a
 * session that owns nothing to derive that each still refuses. A route drifting into or out of
 * this module, or losing its `user_id` scoping, fails there rather than in production.
 */
export function registerTaskRoutes(router: Hono<{ Bindings: Env }>): void {
	/** List tasks on my registered runtime. */
	router.get("/:instanceId/tasks", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const runtime = await getRuntime(c.env, instanceId, session.uid);
		if (!runtime) {
			const tasks = await mirroredRuntimeTasks(c.env, instanceId, session.uid);
			const hasRuntimeSetupTask = tasks.some(
				(task) => isRecord(task) && task.id === runtimeSetupTaskId(instanceId),
			);
			if (!hasRuntimeSetupTask) {
				// A coding agent's card names the GitHub and repository steps too (#868).
				const caps = await capabilitiesForInstance(c.env, instanceId, session.uid).catch(() => null);
				tasks.unshift(runtimeSetupTask(instanceId, undefined, { coding: caps?.runtime === "coding" }));
			}
			return c.json({
				tasks,
				runtimeUnavailable: true,
				error: "Runtime not registered",
			});
		}
		// Stale-while-revalidate (best practice on Workers + D1): serve the durable D1
		// MIRROR immediately — it's fast, persists across sessions, and survives a flaky
		// runner tunnel, so the board never blanks on a network blip. Refresh the mirror
		// from the runner in the BACKGROUND for the next poll; the console polls every few
		// seconds, so it converges within one tick. (Returning the mirror — not the raw
		// runner list — also keeps cleared/deleted tasks (hidden=1) off the board even
		// though the runner still re-sends them.) This replaces blocking the board on a
		// live runner round-trip, which went blank whenever the tunnel was slow.
		// Same recentlySeen guard as the /runtime/status probe: a heartbeat within
		// 90s means the runner is alive, so a transient /tasks failure must NOT flip
		// it offline — that would knock out getRunnerConn for coding/apply and flash
		// "not connected" while the runner is actually fine.
		const recentlySeen = heartbeatFresh(runtime.last_seen_at);
		// Every write below names `runtime.runner_node` — the machine `callRuntime` actually
		// reached, since it dispatches to `relayNameForInstance(row.instance_id, row.runner_node)`
		// (#598). Without the node these could only touch the SHARED `instance_runtimes` row and
		// could not mark a specific node down at all, which is the asymmetry that produced #570
		// and #587: a status writer that cannot express one of the transitions it is responsible
		// for. `updateRuntimeStatus` treats an empty node as node-less, so a pre-0030 row that
		// never said which machine it was behaves exactly as before.
		const probedNode = runtime.runner_node;
		const revalidate = (async () => {
			try {
				const res = await callRuntime(c.env, runtime, "/tasks");
				if (res.ok) {
					await mirrorRuntimeTasks(c.env, instanceId, session.uid, await runtimeJson(res));
					await updateRuntimeStatus(c.env, instanceId, session.uid, "online", probedNode);
				} else if (!recentlySeen) {
					await updateRuntimeStatus(c.env, instanceId, session.uid, "offline", probedNode);
				}
			} catch {
				if (!recentlySeen) {
					await updateRuntimeStatus(c.env, instanceId, session.uid, "offline", probedNode).catch(() => undefined);
				}
			}
		})();
		try { c.executionCtx.waitUntil(revalidate); } catch { await revalidate; }
		return c.json({ tasks: await mirroredRuntimeTasks(c.env, instanceId, session.uid) }, 200);
	});

	/**
	 * The single work board: one card per job (task retries collapsed), placed in the
	 * agent's configured columns, with the durable human status override applied.
	 * Read straight from the D1 mirror — the /tasks poll keeps it fresh. Shared by the
	 * console board and the MCP `instance_board` tool so they can't drift.
	 */
	router.get("/:instanceId/board", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		// #987: project any durable application whose card is missing or behind BEFORE the read, so
		// an owner opening the board sees every application their pipeline actually holds — not only
		// the ones that happened to transition since #978 deployed. Bounded and idempotent (see
		// `reconcileApplicationCards`); a no-op after one cheap read for any instance that is not in
		// an apply pipeline, which is why it can sit in the generic board route. Both this response
		// and MCP's `instance_board` are this one route, so they cannot disagree about the set.
		await reconcileApplicationCards(c.env, session.uid, instanceId);
		// `?repo=owner/repo` (#895): only the cards that are, or work on, an issue of that repo.
		return c.json(await buildInstanceBoard(c.env, instanceId, session.uid, { repo: c.req.query("repo") || undefined }));
	});

	/**
	 * Sync this instance's coder repos' GitHub issues into its board now (#895) — what the per-minute
	 * cron does on rotation (`lib/issue-sync.ts`), for one instance, on demand. Reads GitHub only.
	 */
	router.post("/:instanceId/board/issues/sync", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		return c.json({ repos: await syncInstanceIssues(c.env, instanceId, session.uid) });
	});

	/** Move a job to a column (human status override); empty status resets to automation. */
	router.post("/:instanceId/board/status", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		const jobKey = (typeof body.jobKey === "string" ? body.jobKey : "").slice(0, 400);
		if (!jobKey) return c.json({ error: "jobKey required" }, 400);
		const status = typeof body.status === "string" ? body.status.trim() : "";
		// Validate a move against the agent's actual columns — reject an unknown status
		// instead of silently parking the card in "Other". Empty = reset to automation.
		if (status) {
			const cols = await columnsForInstance(c.env, instanceId, session.uid);
			const valid = new Set<string>();
			for (const col of cols) { valid.add(col.id); for (const s of col.statuses ?? []) valid.add(s); }
			if (!valid.has(status)) return c.json({ error: `unknown board status: ${status}` }, 400);
		}
		// Snapshot the display fields so a moved card survives its runs being cleared.
		//
		// ABSENT is not "" (#652). This used to coerce every field the caller did not send to
		// "" and write all three unconditionally, so MCP's `set_board_item_status` — which
		// sends jobKey + status and nothing else — blanked the title, subtitle and url that a
		// console move had stored. The card looked fine until its runs aged out, then stood on
		// an empty snapshot and rendered its raw jobKey. Only what was actually PASSED goes in
		// the patch; an explicit "" is still a real instruction and still clears the field.
		const meta: BoardItemMeta = {};
		if (typeof body.title === "string") meta.title = body.title;
		if (typeof body.subtitle === "string") meta.subtitle = body.subtitle;
		if (typeof body.url === "string") meta.url = body.url;
		// A caller that sends none of them gets the snapshot the board is showing right now, so
		// a card moved for the FIRST time over MCP records what it is rather than an empty row
		// that degrades to the jobKey later. Paid for only when something is missing — the
		// console sends all three — and it fills gaps, never overwrites what was passed.
		if (status && (meta.title === undefined || meta.subtitle === undefined || meta.url === undefined)) {
			const live = await liveBoardItemMeta(c.env, instanceId, session.uid, jobKey);
			if (live) {
				if (meta.title === undefined) meta.title = live.title;
				if (meta.subtitle === undefined) meta.subtitle = live.subtitle;
				if (meta.url === undefined) meta.url = live.url;
			}
		}
		await setBoardItemStatus(c.env, instanceId, session.uid, jobKey, status || null, meta);
		return c.json({ ok: true });
	});

	/**
	 * Read this instance's board configuration — the columns it shows, the preferred
	 * view (kanban | list), whether the columns are a per-instance override or the
	 * agent's own, and the agent's default columns (for a "reset" affordance). Backs the
	 * console column editor + view toggle and the MCP `get_instance_board_config` tool.
	 */
	router.get("/:instanceId/board-config", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		return c.json(await boardConfigForInstance(c.env, instanceId, session.uid));
	});

	/**
	 * Set a per-instance board override: custom columns and/or the default view. This is
	 * the owner-editable, per-instance layer over the agent's declared columns — settable
	 * from the console UI, the MCP tool, and the agent's own `configure_board` tool.
	 * `columns: null` (or an empty array) resets to the agent's columns.
	 */
	router.put("/:instanceId/board-config", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const body = (await c.req.json().catch(() => ({}))) as { columns?: unknown; view?: unknown };
		const patch: { columns?: BoardColumn[] | null; view?: "lanes" | "kanban" | "list" } = {};
		if ("columns" in body) patch.columns = body.columns === null ? null : (body.columns as BoardColumn[]);
		if (body.view === "kanban" || body.view === "list" || body.view === "lanes") patch.view = body.view;
		return c.json(await setInstanceBoardConfig(c.env, instanceId, session.uid, patch));
	});

	/**
	 * Link (or unlink) a board card to a GitHub issue (#682). Stores the issue number and
	 * immediately fetches + caches the issue's projection (title/state/labels/url) for display.
	 *
	 * Body `{ repo: "owner/repo", issueNumber: 5 }` — link.
	 * Body `{}` or `{ issueNumber: null }` — unlink (clears both columns).
	 *
	 * Read-only with respect to GitHub: moving a card never mutates the upstream issue.
	 */
	router.put("/:instanceId/board/items/:jobKey/github-issue", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const jobKey = decodeURIComponent(c.req.param("jobKey"));
		await requireOwnedInstance(c.env, instanceId, session.uid);
		if (!jobKey) return c.json({ error: "jobKey required" }, 400);
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		const issueNumber = typeof body.issueNumber === "number" && body.issueNumber > 0 ? Math.floor(body.issueNumber) : null;
		if (!issueNumber) {
			// Unlink
			const result = await linkBoardItemGithubIssue(c.env, instanceId, session.uid, jobKey, null);
			return c.json(result);
		}
		const repo = typeof body.repo === "string" ? body.repo.trim() : "";
		if (!repo) return c.json({ error: "repo required when linking (e.g. \"owner/repo\")" }, 400);
		const result = await linkBoardItemGithubIssue(c.env, instanceId, session.uid, jobKey, { repo, issueNumber });
		return c.json(result, result.ok ? 200 : 422);
	});

	/**
	 * Refresh the cached GitHub issue projections for every linked card on this instance's
	 * board (#682). Each card uses the repo stored with its link; `repo` / `boardGithubRepo` is the fallback.
	 * Returns counts of refreshed + skipped cards. Silently skips unreachable issues.
	 */
	router.post("/:instanceId/board/github-issues/refresh", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		// Read the per-instance github repo from config, or from the request body as override.
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		const bodyRepo = typeof body.repo === "string" ? body.repo.trim() : "";
		// Fall back to the instance config boardGithubRepo.
		const configRow = await c.env.DB.prepare(
			"SELECT config FROM agent_instances WHERE id = ?1 AND user_id = ?2",
		).bind(instanceId, session.uid).first<{ config: string }>();
		let cfg: Record<string, unknown> = {};
		try { cfg = configRow?.config ? (JSON.parse(configRow.config) as Record<string, unknown>) : {}; } catch { cfg = {}; }
		// Each card refreshes from the repo stored with its link (#895); this is only the fallback for
		// a card linked before the repo was stored.
		const repo = bodyRepo || (typeof cfg.boardGithubRepo === "string" ? cfg.boardGithubRepo.trim() : "");
		const result = await refreshBoardGithubIssues(c.env, instanceId, session.uid, repo);
		return c.json(result);
	});

	/** Create a task on my registered runtime. */
	router.post("/:instanceId/tasks", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const raw: unknown = await c.req.json().catch(() => undefined);
		// #1751: `web.extract` is its own sandboxed path (no approval, by design); it never reaches the generic code below.
		if (isRecord(raw) && typeof raw.type === "string" && raw.type.trim() === WEB_EXTRACT_TASK_TYPE) return c.json(await startWebExtract(c.env, instanceId, session.uid, raw.input), 202);
		// Route to the machine that's actually live (not the stale default row), so creating a
		// board task on a multi-machine account reaches the connected runner.
		const runtime = await requireLiveRuntime(c.env, instanceId, session.uid);
		const body = await withTaskScreenshotSettings(c.env, instanceId, session.uid, normalizeRunnerTaskBody(raw));
		const res = await callRuntime(c.env, runtime, "/tasks", {
			method: "POST",
			body: JSON.stringify(body),
		});
		const payload = await runtimeJson(res);
		if (res.ok) {
			await mirrorRuntimeTasks(c.env, instanceId, session.uid, payload);
			await mirrorTaskLifecycleEvents(c.env, instanceId, session.uid, payload, "created");
			// Bump last_activity_at — a new task is a real user-driven event.
			void touchInstanceActivity(c.env, instanceId, session.uid);
		}
		return c.json(payload, runtimeStatus(res, 202));
	});

	/**
	 * Execute an actionable ticket's declared work and record the outcome on the ticket.
	 * Shared by the explicit `/tasks/:id/run` route and the runner-less fallback in
	 * `/tasks/:id/approve`, so both gates behave identically.
	 *
	 * The action comes from the STORED ticket, never from the request — approving picks whether
	 * the declared work runs, it can't substitute different work.
	 */
	async function runActionableTicket(
		env: Env,
		instanceId: string,
		userId: string,
		taskId: string,
	): Promise<{ body: Record<string, unknown>; status: number }> {
		const stored = await mirroredRuntimeTask(env, instanceId, userId, taskId);
		if (!stored || !isRecord(stored)) return { body: { error: "Task not found" }, status: 404 };

		const ticket = readTicketAction(stored);
		if (!ticket) return { body: { error: "This ticket carries no action to run." }, status: 400 };
		if (!isRunnableStatus(stored.status)) {
			return { body: { error: `Ticket is ${String(stored.status)} — nothing left to approve.`, task: stored }, status: 409 };
		}

		// #722 — a connector write the ask-gate held back. Two things happen here that do NOT happen
		// for the other five actions, and both are about the gap between filing and clicking.
		//
		//  1. RE-CHECK, because the gate was evaluated when the card was written and the owner
		//     clicks later. A revoked write consent, a tool switched off, or an agent version that
		//     no longer declares the tool must all stop the call — otherwise a stored ticket is an
		//     approvable, un-gated write that outlived the consent it was granted under. It runs
		//     BEFORE the claim below, so a refusal leaves the ticket exactly as it was: the owner
		//     can restore the permission and approve the same card, rather than finding it burnt.
		//  2. It is dispatched through `runRegistryTool`, NOT `executeTriggerAction`. That function
		//     takes a `TriggerAction` and `call_tool` deliberately is not one (trigger-types.ts), so
		//     the compiler enforces this; the reason is that its dispatch is an if/else chain with no
		//     final `else`, and an action it does not know returns the payload unchanged and reports
		//     success. A gated send would have "run" while nothing was sent.
		const call = readCallToolTicket(ticket);
		if (ticket.action === "call_tool" && !call) {
			return { body: { error: "This approval carries a call that could not be read, so nothing was run.", task: stored }, status: 400 };
		}
		if (call) {
			const refusal = await recheckCallToolTicket(env, instanceId, userId, call);
			if (refusal) return { body: { error: refusal, task: stored }, status: 409 };
		}

		// Claim it first so a double-click (or two console tabs) can't run the work twice.
		const claimed = await env.DB.prepare(
			`UPDATE instance_runtime_tasks SET status = 'running', updated_at = ?1
	     WHERE id = ?2 AND instance_id = ?3 AND user_id = ?4 AND status = ?5`,
		)
			// The column, so `datetime('now')`'s shape — an ISO stamp here sorted this ticket above
			// every card the other eleven writers had touched more recently (#634).
			.bind(sqlTime(), taskId, instanceId, userId, String(stored.status))
			.run();
		if ((claimed.meta?.changes ?? 0) === 0) {
			return { body: { error: "Ticket was already picked up.", task: stored }, status: 409 };
		}
		await mirrorRuntimeTask(env, instanceId, userId, { ...stored, status: "running", updatedAt: new Date().toISOString() });

		try {
			let result: unknown;
			if (call) {
				const ran = await dispatchApprovedToolCall(env, instanceId, userId, call, taskId);
				// A send that was approved and then failed is a FAILED ticket, not a completed one.
				// Throwing routes it into the catch below, which records the reason on the card and
				// logs `ticket.failed` — the same treatment every other action's failure gets.
				if (!ran.success) throw new Error(ran.content);
				result = ran;
			} else if (ticket.action !== "call_tool") {
				result = await executeTriggerAction(
					env,
					{ action: ticket.action, name: `ticket:${taskId}`, instance_id: instanceId, user_id: userId },
					ticket.config,
					"manual",
					ticket.params,
				);
			}
			const done = { ...stored, status: "completed", result, updatedAt: new Date().toISOString() };
			await mirrorRuntimeTask(env, instanceId, userId, done);
			await logEvent(env, {
				source: "ticket",
				event: "ticket.approved",
				message: `approved ${ticket.action}${call ? ` (${call.tool})` : ticket.config.pipeline ? ` (${ticket.config.pipeline})` : ""}`,
				userId,
				instanceId,
				context: { taskId, action: ticket.action },
			});
			return { body: { ok: true, task: done, result: result ?? null }, status: 200 };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const failed = { ...stored, status: "failed", error: message, updatedAt: new Date().toISOString() };
			await mirrorRuntimeTask(env, instanceId, userId, failed);
			await logEvent(env, {
				source: "ticket",
				event: "ticket.failed",
				level: "error",
				message,
				userId,
				instanceId,
				context: { taskId, action: ticket.action },
			});
			return { body: { ok: false, error: message, task: failed }, status: 502 };
		}
	}

	/**
	 * Create a board ticket DIRECTLY — no runner required (#150 P3). The normal POST
	 * /tasks delegates to a live local runner and mirrors its response, so runner-less
	 * agents (pipelines, standalone workers, config agents) could never put work on the
	 * board. This inserts a ticket straight into instance_runtime_tasks via mirrorRuntimeTask,
	 * carrying its `reasoning` (the *why*, rendered on the card). Owner-authenticated.
	 */
	router.post("/:instanceId/tasks/direct", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const body = await c.req
			.json<{
				title?: string;
				reasoning?: string;
				description?: string;
				status?: string;
				type?: string;
				id?: string;
				action?: string;
				config?: Record<string, unknown>;
				params?: Record<string, unknown>;
			}>()
			.catch(() => ({}) as Record<string, never>);
		if (!body.title || typeof body.title !== "string") return c.json({ error: "title required" }, 400);
		const tooLong = ticketOverLimit(body);
		if (tooLong) return c.json({ error: tooLong }, 400);
		// An ACTIONABLE ticket carries the work it stands for, so approving it can carry that
		// work out (see lib/actionable-ticket.ts). Without this a runner-less agent could raise
		// a ticket and nothing could ever act on it.
		const actionError = validateTicketAction(body.action, body.config, body.params);
		if (actionError) return c.json({ error: actionError }, 400);
		const ticketAction = body.action ? buildTicketAction(body.action, body.config, body.params) : null;
		const now = new Date().toISOString();
		const task = {
			id: typeof body.id === "string" && body.id ? body.id.slice(0, 200) : crypto.randomUUID(),
			type: typeof body.type === "string" && body.type ? body.type.slice(0, 120) : "ticket",
			// An actionable ticket defaults to needs_approval (it's waiting on you), while a plain
			// informational ticket stays completed — it's a record, not pending work.
			status: typeof body.status === "string" && body.status ? body.status.slice(0, 80) : ticketAction ? "needs_approval" : "completed",
			title: body.title,
			description: typeof body.description === "string" ? body.description : "",
			reasoning: typeof body.reasoning === "string" ? body.reasoning : "",
			...(ticketAction ? { action: ticketAction } : {}),
			createdAt: now,
			updatedAt: now,
		};
		return c.json({ ...task, ticketId: (await createTicketCard(c.env, instanceId, session.uid, task, "human")).id }, 201); // one creation path (#757)
	});

	/**
	 * Amend a board ticket's WORDING — title, description, reasoning (PAS #137).
	 *
	 * A ticket filed with imprecise wording could previously only be replaced: file a
	 * corrected one and cancel the first, leaving a dead card behind for what should be a
	 * one-field fix.
	 *
	 * POSTing `/tasks/direct` with an existing `id` looks like it would already do this —
	 * `mirrorRuntimeTask` is an upsert (`ON CONFLICT(id) DO UPDATE`) — but it is a REPLACE,
	 * not an edit. That route rebuilds the task from the request body, so amending one field
	 * blanks `description` and `reasoning`, resets `status` to completed, drops an actionable
	 * ticket's `action`, and moves `createdAt`. This route MERGES: absent means leave alone.
	 *
	 * Identity and history are not editable. `id`, `type` and `createdAt` are pinned from the
	 * stored row. `status` is deliberately NOT patchable here — moving a card is
	 * `POST /board/status`, which validates the target against the agent's configured columns.
	 * Accepting a status here would be a second, unvalidated way to move a card, and the
	 * validation is the whole reason that route exists.
	 *
	 * Reads and writes the D1 mirror only, with no runtime call. A ticket is runner-less by
	 * construction (`/tasks/direct` never reaches a runtime), so there is no live runner
	 * holding a fresher copy to reconcile against — unlike `GET /tasks/:taskId` above.
	 */
	router.patch("/:instanceId/tasks/:taskId", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const taskId = c.req.param("taskId");

		const stored = await mirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
		if (!isRecord(stored)) return c.json({ error: "Task not found" }, 404);

		const body = await c.req
			.json<{ title?: unknown; description?: unknown; reasoning?: unknown }>()
			.catch(() => ({}) as Record<string, never>);

		// Same limits as `/tasks/direct`, so a field cannot be grown past its create limit by
		// editing it afterwards — and REFUSED past them, never cut (#898).
		const tooLong = ticketOverLimit(body as { title?: unknown; description?: unknown; reasoning?: unknown });
		if (tooLong) return c.json({ error: tooLong }, 400);
		const patch: Record<string, unknown> = {};
		if (body.title !== undefined) {
			if (typeof body.title !== "string" || !body.title.trim()) {
				return c.json({ error: "title must be a non-empty string" }, 400);
			}
			patch.title = body.title;
		}
		if (body.description !== undefined) {
			if (typeof body.description !== "string") return c.json({ error: "description must be a string" }, 400);
			patch.description = body.description;
		}
		if (body.reasoning !== undefined) {
			if (typeof body.reasoning !== "string") return c.json({ error: "reasoning must be a string" }, 400);
			patch.reasoning = body.reasoning;
		}
		// An empty patch is a 400, not a cheerful 200. A caller that sent only unrecognised
		// keys has a bug, and answering "ok" would hide it behind an unchanged card.
		if (Object.keys(patch).length === 0) {
			return c.json({ error: "provide at least one of title, description, reasoning" }, 400);
		}

		const updated = {
			...stored,
			...patch,
			id: typeof stored.id === "string" && stored.id ? stored.id : taskId,
			createdAt: stored.createdAt ?? stored.created_at ?? new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};
		await mirrorRuntimeTask(c.env, instanceId, session.uid, updated);
		return c.json(updated);
	});

	/**
	 * Run an actionable ticket — the runner-less approval gate. Reads the ticket's declared
	 * `action` (fixed when the agent created it; this route never accepts new work), executes it
	 * through the SAME executeTriggerAction path a trigger or connection uses, and moves the
	 * ticket to completed/failed. This is what lets a cloud-only agent ask "shall I?" on the
	 * board: `POST /tasks/:id/approve` needs a live runner, so before this a pipeline agent's
	 * ticket had no way to be carried out.
	 */
	router.post("/:instanceId/tasks/:taskId/run", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const taskId = c.req.param("taskId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const out = await runActionableTicket(c.env, instanceId, session.uid, taskId);
		return c.json(out.body, out.status as ContentfulStatusCode);
	});

	/**
	 * Read one ticket's conversation (#150 P2). The turns are ordinary task events
	 * (`ticket.question` / `ticket.answer`) on the SAME append-only table the ticket's activity
	 * already uses — no new store, and the thread dies with the ticket.
	 */
	router.get("/:instanceId/tasks/:taskId/thread", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const taskId = c.req.param("taskId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const [events, total] = await Promise.all([mirroredTaskEvents(c.env, instanceId, session.uid, taskId), countTaskEvents(c.env, instanceId, session.uid, taskId)]);
		// Said, not silent (#898): the thread is built from the newest 200 events.
		const olderEventsNotLoaded = Math.max(0, total - events.length);
		return c.json({ turns: ticketThreadFromEvents(events), ...(olderEventsNotLoaded ? { olderEventsNotLoaded } : {}) });
	});

	/**
	 * Ask this ticket a question (#150 P2) — the property that turns a board card from a record
	 * you can read into one you can interrogate: "why did you decide that", "what did you skip",
	 * "what happens if I approve this".
	 *
	 * Scoped ON PURPOSE. The answer is built from THIS ticket's record — its reasoning, its
	 * declared action, its activity — and nothing else, so it cannot drift into the instance's
	 * general chat context, and the same question on two tickets gets two answers. The thread has
	 * no tools: it explains work that already happened, it never does work (approving is still the
	 * only thing that runs a ticket's declared action — see lib/actionable-ticket.ts).
	 */
	router.post("/:instanceId/tasks/:taskId/thread", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const taskId = c.req.param("taskId");
		await requireOwnedInstance(c.env, instanceId, session.uid);

		const body = (await c.req.json().catch(() => ({}))) as { message?: unknown };
		const parsed = normalizeTicketQuestion(body.message);
		if ("error" in parsed) return c.json({ error: parsed.error }, 400);

		const task = await mirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
		if (!task || !isRecord(task)) return c.json({ error: "Task not found" }, 404);

		const [events, totalEvents] = await Promise.all([mirroredTaskEvents(c.env, instanceId, session.uid, taskId), countTaskEvents(c.env, instanceId, session.uid, taskId)]);
		const askedAt = new Date().toISOString();
		const questionEvent = {
			id: `ticketq_${crypto.randomUUID()}`,
			taskId,
			type: TICKET_QUESTION_EVENT,
			message: parsed.question,
			createdAt: askedAt,
		};
		// Persist the question BEFORE the model call: if inference fails (no key, provider down),
		// the owner's question must still be on the ticket rather than vanishing with the error.
		await mirrorRuntimeEvent(c.env, instanceId, session.uid, questionEvent);

		const cfg = await readInstanceConfig(c.env, instanceId, session.uid);
		const messages = buildTicketChatMessages({
			task,
			events,
			question: parsed.question,
			specialInstructions: typeof cfg.specialInstructions === "string" ? cfg.specialInstructions : "",
			olderEventsNotLoaded: Math.max(0, totalEvents - events.length),
		});

		let answer = "";
		try {
			const res = (await runUserWorkersAi(c.env, session.uid, "claude-sonnet-4-6", { messages, maxTokens: TICKET_ANSWER_MAX_TOKENS }, {
				kind: "chat",
				instanceId,
			})) as { response?: string; stopReason?: string };
			// A cut answer says so (#898): the stop reason was never read, so an answer the provider
			// stopped mid-sentence was stored on the ticket as the whole of it.
			const capped = hitOutputCap(res.stopReason) ? "\n\n[This answer was cut off at the length limit — ask a narrower question for the rest.]" : "";
			answer = clipMarked(`${res.response || ""}${res.response ? capped : ""}`, MAX_TICKET_ANSWER_CHARS);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const status = isRecord(err) && typeof err.status === "number" ? err.status : 502;
			// Returned, not thrown, so `app.onError` never saw it (#1086): record it where it is built.
			await logDirectResponse(c.env, { status, source: "ticket-thread", message, userId: session.uid, context: { instanceId, taskId } });
			return c.json({ error: message, question: questionEvent }, status as ContentfulStatusCode);
		}
		if (!answer.trim()) {
			await logDirectResponse(c.env, { status: 502, source: "ticket-thread", message: "The agent returned an empty answer.", userId: session.uid, context: { instanceId, taskId } });
			return c.json({ error: "The agent returned an empty answer.", question: questionEvent }, 502);
		}

		const answerEvent = {
			id: `ticketa_${crypto.randomUUID()}`,
			taskId,
			type: TICKET_ANSWER_EVENT,
			message: answer,
			createdAt: new Date().toISOString(),
		};
		await mirrorRuntimeEvent(c.env, instanceId, session.uid, answerEvent);
		return c.json({ question: questionEvent, answer: answerEvent });
	});

	/**
	 * Start the remote LLM brain on a job application. Kicks off the JobApplyWorkflow
	 * which drives the connected runner page-by-page (snapshot → Claude → act),
	 * handing off to a human only for a CAPTCHA. Returns the workflow instance id.
	 */
	/**
	 * Read one task. If a live runner is registered we ask it (and re-mirror the fresh
	 * copy); otherwise — and on ANY runtime error — we serve the mirrored ticket from
	 * instance_runtime_tasks. Runner-less agents (pipelines, config agents) have no
	 * runtime at all, so requiring one here 404'd their tickets and the run-detail page
	 * came up empty; the mirrored row carries the full ticket (title/description/reasoning).
	 */
	router.get("/:instanceId/tasks/:taskId", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const taskId = c.req.param("taskId");
		const webExtract = await getWebExtractRun(c.env, instanceId, session.uid, taskId); // #1751: answered from its own record
		if (webExtract) return c.json(webExtract, 200);
		try {
			// The LIVE node, not the default row (#218): on a multi-machine account the default can
			// name a machine that has gone away, so the read hits a dead relay and the user is shown
			// stale task detail. No live runner throws, and the catch below serves the mirror.
			const runtime = await requireLiveRuntime(c.env, instanceId, session.uid);
			const res = await callRuntime(c.env, runtime, `/tasks/${encodeURIComponent(taskId)}`);
			const payload = await runtimeJson(res);
			if (res.ok) {
				await mirrorRuntimeTasks(c.env, instanceId, session.uid, payload);
				return c.json(payload, 200);
			}
			const live = await mirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
			if (live) return c.json({ ...(isRecord(live) ? live : {}), runtimeUnavailable: true });
			return c.json(payload, runtimeStatus(res, 200));
		} catch {
			/* no runtime registered, or the runner is unreachable → fall back to the mirror */
		}
		const mirrored = await mirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
		if (mirrored) return c.json(isRecord(mirrored) ? mirrored : {});
		return c.json({ error: "Task not found" }, 404);
	});

	/** Approve a task waiting on local human approval. */
	router.post("/:instanceId/tasks/:taskId/approve", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		// A runner-less agent's ticket carries its own action — approve it here rather than
		// demanding a live runner it will never have. Checked FIRST: an actionable ticket is
		// self-contained, so there is nothing for a runner to approve even if one is connected.
		const taskId = c.req.param("taskId");
		const stored = await mirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
		if (readTicketAction(stored)) {
			const out = await runActionableTicket(c.env, instanceId, session.uid, taskId);
			return c.json(out.body, out.status as ContentfulStatusCode);
		}
		// Approving a paused task must reach the LIVE runner (the machine the task is running on),
		// not the stale default row — otherwise approve silently no-ops on a multi-machine account.
		const runtime = await requireLiveRuntime(c.env, instanceId, session.uid);
		const res = await callRuntime(
			c.env,
			runtime,
			`/tasks/${encodeURIComponent(c.req.param("taskId"))}/approve`,
			{ method: "POST" },
		);
		const payload = await runtimeJson(res);
		if (res.ok) {
			await mirrorRuntimeTasks(c.env, instanceId, session.uid, payload);
			await mirrorTaskLifecycleEvents(c.env, instanceId, session.uid, payload, "approved");
		}
		return c.json(payload, runtimeStatus(res, 200));
	});

	/** Cancel a runtime task. */
	/** Send free-text guidance to a paused/stuck agent's brain (read on resume). */
	router.post("/:instanceId/tasks/:taskId/hint", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const taskId = c.req.param("taskId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		const hint = String(body.hint ?? "").trim();
		if (!hint) return c.json({ error: "hint required" }, 400);
		const tooLong = overLimit({ hint: [hint, 2000] }); // refused, never cut (#898)
		if (tooLong) return c.json({ error: tooLong }, 400);
		await c.env.DB.prepare("UPDATE instance_runtime_tasks SET user_hint = ?1 WHERE id = ?2 AND instance_id = ?3 AND user_id = ?4")
			.bind(hint, taskId, instanceId, session.uid)
			.run();
		return c.json({ ok: true });
	});

	/** Clear all finished (failed/done/cancelled) tasks from the board. */
	router.post("/:instanceId/tasks/clear-finished", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const cleared = await clearFinishedRuntimeTasks(c.env, instanceId, session.uid);
		await clearFinishedBoardItems(c.env, instanceId, session.uid);
		return c.json({ ok: true, cleared });
	});

	/** Delete a ticket: stop the runner task (best-effort) + drop it from the board. */
	router.delete("/:instanceId/tasks/:taskId", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		const taskId = c.req.param("taskId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		// Best-effort stop on the LIVE node (#218). getRuntime returned the default row, which is
		// not cleared on disconnect — so the cancel could be posted at a machine that is gone while
		// the task kept running on the one that is actually connected, and the board hid it anyway.
		// #218 fixed the ADDRESSING (post at the live node, not a stale row) and left the swallow,
		// so the other half of the reported symptom survived: when the cancel itself fails we
		// delete the card anyway and answer ok:true. The task keeps running on the user's machine
		// with nothing on the board pointing at it and no route left to reach it — deleting the
		// only handle to a live process is not a best-effort operation.
		const runtime = await getLiveRuntime(c.env, instanceId, session.uid);
		if (runtime?.endpoint_url) {
			const stopped = await callRuntime(c.env, runtime, `/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }).then(() => true, () => false);
			if (!stopped) throw new HttpError(502, "Couldn't stop that task on your runner, so it's still on the board — it would have kept running with nothing pointing at it. Try again.");
		}
		await deleteMirroredRuntimeTask(c.env, instanceId, session.uid, taskId);
		return c.json({ ok: true });
	});

	router.post("/:instanceId/tasks/:taskId/cancel", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		// Mutating: reach the live node or report offline, rather than dispatching at a stale row
		// and reporting success for a cancel that never happened (#218).
		const runtime = await requireLiveRuntime(c.env, instanceId, session.uid);
		const res = await callRuntime(
			c.env,
			runtime,
			`/tasks/${encodeURIComponent(c.req.param("taskId"))}/cancel`,
			{ method: "POST" },
		);
		const payload = await runtimeJson(res);
		if (res.ok) {
			await mirrorRuntimeTasks(c.env, instanceId, session.uid, payload);
			await mirrorTaskLifecycleEvents(c.env, instanceId, session.uid, payload, "cancelled");
		}
		return c.json(payload, runtimeStatus(res, 200));
	});

	/** Read recent task events from my registered runtime. */
	router.get("/:instanceId/task-events", async (c) => {
		const session = await requireUser(c);
		const instanceId = c.req.param("instanceId");
		await requireOwnedInstance(c.env, instanceId, session.uid);
		const rawLimit = Number(c.req.query("limit") || "100");
		const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 100;
		// Paged (#898): the newest `limit` (≤500) were all there was, and nothing said more existed.
		const offset = Math.max(0, Math.trunc(Number(c.req.query("offset")) || 0));
		// `task_id` (#1231): ONE ticket's newest events — the instance's newest 500 could hold none of its question.
		const taskFilter = c.req.query("task_id") || null;
		const page = async () => {
			if (taskFilter) return { events: await mirroredTaskEvents(c.env, instanceId, session.uid, taskFilter, limit), paging: { offset: 0, hasMore: false, nextOffset: null } };
			const rows = await mirroredRuntimeEvents(c.env, instanceId, session.uid, limit + 1, offset);
			const hasMore = rows.length > limit;
			return { events: rows.slice(0, limit), paging: { offset, hasMore, nextOffset: hasMore ? offset + limit : null } };
		};
		// Live node or the mirror — never the stale default row (#218).
		const runtime = await getLiveRuntime(c.env, instanceId, session.uid);
		if (!runtime) {
			const { events, paging } = await page();
			const tasks = events.length || offset ? [] : await mirroredRuntimeTasks(c.env, instanceId, session.uid, limit);
			return c.json({
				events: events.length || offset ? events : syntheticEventsFromTasks(tasks.length ? tasks : [runtimeSetupTask(instanceId)]),
				...paging,
				runtimeUnavailable: true,
				error: "Runtime not registered",
			});
		}
		// Stale-while-revalidate (same as /tasks): serve the D1 mirror immediately so the
		// activity feed never blanks/lags on a flaky tunnel; refresh from the runner in the
		// background. Falls back to events synthesised from tasks when there's no history.
		const recentlySeen2 = heartbeatFresh(runtime.last_seen_at);
		// Same node scope as /tasks above (#598): `runtime` here is the LIVE node's row
		// (`getLiveRuntime`), so the machine we failed to reach is the one marked down — not
		// whichever machine happens to own the shared `instance_runtimes` row.
		const probedNode2 = runtime.runner_node;
		const revalidate = (async () => {
			try {
				const res = await callRuntime(c.env, runtime, `/events?limit=${encodeURIComponent(String(limit))}`);
				if (res.ok) await mirrorRuntimeEvents(c.env, instanceId, session.uid, await runtimeJson(res));
				else if (!recentlySeen2) await updateRuntimeStatus(c.env, instanceId, session.uid, "offline", probedNode2);
			} catch {
				if (!recentlySeen2) {
					await updateRuntimeStatus(c.env, instanceId, session.uid, "offline", probedNode2).catch(() => undefined);
				}
			}
		})();
		try { c.executionCtx.waitUntil(revalidate); } catch { await revalidate; }
		const { events, paging } = await page();
		const tasks = events.length || offset ? [] : await mirroredRuntimeTasks(c.env, instanceId, session.uid, limit);
		return c.json({ events: events.length || offset ? events : syntheticEventsFromTasks(tasks), ...paging }, 200);
	});
}
