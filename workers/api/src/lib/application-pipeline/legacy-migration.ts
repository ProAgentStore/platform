/**
 * Move the owner's remaining PAGS applications into the Jobs app, and retire the PAGS rows (#1772, epic #1768).
 *
 * PAGS holds agents, instances and runs only. An application is Jobs' record (proappstore-online/jobs#48-#51), its
 * documents are CV's, keyed by the Jobs application id. This is the one-off, owner-triggered, idempotent move of
 * whatever the legacy `job_applications` table still holds for one owner:
 *
 *   per application
 *     1. upsert_application   (Jobs; external_id = the PAGS application id, so a re-run finds the same row)
 *     2. save_document x kind (CV; external_id = the Jobs application id) from the exact stored PAGS documents
 *     3. upsert_application   (Jobs; the sha256 of the documents just saved)
 *     4. raise_decision       (Jobs; one per question still waiting on the owner, with a stable dedupe key)
 *     5. read both apps back  (the Jobs row and every CV document, hashed again)
 *     6. only when all of that matches: delete the PAGS rows
 *
 * It is made through the same grant path the pipeline uses (`callAppTool`: the per-instance MCP grant and the
 * owner's own MCP account), as ONE instance the owner names, so nothing here reads or holds a credential. A real run
 * is never silent: a dry run lists exactly what would move, and a missing grant is a named blocker, not a guess.
 * Nothing is submitted, and the auto-submit policy is not touched (it is the Jobs app's, owner-only).
 *
 * A row that still has tailoring runs cannot be deleted (`local_artifact_runs` references it), so it is emptied of
 * everything but its identity and keeps one opaque `jobs_application_id`. Run history is unaffected.
 */
import type { LegacyMigrationReport, MigratedApplication, } from "./legacy-migration-types.js";
import { sha256Hex } from "../../agent-storage-utils.js";
import type { Env } from "../../types.js";
import { appAccountProblem, callAppTool, CV_MCP_URL, JOBS_MCP_URL, jobsApplicationUrl } from "../jobs-app.js";
import { clipMarked } from "../clip-marked.js";
import { hasMcpConsent, normalizeMcpEndpoint } from "../mcp-consent.js";
import { PORTABLE_DOCUMENTS_MIN_CLI } from "../local-artifact/document-contract.js";
import { loadCloudDocuments } from "../local-artifact/cloud-documents.js";
import { cvProvenance } from "../local-artifact/cv-sources.js";
import type { LocalArtifactFile, LocalArtifactLead } from "../local-artifact/contract.js";
import { getOwnedApplication, getTailorRun, type JobApplication } from "../local-artifact/store.js";
import { callRows, text, type Rec } from "./jobs-tailor.js";

export const LEGACY_MIGRATION_CONFIRM = "migrate_legacy_applications";
export const MIGRATION_AGENT_LABEL = "pags-migration";
/** The pointer every retired application tool and board answers with. */
export const JOBS_BOARD_URL = "https://jobs.proappstore.online/#/applications";

const NEEDED_GRANTS: ReadonlyArray<readonly [string, string]> = [
	[JOBS_MCP_URL, "upsert_application"], [JOBS_MCP_URL, "get_my_application"], [JOBS_MCP_URL, "raise_decision"],
	[CV_MCP_URL, "save_document"], [CV_MCP_URL, "get_document"],
];
const MAX_QUESTIONS = 10;

/** What a PAGS application's status becomes in Jobs. A run that is gone is re-queued, never resumed. */
const JOBS_STATUS: Record<string, string> = {
	tailoring: "apply_requested", materials_ready: "materials_ready", filling: "materials_ready", awaiting_review: "awaiting_review",
	blocked: "blocked", failed: "failed", cancelled: "archived", submitted: "submitted", deferred: "deferred", archived: "archived",
};

export type { LegacyMigrationReport, MigratedApplication, MigrationOutcome } from "./legacy-migration-types.js";

type DocKind = "resume" | "cover_letter" | "answers";
interface Plan {
	app: JobApplication;
	title: string;
	company: string;
	url: string;
	jobsStatus: string;
	questions: string[];
	docs: Array<{ kind: DocKind; content: string; fileName?: string }>;
	/** The application has documents PAGS cannot copy (local files on the owner's machine): the row is kept. */
	localOnly: boolean;
}

const decode = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
const fileName = (f: LocalArtifactFile | null) => (f ? (f.cloud?.name ?? f.path.split(/[\\/]/).pop() ?? "") : "") || undefined;
const leadOf = (app: JobApplication): Partial<LocalArtifactLead> => (app.lead && typeof app.lead === "object" ? (app.lead as Partial<LocalArtifactLead>) : {});

/** The owner's answers for this application (latest per question), applied or not. */
async function ownerAnswers(env: Env, userId: string, applicationId: string): Promise<Array<{ question: string; answer: string }>> {
	const { results } = await env.DB.prepare("SELECT question, answer FROM owner_decisions WHERE user_id = ?1 AND scope = ?2 AND answered_at IS NOT NULL AND answer IS NOT NULL ORDER BY answered_at ASC, rowid ASC")
		.bind(userId, applicationId).all<{ question: string; answer: string }>();
	const latest = new Map<string, string>();
	for (const r of results ?? []) latest.set(r.question, r.answer);
	return [...latest].map(([question, answer]) => ({ question, answer }));
}

/** What still waits on the owner: the application's blocking questions and any unanswered question a run raised. */
async function openQuestions(env: Env, userId: string, app: JobApplication): Promise<string[]> {
	const { results } = await env.DB.prepare("SELECT question FROM owner_decisions WHERE user_id = ?1 AND scope = ?2 AND answered_at IS NULL ORDER BY asked_at ASC, rowid ASC").bind(userId, app.id).all<{ question: string }>();
	const all = [...(app.status === "blocked" ? app.blockQuestions : []), ...(results ?? []).map((r) => r.question)].map((q) => q.trim()).filter(Boolean);
	return [...new Set(all)].slice(0, MAX_QUESTIONS);
}

async function planFor(env: Env, userId: string, app: JobApplication): Promise<Plan> {
	const lead = leadOf(app);
	const title = lead.lead?.title?.trim() || "Untitled role";
	const company = lead.lead?.company?.trim() || "Unknown company";
	const url = (lead.leadUrl?.trim() || lead.lead?.url?.trim() || "");
	const hasArtifacts = Boolean(app.resumeArtifact || app.coverLetterArtifact);
	const loaded = hasArtifacts ? await loadCloudDocuments(env, userId, app, PORTABLE_DOCUMENTS_MIN_CLI) : undefined;
	const docText = (role: string) => { const d = loaded?.find((x) => x.role === role); return d ? decode(d.contentBase64) : undefined; };
	const resume = docText("resume");
	const coverLetter = docText("cover_letter");
	const answers = await ownerAnswers(env, userId, app.id);
	const docs: Plan["docs"] = [
		...(resume ? [{ kind: "resume" as const, content: resume, fileName: fileName(app.resumeArtifact) }] : []),
		...(coverLetter ? [{ kind: "cover_letter" as const, content: coverLetter, fileName: fileName(app.coverLetterArtifact) }] : []),
		...(answers.length ? [{ kind: "answers" as const, content: answers.map((a) => `**${a.question}**\n\n${a.answer}`).join("\n\n") }] : []),
	];
	const questions = await openQuestions(env, userId, app);
	// A submit that may have gone out is never reported as awaiting review: the owner checks the employer's site first.
	const unconfirmed = app.submitAttemptedAt !== null && !app.submittedAt;
	const jobsStatus = unconfirmed ? "blocked" : (JOBS_STATUS[app.status] ?? "blocked");
	return { app, title, company, url, jobsStatus, questions, docs, localOnly: hasArtifacts && loaded === undefined };
}

/** The legacy rows still holding this owner's business state: not yet moved, and not an emptied shell. */
async function legacyIds(env: Env, userId: string): Promise<string[]> {
	const { results } = await env.DB.prepare("SELECT id FROM job_applications WHERE user_id = ?1 AND jobs_application_id IS NULL ORDER BY created_at ASC, id ASC").bind(userId).all<{ id: string }>();
	return (results ?? []).map((r) => r.id);
}

export async function legacyApplicationCount(env: Env, userId: string): Promise<number> {
	return Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM job_applications WHERE user_id = ?1 AND jobs_application_id IS NULL").bind(userId).first<{ n: number }>().catch(() => null))?.n ?? 0);
}

async function missingGrants(env: Env, who: { userId: string; instanceId: string }): Promise<string[]> {
	const missing: string[] = [];
	for (const [url, tool] of NEEDED_GRANTS) if (!(await hasMcpConsent(env, who.instanceId, normalizeMcpEndpoint(url), tool))) missing.push(`${url.split("/").pop()}.${tool}`);
	if (missing.length) return missing;
	for (const [url, tool] of [[JOBS_MCP_URL, "upsert_application"], [CV_MCP_URL, "save_document"]] as const) {
		const problem = await appAccountProblem(env, who, url, tool);
		if (problem) missing.push(`${url.split("/").pop()}: ${problem.detail}`);
	}
	return missing;
}

const shaOf = (s: string) => sha256Hex(s);

/** Empty the legacy rows of one moved application; delete the application row unless its tailoring runs still reference it. */
async function retire(env: Env, userId: string, appId: string, jobsId: string): Promise<"deleted" | "emptied"> {
	const runs = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM local_artifact_runs WHERE application_id = ?1 AND user_id = ?2").bind(appId, userId).first<{ n: number }>())?.n ?? 0);
	const dependents = [
		env.DB.prepare("DELETE FROM application_documents WHERE application_id = ?1 AND user_id = ?2").bind(appId, userId),
		env.DB.prepare("DELETE FROM job_application_events WHERE application_id = ?1 AND user_id = ?2").bind(appId, userId),
		env.DB.prepare("DELETE FROM job_application_submit_authorizations WHERE application_id = ?1 AND user_id = ?2").bind(appId, userId),
		env.DB.prepare("DELETE FROM application_material_transfers WHERE source_application_id = ?1 AND user_id = ?2").bind(appId, userId),
		env.DB.prepare("DELETE FROM application_owner_assertions WHERE application_id = ?1 AND user_id = ?2").bind(appId, userId),
	];
	if (runs === 0) {
		await env.DB.batch([...dependents, env.DB.prepare("DELETE FROM job_applications WHERE id = ?1 AND user_id = ?2").bind(appId, userId)]);
		return "deleted";
	}
	await env.DB.batch([
		...dependents,
		env.DB.prepare(
			`UPDATE job_applications SET status = 'archived', lead = '{}', tailoring_run_id = NULL, resume_artifact = NULL, cover_letter_artifact = NULL, profile_version = NULL, generated_at = NULL,
			   block_reason = NULL, block_questions = NULL, ready_event = NULL, fill_run_id = NULL, submit_attempted_at = NULL, submitted_at = NULL, submitted_url = NULL, work_key = NULL,
			   archive_reason = NULL, archive_evidence = NULL, cv_synced_key = NULL, cv_sync_error = NULL, jobs_synced_key = NULL, jobs_sync_error = NULL, jobs_application_id = ?3
			 WHERE id = ?1 AND user_id = ?2`,
		).bind(appId, userId, jobsId),
	]);
	return "emptied";
}

/** Move one application. Never throws: a failure is the returned outcome, and the PAGS rows are left whole. */
async function moveOne(env: Env, who: { userId: string; instanceId: string }, plan: Plan, out: MigratedApplication): Promise<MigratedApplication> {
	const { app } = plan;
	const label = MIGRATION_AGENT_LABEL;
	const fail = (reason: string): MigratedApplication => ({ ...out, outcome: "failed", reason: clipMarked(reason, 400, { within: true }) });
	const submittedAt = app.submittedAt ? Date.parse(app.submittedAt) : NaN;
	const block = plan.jobsStatus === "blocked" && !plan.questions.length ? (app.submitAttemptedAt !== null && !app.submittedAt ? "submit_unconfirmed" : app.blockReason ?? "") : "";
	// A re-run finds the application by its PAGS id and never rewrites what the owner or another AI did to it since.
	const existing = callRows(await callAppTool(env, who, JOBS_MCP_URL, "get_my_application", { external_id: app.id }))[0] as Rec | undefined;
	let jobsId = text(existing?.id);
	if (!jobsId) {
		const first = await callAppTool(env, who, JOBS_MCP_URL, "upsert_application", {
			external_id: app.id, title: plan.title, company_name: plan.company, status: plan.jobsStatus, agent_label: label,
			...(leadOf(app).lead?.location ? { location: leadOf(app).lead?.location } : {}), ...(leadOf(app).lead?.source ? { source: leadOf(app).lead?.source } : {}),
			...(/^https?:\/\//.test(plan.url) ? { source_url: plan.url } : {}),
			...(block ? { block_reason: block } : {}),
			...(plan.jobsStatus === "submitted" && Number.isFinite(submittedAt) ? { submitted_at: submittedAt } : {}), ...(plan.jobsStatus === "submitted" && app.submittedUrl ? { submitted_url: app.submittedUrl } : {}),
		});
		if (!first.ok) return fail(`upsert_application: ${first.detail}`);
		jobsId = text(callRows(first).at(-1)?.id);
		if (!jobsId) return fail("upsert_application: Jobs refused the application (no row came back).");
	}
	const result: MigratedApplication = { ...out, jobsApplicationId: jobsId, link: jobsApplicationUrl(jobsId) };
	// Questions are raised for a new application, or one still where this move left it; an owner's later decision is not asked again.
	const raiseQuestions = !existing || [plan.jobsStatus, "blocked"].includes(text(existing.status));

	// A run built from the CV book records which revision and playbook produced these documents.
	const run = app.tailoringRunId ? await getTailorRun(env, app.instanceId, who.userId, app.tailoringRunId).catch(() => null) : null;
	const from = cvProvenance(run?.policy.uploadedSources);
	const common = {
		external_id: jobsId, company: plan.company, position: plan.title, generated_by: label,
		...(/^https?:\/\//.test(plan.url) ? { job_url: plan.url } : {}),
		...(from ? { book_revision: from.bookRevision, ...(from.playbookKind ? { playbook_kind: from.playbookKind } : {}), ...(from.region ? { region: from.region } : {}) } : {}),
	};
	const sent = new Map<DocKind, string>();
	for (const d of plan.docs) {
		const saved = await callAppTool(env, who, CV_MCP_URL, "save_document", { ...common, kind: d.kind, content_md: d.content, ...(d.fileName ? { file_name: d.fileName } : {}) });
		if (!saved.ok) return { ...fail(`save_document ${d.kind}: ${saved.detail}`), jobsApplicationId: jobsId, link: result.link };
		sent.set(d.kind, await shaOf(d.content));
	}
	const resumeSha = sent.get("resume");
	const coverSha = sent.get("cover_letter");
	if ((resumeSha && text(existing?.resume_sha256) !== resumeSha) || (coverSha && text(existing?.cover_letter_sha256) !== coverSha)) {
		const hashed = await callAppTool(env, who, JOBS_MCP_URL, "upsert_application", { application_id: jobsId, agent_label: label, ...(resumeSha ? { resume_sha256: resumeSha } : {}), ...(coverSha ? { cover_letter_sha256: coverSha } : {}) });
		if (!hashed.ok || !callRows(hashed).length) return { ...fail(`upsert_application (document hashes): ${hashed.ok ? "Jobs refused it" : hashed.detail}`), jobsApplicationId: jobsId, link: result.link };
	}
	for (const [i, question] of (raiseQuestions ? plan.questions : []).entries()) {
		const raised = await callAppTool(env, who, JOBS_MCP_URL, "raise_decision", {
			application_id: jobsId, kind: "question", title: clipMarked(question, 300, { within: true }), agent_label: label,
			dedupe_key: `pags-migration:${app.id}:${(await shaOf(question)).slice(0, 16)}`, context: `Carried over from the PAGS application ${app.id} (question ${i + 1} of ${plan.questions.length}).`,
		});
		if (!raised.ok || !callRows(raised).length) return { ...fail(`raise_decision: ${raised.ok ? "Jobs refused the question" : raised.detail}`), jobsApplicationId: jobsId, link: result.link };
	}

	// Read both apps back before anything is deleted.
	const row = callRows(await callAppTool(env, who, JOBS_MCP_URL, "get_my_application", { application_id: jobsId }))[0] as Rec | undefined;
	if (!row || text(row.external_id) !== app.id) return { ...fail("Read-back: Jobs does not return this application under its PAGS id."), jobsApplicationId: jobsId, link: result.link };
	if ((resumeSha && text(row.resume_sha256) !== resumeSha) || (coverSha && text(row.cover_letter_sha256) !== coverSha)) return { ...fail("Read-back: the document hashes Jobs holds differ from what was saved."), jobsApplicationId: jobsId, link: result.link };
	if (sent.size) {
		const stored = callRows(await callAppTool(env, who, CV_MCP_URL, "get_document", { external_id: jobsId }));
		for (const [kind, sha] of sent) {
			const doc = stored.find((d: Rec) => text(d.kind) === kind);
			if (!doc || typeof doc.content_md !== "string" || (await shaOf(doc.content_md)) !== sha) return { ...fail(`Read-back: CV does not hold the ${kind} as saved.`), jobsApplicationId: jobsId, link: result.link };
		}
	}
	if (plan.localOnly) return { ...result, outcome: "kept", reason: "Its résumé and cover letter are local files on the owner's machine, which PAGS cannot copy. The application moved to Jobs; the PAGS row is kept." };
	return { ...result, outcome: "migrated", legacyRow: await retire(env, who.userId, app.id, jobsId) };
}

/**
 * Move this owner's remaining legacy applications into Jobs and CV, as `who.instanceId` (any of the owner's instances
 * holding the five grants). `dryRun` reads and plans only. Re-running is safe: Jobs finds the application by its PAGS id,
 * CV replaces a document by (application, kind), and a question has a stable dedupe key.
 */
export async function migrateLegacyApplications(env: Env, who: { userId: string; instanceId: string }, opts: { dryRun: boolean }): Promise<LegacyMigrationReport> {
	const ids = await legacyIds(env, who.userId);
	const report: LegacyMigrationReport = { dryRun: opts.dryRun, instanceId: who.instanceId, found: ids.length, missingGrants: await missingGrants(env, who), applications: [], migrated: 0, kept: 0, failed: 0, board: JOBS_BOARD_URL };
	for (const id of ids) {
		const app = await getOwnedApplication(env, who.userId, id);
		if (!app) continue;
		let plan: Plan;
		try {
			plan = await planFor(env, who.userId, app);
		} catch (e) {
			report.applications.push({ legacyId: id, title: leadOf(app).lead?.title ?? "", company: leadOf(app).lead?.company ?? "", legacyStatus: app.status, jobsStatus: "", documents: [], questions: 0, outcome: "failed", reason: `The stored documents cannot be read: ${e instanceof Error ? e.message : String(e)}` });
			continue;
		}
		const base: MigratedApplication = { legacyId: id, title: plan.title, company: plan.company, legacyStatus: app.status, jobsStatus: plan.jobsStatus, documents: plan.docs.map((d) => d.kind), questions: plan.questions.length, outcome: "would_migrate" };
		if (opts.dryRun) report.applications.push(plan.localOnly ? { ...base, reason: "Local-file documents: the application would move, the PAGS row would be kept." } : base);
		else if (report.missingGrants.length) report.applications.push({ ...base, outcome: "failed", reason: `Not started: ${report.missingGrants.join("; ")}` });
		else report.applications.push(await moveOne(env, who, plan, base).catch((e) => ({ ...base, outcome: "failed" as const, reason: clipMarked(e instanceof Error ? e.message : String(e), 400, { within: true }) })));
	}
	for (const a of report.applications) {
		if (a.outcome === "migrated") report.migrated++;
		else if (a.outcome === "kept") report.kept++;
		else if (a.outcome === "failed") report.failed++;
	}
	return report;
}
