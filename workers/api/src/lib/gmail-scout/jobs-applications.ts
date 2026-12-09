/**
 * The Scout's leads as applications in the Jobs app (#1770, epic #1768).
 *
 * The owner's application for a posting is a Jobs record (proappstore-online/jobs#48: status, lease, timeline).
 * For each kept lead the Scout looks the posting up (`find_my_application`, so an application the owner or
 * another AI already has is adopted, not duplicated) and otherwise creates it with `upsert_application`
 * (status `new`, keyed by the lead id, so a repeat is the same row). The status is sent ONLY on creation: after
 * that the owner and the workers move it, and a Scout pass must never put it back.
 *
 * The Scout's `job_leads` collection is therefore a run-local de-dupe cache, not a record: leads already
 * mirrored to Jobs and no longer in play are dropped past {@link JOB_LEADS_CACHE_CAP}, newest kept.
 * Nothing here throws, and a missing grant or a Jobs outage leaves the leads for the next pass.
 */
import type { Env } from "../../types.js";
import { callJobsTool } from "../jobs-app.js";

export const SCOUT_AGENT_LABEL = "pags-scout";
/** Mirrored leads kept in the Scout's collection as a de-dupe cache; the rest are deleted. */
export const JOB_LEADS_CACHE_CAP = 500;
/** Applications created or updated per pass (each costs up to two calls), so a backlog is never one long request. */
export const APPLICATION_SYNC_BUDGET = 10;
/** Only these leads may be dropped from the cache: nothing is waiting on them in PAGS. */
const DROPPABLE = new Set(["new", "skipped", "archived", "deferred"]);

type Lead = { id: string; data: Record<string, unknown> };
/** What jobs-push.ts owns and hands in (it imports this module, so this one cannot import it back). */
export interface PushHelpers {
	toJobsLead: (data: Record<string, unknown>) => { source_url: string; title: string; company_name: string; location?: string; source_board?: string; verification_state?: string } | null;
	stamp: (env: Env, instanceId: string, leadId: string, data: Record<string, unknown>) => Promise<unknown>;
	failed: (env: Env, userId: string, instanceId: string, event: string, message: string) => Promise<unknown>;
	notPushed: ReadonlySet<string>;
}
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The application fields a lead gives Jobs, or null when it cannot be one (no identity, or its posting is gone). */
export function toApplicationFields(data: Record<string, unknown>, toJobsLead: PushHelpers["toJobsLead"]): Record<string, unknown> | null {
	const lead = toJobsLead(data);
	if (!lead || lead.verification_state === "expired") return null;
	const v = record(data.verification);
	const original = v.original === "external" ? text(v.original_url) : "";
	return {
		title: lead.title,
		company_name: lead.company_name,
		...(lead.location ? { location: lead.location } : {}),
		...(lead.source_board ? { source: lead.source_board } : {}),
		source_url: lead.source_url,
		...(/^https?:\/\//.test(original) ? { original_url: original } : {}),
	};
}

/** What Jobs holds that can change after creation; a difference from `jobs_application_key` is an update. */
const trackedKey = (fields: Record<string, unknown>) => JSON.stringify({ l: fields.location ?? null, o: fields.original_url ?? null });

/** `find_my_application`'s matches (a JSON array text, or already an array) as the application ids. */
function matchedIds(row: Record<string, unknown> | null): string[] {
	let matches: unknown = row?.matches;
	if (typeof matches === "string") try { matches = JSON.parse(matches); } catch { matches = []; }
	return Array.isArray(matches) ? matches.map((m) => text(record(m).id)).filter(Boolean) : [];
}

export async function syncScoutApplications(env: Env, who: { userId: string; instanceId: string }, records: Lead[], pruneCache: boolean, h: PushHelpers): Promise<{ created: number; reason: string | null }> {
	let created = 0;
	let reason: string | null = null;
	try {
		let budget = APPLICATION_SYNC_BUDGET;
		for (const r of records) {
			if (budget <= 0 || reason) break;
			const fields = h.notPushed.has(text(r.data.status)) ? null : toApplicationFields(r.data, h.toJobsLead);
			if (!fields) continue;
			const known = text(r.data.jobs_application_id);
			if (known) {
				if (known === "applied") continue; // applied on the site, not a pipeline application: nothing to keep current
				// Already in Jobs: only the facts that can change later (a found original, a location) are sent, never the status.
				if (r.data.jobs_application_key === trackedKey(fields) || r.data.jobs_application_key === undefined) continue;
				budget--;
				const out = await callJobsTool(env, who, "upsert_application", { application_id: known, ...fields, agent_label: SCOUT_AGENT_LABEL });
				if (out.ok) await h.stamp(env, who.instanceId, r.id, { jobs_application_key: trackedKey(fields) });
				else if (out.reason === "failed") await h.failed(env, who.userId, who.instanceId, "upsert_application_failed", out.detail);
				if (!out.ok) reason = out.reason;
				continue;
			}
			budget--;
			const found = await callJobsTool(env, who, "find_my_application", { url: fields.source_url, company_name: fields.company_name, title: fields.title });
			if (!found.ok) {
				reason = found.reason;
				if (found.reason === "failed") await h.failed(env, who.userId, who.instanceId, "find_my_application_failed", found.detail);
				continue;
			}
			const row = Array.isArray(found.data) ? record(found.data[0]) : null;
			const [existing] = matchedIds(row);
			let id = existing ?? "";
			if (!id && Number(row?.applied) === 1) id = "applied"; // applied on the site already: no second application
			if (!id) {
				const out = await callJobsTool(env, who, "upsert_application", { external_id: r.id, lead_external_id: r.id, ...fields, status: "new", agent_label: SCOUT_AGENT_LABEL });
				if (!out.ok) {
					reason = out.reason;
					if (out.reason === "failed") await h.failed(env, who.userId, who.instanceId, "upsert_application_failed", out.detail);
					continue;
				}
				id = text(record(Array.isArray(out.data) ? out.data[0] : null).id);
				if (!id) continue; // refused: nothing was written, so the next pass tries again
				created++;
			}
			const patch = { jobs_application_id: id, jobs_application_at: Date.now(), jobs_application_key: trackedKey(fields) };
			await h.stamp(env, who.instanceId, r.id, patch);
			Object.assign(r.data, patch);
		}
		if (pruneCache) await pruneLeadCache(env, who.instanceId, records);
	} catch (e) {
		await h.failed(env, who.userId, who.instanceId, "upsert_application_failed", e instanceof Error ? e.message : String(e));
		reason = "failed";
	}
	return { created, reason };
}

/** Delete the mirrored, no-longer-in-play leads beyond the newest {@link JOB_LEADS_CACHE_CAP}. */
async function pruneLeadCache(env: Env, instanceId: string, records: Lead[]): Promise<number> {
	const mirrored = records.filter((r) => text(r.data.jobs_application_id) && DROPPABLE.has(text(r.data.status))).sort((a, b) => Number(b.data.jobs_application_at ?? 0) - Number(a.data.jobs_application_at ?? 0));
	const stale = mirrored.filter((_, i) => i >= JOB_LEADS_CACHE_CAP);
	const agent = env.AGENT.get(env.AGENT.idFromName(instanceId));
	for (const r of stale) await agent.fetch(new Request(`https://agent/collections/job_leads/records/${encodeURIComponent(r.id)}`, { method: "DELETE" })).catch(() => undefined);
	return stale.length;
}
