/**
 * #1740 — a newly opened GitHub issue wakes the idle coders bound to its repository, through the signed App webhook and the picker that
 * already exists. Everything is synthetic: the issue list GitHub would return, the queue kick, the notification and the comment are fakes;
 * the route, the signature check, the SQL that finds the coders, the picker, the admission claim and every gate are the real ones, over
 * the real schema. No real issue is read and no real coder's preferences are touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { wake } = vi.hoisted(() => ({ wake: vi.fn() }));
// `wakeIdleCoder` is what a finished run and this event both call. It is replaced ONLY so the picker below reads a synthetic issue list
// instead of GitHub; the picker it runs is the real `runAutoPickup`.
vi.mock("./auto-pickup.js", async () => {
	const actual = await vi.importActual<typeof import("./auto-pickup.js")>("./auto-pickup.js");
	return { ...actual, wakeIdleCoder: (...a: unknown[]) => wake(...a) };
});

import { githubRoutes } from "../routes/github.js";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "./d1-sqlite.js";
import { type AutoPickupDeps, runAutoPickup, setAutoPickup, sweepAutoPickup } from "./auto-pickup.js";
import { ISSUE_WAKE_LIMIT, codersForIssueEvent, wakeCodersOnIssueOpened } from "./issue-opened-wake.js";
import type { IssueSummary } from "./github-issues.js";
import type { Env } from "../types.js";

const SECRET = "whsec-1740";
const INSTALL = 4242;
const issue = (number: number, labels: string[] = []): IssueSummary => ({ number, title: `issue ${number}`, state: "open", labels, assignees: [], comments: 0, updatedAt: "", url: "" });

let d1: RealSchemaD1;
let env: Env;
let open: IssueSummary[];
let kicked: string[];

const deps = (): AutoPickupDeps => ({
	listOpenIssues: async () => ({ issues: open, unreadable: false }),
	postComment: async () => true,
	notify: async () => undefined,
	startQueued: async (repoId) => void kicked.push(repoId),
});
const pending = () => d1.sqlite.prepare("SELECT id, objective, metadata FROM instance_objective_queue WHERE status = 'pending' AND instance_id = 'coder'").all() as Array<{ id: string; objective: string; metadata: string | null }>;
const autoEntries = () => pending().filter((e) => (e.metadata ?? "").includes("autoPickup"));
const wakeEvents = () => d1.sqlite.prepare("SELECT instance_id, message FROM agent_events WHERE event = 'auto_pickup.issue_opened_wake' ORDER BY id").all() as Array<{ instance_id: string; message: string }>;

const enc = new TextEncoder();
async function sign(body: string, secret = SECRET): Promise<string> {
	const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
	return `sha256=${Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** One delivery to the real route, as GitHub would send it. */
async function deliver(event: string, payload: Record<string, unknown>, opts: { secret?: string } = {}): Promise<Response> {
	const body = JSON.stringify(payload);
	return githubRoutes.request("/webhook", { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": await sign(body, opts.secret), "content-type": "application/json" }, body }, env);
}
const opened = (over: Record<string, unknown> = {}) => ({
	action: "opened",
	issue: { number: 77, title: "SECRET TITLE that must not be logged", body: "SECRET BODY that must not be logged" },
	repository: { full_name: "acme/app" },
	installation: { id: INSTALL },
	...over,
});

beforeEach(async () => {
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["coder"] });
	d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, github_repo) VALUES ('r1', 'coder', 'u1', 'app', 'acme/app')`);
	d1.exec(`INSERT INTO github_installations (id, user_id, installation_id, account_login) VALUES ('gi1', 'u1', ${INSTALL}, 'acme')`);
	env = { DB: d1.DB, GITHUB_WEBHOOK_SECRET: SECRET } as unknown as Env;
	open = [issue(9, ["P1", "bug"]), issue(3, ["P3"])];
	kicked = [];
	wake.mockReset();
	wake.mockImplementation(async (e: Env, iid: string, uid: string) => {
		const r = await runAutoPickup(e, iid, uid, deps());
		return r.started ? `auto-pickup: started #${r.issue} in ${r.repo}` : `auto-pickup: ${r.reason}`;
	});
	await setAutoPickup(env, "coder", "u1", { enabled: true });
});
afterEach(() => d1.close());

describe("a new issue wakes an idle coder (#1740)", () => {
	it("with the switch on, nothing running and nothing queued, a newly opened issue starts work — without any other run finishing", async () => {
		expect((await deliver("issues", opened())).status).toBe(200);
		expect(wake).toHaveBeenCalledTimes(1);
		expect(kicked).toEqual(["r1"]);
		expect(autoEntries()).toHaveLength(1);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_loop_runs").get()).toEqual({ n: 0 });
	});

	it("the wake is a HINT, not a command: the picker chooses (the P1 bug), not the event's own issue number", async () => {
		await deliver("issues", opened({ issue: { number: 3, title: "t", body: "b" } }));
		const [entry] = autoEntries();
		expect(entry.objective).toContain("issue #9");
		expect(entry.objective).not.toContain("issue #3");
		expect(JSON.parse(entry.metadata as string)).toEqual({ autoPickup: { repo: "acme/app", issue: 9 } });
	});

	it("logs the trigger and the picker's answer — and never the issue's title or body", async () => {
		await deliver("issues", opened());
		const rows = wakeEvents();
		expect(rows).toHaveLength(1);
		expect(rows[0].instance_id).toBe("coder");
		expect(rows[0].message).toContain("acme/app");
		expect(rows[0].message).toContain("started #9");
		expect(JSON.stringify(rows)).not.toMatch(/SECRET/);
		// The picker's own log row for the start is the one it always writes.
		expect(d1.sqlite.prepare("SELECT outcome FROM auto_pickup_log WHERE instance_id = 'coder'").all()).toEqual([{ outcome: "started" }]);
	});

	it("an ineligible new issue (needs-human) starts nothing — the picker's own eligibility decides", async () => {
		open = [issue(1, ["needs-human", "P0"])];
		await deliver("issues", opened());
		expect(autoEntries()).toEqual([]);
		expect(kicked).toEqual([]);
	});
});

describe("who may be woken (#1740)", () => {
	it("the switch OFF: no wake at all", async () => {
		await setAutoPickup(env, "coder", "u1", { enabled: false });
		await deliver("issues", opened());
		expect(wake).not.toHaveBeenCalled();
		expect(pending()).toEqual([]);
	});

	it("a repository nobody has bound wakes nobody; the match is case-insensitive", async () => {
		await deliver("issues", opened({ repository: { full_name: "acme/other" } }));
		expect(wake).not.toHaveBeenCalled();
		await deliver("issues", opened({ repository: { full_name: "ACME/App" } }));
		expect(wake).toHaveBeenCalledTimes(1);
	});

	it("an installation this user is not bound to wakes nobody, whatever repo it names", async () => {
		await deliver("issues", opened({ installation: { id: 9999 } }));
		await deliver("issues", opened({ installation: undefined }));
		await deliver("issues", opened({ installation: { id: "4242" } }));
		expect(wake).not.toHaveBeenCalled();
	});

	it("the binding must be for THIS repository's owner: the same installation id on another account's repo does not match", async () => {
		d1.exec(`UPDATE github_installations SET account_login = 'someone-else' WHERE id = 'gi1'`);
		await deliver("issues", opened());
		expect(wake).not.toHaveBeenCalled();
	});

	it("another tenant's coder on the same repo, with no binding for this installation, is NOT woken — only the bound one is", async () => {
		seedTenant(d1, { userId: "u2", instanceIds: ["intruder"] });
		d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, github_repo) VALUES ('r2', 'intruder', 'u2', 'app', 'acme/app')`);
		await setAutoPickup(env, "intruder", "u2", { enabled: true });
		await deliver("issues", opened());
		expect(wake.mock.calls.map((c) => c[1])).toEqual(["coder"]);
	});

	it("a paused or inactive instance is not woken", async () => {
		d1.exec(`UPDATE agent_instances SET status = 'paused' WHERE id = 'coder'`);
		await deliver("issues", opened());
		expect(wake).not.toHaveBeenCalled();
	});

	it("only `opened` wakes: edited, closed, labeled and a pull-request-free `ping` do not", async () => {
		for (const action of ["edited", "closed", "labeled", "reopened", "assigned"]) await deliver("issues", opened({ action }));
		await deliver("ping", { zen: "keep it logically awesome" });
		await deliver("push", opened());
		expect(wake).not.toHaveBeenCalled();
	});

	it("an unsigned or wrongly signed delivery is refused and wakes nobody", async () => {
		expect((await deliver("issues", opened(), { secret: "not-the-secret" })).status).toBe(401);
		const body = JSON.stringify(opened());
		const bare = await githubRoutes.request("/webhook", { method: "POST", headers: { "x-github-event": "issues" }, body }, env);
		expect(bare.status).toBe(401);
		const noSecret = await githubRoutes.request("/webhook", { method: "POST", headers: { "x-github-event": "issues", "x-hub-signature-256": await sign(body) }, body }, { DB: d1.DB } as unknown as Env);
		expect(noSecret.status).toBe(503);
		expect(wake).not.toHaveBeenCalled();
	});

	it("a malformed payload is a 400 and a malformed repository name is ignored", async () => {
		const body = "{not json";
		const res = await githubRoutes.request("/webhook", { method: "POST", headers: { "x-github-event": "issues", "x-hub-signature-256": await sign(body) }, body }, env);
		expect(res.status).toBe(400);
		await deliver("issues", opened({ repository: { full_name: "no-slash" } }));
		await deliver("issues", opened({ repository: { full_name: "a/b/c" } }));
		expect(wake).not.toHaveBeenCalled();
	});

	it("a delivery wakes at most ISSUE_WAKE_LIMIT coders; the sweep reaches the rest", async () => {
		for (let i = 0; i < ISSUE_WAKE_LIMIT + 5; i++) {
			const id = `c${i}`;
			d1.exec(`INSERT INTO agent_instances (id, agent_id, user_id, config) VALUES ('${id}', 'agent-1', 'u1', '{"autoPickup":{"enabled":true}}')`);
			d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, github_repo) VALUES ('rc${i}', '${id}', 'u1', 'app', 'acme/app')`);
		}
		expect(await codersForIssueEvent(env, "acme/app", INSTALL)).toHaveLength(ISSUE_WAKE_LIMIT);
	});
});

describe("the picker's own guards still decide (#1740)", () => {
	it("EXPLICIT QUEUE FIRST: a coder with explicitly queued work is not given a second job, and the queued entry is untouched", async () => {
		d1.exec(`INSERT INTO instance_objective_queue (id, instance_id, repo_id, user_id, objective, status, created_at) VALUES ('explicit', 'coder', 'r1', 'u1', 'the owner asked for this first', 'pending', 1)`);
		await deliver("issues", opened());
		expect(wake).toHaveBeenCalledTimes(1);
		expect(autoEntries()).toEqual([]);
		expect(pending().map((e) => e.id)).toEqual(["explicit"]);
		expect(kicked).toEqual([]);
		expect(wakeEvents()[0].message).toContain("queued or running work");
	});

	it("A BUSY coder is never interrupted: a running run means no pickup", async () => {
		d1.exec(`INSERT INTO agent_loop_runs (run_id, user_id, instance_id, objective, status, max_iterations, started_at) VALUES ('busy', 'u1', 'coder', 'x', 'running', 10, 1)`);
		await deliver("issues", opened());
		expect(autoEntries()).toEqual([]);
		expect(kicked).toEqual([]);
		expect(d1.sqlite.prepare("SELECT status FROM agent_loop_runs WHERE run_id = 'busy'").get()).toEqual({ status: "running" });
	});

	it("the daily cap still applies: a coder at its limit is not started by an event either", async () => {
		await setAutoPickup(env, "coder", "u1", { maxPerDay: 1 });
		d1.exec(`INSERT INTO auto_pickup_log (id, instance_id, user_id, repo, issue_number, outcome, detail, created_at) VALUES ('l1', 'coder', 'u1', 'acme/app', 5, 'started', 'earlier', ${Date.now() - 60_000})`);
		await deliver("issues", opened());
		expect(autoEntries()).toEqual([]);
		expect(wakeEvents()[0].message).toMatch(/daily cap/);
	});

	it("CONCURRENT and REPLAYED deliveries start the issue ONCE: one admitted entry and one `started` row, however often it is nudged", async () => {
		const results = await Promise.all([deliver("issues", opened()), deliver("issues", opened()), deliver("issues", opened())]);
		expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
		await deliver("issues", opened()); // GitHub redelivers
		expect(wake).toHaveBeenCalledTimes(4);
		expect(autoEntries()).toHaveLength(1);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM auto_pickup_log WHERE outcome = 'started'").get()).toEqual({ n: 1 });
		// A later wake that finds the entry an earlier one admitted nudges THAT entry again (#1315's recovery; the real queue claims it once) —
		// it never admits a second one, so every kick is for the one repo and the one entry.
		expect(new Set(kicked)).toEqual(new Set(["r1"]));
	});

	it("an overlapping FINISH wake and an event wake start it once between them", async () => {
		await Promise.all([runAutoPickup(env, "coder", "u1", deps()), deliver("issues", opened()), runAutoPickup(env, "coder", "u1", deps())]);
		expect(autoEntries()).toHaveLength(1);
		expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM auto_pickup_log WHERE outcome = 'started'").get()).toEqual({ n: 1 });
	});

	it("a simultaneous MANUAL queue and an event do not both start work on the coder", async () => {
		const manual = async () => d1.exec(`INSERT INTO instance_objective_queue (id, instance_id, repo_id, user_id, objective, status, created_at) VALUES ('manual', 'coder', 'r1', 'u1', 'queued by hand', 'pending', 1)`);
		await manual();
		await Promise.all([deliver("issues", opened()), deliver("issues", opened())]);
		expect(pending().map((e) => e.id)).toEqual(["manual"]);
	});
});

describe("the existing wakes are unchanged (#1740)", () => {
	it("the finish wake still starts the same issue the event would have — the same picker, the same outcome", async () => {
		const r = await runAutoPickup(env, "coder", "u1", deps());
		expect(r).toMatchObject({ started: true, repo: "acme/app", issue: 9 });
		expect(autoEntries()).toHaveLength(1);
	});

	it("the idle sweep still wakes an enabled idle coder, and leaves one that found nothing eligible alone for its recheck window", async () => {
		const woke: string[] = [];
		const sweepWake = async (_e: Env, iid: string) => {
			woke.push(iid);
			return "ok";
		};
		expect(await sweepAutoPickup(env, Date.now(), sweepWake)).toEqual({ woken: 1 });
		expect(woke).toEqual(["coder"]);
		d1.exec(`INSERT INTO auto_pickup_log (id, instance_id, user_id, repo, issue_number, outcome, detail, created_at) VALUES ('n1', 'coder', 'u1', NULL, NULL, 'none_eligible', 'none', ${Date.now()})`);
		woke.length = 0;
		expect(await sweepAutoPickup(env, Date.now(), sweepWake)).toEqual({ woken: 0 });
		// …which is the half-hour an event now shortcuts: it does not consult that recheck window.
		open = [issue(12, ["P1"])];
		await deliver("issues", opened());
		expect(autoEntries()).toHaveLength(1);
	});

	it("a workflow_run delivery is still handled by its own path and a non-matching one is acknowledged", async () => {
		const res = await deliver("workflow_run", { action: "completed", workflow_run: { head_sha: "a".repeat(40), status: "completed", conclusion: "success" }, repository: { full_name: "acme/app" } });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ received: true, ignored: "no parked run is waiting on this commit" });
		expect(wake).not.toHaveBeenCalled();
	});

	it("wakeCodersOnIssueOpened never throws: a wake that fails is reported and the other coders are still woken", async () => {
		seedTenant(d1, { userId: "u1", instanceIds: ["second"] });
		d1.exec(`UPDATE agent_instances SET config = '{"autoPickup":{"enabled":true}}' WHERE id = 'second'`);
		d1.exec(`INSERT INTO coding_repos (id, instance_id, user_id, name, github_repo) VALUES ('r9', 'second', 'u1', 'app', 'acme/app')`);
		const seen: string[] = [];
		const out = await wakeCodersOnIssueOpened(env, opened(), async (_e, iid) => {
			seen.push(iid);
			if (iid === "coder") throw new Error("boom");
			return "ok";
		});
		expect(seen.sort()).toEqual(["coder", "second"]);
		expect(out).toMatchObject({ woken: expect.arrayContaining([expect.objectContaining({ instanceId: "coder", result: "wake failed: boom" })]) });
	});
});
