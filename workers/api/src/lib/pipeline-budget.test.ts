// One delegation pool per pipeline RUN (#382).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUDGET_OPENING_TOOLS, pipelineOpensDelegations } from "./pipeline-budget.js";
import { getRegistryTool } from "./tool-registry.js";

describe("pipelineOpensDelegations", () => {
	it("is false for an ordinary source → transform → sink pipeline", () => {
		// The common case, and the reason the definition decides: opening a pool here would put
		// three D1 operations and a permanent unused row on every tick of a 5-minute sweep.
		expect(pipelineOpensDelegations({ steps: [{ tool: "geocode" }, { tool: "map" }, { tool: "dedupe_upsert" }] })).toBe(false);
	});

	it("is true when a step delegates to another instance", () => {
		expect(pipelineOpensDelegations({ steps: [{ tool: "subordinate_status" }, { tool: "delegate_goal" }] })).toBe(true);
	});

	it("is true when a step hands work to the agent's own executor", () => {
		// `start_work` opens a pool too. From chat that IS the root; from a pipeline step it is the
		// same per-call pool one verb over.
		expect(pipelineOpensDelegations({ steps: [{ tool: "start_work" }] })).toBe(true);
	});

	it("survives a malformed definition rather than throwing mid-kick", () => {
		expect(pipelineOpensDelegations({ steps: [] })).toBe(false);
		expect(pipelineOpensDelegations({ steps: [{ tool: undefined as unknown as string }] })).toBe(false);
	});
});

describe("BUDGET_OPENING_TOOLS", () => {
	it("names only tools that actually exist in the registry", () => {
		for (const name of BUDGET_OPENING_TOOLS) expect(getRegistryTool(name), name).toBeTruthy();
	});

	/**
	 * The guard that keeps the set honest. "Opens a delegation pool" is a property of a handler's
	 * BODY — no registry field states it — so the set cannot be derived. What can be checked is
	 * where `openBudget` is called from: a fourth call site means someone added a way to open a
	 * tree, and they have to come here and decide whether a pipeline step can reach it.
	 *
	 * Getting it wrong is deliberately benign (a missed tool falls back to `openBudget`, which is
	 * exactly today's behaviour), so this fails loudly rather than silently over-blocking.
	 */
	it("has a call site for every place that opens a pool", () => {
		const SRC = resolve(__dirname, "..");
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir)) {
				const p = join(dir, entry);
				if (statSync(p).isDirectory()) walk(p);
				else if (/\.ts$/.test(entry) && !/\.test\.ts$/.test(entry)) files.push(p);
			}
		};
		walk(SRC);
		// Comment lines are stripped first: `agent-think.ts` explains this exact fallback in prose,
		// and a guard that counted the explanation as a call site would train the reader to ignore it.
		const code = (f: string) =>
			readFileSync(f, "utf8")
				.split("\n")
				.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
				.join("\n");
		const callers = files
			.filter((f) => /\bopenBudget\s*\(/.test(code(f)))
			.map((f) => relative(SRC, f).replace(/\\/g, "/"))
			.sort();
		expect(callers).toEqual([
			// The definition itself.
			"lib/delegation-budget-store.ts",
			// `delegate_goal` → another instance's brain. Inherits when it can (#382).
			"lib/delegate-instance.ts",
			// One pool per pipeline run — this module's whole reason for existing.
			"lib/pipeline-run-start.ts",
			// `start_work` → the agent's own executor. Inherits when it can (#382).
			"lib/tool-registry.ts",
			// `POST /v1/instances/:id/loop` — the human pressing Loop is always a root.
			"routes/tools.ts",
			// The objective queue's drain (#788), which starts a queued follow-up the moment the
			// run it was waiting behind ends. A NEW autonomous entry point, so it admits separately:
			// inheriting the finished run's pool would let one `coding_loop_start` open a budget an
			// unbounded chain of follow-ups then draws on. A root, so depth 0 — the queue is the
			// owner's, not a subordinate's.
			"lib/objective-queue-start.ts",
			// A ticket's OWN pool (#865), opened on its first run and drawn on by every run after —
			// the ticket queue (#864) starts runs against it instead of opening a pool per run, so a
			// re-queued ticket does not get a fresh allowance each time. A root, so depth 0.
			"lib/ticket-budget.ts",
			// `POST …/coding/sessions/:id/run` — handing one named session to the Pilot is the
			// same commitment as pressing Loop, through a narrower door. A root, so depth 0 (#502).
			// Moved out of `routes/coding.ts` with the #775 split; `/run` is a drive route.
			"routes/coding-drive.ts",
			// A `web.extract` run (#1754) — an outside app's lookup is a root with its own pool,
			// unattended, so it draws on the account ceiling like an application does.
			"lib/web-extract/start.ts",
			// `startJobApply` — every application is a root and every application is unattended,
			// so unlike the Pilot there is no human-is-watching path to leave unpooled (#516).
			"routes/instances-apply.ts",
			// `POST …/loop/:runId/continue` (#806) — carrying a stopped run's objective onto a new
			// run. A NEW pool, deliberately: the stopped run's is spent, and inheriting an unspent
			// one would let a single admission fund an unbounded chain of continues — the same
			// argument the objective queue's drain makes above. A root, so depth 0; the button is
			// the owner's.
			"routes/loop-continue-routes.ts",
			// The #968 wake-up — a terminal `run.finished` / `run.stalled` routed onto a connection
			// whose action is `start_loop`, starting the receiving agent's next turn. A NEW pool and a
			// root at depth 0, for the reason the objective queue and `/continue` give above: the
			// finished run's pool is spent, and inheriting it would let one admission fund an
			// unbounded chain of wake-ups — each of which is itself a run that ends and can wake
			// something else. Bounded instead by the account ceilings a root pool is subject to, by
			// the outbox's attempt cap, and by the refusal to wake an agent for its own run.
			"lib/run-wake-start.ts",
		].sort());
	});
});
