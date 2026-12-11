import { browserObservation } from "./browser-observation-routes.js";
import { websiteAccessFromRequest } from "./website-access-request.js";
import { withBrowserRequest } from "./browser-request.js";
import { handleBranchRoute } from "./coding/branch-routes.js";
import { handleWorktreeRoute } from "./coding/worktree-routes.js";
import { handleIsolatedRoute } from "./coding/isolated-routes.js";
import { handleCleanupRoute } from "./coding/cleanup-routes.js";
import { handleJobRoute } from "./coding/job-routes.js";
import { readRecordAck } from "./coding/record-cursor.js";
import { outgoing, redactPanesOf, secureTerminalRoute } from "./coding/pane-redact.js";
import { secureSudoRoute } from "./coding/secure-sudo.js";
import { boundWorkRefusal, codingSessionRefusal, instanceOf, readJson, taskVisibleTo } from "./request-instance.js";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { URL } from "node:url";
import { recordRequestFailure } from "./request-failure.js";
import { LocalRunner, RunnerInputError } from "./runner.js";
import type { CommitGuardSpec } from "./commit-guard.js";
import type { BrowserAction, CreateTaskRequest, RunnerConfig, TakeoverInput } from "./types.js";
import type { CodingAction, StartCodingInput } from "./coding/runtime.js";
import { probeGitSshIdentity } from "./coding/repo.js";
import { probeHttpsPushCapability } from "./coding/https-push-identity.js";
import { checkEngine, listEngineModelsLive } from "./coding/engine-check.js";
import { routeActionsRunner } from "./coding/actions-runner.js";
import { routeWindowsRunner } from "./coding/windows-runner-routes.js";
import { listGithubOrgs, listGithubRepos, searchGithubRepos, getGithubRepoDetail, getGithubCredentialScope, type GithubBrowseInput, type GithubSearchInput, type GithubRepoDetailInput } from "./coding/github-browse.js";
import { routeLocalApplyHandoff } from "./local-apply/handoff-routes.js";
import { runNativePreflight } from "./native/preflight.js";
import { nativeActRoute } from "./native/act-route.js";
import { nativeReadRoute } from "./native/read-route.js";
import { routeLocalApplyReconciliation } from "./local-apply/reconciliation-routes.js";
import { routeLocalApplySignIn } from "./local-apply/sign-in-runtime.js";

export function createRunnerServer(runner: LocalRunner) {
	return createServer(async (req, res) => {
		try {
			// The research CLI's bridge forwarder (#944) holds a run-scoped token, not the runner's —
			// accepted for this one path and that one run only, and still never from a browser origin.
			if (!req.headers.origin && req.method === "POST" && (req.url || "").split("?")[0] === "/local-browser/bridge") {
				const body = await readJson<Record<string, unknown>>(req);
				const token = String(req.headers["x-pags-bridge-token"] || "");
				const runId = String(body.runId ?? "");
				// The same forwarder serves application runs (#957); each runtime knows only its own tokens.
				if (runner.localApply.authorizeBridge(runId, token)) return json(res, 200, await runner.localApply.bridge(body));
				if (runner.siteBuilder.authorizeBridge(runId, token)) return json(res, 200, await runner.siteBuilder.bridge(body));
				if (!runner.localBrowser.authorizeBridge(runId, token)) return json(res, 401, { error: "Unauthorized" });
				return json(res, 200, await runner.localBrowser.bridge(body));
			}
			if (!authorize(req, runner.config)) {
				return json(res, 401, { error: "Unauthorized" });
			}
			const releasePower = req.method !== "GET" && req.method !== "HEAD" && (req.url || "").split("?")[0] !== "/health" ? runner.workPower.begin() : () => undefined;
			try { await withBrowserRequest(runner, req, () => route(runner, req, res)); }
			finally { releasePower(); }
		} catch (error) {
			const status = error instanceof RunnerInputError ? error.status : 500;
			// A request that failed on the runner's side is a crash report (#1087), not just a 500 to
			// the caller: method, path and correlation ids from the URL and headers — never the body.
			// A caller's bad input (`RunnerInputError`) is answered, not recorded.
			if (status >= 500) recordRequestFailure(runner.crashLog, req, error);
			json(res, status, {
				error: error instanceof Error ? error.message : String(error),
				...(error instanceof RunnerInputError && error.code ? { code: error.code } : {}),
			});
		}
	});
}


export async function startRunnerServer(config: RunnerConfig): Promise<{
	runner: LocalRunner;
	close: () => Promise<void>;
	url: string;
}> {
	const runner = new LocalRunner(config);
	const server = createRunnerServer(runner);
	// A bind failure (EADDRINUSE, EACCES) REJECTS (#1087). It used to be an `error` event with no
	// listener — an uncaught exception that the crash handler swallows, leaving a runtime that never
	// started and never exited. Now the entrypoint records a `startup_failure` and exits non-zero.
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo;
	const actualPort = address.port;
	runner.selfUrl = `http://${config.host}:${actualPort}`;
	runner.coding.reconcileWorktrees(); // #1714: leftovers of runs that ended while the runner was down
	return {
		runner,
		url: `http://${config.host}:${actualPort}`,
		async close() {
			await runner.close();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

async function route(runner: LocalRunner, req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
	const path = url.pathname.replace(/\/$/, "") || "/";
	// The agent this request came from, and whether it may touch the coding session, task or local run it names (#1164, #1194, request-instance.ts).
	const caller = instanceOf(req);
	const refused = (await codingSessionRefusal(runner.coding, req, path, caller)) ?? (await boundWorkRefusal(runner, req, path, caller));
	if (refused) return json(res, 403, { error: refused });
	// Panes leave this machine redacted (#1166, coding/pane-redact.ts); a delivered secret is scrubbed.
	redactPanesOf(res, path, req.method === "POST" && /^\/(tmux|terminal)\//.test(path) ? await readJson<{ unmasked?: unknown }>(req) : undefined);
	if (req.method === "POST" && (path === "/secure/scrub" || path === "/secure/type")) return json(res, 200, await secureTerminalRoute(path, await readJson(req)));
	// #1131: one owner-approved command under `sudo -S`, the password on stdin — never typed into a pane. The body is never logged.
	if (req.method === "POST" && path === "/secure/sudo") return json(res, 200, await secureSudoRoute(await readJson(req)));

	if ((req.method === "GET" || req.method === "POST") && path === "/health") {
		// #896: a health check that cannot say WHO answered is not enough to decide anything with.
		// A contender for the single-instance lock has a pid and a port from the lock file; what it
		// needs is proof that the process on that port is the one the lock names (`rsid`), and what
		// `--replace` needs on top of that is what would be destroyed by stopping it (`work`).
		// Without the id, a recycled port answering "ok" reads as a live holder; without the work
		// counts, replacing silently ends a Codex turn, a research run or an application fill.
		return json(res, 200, {
			ok: true,
			service: "proagentstore-browser-runtime",
			brainPlacement: "pags",
			controlPlane: "pags",
			runtimePlane: "pags",
			instanceId: runner.config.instanceId,
			rsid: runner.config.rsid ?? null,
			pid: process.pid,
			launch: runner.config.launch ?? null,
			work: runner.liveWork(),
		});
	}

	/**
	 * `POST /control/shutdown` — stop gracefully, when asked by somebody holding the lock (#896).
	 *
	 * This is what makes `pags up --replace` and `pags down` an ASK rather than a kill. The caller
	 * proves it is entitled by quoting the nonce from the mode-600 lock file, which only a process
	 * able to read the owner's own lock can do; `pkill`, which this replaced, proved nothing and
	 * stopped anything matching a name — including another account's runner and a service's.
	 *
	 * The drain itself is `close()`, the same teardown a signal runs, so there is one shutdown path
	 * and not a second one that forgets something.
	 */
	if (req.method === "POST" && path === "/control/shutdown") {
		const expected = runner.config.controlNonce ?? "";
		const body = (await readJson(req).catch(() => null)) as { nonce?: unknown; reason?: unknown } | null;
		const given = typeof body?.nonce === "string" ? body.nonce : "";
		if (!expected || !given || given !== expected) return json(res, 403, { error: "This runner only stops for a request carrying its own lock's nonce." });
		const work = runner.liveWork();
		json(res, 202, { stopping: true, pid: process.pid, work });
		// Answer first, then stop: the caller is waiting for the pid to go, and a reply written
		// after teardown never arrives.
		setTimeout(() => void runner.requestShutdown(typeof body?.reason === "string" ? body.reason : "requested"), 10);
		return;
	}

	if ((req.method === "GET" || req.method === "POST") && path === "/capabilities") {
		return json(res, 200, runner.capabilities());
	}

	// #1057 slice 1: a READ-ONLY probe of what native desktop / Maestro control could do on this
	// machine. Runs fixed probe commands, installs nothing, prompts for nothing, never throws.
	if ((req.method === "GET" || req.method === "POST") && path === "/native/preflight") {
		return json(res, 200, await runNativePreflight());
	}

	// #1057 slice 2: the native READ routes — look, never touch. 400 for a malformed request, else
	// 200 with the result envelope (the data, or a stable code: permissions, timeout, no device).
	if (req.method === "POST" && path.startsWith("/native/") && path !== "/native/preflight") {
		const body = (await readJson<Record<string, unknown>>(req).catch(() => null)) ?? {};
		// #1057 slice 3: the ACT routes (launch, click, type, key, scroll, screenshot) and halt/resume.
		const answer = (await nativeReadRoute(path, body)) ?? (await nativeActRoute(path, body));
		if (answer) return json(res, answer.status, answer.body);
	}

	if (req.method === "GET" && path === "/sessions") {
		return json(res, 200, { sessions: runner.store.listSessions() });
	}

	if (req.method === "POST" && path === "/sessions") {
		return json(res, 201, runner.store.createSession());
	}

	if (req.method === "GET" && path === "/tasks") {
		return json(res, 200, { tasks: runner.store.listTasks().filter((t) => taskVisibleTo(runner, t.id, caller)) });
	}

	if (req.method === "POST" && path === "/tasks") {
		const body = await readJson<CreateTaskRequest>(req);
		return json(res, 202, runner.createTask(body, websiteAccessFromRequest(req, body)));
	}

	const taskMatch = path.match(/^\/tasks\/([^/]+)$/);
	if (req.method === "GET" && taskMatch) {
		const task = runner.store.getTask(taskMatch[1]);
		if (!task) return json(res, 404, { error: "Task not found" });
		return json(res, 200, task);
	}

	const refineMatch = path.match(/^\/tasks\/([^/]+)\/site-builder\/refine$/);
	if (req.method === "POST" && refineMatch) return json(res, 202, runner.refineSiteBuilder(refineMatch[1], (await readJson<Record<string, unknown>>(req)).refinement));
	const approveMatch = path.match(/^\/tasks\/([^/]+)\/approve$/);
	if (req.method === "POST" && approveMatch) {
		return json(res, 200, await runner.approveTask(approveMatch[1], websiteAccessFromRequest(req, await readJson(req))));
	}

	const websiteResumeMatch = path.match(/^\/tasks\/([^/]+)\/website-access-resume$/);
 if (req.method === "POST" && websiteResumeMatch) {
  const body = await readJson<Record<string, unknown>>(req);
  return json(res, 200, await runner.resumeWebsiteAccess(websiteResumeMatch[1], body.pauseKey, body.websiteDecision, websiteAccessFromRequest(req, body)));
 }

	const cancelMatch = path.match(/^\/tasks\/([^/]+)\/cancel$/);
	if (req.method === "POST" && cancelMatch) {
		return json(res, 200, runner.cancelTask(cancelMatch[1]));
	}

	const artifactMatch = path.match(/^\/tasks\/([^/]+)\/artifacts$/);
	if (req.method === "POST" && artifactMatch) {
		const body = await readJson<{ captureArtifacts?: unknown[] }>(req);
		return json(res, 200, runner.appendCaptureArtifacts(artifactMatch[1], body.captureArtifacts ?? []));
	}

	if (req.method === "GET" && path === "/events") {
		const limit = clampLimit(url.searchParams.get("limit"), 100, 500);
		return json(res, 200, { events: runner.store.listEvents(limit) });
	}

	// ── Brain-driven browser control (remote LLM acts on the live page) ─────
	if (req.method === "POST" && path === "/browser/snapshot") {
		const b = await readJson<{ taskId?: string }>(req).catch(() => ({}) as { taskId?: string });
		return json(res, 200, await runner.browserSnapshot(b.taskId, websiteAccessFromRequest(req, b)));
	}
	if (req.method === "POST" && path === "/browser/read-text") {
		const b = await readJson<{ taskId?: string; refs?: unknown }>(req);
		return json(res, 200, await runner.browserReadText(b.taskId, b.refs, websiteAccessFromRequest(req, b)));
	}
	if (req.method === "POST" && path === "/browser/act") {
		// `guard` is the commit policy for THIS run (#627, #629) — a rehearsal or a read-only
		// agent. It travels with every action rather than being registered once, because the
		// runner serves many instances at once and a per-connection mode would be a second piece
		// of state to get wrong. `taskId` (#1409) is the browser-call recorder's subject — absent
		// from an older caller or the chat connector (#1424), which still works, just unattributed.
		const body = await readJson<BrowserAction & { resumePath?: string; guard?: CommitGuardSpec; taskId?: string }>(req);
		return json(res, 200, await runner.browserAct(body, body.resumePath, body.guard, body.taskId, websiteAccessFromRequest(req, body)));
	}
	if (req.method === "POST" && path === "/browser/event") {
		const b = await readJson<{ taskId: string; type: string; message: string; data?: unknown }>(req);
		return json(res, 200, runner.browserEvent(b.taskId, b.type, b.message, b.data));
	}
	if (req.method === "POST" && (path === "/browser-calls" || path === "/browser-state")) {
		return json(res, 200, await browserObservation(runner, path, await readJson(req), caller));
	}
	if (req.method === "POST" && path === "/browser/handoff") {
		const b = await readJson<{ taskId: string; challenge?: string; label?: string; reason?: string; blurFormFields?: boolean; screenshot?: boolean }>(req);
		return json(res, 200, await runner.browserHandoff(b.taskId, b.label ?? b.challenge ?? "this step", b.reason ?? "challenge", b));
	}
	if (req.method === "POST" && path === "/browser/handoff-status") {
		const b = await readJson<{ taskId: string }>(req);
		return json(res, 200, await runner.browserHandoffStatus(b.taskId));
	}
	if (req.method === "POST" && path === "/browser/resume") {
		const b = await readJson<{ taskId: string }>(req);
		return json(res, 200, await runner.browserResume(b.taskId));
	}
	if (req.method === "POST" && path === "/browser/input") {
		const b = await readJson<{ taskId: string; value: string }>(req);
		return json(res, 200, runner.browserSubmitInput(b.taskId, String(b.value ?? "")));
	}
	if (req.method === "POST" && path === "/browser/complete") {
		const b = await readJson<{ taskId: string; outcome: string; detail?: string }>(req);
		return json(res, 200, await runner.browserComplete(b.taskId, b.outcome, b.detail));
	}

	if ((req.method === "GET" || req.method === "POST") && path === "/browser/session") return json(res, 200, runner.browsers.sessionReceipt());

	// ── Human takeover (remote view + control) ──────────────────────────────
	if (req.method === "GET" && path === "/takeover") {
		return json(res, 200, { takeovers: runner.listTakeovers().filter((id) => taskVisibleTo(runner, id, caller)), requests: runner.listTakeoverRequests().filter((r) => taskVisibleTo(runner, r.taskId, caller)) });
	}
	const frameMatch = path.match(/^\/takeover\/([^/]+)\/frame$/);
	if (req.method === "GET" && frameMatch) {
		return json(res, 200, await runner.takeoverFrame(frameMatch[1]));
	}
	const inputMatch = path.match(/^\/takeover\/([^/]+)\/input$/);
	if (req.method === "POST" && inputMatch) {
		const body = await readJson<TakeoverInput>(req);
		await runner.takeoverInput(inputMatch[1], body);
		return json(res, 200, { ok: true });
	}
	const resumeMatch = path.match(/^\/takeover\/([^/]+)\/resume$/);
	if (req.method === "POST" && resumeMatch) {
		return json(res, 200, await runner.resumeTakeover(resumeMatch[1]));
	}
	const endMatch = path.match(/^\/takeover\/([^/]+)\/end$/);
	if (req.method === "POST" && endMatch) {
		await runner.endTakeover(endMatch[1]);
		return json(res, 200, { ok: true });
	}

	// ── Brain-driven coding control (remote LLM drives a tmux coding CLI) ────
	// The tmux analogue of the /browser/* surface: start → capture → act → end.
	// Local CLI browser research (#944). The API pulls state with /status — the runner never pushes.
	if (req.method === "POST" && path === "/local-browser/run") {
		return json(res, 202, runner.localBrowser.start(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-browser/status") {
		return json(res, 200, runner.localBrowser.status(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-browser/shots") {
		return json(res, 200, runner.localBrowser.shots(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-browser/frame") return json(res, 200, await runner.localBrowser.frame(await readJson(req)));
	if (req.method === "POST" && path === "/local-browser/input") return json(res, 200, await runner.localBrowser.input(await readJson(req)));
	if (req.method === "POST" && path === "/local-browser/resume") {
		const body = await readJson<Record<string, unknown>>(req);
		return json(res, 200, runner.localBrowser.resume({ ...body, browserWebsiteAccess: websiteAccessFromRequest(req, body) }));
	}
	if (req.method === "POST" && path === "/local-browser/cancel") {
		return json(res, 200, runner.localBrowser.cancel(await readJson(req)));
	}

	// Local artifact generation (#956) — the same PULL shape: run, status, cancel.
	if (req.method === "POST" && path === "/local-artifact/run") {
		return json(res, 202, runner.localArtifact.start(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-artifact/documents") return json(res, 200, runner.localArtifact.documents(await readJson(req), instanceOf(req)));
	if (req.method === "POST" && path === "/local-artifact/status") {
		return json(res, 200, runner.localArtifact.status(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-artifact/cancel") {
		return json(res, 200, runner.localArtifact.cancel(await readJson(req)));
	}
	// Local application execution (#957) — run, status, resume, cancel; PULL like research.
	if (req.method === "POST" && path === "/local-apply/preflight") {
		const body = await readJson(req);
		return json(res, 200, await runner.localApply.preflight(body, websiteAccessFromRequest(req, body)));
	}
	if (req.method === "POST" && path === "/local-apply/run") {
		return json(res, 202, runner.localApply.start(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-apply/status") {
		return json(res, 200, runner.localApply.status(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-apply/shots") {
		return json(res, 200, runner.localApply.shots(await readJson(req)));
	}
	const handoff = await routeLocalApplyHandoff(runner.localApply, req.method, path, () => readJson(req));
	if (handoff) return json(res, 200, handoff);
	const reconciliation = await routeLocalApplyReconciliation(runner.localApplyReconciliation, req.method, path, () => readJson(req), (body) => websiteAccessFromRequest(req, body));
	if (reconciliation !== undefined) return json(res, 200, reconciliation);
	const signIn = await routeLocalApplySignIn(runner.localApplySignIn, req.method, path, () => readJson(req), (body) => websiteAccessFromRequest(req, body));
	if (signIn !== undefined) return json(res, 200, signIn);
	if (req.method === "POST" && path === "/local-apply/resume") {
		const body = await readJson<Record<string, unknown>>(req);
		return json(res, 200, runner.localApply.resume({ ...body, browserWebsiteAccess: websiteAccessFromRequest(req, body) }));
	}
	if (req.method === "POST" && path === "/local-apply/sign-in-secrets") return json(res, 200, runner.localApply.signInSecrets(await readJson(req))); // #1412
	if (req.method === "POST" && path === "/local-apply/directive") {
		return json(res, 200, runner.localApply.directive(await readJson(req)));
	}
	if (req.method === "POST" && path === "/local-apply/cancel") {
		return json(res, 200, runner.localApply.cancel(await readJson(req)));
	}
	if (req.method === "POST" && path === "/coding/start") {
		const b = await readJson<StartCodingInput>(req);
		const started = runner.coding.start(b);
		runner.coding.bindInstance(b.sessionId, caller);
		return json(res, 200, started);
	}
	if (req.method === "POST" && path === "/coding/capture") {
		// `drainUsage` opts this caller in to consuming the session's measured engine spend (#267).
		// Only the cloud paths that write the ledger send it; an older cloud omits it and simply
		// gets the snapshot it always got.
		// `platformRun` (#1178): the run driving this session says so, with a lease long enough to cover its Pilot's decision, so the update
		// guard does not read the idle gap between turns as a safe moment to restart. `false` (or `0`) releases it. An older cloud omits it.
		// `ack` (#1358): the cursor the cloud last persisted. With it the records are read, not drained (see record-cursor.ts); an older
		// cloud sends none and gets the drain it always got. A malformed one is read as none.
		const b = await readJson<{ sessionId: string; drainUsage?: boolean; ack?: unknown; platformRun?: { leaseMs?: number } | false }>(req);
		if (b.platformRun === false) runner.coding.releaseRun(b.sessionId);
		else if (b.platformRun && typeof b.platformRun === "object") runner.coding.holdForRun(b.sessionId, b.platformRun.leaseMs);
		return json(res, 200, runner.coding.snapshot(b.sessionId, { drainUsage: b.drainUsage === true, ack: readRecordAck(b.ack) }));
	}
	if (req.method === "POST" && path === "/coding/act") {
		const b = await readJson<{ sessionId: string; action: CodingAction }>(req);
		return json(res, 200, runner.coding.act(b.sessionId, b.action));
	}
	if (req.method === "POST" && path === "/coding/end") {
		const b = await readJson<{ sessionId: string }>(req);
		return json(res, 200, await runner.coding.endAfterActs(b.sessionId));
	}
	// Background jobs the engine itself reports (#1736); an older runner has none of these routes and answers 404.
	const jobRoute = await handleJobRoute(req.method ?? "GET", path, url.searchParams, runner.coding, caller, () => readJson<Record<string, unknown>>(req));
	if (jobRoute) return json(res, jobRoute.status, jobRoute.body);
	if (req.method === "GET" && path === "/coding/sessions") {
		// Each agent sees its own sessions (#1164); a local caller (the update controller) sees them all.
		return json(res, 200, { sessions: runner.coding.list().filter((s) => runner.coding.visibleTo(s.sessionId, caller)) });
	}
	// Post-run cleanup (#1265): the CLI relays the platform's per-machine policy here and reads the status back.
	const cleanup = await handleCleanupRoute(req.method ?? "GET", path, runner.coding, () => readJson<Record<string, unknown>>(req));
	if (cleanup) return json(res, 200, cleanup.body);
	// Branch and stash inventory, integration and removal (#1700, #1701): refusals are values, bad input a 400, an older runner a 404.
	try {
		const branches = await handleBranchRoute(req.method ?? "GET", path, (i) => runner.coding.repoWorkDir(i), () => readJson<Record<string, unknown>>(req));
		if (branches) return json(res, 200, branches.body);
		const wt = await handleWorktreeRoute(req.method ?? "GET", path, runner.coding, () => readJson<Record<string, unknown>>(req)); // #1709
		if (wt) return json(res, 200, wt.body);
	} catch (e: unknown) {
		return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
	}
	// Shared-checkout admission, managed worktrees, publish and clean-up of an isolated run (#1714, #1713); an older runner 404s all of them.
	try {
		const isolated = await handleIsolatedRoute(req.method ?? "GET", path, runner.coding.isolatedRouteDeps(), () => readJson<Record<string, unknown>>(req));
		if (isolated) return json(res, 200, isolated.body);
	} catch (e: unknown) {
		return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
	}
	// Per-session CPU and memory, for the heartbeat (#924): which agent is loading this machine.
	if (req.method === "GET" && path === "/coding/resources") {
		const { readSessionResources } = await import("./coding/session-resources.js");
		return json(res, 200, { sessions: readSessionResources(runner.coding.enginePids()) });
	}
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/diagnostics") {
		// No tmux figures here any more (#247). The coding engine spawns a child process
		// directly, so `pagsTmuxTotal` was structurally always 0 and `tmuxTotal` counted the
		// user's own unrelated sessions — this is the panel someone opens BECAUSE something is
		// wrong, and it pointed them at a false cause. The terminal-operator agents, which do
		// use tmux, have their own /tmux/* endpoints and are unaffected.
		return json(res, 200, { tracked: runner.coding.diagnostics() });
	}
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/git-identity") {
		// Report the SSH identity this machine presents to github.com (#684). Called by
		// `coding_diagnostics` to surface deploy-key vs user-account mismatches without a
		// failed clone. Never throws on the runner side — a network hiccup returns identity:null.
		const b = req.method === "POST" ? await readJson<{ host?: string }>(req).catch(() => ({})) : {};
		const host = String((b as { host?: string }).host || "github.com");
		return json(res, 200, probeGitSshIdentity(host));
	}
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/push-capability") {
		// Report whether the identity plain `git push` over HTTPS resolves can actually push to
		// the named repos (#1465) — distinct from the SSH identity (#684) and the `gh` login
		// (#688). Called by `coding_diagnostics` to surface a credential/permission gap BEFORE
		// delivery discovers it as a 403. Read-only: no push is attempted. Never throws — a
		// network hiccup or absent credential returns pushable:null, never a guess.
		const b2 = req.method === "POST" ? await readJson<{ host?: string; repos?: unknown }>(req).catch(() => ({})) : {};
		const host2 = String((b2 as { host?: string }).host || "github.com");
		const repos = Array.isArray((b2 as { repos?: unknown }).repos) ? ((b2 as { repos: unknown[] }).repos.filter((r): r is string => typeof r === "string")) : [];
		return json(res, 200, await probeHttpsPushCapability(host2, repos));
	}
	// ── GitHub credential scope (#688) ────────────────────────────────────────
	// Read-only: reports the authenticated gh login + org memberships. Surfaces
	// which account and organisations the runner's credentials can reach, before
	// any browse operation begins. Never writes, never mutates anything on GitHub.
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/github-credentials") {
		return json(res, 200, getGithubCredentialScope());
	}
	// ── GitHub org + repo enumeration (#685) ──────────────────────────────────
	// Read-only: lists orgs and repos reachable by the machine's `gh` credentials.
	// Never writes, never mutates anything on GitHub.
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/github-orgs") {
		return json(res, 200, listGithubOrgs());
	}
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/github-repos") {
		const b = req.method === "POST"
			? await readJson<GithubBrowseInput>(req).catch(() => ({}) as GithubBrowseInput)
			: {} as GithubBrowseInput;
		// Query params override body for GET callers (more REST-idiomatic).
		const qOwner = url.searchParams.get("owner");
		const qLimit = url.searchParams.get("limit");
		const qSince = url.searchParams.get("since");
		const qVis = url.searchParams.get("visibility");
		const input: GithubBrowseInput = {
			owner: qOwner ?? (b as GithubBrowseInput).owner,
			limit: qLimit ? Number(qLimit) : (b as GithubBrowseInput).limit,
			since: qSince ?? (b as GithubBrowseInput).since,
			visibility: (qVis === "public" || qVis === "private" || qVis === "all")
				? qVis
				: (b as GithubBrowseInput).visibility,
		};
		return json(res, 200, listGithubRepos(input));
	}
	// ── GitHub repository search (#686) ───────────────────────────────────────
	// Read-only: searches repos reachable by the machine's `gh` credentials via
	// GitHub's own search API. One API call per query (no per-repo fan-out).
	// Results are cached in-process for 5 minutes to guard the 30 req/min quota.
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/github-search") {
		const b = req.method === "POST"
			? await readJson<GithubSearchInput>(req).catch(() => ({}) as GithubSearchInput)
			: {} as GithubSearchInput;
		const qQuery = url.searchParams.get("query");
		const qOwner = url.searchParams.get("owner");
		const qLang = url.searchParams.get("language");
		const qTopic = url.searchParams.get("topic");
		const qPushedAfter = url.searchParams.get("pushedAfter");
		const qOpenPrs = url.searchParams.get("openPrs");
		const qLimit = url.searchParams.get("limit");
		const qSort = url.searchParams.get("sort");
		const bTyped = b as GithubSearchInput;
		const input: GithubSearchInput = {
			query: qQuery ?? bTyped.query,
			owner: qOwner ?? bTyped.owner,
			language: qLang ?? bTyped.language,
			topic: qTopic ?? bTyped.topic,
			pushedAfter: qPushedAfter ?? bTyped.pushedAfter,
			openPrs: qOpenPrs !== null ? qOpenPrs === "true" : bTyped.openPrs,
			limit: qLimit ? Number(qLimit) : bTyped.limit,
			sort: (qSort === "stars" || qSort === "forks" || qSort === "updated")
				? qSort
				: bTyped.sort,
		};
		return json(res, 200, searchGithubRepos(input));
	}
	// ── GitHub repository detail (#687) ──────────────────────────────────────
	// Read-only: fetches issues, PRs, and branches for a given owner/repo slug
	// via `gh api`. Results are cached in-process for 2 minutes.
	if ((req.method === "GET" || req.method === "POST") && path === "/coding/github-repo-detail") {
		const b = req.method === "POST"
			? await readJson<GithubRepoDetailInput>(req).catch(() => ({}) as GithubRepoDetailInput)
			: {} as GithubRepoDetailInput;
		const bTyped = b as GithubRepoDetailInput;
		const qRepo = url.searchParams.get("repo");
		const qLimit = url.searchParams.get("limit");
		const qState = url.searchParams.get("state");
		const input: GithubRepoDetailInput = {
			repo: qRepo ?? bTyped.repo ?? "",
			limit: qLimit ? Number(qLimit) : bTyped.limit,
			state: (qState === "all" || qState === "open") ? qState : bTyped.state,
		};
		return json(res, 200, getGithubRepoDetail(input));
	}

	if (req.method === "POST" && path === "/coding/browse") {
		const { readdirSync, statSync } = await import("node:fs");
		const { resolve } = await import("node:path");
		const { homedir } = await import("node:os");
		const b = await readJson<{ dir?: string }>(req);
		const raw = (b.dir || "~").replace(/^~(?=$|\/)/, homedir());
		const dir = resolve(raw);
		try {
			const visible = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
			const entries = visible
				.slice(0, 200)
				.map((e) => ({
					name: e.name,
					type: e.isDirectory() ? "dir" : "file",
					size: e.isFile() ? statSync(resolve(dir, e.name)).size : undefined,
				}));
			// Said, not silent (#898): a folder of 500 entries read as one of 200.
			return json(res, 200, { dir, entries, ...(visible.length > entries.length ? { total: visible.length, truncated: true } : {}) });
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e), dir });
		}
	}
	// Close every tracked coding session. The path still says "kill-tmux" ON PURPOSE: an older
	// runner must keep answering a newer API, and renaming it would 404 across that skew (#247).
	// The tmux half is gone — it only ever targeted `pags-*` sessions, which the coding engine
	// has never created. `closeAll()` is the part that always worked, and is now the whole job.
	if (req.method === "POST" && (path === "/coding/kill-tmux" || path === "/coding/close-sessions")) {
		const closed = runner.coding.diagnostics().map((s) => s.sessionId);
		runner.coding.closeAll();
		return json(res, 200, { closed: closed.length, sessions: closed });
	}
	// ── Read-only code inspection (the Co-pilot/Chat's "eyes" — no CLI driving) ──
	// Confined to the session's workDir by inspect.ts; errors surface as 400.
	if (req.method === "POST" && path === "/coding/read-file") {
		const b = await readJson<{ sessionId?: string; workDir?: string; path: string; maxBytes?: number; startLine?: number; startColumn?: number }>(req);
		try {
			return json(res, 200, runner.coding.readFile(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Find a file by content or by name (#508). A SEPARATE endpoint rather than another `/coding/git`
	// command on purpose: an older runner answers an unknown path with a 404, which the cloud reads
	// unambiguously as "this machine is too old" — an unknown `cmd` would arrive as a 400 that reads
	// identically to a real search failure.
	if (req.method === "POST" && path === "/coding/search") {
		const b = await readJson<{ sessionId?: string; workDir?: string; pattern: string; path?: string; mode?: "content" | "path"; maxResults?: number; glob?: string }>(req);
		try {
			return json(res, 200, runner.coding.search(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (req.method === "POST" && path === "/coding/git") {
		const b = await readJson<{ sessionId?: string; workDir?: string; cmd: "status" | "diff" | "diff-stat" | "log" | "ls-files" | "show"; path?: string; n?: number; ref?: string }>(req);
		try {
			return json(res, 200, runner.coding.git(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Where the checkout stands against its upstream (#785): fetch (cached a minute), then count
	// ahead/behind. Never pulls. A SEPARATE endpoint for the reason `/coding/search` is one: an
	// older runner 404s it, which the cloud reads as "unverified" — never as "in sync".
	if (req.method === "POST" && path === "/coding/sync") {
		const b = await readJson<{ sessionId?: string; workDir?: string; branch?: string; forceFetch?: boolean }>(req);
		try {
			return json(res, 200, runner.coding.sync(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// The ONE write surface (#322, #802). A standing policy may put a checkout back on the branch
	// it declared, and a run may fast-forward a clean checkout to its upstream before it starts; it
	// may not commit, discard, or push. An older runner 404s the endpoint (and a 0.4.58 runner
	// 400s the `fast-forward` verb), which the cloud reports as "asked, not confirmed" rather than
	// as done.
	if (req.method === "POST" && path === "/coding/git-write") {
		const b = await readJson<{ sessionId?: string; workDir?: string; cmd: "switch-branch" | "fast-forward"; branch?: string }>(req);
		try {
			return json(res, 200, runner.coding.gitWrite(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// A parked run's checkout, set aside and put back (#1077, `coding/park-snapshot.ts`). An older runner
	// 404s these, and the cloud then keeps the checkout held — exactly what happened before them.
	if (req.method === "POST" && (path === "/coding/park-snapshot" || path === "/coding/park-restore")) {
		const b = await readJson<{ workDir?: string; repoId?: string; runId: string; snapshot?: string; fetch?: boolean; owned?: string[]; sessionId?: string }>(req);
		try {
			return json(res, 200, path === "/coding/park-snapshot" ? runner.coding.parkSnapshot(b) : runner.coding.parkRestore({ ...b, snapshot: String(b.snapshot ?? "") }));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Stash or discard a checkout's local changes, with a backup, then fast-forward it (#1324,
	// `coding/checkout-clean.ts`). An older runner 404s this; the cloud names the CLI that has it.
	if (req.method === "POST" && path === "/coding/checkout-clean") {
		const b = await readJson<{ workDir?: string; repoId?: string; action: "stash" | "discard"; label: string; pull?: boolean; branch?: string }>(req);
		try {
			return json(res, 200, runner.coding.checkoutClean({ ...b, label: String(b.label ?? "") }));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Preserve and fast-forward an ABANDONED checkout that blocks the queue (#1755, `coding/checkout-recover.ts`). Refusals are 200s with an outcome.
	if (req.method === "POST" && path === "/coding/checkout-recover") {
		const b = await readJson<{ workDir?: string; repoId?: string; label: string; branch?: string; windows?: Array<{ from: number; to: number }>; expect?: { head: string | null; digest: string | null }; inspectOnly?: boolean }>(req);
		try {
			return json(res, 200, runner.coding.checkoutRecover({ ...b, label: String(b.label ?? ""), windows: Array.isArray(b.windows) ? b.windows : [] }));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (req.method === "POST" && path === "/coding/git-remote") {
		const b = await readJson<{ sessionId?: string; workDir?: string }>(req);
		try {
			return json(res, 200, runner.coding.gitRemote(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Does the configured workdir exist / hold files / belong to a checkout (#405)? An older
	// runner 404s this; the cloud reads the missing `checked:true` as "unverified" and leaves
	// the repo's status alone rather than condemning it.
	if (req.method === "POST" && path === "/coding/repo-check") {
		const b = await readJson<{ sessionId?: string; workDir?: string }>(req);
		try {
			return json(res, 200, runner.coding.checkRepo(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Can this machine run an engine — its binary on PATH, its subscription login stored (#879)? Asked
	// BEFORE a session is launched, so a missing engine is a named refusal rather than a dead pane.
	// An older runner 404s this, and the cloud reads that as "unverified", never as "missing".
	if (req.method === "POST" && (path === "/coding/engine-check" || path === "/coding/engine-models")) {
		const b = await readJson<{ clientType?: string; command?: string; credentialInjected?: boolean }>(req);
		try {
			return json(res, 200, path === "/coding/engine-models" ? await listEngineModelsLive(b) : checkEngine(b)); // #1199: the CLI's live model list; #1206: the provider's for the engines whose CLI lists none
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// The GitHub Actions runner service on this machine (#1209) — coding/actions-runner.ts.
	if (req.method === "POST" && path.startsWith("/coding/actions-runner/")) {
		const body = await readJson<Record<string, unknown>>(req);
		// Windows readiness and legacy-install migration (#1272) are async; everything else is the synchronous router.
		const r = (await routeWindowsRunner(path, body)) ?? routeActionsRunner(path, body);
		return json(res, r.status, r.body);
	}
	// Background cold-start clones (#858): start (or join) one, and read it back. An older runner 404s
	// both, and the cloud falls back to the synchronous `/coding/clone` below.
	if (req.method === "POST" && (path === "/coding/clone-start" || path === "/coding/clone-status")) {
		const b = await readJson<{ workDir?: string; slug?: string; protocol?: "auto" | "https" | "ssh" }>(req);
		try {
			return json(res, 200, path === "/coding/clone-start" ? runner.coding.startClone(b) : runner.coding.cloneStatus(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	// Clone into an absent or empty owner folder (#857) — the cold-start half of `coding_repo_add`.
	// An older runner 404s this, and the cloud says the CLI must be updated rather than guessing.
	if (req.method === "POST" && path === "/coding/clone") {
		const b = await readJson<{ workDir?: string; cloneUrl?: string }>(req);
		try {
			return json(res, 200, runner.coding.cloneRepo(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (req.method === "POST" && path === "/coding/tree") {
		const b = await readJson<{ sessionId?: string; workDir?: string; path?: string; maxDepth?: number; maxEntries?: number }>(req);
		try {
			return json(res, 200, runner.coding.tree(b));
		} catch (e: unknown) {
			return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (req.method === "POST" && path === "/coding/event") {
		// Brain progress events — recorded by PAGS, ignored locally. Accept + ack.
		return json(res, 200, { ok: true });
	}

	// ── Human takeover of a coding session (text frames + keystrokes) ───────
	if (req.method === "POST" && path === "/coding/takeover") {
		const b = await readJson<{ sessionId: string; reason?: string; label?: string }>(req);
		return json(res, 200, runner.coding.beginTakeover(b.sessionId, { reason: b.reason, label: b.label }));
	}
	if (req.method === "POST" && path === "/coding/takeover-status") {
		const b = await readJson<{ sessionId: string }>(req);
		return json(res, 200, runner.coding.takeoverStatus(b.sessionId));
	}
	const codingFrameMatch = path.match(/^\/coding\/takeover\/([^/]+)\/frame$/);
	if (req.method === "GET" && codingFrameMatch) {
		return json(res, 200, runner.coding.takeoverFrame(codingFrameMatch[1]));
	}
	const codingInputMatch = path.match(/^\/coding\/takeover\/([^/]+)\/input$/);
	if (req.method === "POST" && codingInputMatch) {
		const b = await readJson<{ text?: string; keys?: string }>(req);
		return json(res, 200, runner.coding.takeoverInput(codingInputMatch[1], b));
	}
	const codingResolveMatch = path.match(/^\/coding\/takeover\/([^/]+)\/resolve$/);
	if (req.method === "POST" && codingResolveMatch) {
		const b = await readJson<{ value?: string }>(req);
		return json(res, 200, runner.coding.resolveTakeover(codingResolveMatch[1], b.value));
	}
	const codingEndMatch = path.match(/^\/coding\/takeover\/([^/]+)\/end$/);
	if (req.method === "POST" && codingEndMatch) {
		return json(res, 200, runner.coding.endTakeover(codingEndMatch[1]));
	}

	// ── tmux connector ──────────────────────────────────────────────────────
	// The machine-global terminal surface any permitted agent can drive over the
	// relay: list EVERY live session (not just pags-* ones), read a pane, and —
	// gated by write-consent in the cloud — send keys / run a command. Reuses the
	// coding runtime's tmux primitives.
	if ((req.method === "GET" || req.method === "POST") && path === "/tmux/list") {
		const { listSessionsDetailed } = await import("./coding/tmux.js");
		return json(res, 200, { sessions: listSessionsDetailed() });
	}
	if (req.method === "POST" && path === "/tmux/capture") {
		const { capturePane, capturePaneSince, encodeCursor, sessionExists } = await import("./coding/tmux.js");
		const b = await readJson<{ session?: string; lines?: number; since?: string }>(req);
		const session = String(b.session || "").trim();
		if (!session) return json(res, 400, { error: "A `session` name is required." });
		if (!sessionExists(session)) return json(res, 404, { error: `No tmux session "${session}".` });
		// `since` (#1406): return only what's new since a previous capture's cursor, so polling a
		// long-running pane doesn't re-read (and the caller re-pay tokens for) everything already seen.
		if (b.since) {
			const { pane, cursor, sinceValid } = capturePaneSince(session, String(b.since));
			return json(res, 200, { session, pane, cursor, sinceValid });
		}
		const lines = Math.min(Math.max(Number(b.lines) || 200, 1), 2000);
		const pane = capturePane(session, lines);
		return json(res, 200, { session, pane, cursor: encodeCursor(pane) });
	}
	if (req.method === "POST" && path === "/tmux/send") {
		const { sendText, sendKey, capturePane, sessionExists, waitForPaneSettle } = await import("./coding/tmux.js");
		const b = await readJson<{ session?: string; text?: string; keys?: string[] }>(req);
		const session = String(b.session || "").trim();
		if (!session) return json(res, 400, { error: "A `session` name is required." });
		if (!sessionExists(session)) return json(res, 404, { error: `No tmux session "${session}".` });
		// Capture BEFORE the send so the caller can verify what changed (#481).
		const paneBefore = capturePane(session, 200);
		if (b.text != null) sendText(session, String(b.text));
		for (const k of b.keys ?? []) sendKey(session, String(k));
		// Wait for the pane to quiesce (750ms quiet / 3s backstop) instead of returning
		// the pre-reaction snapshot. Mirrors the settle heuristic in headless.ts.
		const pane = await waitForPaneSettle(session, { quietMs: 750, timeoutMs: 3_000 });
		// `activeCommand` rides along on every WRITE so the cloud can record what it just drove
		// (#348). It is a process name, never a cost — see activeTerminalCommand's comment.
		const { activeTerminalCommand } = await import("./coding/terminal.js");
		return json(res, 200, { session, pane, paneBefore, changed: pane !== paneBefore, activeCommand: activeTerminalCommand(session, "tmux") });
	}
	if (req.method === "POST" && path === "/tmux/run") {
		const { runCommand, capturePane, sessionExists, makeRunMarkers, wrapWithMarkers, waitForMarker, extractBetweenMarkers, RUN_DEFAULT_TIMEOUT_MS, RUN_MAX_TIMEOUT_MS } = await import("./coding/tmux.js");
		const b = await readJson<{ session?: string; command?: string; timeout_ms?: number }>(req);
		const session = String(b.session || "").trim();
		const command = String(b.command ?? "");
		if (!session) return json(res, 400, { error: "A `session` name is required." });
		if (!command.trim()) return json(res, 400, { error: "A `command` is required." });
		if (!sessionExists(session)) return json(res, 404, { error: `No tmux session "${session}".` });
		const paneBefore = capturePane(session, 200);
		// Wrap in start/end markers (#1406) so the result can be trimmed to just THIS command's
		// output, and "finished" is the end marker actually appearing rather than the pane merely
		// going quiet for a beat — which also gives the exit code for free.
		const markers = makeRunMarkers();
		runCommand(session, wrapWithMarkers(command, markers));
		const timeoutMs = Math.min(Math.max(Number(b.timeout_ms) || RUN_DEFAULT_TIMEOUT_MS, 0), RUN_MAX_TIMEOUT_MS);
		const rawPane = await waitForMarker(session, markers, { timeoutMs });
		const { output, completed, exitCode, truncated } = extractBetweenMarkers(rawPane, markers);
		const { activeTerminalCommand } = await import("./coding/terminal.js");
		return json(res, 200, {
			session,
			command,
			pane: output,
			paneBefore,
			changed: rawPane !== paneBefore,
			completed,
			exitCode,
			truncated,
			activeCommand: activeTerminalCommand(session, "tmux"),
		});
	}
	if (req.method === "POST" && path === "/tmux/session") {
		const { createSession, killSession, sessionExists, waitForPaneSettle } = await import("./coding/tmux.js");
		const { homedir } = await import("node:os");
		const b = await readJson<{ action?: string; session?: string; workDir?: string; command?: string }>(req);
		const session = String(b.session || "").trim();
		if (!session) return json(res, 400, { error: "A `session` name is required." });
		if (b.action === "kill") {
			return json(res, 200, { session, killed: killSession(session) });
		}
		// default: create
		if (sessionExists(session)) return json(res, 200, { session, created: false, existed: true });
		const { resolve } = await import("node:path");
		const workDir = resolve(String(b.workDir || "~").replace(/^~(?=$|\/)/, homedir()));
		createSession(session, workDir, b.command ? String(b.command) : undefined);
		// When the session starts a command (e.g. "claude"), wait until the pane quiesces
		// (the CLI has painted its initial prompt) before returning "ready" (#481). Without a
		// startup command the pane is already at a shell prompt — no settle needed.
		if (b.command) {
			await waitForPaneSettle(session, { quietMs: 750, timeoutMs: 8_000 });
		}
		return json(res, 200, { session, created: true, workDir });
	}

	// ── secret handoff (#918) ──────────────────────────────────────────────
	// Machine-to-machine secret transfer for `tmux_secure_put` / `tmux_secure_get`. The value moves
	// only between this process and the cloud's encrypted store — never through a pane, a shell or
	// a subprocess. See coding/secret-file.ts.
	if (req.method === "POST" && path === "/secure/read") {
		const { readSecretFile } = await import("./coding/secret-file.js");
		return json(res, 200, readSecretFile(await readJson<{ path?: string }>(req)));
	}
	if (req.method === "POST" && path === "/secure/write") {
		const { writeSecretFile } = await import("./coding/secret-file.js");
		return json(res, 200, writeSecretFile(await readJson<{ path?: string; value?: string; mode?: string; overwrite?: boolean }>(req)));
	}

	// ── generic terminal connector ──────────────────────────────────────────
	// One local-terminal vocabulary over backend-specific adapters. tmux is fully
	// controllable; kitty needs remote control enabled; iTerm2 needs macOS Automation access.
	if ((req.method === "GET" || req.method === "POST") && path === "/terminal/list") {
		const { listTerminalTargets } = await import("./coding/terminal.js");
		const b = req.method === "POST" ? await readJson<{ backend?: string }>(req) : { backend: "all" };
		const backend = b.backend === "tmux" || b.backend === "kitty" || b.backend === "iterm2" ? b.backend : "all";
		return json(res, 200, { targets: listTerminalTargets(backend) });
	}
	if (req.method === "POST" && path === "/terminal/capture") {
		const { captureTerminalTarget } = await import("./coding/terminal.js");
		const b = await readJson<{ target?: string; backend?: string; lines?: number }>(req);
		const target = String(b.target || "").trim();
		if (!target) return json(res, 400, { error: "A `target` is required." });
		const backend = b.backend === "tmux" || b.backend === "kitty" || b.backend === "iterm2" ? b.backend : undefined;
		return json(res, 200, { target, pane: captureTerminalTarget(target, { backend, lines: b.lines }) });
	}
	if (req.method === "POST" && path === "/terminal/run") {
		const { runTerminalCommand, captureTerminalTarget, activeTerminalCommand } = await import("./coding/terminal.js");
		const { waitForPaneSettle, SETTLE_QUIET_MS } = await import("./coding/tmux.js");
		const b = await readJson<{ target?: string; backend?: string; command?: string }>(req);
		const target = String(b.target || "").trim();
		const command = String(b.command ?? "");
		if (!target) return json(res, 400, { error: "A `target` is required." });
		if (!command.trim()) return json(res, 400, { error: "A `command` is required." });
		const backend = b.backend === "tmux" || b.backend === "kitty" || b.backend === "iterm2" ? b.backend : undefined;
		// Capture BEFORE to detect whether the input landed (#481).
		const paneBefore = captureTerminalTarget(target, { backend });
		runTerminalCommand(target, command, backend);
		// Settle: for tmux targets, use the tmux poll. For other backends, fall back to the
		// just-run snapshot (they don't support a reliable settle poll).
		let pane: string;
		if (!backend && target.startsWith("tmux:") || backend === "tmux") {
			const { splitTerminalTarget } = await import("./coding/terminal.js");
			const t = splitTerminalTarget(target, backend);
			pane = await waitForPaneSettle(t.id, { quietMs: SETTLE_QUIET_MS, timeoutMs: 3_000 });
		} else {
			pane = captureTerminalTarget(target, { backend });
		}
		// Read AFTER the command lands, so `claude "fix x"` reports `claude` rather than the shell
		// that was sitting there a moment earlier (#348).
		return json(res, 200, { target, command, pane, paneBefore, changed: pane !== paneBefore, activeCommand: activeTerminalCommand(target, backend) });
	}
	if (req.method === "POST" && path === "/terminal/send") {
		const { sendTerminalKeys, captureTerminalTarget, activeTerminalCommand } = await import("./coding/terminal.js");
		const { waitForPaneSettle, SETTLE_QUIET_MS } = await import("./coding/tmux.js");
		const b = await readJson<{ target?: string; backend?: string; text?: string; keys?: string[] }>(req);
		const target = String(b.target || "").trim();
		if (!target) return json(res, 400, { error: "A `target` is required." });
		const backend = b.backend === "tmux" || b.backend === "kitty" || b.backend === "iterm2" ? b.backend : undefined;
		const paneBefore = captureTerminalTarget(target, { backend });
		sendTerminalKeys(target, { backend, text: b.text == null ? undefined : String(b.text), keys: b.keys ?? [] });
		let pane: string;
		if (!backend && target.startsWith("tmux:") || backend === "tmux") {
			const { splitTerminalTarget } = await import("./coding/terminal.js");
			const t = splitTerminalTarget(target, backend);
			pane = await waitForPaneSettle(t.id, { quietMs: SETTLE_QUIET_MS, timeoutMs: 3_000 });
		} else {
			pane = captureTerminalTarget(target, { backend });
		}
		return json(res, 200, { target, pane, paneBefore, changed: pane !== paneBefore, activeCommand: activeTerminalCommand(target, backend) });
	}
	if (req.method === "POST" && path === "/terminal/session") {
		const { createTerminalTarget, killTerminalTarget } = await import("./coding/terminal.js");
		const { waitForPaneSettle } = await import("./coding/tmux.js");
		const b = await readJson<{ action?: string; target?: string; backend?: string; name?: string; workDir?: string; command?: string }>(req);
		const backend = b.backend === "tmux" || b.backend === "kitty" || b.backend === "iterm2" ? b.backend : undefined;
		if (b.action === "kill") {
			const target = String(b.target || "").trim();
			if (!target) return json(res, 400, { error: "A `target` is required." });
			return json(res, 200, { target, killed: killTerminalTarget(target, backend) });
		}
		if (!backend) return json(res, 400, { error: "`backend` must be tmux, kitty, or iterm2." });
		const target = createTerminalTarget({ backend, name: b.name, workDir: b.workDir, command: b.command });
		// When the new target starts a command, wait until the pane quiesces (#481).
		if (b.command && backend === "tmux" && !target.existed) {
			await waitForPaneSettle(target.id, { quietMs: 750, timeoutMs: 8_000 });
		}
		return json(res, 200, { target });
	}

	return json(res, 404, { error: "Not found" });
}

/**
 * Authorize a request to the local runner (#245).
 *
 * This surface drives a coding CLI that `pags up` launches with
 * `--dangerously-skip-permissions` / `--sandbox danger-full-access`, so "who may POST here" is
 * the whole security boundary. Two things were the wrong way round:
 *
 * 1. **No token used to mean ALLOW.** `pags up` always generates one, so that path was safe —
 *    but `pags-browser-runner` run directly (its own --help documents this) passes
 *    `token: undefined`, and served the entire surface unauthenticated. Now it fails CLOSED;
 *    the standalone entrypoint generates a token instead of starting open.
 *
 * 2. **A browser could reach it.** Binding to loopback is not isolation: a page the user is
 *    visiting cannot READ a cross-origin response, but it can still SEND the POST, and the
 *    server sets no CORS headers and did no Origin check. The token already made that
 *    unguessable — but nothing legitimate that calls this runner is a browser (the cloud
 *    dispatches over the relay; the CLI calls it directly), and neither sends `Origin`. So the
 *    presence of that header is by itself proof the caller is a web page, and is refused before
 *    the token is even considered. Also closes DNS-rebinding, which loopback does not.
 */
function authorize(req: IncomingMessage, config: RunnerConfig): boolean {
	if (req.headers.origin) return false;
	const token = config.token;
	if (config.instanceId && req.headers["x-pags-instance-id"] !== config.instanceId) {
		return false;
	}
	if (!token) return false;
	const auth = req.headers.authorization || "";
	const headerToken = req.headers["x-pags-runner-token"];
	return auth === `Bearer ${token}` || headerToken === token;
}

function clampLimit(value: string | null, fallback: number, max: number): number {
	const parsed = Number(value || fallback);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(1, Math.min(max, Math.trunc(parsed)));
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(JSON.stringify(outgoing(res, body)));
}
