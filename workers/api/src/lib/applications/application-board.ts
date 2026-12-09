/**
 * The identity of an application's board card, and the lead's own words for the job (#978).
 *
 * The application cards themselves are retired (#1772): an application is the Jobs app's record now, and the Board shows
 * runs, not applications. Only what the surviving run views still need is kept: the card id a run's handoff links to, and
 * the label of the job.
 */
import type { JobApplication } from "../local-artifact/store.js";

/** The card id, keyed on the APPLICATION — one card per application, whatever ran. */
export const applicationCardId = (applicationId: string): string => `app-${applicationId}`;

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The lead's own words for the job this application is for. */
export function applicationCardLabel(app: Pick<JobApplication, "lead">): { title: string; subtitle: string; url: string } {
	const envelope = (app.lead ?? {}) as { leadUrl?: string; lead?: Record<string, unknown> };
	const lead = envelope.lead ?? {};
	const str = (v: unknown): string => (typeof v === "string" && v.trim() ? v.trim() : "");
	const role = str(lead.title) || "(untitled job)";
	const company = str(lead.company);
	return {
		title: clip(company ? `${role} — ${company}` : role, 200),
		subtitle: clip(str(lead.location), 120),
		url: str(envelope.leadUrl) || str(lead.url),
	};
}
