/**
 * Application Tailor — settings and D1 reads/writes (#956). Every statement is scoped by
 * `instance_id` AND `user_id`, so a missed ownership check cannot become a cross-tenant read.
 */
import type { Env } from "../../types.js";
import { workKeyForLead } from "../job-lead-triage.js";
import { traceUrl } from "../local-apply/contract.js";
import {
	LOCAL_ARTIFACT_AUTH_MODES,
	LOCAL_ARTIFACT_ENGINES,
	type LocalArtifactAuthMode,
	type LocalArtifactEngine,
	type LocalArtifactEvent,
	type LocalArtifactFile,
	type LocalArtifactSource,
	type LocalArtifactSourceRole,
	type LocalArtifactUploadedSource,
	isHomeRelative,
	isWorkspaceRelative,
} from "./contract.js";

/** D1, and — where the caller has one — the Agent DO namespace the lead writeback (#953) goes through. */
type DB = Pick<Env, "DB"> & Partial<Pick<Env, "AGENT">>;

// ── Settings (agent_instances.config.applicationTailor) ──────────────────────────────────────

export interface ApplicationTailorSettings {
	engine: LocalArtifactEngine;
	authMode: LocalArtifactAuthMode;
	/** `~/…` — the folder holding the owner's sources; artifacts go to its `applications/`. */
	workspace: string;
	/** Paths relative to the workspace. `resume` and `profile` are required for a run. */
	sources: Partial<Record<LocalArtifactSourceRole, string>>;
	/** Days to keep a generated folder; 0 = until the owner deletes it. */
	retainDays: number;
	maxMinutes: number;
	/** Minutes without a new event before the owner is told tailoring stalled (#1107). Null: automatic. */
	stallMinutes: number | null;
}

export const TAILOR_DEFAULTS: ApplicationTailorSettings = {
	engine: "claude",
	authMode: "machine",
	workspace: "~/jobs",
	sources: { resume: "resume.md", profile: "profile.md" },
	retainDays: 0,
	maxMinutes: 10,
	stallMinutes: null,
};
export const TAILOR_SETTINGS_KEY = "applicationTailor";

/**
 * Merge a patch over the current settings, REFUSING (never clamping) anything out of bounds. A
 * provider API key mode does not exist here, so `authMode: "api-key"` is refused like any typo.
 */
export function mergeTailorSettings(current: ApplicationTailorSettings, patch: unknown): { settings: ApplicationTailorSettings } | { error: string } {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { error: "settings must be an object" };
	const p = patch as Record<string, unknown>;
	const next: ApplicationTailorSettings = { ...current, sources: { ...current.sources } };
	if (p.engine !== undefined) {
		if (!LOCAL_ARTIFACT_ENGINES.includes(p.engine as LocalArtifactEngine)) return { error: `engine must be one of ${LOCAL_ARTIFACT_ENGINES.join(", ")}` };
		next.engine = p.engine as LocalArtifactEngine;
	}
	if (p.authMode !== undefined) {
		if (!LOCAL_ARTIFACT_AUTH_MODES.includes(p.authMode as LocalArtifactAuthMode)) {
			return { error: `authMode must be ${LOCAL_ARTIFACT_AUTH_MODES.join(" or ")} — the Application Tailor runs on the machine's own sign-in and never on a provider API key` };
		}
		next.authMode = p.authMode as LocalArtifactAuthMode;
	}
	if (p.workspace !== undefined) {
		if (typeof p.workspace !== "string" || !isHomeRelative(p.workspace.trim())) return { error: 'workspace must be a folder under the home folder, written "~/…" (no "..")' };
		next.workspace = p.workspace.trim();
	}
	if (p.sources !== undefined) {
		if (!p.sources || typeof p.sources !== "object" || Array.isArray(p.sources)) return { error: "sources must be an object of role → path" };
		for (const [role, path] of Object.entries(p.sources as Record<string, unknown>)) {
			if (role !== "resume" && role !== "profile" && role !== "answers") return { error: `unknown source role "${role}" (resume, profile, answers)` };
			if (path === null || path === "") {
				delete next.sources[role];
				continue;
			}
			if (typeof path !== "string" || !isWorkspaceRelative(path.trim())) return { error: `source ${role} must be a path inside the workspace (relative, no "..")` };
			if (path.trim().split("/")[0] === "applications") return { error: `source ${role} may not be inside applications/, where generated material lives` };
			next.sources[role] = path.trim();
		}
	}
	if (p.stallMinutes !== undefined) {
		const v = p.stallMinutes;
		if (v !== null && (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 60)) return { error: "stallMinutes must be a whole number from 1 to 60, or null for automatic" };
		next.stallMinutes = v as number | null;
	}
	for (const [key, min, max] of [["retainDays", 0, 3650], ["maxMinutes", 1, 60]] as const) {
		if (p[key] === undefined) continue;
		const v = p[key];
		if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return { error: `${key} must be a whole number from ${min} to ${max}` };
		next[key] = v;
	}
	return { settings: next };
}

/** The stored settings over the defaults. A stored block that no longer validates reads as the reason. */
export function effectiveTailorSettings(stored: unknown): { settings: ApplicationTailorSettings } | { error: string } {
	if (stored === undefined || stored === null) return { settings: TAILOR_DEFAULTS };
	// A stored block carrying `sources` is the owner's whole choice (PUT stores the full merged settings), so a role absent from it was
	// REMOVED (#1567) and must not be re-added from the defaults; only a block with no `sources` at all ("never set") takes them.
	const hasSources = typeof stored === "object" && !Array.isArray(stored) && "sources" in stored && (stored as { sources: unknown }).sources !== undefined;
	return mergeTailorSettings(hasSources ? { ...TAILOR_DEFAULTS, sources: {} } : TAILOR_DEFAULTS, stored);
}

export function sourcesOf(s: ApplicationTailorSettings): LocalArtifactSource[] {
	return (["resume", "profile", "answers"] as const).filter((r) => s.sources[r]).map((role) => ({ role, path: s.sources[role] as string }));
}

// ── Applications ─────────────────────────────────────────────────────────────────────────────

/** Tailoring (#956), then execution (#957): filling → awaiting_review | submitted, and the owner's deferred / archived. */
export type ApplicationStatus = "tailoring" | "materials_ready" | "blocked" | "failed" | "cancelled" | "filling" | "awaiting_review" | "submitted" | "deferred" | "archived";
export const APPLICATION_STATUSES: readonly ApplicationStatus[] = ["tailoring", "materials_ready", "filling", "awaiting_review", "submitted", "blocked", "deferred", "failed", "cancelled", "archived"];

export interface JobApplication {
	id: string;
	instanceId: string;
	sourceInstanceId: string;
	leadId: string;
	lifecycleVersion: number;
	idempotencyKey: string;
	/** Stable posting identity, scoped to this owning Tailor instance. */
	workKey: string | null;
	status: ApplicationStatus;
	lead: unknown;
	tailoringRunId: string | null;
	resumeArtifact: LocalArtifactFile | null;
	coverLetterArtifact: LocalArtifactFile | null;
	profileVersion: string | null;
	generatedAt: string | null;
	blockReason: string | null;
	blockQuestions: string[];
	readyEvent: Record<string, unknown> | null;
	readyEmittedAt: number | null;
	createdAt: number;
	updatedAt: number;
	/** The compare-and-set token for lifecycle moves (#957). */
	stateVersion: number;
	fillRunId: string | null;
	/** Set once a final submit MAY have happened — including "unknown" — and never cleared. */
	submitAttemptedAt: number | null;
	/** Only from a confirmed submit. */
	submittedAt: string | null;
	submittedUrl: string | null;
	/** Why the application was terminally archived, if it was. */
	archiveReason: string | null;
	/** Bounded runner evidence for a terminal archive. */
	archiveEvidence: unknown;
	/** When the Scout acknowledged a terminal unavailable disposition. */
	leadDispositionSyncedAt: number | null;
}

interface AppRow {
	id: string;
	instance_id: string;
	user_id: string;
	source_instance_id: string;
	lead_id: string;
	lifecycle_version: number;
	idempotency_key: string;
	work_key: string | null;
	status: ApplicationStatus;
	lead: string;
	tailoring_run_id: string | null;
	resume_artifact: string | null;
	cover_letter_artifact: string | null;
	profile_version: string | null;
	generated_at: string | null;
	block_reason: string | null;
	block_questions: string | null;
	ready_event: string | null;
	ready_emitted_at: number | null;
	created_at: number;
	updated_at: number;
	state_version: number;
	fill_run_id: string | null;
	submit_attempted_at: number | null;
	submitted_at: string | null;
	submitted_url: string | null;
	archive_reason: string | null;
	archive_evidence: string | null;
	lead_disposition_synced_at: number | null;
}

const json = <T>(s: string | null): T | null => {
	if (!s) return null;
	try {
		return JSON.parse(s) as T;
	} catch {
		return null;
	}
};

/** Archive evidence's page URL, origin and path only (#1069) — the reason and its time are kept as recorded. */
function safeEvidence(e: unknown): unknown {
	if (!e || typeof e !== "object" || Array.isArray(e)) return e;
	const { url, ...rest } = e as Record<string, unknown>;
	const kept = typeof url === "string" ? traceUrl(url) : "";
	return kept ? { ...rest, url: kept } : rest;
}

const presentApp = (r: AppRow): JobApplication => ({
	id: r.id,
	instanceId: r.instance_id,
	sourceInstanceId: r.source_instance_id,
	leadId: r.lead_id,
	lifecycleVersion: r.lifecycle_version,
	idempotencyKey: r.idempotency_key,
	workKey: r.work_key ?? null,
	status: r.status,
	lead: json(r.lead),
	tailoringRunId: r.tailoring_run_id,
	resumeArtifact: json(r.resume_artifact),
	coverLetterArtifact: json(r.cover_letter_artifact),
	profileVersion: r.profile_version,
	generatedAt: r.generated_at,
	blockReason: r.block_reason,
	blockQuestions: json<string[]>(r.block_questions) ?? [],
	readyEvent: json(r.ready_event),
	readyEmittedAt: r.ready_emitted_at,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
	stateVersion: Number(r.state_version ?? 0),
	fillRunId: r.fill_run_id ?? null,
	submitAttemptedAt: r.submit_attempted_at ?? null,
	submittedAt: r.submitted_at ?? null,
	// Origin and path only, on read too (#1069): a submit recorded before the write path reduced it is not rewritten.
	submittedUrl: r.submitted_url ? traceUrl(r.submitted_url) || null : null,
	archiveReason: r.archive_reason ?? null,
	archiveEvidence: safeEvidence(json(r.archive_evidence)),
	leadDispositionSyncedAt: r.lead_disposition_synced_at ?? null,
});

/** By id and owner only — the Application Runner (#957) acts on an application another of the owner's instances holds. */
export async function getOwnedApplication(env: DB, userId: string, id: string): Promise<JobApplication | null> {
	const row = await env.DB.prepare("SELECT * FROM job_applications WHERE id = ?1 AND user_id = ?2").bind(id, userId).first<AppRow>();
	return row ? presentApp(row) : null;
}

/**
 * Write an application's current state back onto the lead it came from (#953), in the Scout's own
 * `job_leads` record: `application_status`, its version, block reason and confirmed submission.
 * Best-effort and idempotent — the Scout's DO applies it only if it is newer than what the lead
 * holds — so it is safe to call after every move and from the cron backstop. A Gmail preflight is
 * also relayed as a versioned observation: live evidence is retained, an unavailable posting is
 * archived as expired, and an unverifiable one is made explicit on the originating Scout lead.
 */
type LeadDisposition = "verified" | "expired" | "unverifiable";

function preflightDisposition(app: JobApplication): { disposition: LeadDisposition; reason: string; evidence: unknown } | null {
	const lead = app.lead && typeof app.lead === "object" && !Array.isArray(app.lead) ? app.lead as Record<string, unknown> : null;
	const verification = lead?.verification && typeof lead.verification === "object" && !Array.isArray(lead.verification) ? lead.verification as Record<string, unknown> : null;
	if (!verification || typeof verification.state !== "string") return null;
	if (verification.state === "live") return { disposition: "verified", reason: "live", evidence: verification };
	if (verification.state === "unavailable") return { disposition: "expired", reason: "job_unavailable", evidence: verification };
	if (verification.state === "unverifiable") return { disposition: "unverifiable", reason: typeof verification.reason === "string" ? verification.reason : "unverifiable", evidence: verification };
	return null;
}

/**
 * Replace an application's stored lead with a fresh live-verification result (#1552) — compare-and-set on its status and
 * state version, and NO state change: the status, the version and the audit trail stay exactly as they were. `block` also
 * rewrites the application's stated blocker, but only while it is `blocked`, so a still-unverifiable lead says why NOW rather
 * than repeating a reason from before the Runner reconnected.
 */
export async function recordLeadVerification(
	env: DB,
	app: Pick<JobApplication, "id" | "status" | "stateVersion">,
	userId: string,
	lead: unknown,
	block: { reason: string; questions: string[] } | null,
	now: number,
): Promise<boolean> {
	const res = await env.DB.prepare(
		`UPDATE job_applications
		    SET lead = ?1, updated_at = ?2,
		        block_reason = CASE WHEN ?3 IS NOT NULL AND status = 'blocked' THEN ?3 ELSE block_reason END,
		        block_questions = CASE WHEN ?3 IS NOT NULL AND status = 'blocked' THEN ?4 ELSE block_questions END
		  WHERE id = ?5 AND user_id = ?6 AND status = ?7 AND state_version = ?8`,
	)
		.bind(JSON.stringify(lead ?? null), now, block?.reason ?? null, block ? JSON.stringify(block.questions) : null, app.id, userId, app.status, app.stateVersion)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

export async function writeBackToLead(env: DB, userId: string, applicationId: string): Promise<boolean> {
	if (!env.AGENT) return false;
	const app = await getOwnedApplication(env, userId, applicationId);
	if (!app) return false;
	const disposition = preflightDisposition(app);
	try {
		const res = await env.AGENT.get(env.AGENT.idFromName(app.sourceInstanceId)).fetch(
			new Request(`https://agent/job-leads/${encodeURIComponent(app.leadId)}/application`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					application_id: app.id,
					lead_version: app.lifecycleVersion,
					status: app.status,
					version: app.stateVersion,
					block_reason: app.blockReason,
					submitted_at: app.submittedAt,
					submitted_url: app.submittedUrl,
					disposition: disposition?.disposition ?? (app.status === "archived" && app.archiveReason === "job_unavailable" ? "expired" : undefined),
					disposition_reason: disposition?.reason ?? (app.status === "archived" ? app.archiveReason : undefined),
					disposition_evidence: disposition?.evidence ?? (app.status === "archived" ? app.archiveEvidence : undefined),
					at: new Date(app.updatedAt).toISOString(),
				}),
			}),
		);
		if (!res.ok) return false;
		if ((disposition || (app.status === "archived" && app.archiveReason === "job_unavailable")) && !app.leadDispositionSyncedAt) {
			await env.DB.prepare("UPDATE job_applications SET lead_disposition_synced_at = ?1 WHERE id = ?2 AND user_id = ?3 AND lead_disposition_synced_at IS NULL")
				.bind(Date.now(), app.id, userId)
				.run();
		}
		return true;
	} catch {
		// The cron backstop (`syncLeadWritebacks`) writes it on the next tick; the move itself stands.
		return false;
	}
}

type ApplicationMirror = (env: Env, userId: string, applicationId: string) => Promise<void>;
let mirror: ApplicationMirror | null = null;
/**
 * Where an application's changes are mirrored to the CV app (#1624). Registered once by the Worker entry
 * (index.ts) rather than imported here: the mirror reaches the whole tool/trigger graph, which reaches back to this store.
 */
export function setApplicationMirror(fn: ApplicationMirror | null): void {
	mirror = fn;
}

/** Tell the mirror an application changed. Never throws and never blocks the move; the per-minute sweep retries what it could not do. */
export async function mirrorApplication(env: DB, userId: string, applicationId: string): Promise<void> {
	if (!env.AGENT || !mirror) return;
	try {
		await mirror(env as Env, userId, applicationId);
	} catch {
		// Best-effort by design: the mirror records its own failures, and syncPendingToCv retries.
	}
}

/** The cron backstop: re-send the state of applications that moved recently. Idempotent on the lead's side. */
export async function syncLeadWritebacks(env: DB, sinceMs: number, limit = 50): Promise<number> {
	const { results } = await env.DB.prepare(
		// Two index-served arms instead of one OR (#1680): the OR defeated every index and scanned all of history.
		// Recently moved seeks idx_job_applications_updated; the unsynced-disposition backlog reads only its partial index
		// (INDEXED BY pins it: the planner otherwise picks by SQLite version and table stats, and the arm predicate must stay identical to that index's WHERE).
		`SELECT id, user_id FROM (
			SELECT id, user_id, updated_at FROM job_applications WHERE updated_at >= ?1
			UNION
			SELECT id, user_id, updated_at FROM job_applications INDEXED BY idx_job_applications_disposition_backlog WHERE lead_disposition_synced_at IS NULL AND (archive_reason = 'job_unavailable' OR json_extract(lead, '$.verification.state') IN ('live', 'unavailable', 'unverifiable'))
		) ORDER BY updated_at DESC LIMIT ?2`,
	)
		.bind(sinceMs, limit)
		.all<{ id: string; user_id: string }>();
	let n = 0;
	for (const r of results ?? []) if (await writeBackToLead(env, r.user_id, r.id)) n++;
	return n;
}

export async function getApplication(env: DB, instanceId: string, userId: string, id: string): Promise<JobApplication | null> {
	const row = await env.DB.prepare("SELECT * FROM job_applications WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3").bind(id, instanceId, userId).first<AppRow>();
	return row ? presentApp(row) : null;
}

export async function getApplicationByKey(env: DB, instanceId: string, userId: string, key: string): Promise<JobApplication | null> {
	const row = await env.DB.prepare("SELECT * FROM job_applications WHERE instance_id = ?1 AND user_id = ?2 AND idempotency_key = ?3").bind(instanceId, userId, key).first<AppRow>();
	return row ? presentApp(row) : null;
}

/** The identity (#1606) of the posting an application was made for, from the lead it stored. */
function leadIdentityOf(leadJson: string | null): string | null {
	const lead = json<{ leadUrl?: string; lead?: { url?: string; source?: string } }>(leadJson);
	return workKeyForLead({ url: lead?.leadUrl || lead?.lead?.url, source: lead?.lead?.source });
}

/**
 * An application keyed in the pre-#1606 form (`url:<url as mailed>`) for the same posting as `workKey`.
 * Until every row is re-keyed (see {@link rekeyApplications}) this keeps a missed row blocking a second
 * application: `url:https://au.seek.com/job/1` is the same job as `seek:1`. Remove once migrated (#1609).
 */
async function legacyApplicationForWorkKey(env: DB, instanceId: string, userId: string, workKey: string): Promise<AppRow | null> {
	const { results } = await env.DB.prepare("SELECT * FROM job_applications WHERE instance_id = ?1 AND user_id = ?2 AND work_key LIKE 'url:%' AND work_key != ?3").bind(instanceId, userId, workKey).all<AppRow>();
	return (results ?? []).find((r) => leadIdentityOf(r.lead) === workKey) ?? null;
}

/** The other replay boundary: one posting may have many source events, but only one
 * application in the Tailor instance that owns it. */
export async function getApplicationByWorkKey(env: DB, instanceId: string, userId: string, workKey: string): Promise<JobApplication | null> {
	const row = (await env.DB.prepare("SELECT * FROM job_applications WHERE instance_id = ?1 AND user_id = ?2 AND work_key = ?3").bind(instanceId, userId, workKey).first<AppRow>()) ?? (await legacyApplicationForWorkKey(env, instanceId, userId, workKey));
	return row ? presentApp(row) : null;
}

export interface ApplicationRekeyReport {
	dryRun: boolean;
	scanned: number;
	rekeyed: number;
	/** Applications whose lead gives no identity: left alone. */
	unidentifiable: number;
	/** Two applications for one job: both left as they are. Never merged or deleted. */
	collisions: Array<{ workKey: string; applicationIds: string[] }>;
}

/**
 * Re-key one Tailor's applications to the current job identity (#1609). Idempotent. Two applications
 * that resolve to one key are reported and left untouched.
 */
export async function rekeyApplications(env: DB, instanceId: string, userId: string, opts: { dryRun: boolean }): Promise<ApplicationRekeyReport> {
	const { results } = await env.DB.prepare("SELECT id, work_key, lead FROM job_applications WHERE instance_id = ?1 AND user_id = ?2").bind(instanceId, userId).all<{ id: string; work_key: string | null; lead: string | null }>();
	const rows = results ?? [];
	const report: ApplicationRekeyReport = { dryRun: opts.dryRun, scanned: rows.length, rekeyed: 0, unidentifiable: 0, collisions: [] };
	const target = rows.map((r) => ({ ...r, next: leadIdentityOf(r.lead) }));
	const byKey = new Map<string, string[]>();
	for (const r of target) if (r.next) byKey.set(r.next, [...(byKey.get(r.next) ?? []), r.id]);
	for (const [workKey, applicationIds] of byKey) if (applicationIds.length > 1) report.collisions.push({ workKey, applicationIds });
	for (const r of target) {
		if (!r.next) {
			report.unidentifiable++;
			continue;
		}
		if (r.work_key === r.next || (byKey.get(r.next)?.length ?? 0) > 1) continue;
		report.rekeyed++;
		if (!opts.dryRun) await env.DB.prepare("UPDATE job_applications SET work_key = ?1 WHERE id = ?2 AND instance_id = ?3 AND user_id = ?4").bind(r.next, r.id, instanceId, userId).run();
	}
	return report;
}

export async function listApplications(env: DB, instanceId: string, userId: string, opts: { status?: ApplicationStatus; limit: number }): Promise<JobApplication[]> {
	const { results } = await env.DB.prepare(
		`SELECT * FROM job_applications WHERE instance_id = ?1 AND user_id = ?2 AND (?3 IS NULL OR status = ?3) ORDER BY created_at DESC, id DESC LIMIT ?4`,
	)
		.bind(instanceId, userId, opts.status ?? null, opts.limit)
		.all<AppRow>();
	return (results ?? []).map(presentApp);
}

/**
 * Create the application for one approved lead version — or return the one that already exists.
 * `ON CONFLICT DO NOTHING` on the idempotency key, so two deliveries racing on the same event
 * cannot both create one.
 */
export async function claimApplication(
	env: DB,
	a: {
		id: string;
		instanceId: string;
		userId: string;
		sourceInstanceId: string;
		leadId: string;
		lifecycleVersion: number;
		key: string;
		workKey?: string | null;
		lead: unknown;
		status: "tailoring" | "blocked";
		blockReason?: string;
		blockQuestions?: string[];
		now: number;
	},
): Promise<{ created: boolean; app: JobApplication }> {
	// A pre-#1609 row for this same posting still counts: a second application must not start beside it.
	const legacy = a.workKey ? await legacyApplicationForWorkKey(env, a.instanceId, a.userId, a.workKey) : null;
	if (legacy) return { created: false, app: presentApp(legacy) };
	const res = await env.DB.prepare(
		`INSERT INTO job_applications (id, instance_id, user_id, source_instance_id, lead_id, lifecycle_version, idempotency_key, work_key, status, lead, block_reason, block_questions, created_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)
		 ON CONFLICT DO NOTHING`,
	)
		.bind(
			a.id,
			a.instanceId,
			a.userId,
			a.sourceInstanceId,
			a.leadId,
			a.lifecycleVersion,
			a.key,
			a.workKey ?? null,
			a.status,
			JSON.stringify(a.lead ?? null),
			a.blockReason ?? null,
			a.blockQuestions ? JSON.stringify(a.blockQuestions) : null,
			a.now,
		)
		.run();
	const byEvent = await getApplicationByKey(env, a.instanceId, a.userId, a.key);
	if (byEvent && a.workKey && byEvent.workKey && byEvent.workKey !== a.workKey) throw new Error("Application event id is already bound to another work key");
	const app = byEvent ?? (a.workKey ? await getApplicationByWorkKey(env, a.instanceId, a.userId, a.workKey) : null);
	if (!app) throw new Error("Application claim did not return an application");
	const created = (res.meta?.changes ?? 0) > 0;
	// The lifecycle audit (#958) starts here: version 0, the application's creation from the approved lead.
	if (created) {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO job_application_events (id, application_id, instance_id, user_id, version, from_status, to_status, actor, actor_instance_id, run_id, reason, created_at)
			 VALUES (?1, ?2, ?3, ?4, 0, 'apply_requested', ?5, 'system', ?3, NULL, ?6, ?7)`,
		)
			.bind(crypto.randomUUID(), app.id, a.instanceId, a.userId, a.status, a.blockReason ?? null, a.now)
			.run();
	}
	if (created) await writeBackToLead(env, a.userId, app.id);
	return { created, app };
}

export interface ApplicationSettle {
	to: "materials_ready" | "blocked" | "failed" | "cancelled";
	resumeArtifact?: LocalArtifactFile;
	coverLetterArtifact?: LocalArtifactFile;
	profileVersion?: string | null;
	generatedAt?: string | null;
	blockReason?: string | null;
	blockQuestions?: string[];
	readyEvent?: Record<string, unknown>;
}

/**
 * Move an application out of `tailoring` — compare-and-set, so the transition (and the ready event
 * written with it) happens exactly once however many syncs observe the same finished run.
 */
export async function settleApplication(env: DB, instanceId: string, userId: string, id: string, runId: string, s: ApplicationSettle, now: number): Promise<boolean> {
	// The move bumps state_version and writes its audit row (#958) in the same batch; the audit row
	// carrying OUR id is how success is read back — a repeat settle lands nothing.
	const auditId = crypto.randomUUID();
	await env.DB.batch([
		env.DB.prepare(
			`UPDATE job_applications
			    SET status = ?1, resume_artifact = ?2, cover_letter_artifact = ?3, profile_version = ?4, generated_at = ?5,
			        block_reason = ?6, block_questions = ?7, ready_event = ?8, updated_at = ?9, state_version = state_version + 1
			  WHERE id = ?10 AND instance_id = ?11 AND user_id = ?12 AND status = 'tailoring' AND tailoring_run_id = ?13`,
		).bind(
			s.to,
			s.resumeArtifact ? JSON.stringify(s.resumeArtifact) : null,
			s.coverLetterArtifact ? JSON.stringify(s.coverLetterArtifact) : null,
			s.profileVersion ?? null,
			s.generatedAt ?? null,
			s.blockReason ?? null,
			s.blockQuestions?.length ? JSON.stringify(s.blockQuestions) : null,
			s.readyEvent ? JSON.stringify(s.readyEvent) : null,
			now,
			id,
			instanceId,
			userId,
			runId,
		),
		env.DB.prepare(
			`INSERT OR IGNORE INTO job_application_events (id, application_id, instance_id, user_id, version, from_status, to_status, actor, actor_instance_id, run_id, reason, created_at)
			 SELECT ?1, id, instance_id, user_id, state_version, 'tailoring', status, 'runner', instance_id, ?2, block_reason, ?3
			   FROM job_applications WHERE id = ?4 AND instance_id = ?5 AND user_id = ?6 AND status = ?7 AND tailoring_run_id = ?2`,
		).bind(auditId, runId, now, id, instanceId, userId, s.to),
	]);
	const settled = !!(await env.DB.prepare("SELECT 1 AS ok FROM job_application_events WHERE id = ?1").bind(auditId).first<{ ok: number }>());
	if (settled) {
		await writeBackToLead(env, userId, id);
		await mirrorApplication(env, userId, id);
	}
	return settled;
}

export async function markReadyEmitted(env: DB, id: string, now: number): Promise<void> {
	await env.DB.prepare("UPDATE job_applications SET ready_emitted_at = ?1 WHERE id = ?2 AND ready_emitted_at IS NULL").bind(now, id).run();
}

/** Ready applications whose event is not yet in the outbox — the crash-between-the-two backstop. */
export async function unemittedReadyApplications(env: DB, limit: number): Promise<Array<{ id: string; instanceId: string; userId: string }>> {
	const { results } = await env.DB.prepare("SELECT id, instance_id, user_id FROM job_applications WHERE status = 'materials_ready' AND ready_emitted_at IS NULL LIMIT ?1")
		.bind(limit)
		.all<{ id: string; instance_id: string; user_id: string }>();
	return (results ?? []).map((r) => ({ id: r.id, instanceId: r.instance_id, userId: r.user_id }));
}

// ── Runs ─────────────────────────────────────────────────────────────────────────────────────

export type TailorRunStatus = "queued" | "running" | "completed" | "needs_human" | "failed" | "cancelled";
const TERMINAL: readonly TailorRunStatus[] = ["completed", "needs_human", "failed", "cancelled"];
export const isTerminalRun = (s: TailorRunStatus) => TERMINAL.includes(s);

export interface TailorRunPolicy {
	/** New runs require durable Files before publishing materials_ready (#1468). */
	cloudDocuments?: true;
	engine: LocalArtifactEngine;
	authMode: LocalArtifactAuthMode;
	workspace: string;
	sources: LocalArtifactSource[];
	/** Handle-only uploaded-source provenance pinned for a queued/retried run; never source text. */
	uploadedSources?: Array<Omit<LocalArtifactUploadedSource, "text">>;
	retainDays: number;
	maxMinutes: number;
	/** #1107; absent on a run recorded before it, which reads as automatic. */
	stallMinutes?: number | null;
}

export type TraceEvent = Omit<LocalArtifactEvent, "type"> & { type: LocalArtifactEvent["type"] | "run.requested" | "runner.dispatched" | "run.ended"; seq?: number };

export interface TailorRun {
	id: string;
	instanceId: string;
	applicationId: string;
	requestId: string;
	status: TailorRunStatus;
	policy: TailorRunPolicy;
	result: unknown;
	engineAuth: string | null;
	errorCode: string | null;
	error: string | null;
	runnerNode: string | null;
	trace: TraceEvent[];
	runnerSeq: number;
	lastSyncedAt: number | null;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
}

interface RunRow {
	id: string;
	instance_id: string;
	application_id: string;
	request_id: string;
	status: TailorRunStatus;
	policy: string;
	result: string | null;
	engine_auth: string | null;
	error_code: string | null;
	error: string | null;
	runner_node: string | null;
	trace: string;
	runner_seq: number;
	last_synced_at: number | null;
	created_at: number;
	started_at: number | null;
	ended_at: number | null;
}

const presentRun = (r: RunRow): TailorRun => ({
	id: r.id,
	instanceId: r.instance_id,
	applicationId: r.application_id,
	requestId: r.request_id,
	status: r.status,
	policy: json<TailorRunPolicy>(r.policy) as TailorRunPolicy,
	result: json(r.result),
	engineAuth: r.engine_auth,
	errorCode: r.error_code,
	error: r.error,
	runnerNode: r.runner_node,
	trace: json<TraceEvent[]>(r.trace) ?? [],
	runnerSeq: Number(r.runner_seq ?? 0),
	lastSyncedAt: r.last_synced_at,
	createdAt: r.created_at,
	startedAt: r.started_at,
	endedAt: r.ended_at,
});

export async function getTailorRun(env: DB, instanceId: string, userId: string, id: string): Promise<TailorRun | null> {
	const row = await env.DB.prepare("SELECT * FROM local_artifact_runs WHERE id = ?1 AND instance_id = ?2 AND user_id = ?3").bind(id, instanceId, userId).first<RunRow>();
	return row ? presentRun(row) : null;
}

/** Insert a queued run and link it to its application, in one batch. */
export async function createTailorRun(env: DB, r: { id: string; instanceId: string; userId: string; applicationId: string; requestId: string; policy: TailorRunPolicy; trace: TraceEvent[]; now: number }): Promise<void> {
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO local_artifact_runs (id, instance_id, user_id, application_id, request_id, status, policy, trace, created_at, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?7, ?8, ?8)`,
		).bind(r.id, r.instanceId, r.userId, r.applicationId, r.requestId, JSON.stringify(r.policy), JSON.stringify(r.trace), r.now),
		env.DB.prepare("UPDATE job_applications SET tailoring_run_id = ?1, updated_at = ?2 WHERE id = ?3 AND user_id = ?4").bind(r.id, r.now, r.applicationId, r.userId),
	]);
}

export const MAX_TRACE = 200;

/**
 * Append to the row's CURRENT trace inside the UPDATE, never to the caller's snapshot (#1525, the
 * Tailor twin of #1524). ?7 is this writer's events, ?8 its cursor. A runner event (it carries
 * `seq`) at or below the stored cursor was already persisted by an overlapping poll and is
 * skipped; platform events have no `seq` and always append. Retention is unchanged: the FIRST
 * MAX_TRACE events, in append order. json(value) keeps objects from becoming JSON strings.
 */
const APPEND_TAILOR_TRACE_SQL = `(WITH events AS (
	SELECT value, 0 AS part, CAST(key AS INTEGER) AS position FROM json_each(
		CASE WHEN json_valid(trace) THEN CASE WHEN json_type(trace) = 'array' THEN trace ELSE '[]' END ELSE '[]' END)
	UNION ALL
	SELECT value, 1 AS part, CAST(key AS INTEGER) AS position FROM json_each(?7)
	WHERE json_extract(value, '$.seq') IS NULL OR json_extract(value, '$.seq') > runner_seq
), retained AS (
	SELECT value, part, position FROM events ORDER BY part, position LIMIT ${MAX_TRACE}
)
SELECT json_group_array(json(value)) FROM (SELECT value FROM retained ORDER BY part, position))`;

/**
 * Move a run — compare-and-set on the status it was read in — appending trace events and moving
 * the runner cursor in the same statement. Null when the move lost a race, or when the writer's
 * runner cursor is older than the stored one (a stale poll must not regress or re-add evidence).
 */
export async function updateTailorRun(
	env: DB,
	run: TailorRun,
	u: { to?: TailorRunStatus; result?: unknown; engineAuth?: string | null; errorCode?: string | null; error?: string | null; runnerNode?: string | null; events?: TraceEvent[]; runnerSeq?: number },
	now: number,
): Promise<TailorRun | null> {
	const to = u.to ?? run.status;
	const res = await env.DB.prepare(
		`UPDATE local_artifact_runs
		    SET status = ?1, result = COALESCE(?2, result), engine_auth = COALESCE(?3, engine_auth), error_code = CASE WHEN ?1 = 'completed' THEN NULL ELSE COALESCE(?4, error_code) END,
		        error = CASE WHEN ?1 = 'completed' THEN NULL ELSE COALESCE(?5, error) END, runner_node = COALESCE(?6, runner_node), trace = ${APPEND_TAILOR_TRACE_SQL}, runner_seq = MAX(runner_seq, ?8),
		        last_synced_at = CASE WHEN ?9 THEN ?10 ELSE last_synced_at END,
		        started_at = CASE WHEN ?1 = 'running' AND started_at IS NULL THEN ?10 ELSE started_at END,
		        ended_at = CASE WHEN ?11 THEN ?10 ELSE ended_at END, updated_at = ?10
		  WHERE id = ?12 AND instance_id = ?13 AND status = ?14 AND (?9 = 0 OR runner_seq <= ?8)`,
	)
		.bind(
			to,
			u.result === undefined ? null : JSON.stringify(u.result),
			u.engineAuth ?? null,
			u.errorCode ?? null,
			u.error ?? null,
			u.runnerNode ?? null,
			JSON.stringify(u.events ?? []),
			u.runnerSeq ?? 0,
			u.runnerSeq !== undefined ? 1 : 0,
			now,
			isTerminalRun(to) && !isTerminalRun(run.status) ? 1 : 0,
			run.id,
			run.instanceId,
			run.status,
		)
		.run();
	if ((res.meta?.changes ?? 0) === 0) return null;
	const row = await env.DB.prepare("SELECT * FROM local_artifact_runs WHERE id = ?1 AND instance_id = ?2").bind(run.id, run.instanceId).first<RunRow>();
	return row ? presentRun(row) : null;
}

/** Active runs, least recently synced first — what the cron reads from the runners. */
export async function activeTailorRuns(env: DB, limit: number): Promise<Array<{ id: string; instanceId: string; userId: string }>> {
	const { results } = await env.DB.prepare("SELECT id, instance_id, user_id FROM local_artifact_runs WHERE status IN ('queued', 'running') ORDER BY COALESCE(last_synced_at, 0) LIMIT ?1")
		.bind(limit)
		.all<{ id: string; instance_id: string; user_id: string }>();
	return (results ?? []).map((r) => ({ id: r.id, instanceId: r.instance_id, userId: r.user_id }));
}
