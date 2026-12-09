/** #1770: the Scout's kept leads become Jobs applications (status new, idempotent), and job_leads is a capped de-dupe cache. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APPLICATION_SYNC_BUDGET, JOB_LEADS_CACHE_CAP, syncScoutApplications as sync, toApplicationFields as fields, type PushHelpers } from "../jobs-applications.js";
import { failed, NOT_PUSHED_STATUSES, stamp, toJobsLead } from "../jobs-push.js";
import type { Env } from "../../../types.js";

type Out = { ok: true; data?: unknown } | { ok: false; reason: "failed" | "no_grant"; detail: string };
const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
let answer: (tool: string, args: Record<string, unknown>) => Out;
import { shapedOutcome } from "../../__tests__/jobs-contract.js";
vi.mock("../../jobs-app.js", async (importOriginal) => ({
	appRows: (await importOriginal<typeof import("../../jobs-app.js")>()).appRows,
	callJobsTool: async (_env: unknown, _who: unknown, tool: string, args: Record<string, unknown>) => {
		calls.push({ tool, args });
		return shapedOutcome("jobs", tool, args, answer(tool, args));
	},
}));
vi.mock("../../events.js", () => ({ logEvent: async () => undefined }));

const who = { userId: "u1", instanceId: "scout" };
const helpers: PushHelpers = { toJobsLead: (d) => toJobsLead(d), stamp, failed, notPushed: NOT_PUSHED_STATUSES };
const syncScoutApplications = (e: Env, w: typeof who, r: Parameters<typeof sync>[2], prune: boolean) => sync(e, w, r, prune, helpers);
const toApplicationFields = (d: Record<string, unknown>) => fields(d, helpers.toJobsLead);
let stamps: Array<{ id: string; data: Record<string, unknown> }>;
let deleted: string[];
const env = {
	AGENT: {
		idFromName: (n: string) => n,
		get: () => ({
			fetch: async (req: Request) => {
				const id = decodeURIComponent(new URL(req.url).pathname.split("/").pop() ?? "");
				if (req.method === "DELETE") deleted.push(id);
				if (req.method === "PUT") stamps.push({ id, data: ((await req.json()) as { data: Record<string, unknown> }).data });
				return Response.json({});
			},
		}),
	},
} as unknown as Env;
const lead = (n: number, extra: Record<string, unknown> = {}): { id: string; data: Record<string, unknown> } => ({ id: `lead-${n}`, data: { url: `https://jobs.example.com/job/${n}`, title: `Engineer ${n}`, company: "Acme", status: "new", source_domain: "jobs.example.com", ...extra } });
const upserts = () => calls.filter((c) => c.tool === "upsert_application");

beforeEach(() => {
	calls.length = 0;
	stamps = [];
	deleted = [];
	answer = (tool) => (tool === "find_my_application" ? { ok: true, data: [{ applied: 0, matches: "[]", on_site: "[]" }] } : { ok: true, data: [{ id: "app-1", status: "new", version: 1 }] });
});

describe("Scout leads as Jobs applications", () => {
	it("creates the application once, status new, keyed by the lead id, and stamps the lead", async () => {
		const l = lead(1);
		const out = await syncScoutApplications(env, who, [l], false);
		expect(out).toEqual({ created: 1, reason: null });
		expect(calls.map((c) => c.tool)).toEqual(["find_my_application", "upsert_application"]);
		expect(upserts()[0].args).toMatchObject({ external_id: "lead-1", lead_external_id: "lead-1", status: "new", agent_label: "pags-scout", title: "Engineer 1", company_name: "Acme", source_url: "https://jobs.example.com/job/1" });
		expect(l.data).toMatchObject({ jobs_application_id: "app-1" });
		// idempotent: a second pass over the stamped lead calls nothing
		calls.length = 0;
		await syncScoutApplications(env, who, [l], false);
		expect(calls).toEqual([]);
	});

	it("adopts an application the owner or another AI already has, without creating a second", async () => {
		answer = (tool) => (tool === "find_my_application" ? { ok: true, data: [{ applied: 0, matches: JSON.stringify([{ id: "theirs", status: "apply_requested" }]) }] } : { ok: true });
		const l = lead(2);
		await syncScoutApplications(env, who, [l], false);
		expect(upserts()).toEqual([]);
		expect(l.data.jobs_application_id).toBe("theirs");
	});

	it("does not create an application for a posting already applied to on the site", async () => {
		answer = (tool) => (tool === "find_my_application" ? { ok: true, data: [{ applied: 1, matches: "[]" }] } : { ok: true });
		const l = lead(3);
		await syncScoutApplications(env, who, [l], false);
		expect(upserts()).toEqual([]);
		expect(l.data.jobs_application_id).toBe("applied");
	});

	it("later sends only the changed posting facts, never the status", async () => {
		const l = lead(4);
		await syncScoutApplications(env, who, [l], false);
		calls.length = 0;
		l.data.verification = { original: "external", original_url: "https://careers.acme.example/jobs/4" };
		await syncScoutApplications(env, who, [l], false);
		expect(upserts()).toHaveLength(1);
		expect(upserts()[0].args).toMatchObject({ application_id: "app-1", original_url: "https://careers.acme.example/jobs/4" });
		expect(upserts()[0].args).not.toHaveProperty("status");
	});

	it("skips leads the owner or the verifier already said no to, and expired postings", async () => {
		await syncScoutApplications(env, who, [lead(5, { status: "skipped" }), lead(6, { verification: { state: "unavailable" } })], false);
		expect(calls).toEqual([]);
	});

	it("a missing grant stops the pass quietly and leaves the leads unstamped for the next one", async () => {
		answer = () => ({ ok: false, reason: "no_grant", detail: "no grant" });
		const leads = [lead(7), lead(8)];
		expect(await syncScoutApplications(env, who, leads, false)).toEqual({ created: 0, reason: "no_grant" });
		expect(calls).toHaveLength(1);
		expect(leads.every((l) => l.data.jobs_application_id === undefined)).toBe(true);
	});

	it("a refused upsert (no row back) writes nothing and is retried", async () => {
		answer = (tool) => (tool === "find_my_application" ? { ok: true, data: [{ applied: 0, matches: "[]" }] } : { ok: true, data: "No results found." });
		const l = lead(9);
		await syncScoutApplications(env, who, [l], false);
		expect(l.data.jobs_application_id).toBeUndefined();
	});

	it("bounds a pass to the budget", async () => {
		const leads = Array.from({ length: APPLICATION_SYNC_BUDGET + 5 }, (_, i) => lead(100 + i));
		await syncScoutApplications(env, who, leads, false);
		expect(upserts()).toHaveLength(APPLICATION_SYNC_BUDGET);
	});

	it("keeps only the newest cap of mirrored, no-longer-in-play leads; unmirrored and in-play leads are never dropped", async () => {
		const mirrored = Array.from({ length: JOB_LEADS_CACHE_CAP + 3 }, (_, i) => lead(1000 + i, { jobs_application_id: `a${i}`, jobs_application_at: i + 1, jobs_application_key: "{}" }));
		const inPlay = lead(2000, { status: "apply_requested", jobs_application_id: "x", jobs_application_at: 0 });
		const unmirrored = lead(2001);
		await syncScoutApplications(env, who, [...mirrored, inPlay, unmirrored], true);
		expect(deleted.sort()).toEqual(["lead-1000", "lead-1001", "lead-1002"]);
	});

	it("never prunes on a single-lead pass", async () => {
		const mirrored = Array.from({ length: JOB_LEADS_CACHE_CAP + 3 }, (_, i) => lead(1000 + i, { jobs_application_id: `a${i}`, jobs_application_at: i + 1, jobs_application_key: "{}" }));
		await syncScoutApplications(env, who, mirrored, false);
		expect(deleted).toEqual([]);
	});

	it("maps a lead's fields: the found original and location", () => {
		expect(toApplicationFields({ url: "https://seek.com.au/job/1", title: "Data Analyst - Melbourne, VIC, AU", company: "Foo", source_domain: "www.seek.com.au", verification: { original: "external", original_url: "https://foo.example/careers/1" } })).toEqual({ title: "Data Analyst", company_name: "Foo", location: "Melbourne, VIC, AU", source: "seek.com.au", source_url: "https://seek.com.au/job/1", original_url: "https://foo.example/careers/1" });
	});
});
