/** #1772: the owner-triggered move of the legacy PAGS applications into Jobs and CV, over the real schema and a fake Jobs and CV. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realSchemaD1, seedTenant, type RealSchemaD1 } from "../d1-sqlite.js";
import { shapedOutcome } from "../__tests__/jobs-contract.js";
import type { Env } from "../../types.js";

type Row = Record<string, unknown>;
type Out = { ok: true; data?: unknown } | { ok: false; reason: "failed" | "no_grant" | "not_connected"; detail: string };
const calls: Array<{ app: "jobs" | "cv"; tool: string; args: Row }> = [];
let jobs: Row[];
let cv: Row[];
let granted: boolean;
let failTool: string | null;
let corruptCv: boolean;
let nextId: number;

vi.mock("../jobs-app.js", async (orig) => ({
	...(await orig<typeof import("../jobs-app.js")>()),
	appAccountProblem: async () => null,
	callAppTool: async (_env: unknown, _who: unknown, url: string, tool: string, args: Row): Promise<Out> => {
		const app = url.endsWith("/cv") ? "cv" : "jobs";
		calls.push({ app, tool, args });
		if (tool === failTool) return { ok: false, reason: "failed", detail: `${tool} is down` };
		if (tool === "get_my_application") return shapedOutcome(app, tool, args, { ok: true, data: jobs.filter((j) => (args.external_id ? j.external_id === args.external_id : j.id === args.application_id)) });
		if (tool === "upsert_application") {
			const found = jobs.find((j) => (args.application_id ? j.id === args.application_id : j.external_id === args.external_id));
			const row = found ?? { id: `jobs-${nextId++}`, external_id: args.external_id };
			Object.assign(row, args);
			if (!found) jobs.push(row);
			return shapedOutcome(app, tool, args, { ok: true, data: [row] });
		}
		if (tool === "save_document") {
			cv = cv.filter((d) => !(d.external_id === args.external_id && d.kind === args.kind));
			cv.push({ ...args, content_md: corruptCv ? `${args.content_md}!` : args.content_md });
			return shapedOutcome(app, tool, args, { ok: true, data: [{ id: `doc-${cv.length}` }] });
		}
		if (tool === "get_document") return shapedOutcome(app, tool, args, { ok: true, data: cv.filter((d) => d.external_id === args.external_id) });
		if (tool === "raise_decision") return shapedOutcome(app, tool, args, { ok: true, data: [{ id: `dec-${args.dedupe_key}` }] });
		return { ok: false, reason: "failed", detail: `unexpected ${tool}` };
	},
}));
vi.mock("../mcp-consent.js", async (orig) => ({ ...(await orig<typeof import("../mcp-consent.js")>()), hasMcpConsent: async () => granted }));
vi.mock("../local-artifact/cloud-documents.js", () => ({
	loadCloudDocuments: async () => [
		{ role: "resume", contentBase64: btoa("# Resume\nBuilt things.") },
		{ role: "cover_letter", contentBase64: btoa("Dear team,") },
	],
}));

const { migrateLegacyApplications, legacyApplicationCount, JOBS_BOARD_URL } = await import("./legacy-migration.js");

let d1: RealSchemaD1;
let env: Env;
const who = { userId: "u1", instanceId: "tailor" };
const T = 1_700_000_000_000;
const artifact = (kind: string) => JSON.stringify({ kind, path: `~/jobs/applications/a/${kind}.md`, sha256: "a".repeat(64), bytes: 9 });

function legacy(id: string, over: { status?: string; docs?: boolean; blockQuestions?: string[]; run?: boolean } = {}) {
	const lead = JSON.stringify({ eventId: `e-${id}`, leadUrl: `https://jobs.example.com/${id}`, lead: { title: `Role ${id}`, company: "Acme", location: "Melbourne" } });
	d1.exec(
		`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, status, lead, resume_artifact, cover_letter_artifact, block_questions, created_at, updated_at)
		 VALUES ('${id}', 'tailor', 'u1', 'scout', '${id}', 1, 'k-${id}', '${over.status ?? "awaiting_review"}', '${lead.replace(/'/g, "''")}', ${over.docs === false ? "NULL" : `'${artifact("resume")}'`}, ${over.docs === false ? "NULL" : `'${artifact("cover_letter")}'`}, ${over.blockQuestions ? `'${JSON.stringify(over.blockQuestions)}'` : "NULL"}, ${T}, ${T})`,
	);
	if (over.run) d1.exec(`INSERT INTO local_artifact_runs (id, instance_id, user_id, application_id, request_id, status, policy, created_at, updated_at) VALUES ('run-${id}', 'tailor', 'u1', '${id}', 'req-${id}', 'completed', '{}', ${T}, ${T})`);
}
const left = async () => (await d1.DB.prepare("SELECT id, jobs_application_id AS jid, status FROM job_applications ORDER BY id").all<{ id: string; jid: string | null; status: string }>()).results;
const writes = () => calls.filter((c) => ["upsert_application", "save_document", "raise_decision"].includes(c.tool));

beforeEach(() => {
	calls.length = 0;
	jobs = [];
	cv = [];
	granted = true;
	failTool = null;
	corruptCv = false;
	nextId = 1;
	d1 = realSchemaD1();
	seedTenant(d1, { userId: "u1", instanceIds: ["tailor"] });
	env = { DB: d1.DB } as unknown as Env;
});
afterEach(() => d1.close());

describe("migrateLegacyApplications (#1772)", () => {
	it("a dry run lists what would move and writes nothing anywhere", async () => {
		legacy("a1");
		legacy("a2", { docs: false, status: "blocked", blockQuestions: ["Do you hold a work visa?"] });
		const report = await migrateLegacyApplications(env, who, { dryRun: true });
		expect(report).toMatchObject({ dryRun: true, found: 2, missingGrants: [], migrated: 0, board: JOBS_BOARD_URL });
		expect(report.applications.map((a) => [a.legacyId, a.outcome, a.jobsStatus, a.documents, a.questions])).toEqual([
			["a1", "would_migrate", "awaiting_review", ["resume", "cover_letter"], 0],
			["a2", "would_migrate", "blocked", [], 1],
		]);
		expect(writes()).toEqual([]);
		expect(await legacyApplicationCount(env, "u1")).toBe(2);
	});

	it("moves an application, its documents and its question, reads them back, and only then deletes the PAGS row", async () => {
		legacy("a1", { blockQuestions: ["Notice period?"], status: "blocked" });
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report).toMatchObject({ migrated: 1, kept: 0, failed: 0 });
		expect(report.applications[0]).toMatchObject({ outcome: "migrated", legacyRow: "deleted", jobsApplicationId: "jobs-1", link: "https://jobs.proappstore.online/#/applications/jobs-1" });
		expect(jobs[0]).toMatchObject({ external_id: "a1", title: "Role a1", company_name: "Acme", status: "blocked", source_url: "https://jobs.example.com/a1" });
		expect(cv.map((d) => [d.external_id, d.kind, d.content_md])).toEqual([["jobs-1", "resume", "# Resume\nBuilt things."], ["jobs-1", "cover_letter", "Dear team,"]]);
		expect(calls.filter((c) => c.tool === "raise_decision").map((c) => [c.args.application_id, c.args.kind, c.args.title])).toEqual([["jobs-1", "question", "Notice period?"]]);
		expect(await left()).toEqual([]);
	});

	it("never submits and never touches an auto-submit policy", async () => {
		legacy("a1");
		await migrateLegacyApplications(env, who, { dryRun: false });
		const tools = new Set(calls.map((c) => c.tool));
		expect([...tools].sort()).toEqual(["get_document", "get_my_application", "save_document", "upsert_application"]);
		expect(jobs[0].status).toBe("awaiting_review");
	});

	it("is idempotent: a second run finds nothing, and a repeat after a crash reuses the Jobs application", async () => {
		legacy("a1");
		await migrateLegacyApplications(env, who, { dryRun: false });
		expect((await migrateLegacyApplications(env, who, { dryRun: false })).found).toBe(0);
		legacy("a1b");
		jobs.push({ id: "jobs-existing", external_id: "a1b", status: "submitted" });
		await migrateLegacyApplications(env, who, { dryRun: false });
		expect(jobs.filter((j) => j.external_id === "a1b")).toHaveLength(1);
		expect(jobs.find((j) => j.external_id === "a1b")?.status).toBe("submitted");
	});

	it("keeps the PAGS row when a CV document does not read back as saved", async () => {
		legacy("a1");
		corruptCv = true;
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report).toMatchObject({ migrated: 0, failed: 1 });
		expect(report.applications[0].reason).toMatch(/Read-back/);
		expect((await left()).map((r) => r.id)).toEqual(["a1"]);
	});

	it.each(["upsert_application", "save_document", "raise_decision"])("a failing %s leaves the PAGS row whole", async (tool) => {
		legacy("a1", { blockQuestions: ["Q?"], status: "blocked" });
		failTool = tool;
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report.failed).toBe(1);
		expect(report.applications[0].reason).toContain(`${tool}`);
		expect((await left()).map((r) => r.id)).toEqual(["a1"]);
	});

	it("without the grants a real run starts nothing, names what is missing, and keeps everything", async () => {
		legacy("a1");
		granted = false;
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report.missingGrants).toContain("mcp.upsert_application".replace("mcp", "jobs"));
		expect(report).toMatchObject({ migrated: 0, failed: 1 });
		expect(calls).toEqual([]);
		expect((await left()).map((r) => r.id)).toEqual(["a1"]);
	});

	it("a row that still has tailoring runs is emptied and keeps one opaque Jobs reference, never deleted", async () => {
		legacy("a1", { run: true });
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report.applications[0]).toMatchObject({ outcome: "migrated", legacyRow: "emptied" });
		expect(await left()).toEqual([{ id: "a1", jid: "jobs-1", status: "archived" }]);
		const row = await d1.DB.prepare("SELECT lead, resume_artifact FROM job_applications WHERE id = 'a1'").first<{ lead: string; resume_artifact: string | null }>();
		expect(row).toEqual({ lead: "{}", resume_artifact: null });
		expect(await legacyApplicationCount(env, "u1")).toBe(0);
		expect((await d1.DB.prepare("SELECT COUNT(*) AS n FROM local_artifact_runs").first<{ n: number }>())?.n).toBe(1);
	});

	it("only the caller's own applications move", async () => {
		legacy("a1");
		d1.exec(`INSERT INTO users (id, github_login) VALUES ('u2', 'u2')`);
		d1.exec(`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, lead, created_at, updated_at) VALUES ('theirs', 'tailor', 'u2', 'scout', 'l', 1, 'kx', '{}', ${T}, ${T})`);
		const report = await migrateLegacyApplications(env, who, { dryRun: false });
		expect(report.found).toBe(1);
		expect((await left()).map((r) => r.id)).toEqual(["theirs"]);
	});
});
