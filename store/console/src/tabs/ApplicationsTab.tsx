import { api } from "@proagentstore/sdk/client";
import { usePolling } from "@proagentstore/sdk/hooks";
import { useCallback, useEffect, useState } from "react";
import ApplicationCommandTimeoutSettings from "../components/ApplicationCommandTimeoutSettings";
import ApplicationEscalationSettings from "../components/ApplicationEscalationSettings";
import ApplicationToolAccessSettings, { type ToolAccessPatch } from "../components/ApplicationToolAccessSettings";
import Button from "../components/Button";
import Card from "../components/Card";
import LoadFailed from "../components/LoadFailed";
import UploadedTailorSourcesSection from "../components/UploadedTailorSourcesSection";
import type { ApplicationRunnerSettingsView, JobsPipelineView, LegacyMigrationResponse, LegacyMigrationView } from "../lib/types";

/**
 * The Applications tab (#1772, epic #1768). The job-application queue, its decisions, approvals and documents are the Jobs app's
 * and the CV app's: PAGS holds agents, instances and runs only. So this tab is a link to the Jobs board, this instance's runs
 * against the Jobs queue, the one-off owner-triggered move of any legacy PAGS applications into Jobs, and the Runner's own settings.
 */
export const JOBS_BOARD_URL = "https://jobs.proappstore.online/#/applications";
const MIGRATE_CONFIRM = "migrate_legacy_applications";

export default function ApplicationsTab({ instanceId, isTailor = false }: { instanceId: string; isTailor?: boolean }) {
	const [view, setView] = useState<JobsPipelineView | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(async () => {
		try {
			setView(await api<JobsPipelineView>(`/v1/instances/${instanceId}/jobs-pipeline`));
			setError("");
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [instanceId]);
	useEffect(() => {
		load();
	}, [load]);
	usePolling(load, 10000, !!view?.runs.some((r) => !r.endedAt));

	return (
		<div className="max-w-4xl">
			{isTailor && <UploadedTailorSourcesSection instanceId={instanceId} />}
			<Card className="mb-3 sm:mb-4">
				<h3 className="text-base font-bold mb-1">Applications are in the Jobs app</h3>
				<p className="text-sm text-muted mb-3">Your applications, their questions and approvals, and the auto-submit rule live in Jobs. Documents are in your CV. This agent only runs; its runs are listed below.</p>
				<a href={JOBS_BOARD_URL} target="_blank" rel="noreferrer" data-testid="jobs-board-link" className="inline-block text-sm font-semibold text-accent underline">
					Open the Jobs applications board
				</a>
			</Card>
			{error && !view && <LoadFailed what="the Jobs pipeline" detail={error} onRetry={load} />}
			{view?.problem && (
				<p className="mb-3 text-sm text-warning" role="status" data-testid="jobs-pipeline-problem">
					This agent is paused on the Jobs queue: {view.problem.kind.replace(/_/g, " ")}. {view.problem.detail}
				</p>
			)}
			{view && <Runs view={view} />}
			{view && view.legacyApplications > 0 && <LegacyMove instanceId={instanceId} count={view.legacyApplications} onDone={load} />}
			{!isTailor && <SubmissionPolicy runnerId={instanceId} onChanged={load} />}
		</div>
	);
}

export function Runs({ view }: { view: JobsPipelineView }) {
	return (
		<Card className="mb-3 sm:mb-4">
			<h3 className="text-base font-bold mb-2">Runs against the Jobs queue</h3>
			{view.runs.length === 0 && <p className="text-sm text-muted">No runs yet. Add a schedule trigger to this agent so it takes work from the Jobs queue.</p>}
			<ul className="flex flex-col divide-y divide-line">
				{view.runs.map((r) => (
					<li key={`${r.kind}:${r.id}`} className="py-2 flex gap-3 items-baseline text-sm">
						<span className="text-xs font-semibold shrink-0 w-20">{r.kind === "tailor" ? "Tailoring" : "Filling"}</span>
						<span className="shrink-0 w-28 text-muted">{r.status.replace(/_/g, " ")}</span>
						<a href={r.link} target="_blank" rel="noreferrer" className="flex-1 truncate text-accent underline">Open in Jobs</a>
						<span className="text-xs text-muted-soft shrink-0">{new Date(r.createdAt).toLocaleString()}</span>
						{r.error && <span className="text-xs text-danger truncate max-w-xs">{r.error}</span>}
					</li>
				))}
			</ul>
		</Card>
	);
}

/** The one-off move of the legacy PAGS applications into Jobs and CV: a dry run first, then an explicit confirmation. */
function LegacyMove({ instanceId, count, onDone }: { instanceId: string; count: number; onDone: () => void }) {
	const [report, setReport] = useState<LegacyMigrationView | null>(null);
	const [msg, setMsg] = useState("");
	const [busy, setBusy] = useState(false);
	const run = async (dryRun: boolean) => {
		if (!dryRun && !window.confirm(`Move ${count} old application(s) into the Jobs app and their documents into your CV? Each PAGS record is removed only after it is read back from Jobs and CV. Nothing is submitted.`)) return;
		setBusy(true);
		setMsg("");
		try {
			const out = await api<LegacyMigrationResponse>(`/v1/instances/${instanceId}/jobs-pipeline/migrate-legacy`, { method: "POST", body: JSON.stringify(dryRun ? { dry_run: true } : { dry_run: false, confirm: MIGRATE_CONFIRM }) });
			setReport(out.migration);
			if (!dryRun) onDone();
		} catch (e) {
			setMsg(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Card className="mb-3 sm:mb-4" data-testid="legacy-move">
			<h3 className="text-base font-bold mb-1">{count} older application{count === 1 ? "" : "s"} still in PAGS</h3>
			<p className="text-sm text-muted mb-3">Move them into the Jobs app (documents into your CV). This agent needs the Jobs and CV grants for it; the check below names any that are missing. Nothing is submitted.</p>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" onClick={() => run(true)} disabled={busy}>Check what would move</Button>
				<Button size="sm" variant="primary" onClick={() => run(false)} disabled={busy || (report?.dryRun === true && report.missingGrants.length > 0)}>Move to Jobs</Button>
			</div>
			{msg && <p className="text-sm text-danger mt-2 break-words">{msg}</p>}
			{report && (
				<div className="mt-3 text-sm" data-testid="legacy-move-report">
					{report.missingGrants.length > 0 && <p className="text-warning mb-1">Missing grants: {report.missingGrants.join(", ")}</p>}
					<p className="text-muted mb-1">{report.dryRun ? `${report.found} would be checked.` : `${report.migrated} moved, ${report.kept} kept, ${report.failed} failed.`}</p>
					<ul className="flex flex-col gap-1">
						{report.applications.map((a) => (
							<li key={a.legacyId} className="break-words">
								{a.title}{a.company ? ` — ${a.company}` : ""}: {a.outcome.replace(/_/g, " ")}{a.reason ? ` (${a.reason})` : ""}{a.link ? <> <a href={a.link} target="_blank" rel="noreferrer" className="text-accent underline">Open in Jobs</a></> : null}
							</li>
						))}
					</ul>
				</div>
			)}
		</Card>
	);
}

const list = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);

/**
 * The Runner's technical settings (#953): tool access, timeouts, escalation, sources and sites. There is no auto-submit
 * switch here (#1771): the owner's auto-submit rules live in the Jobs app and are checked by its submit claim.
 */
export function SubmissionPolicy({ runnerId, onChanged }: { runnerId: string; onChanged: () => void }) {
	const [s, setS] = useState<ApplicationRunnerSettingsView["settings"] | null>(null);
	const [draft, setDraft] = useState({ profile: "", answers: "", signInEmail: "", allowDomains: "" });
	const [msg, setMsg] = useState("");
	const [busy, setBusy] = useState(false);
	const [toolDisclosure, setToolDisclosure] = useState<ApplicationRunnerSettingsView["toolAccessDisclosure"]>();
	const [fullToolsAcknowledged, setFullToolsAcknowledged] = useState(false);
	const load = useCallback(async () => {
		try {
			const v = await api<ApplicationRunnerSettingsView>(`/v1/instances/${runnerId}/application-runner/settings`);
			setS(v.settings);
			setToolDisclosure(v.toolAccessDisclosure);
			setDraft({ profile: v.settings.sources.profile ?? "", answers: v.settings.sources.answers ?? "", signInEmail: v.settings.signInEmail ?? "", allowDomains: v.settings.allowDomains.join(", ") });
			if (v.error) setMsg(v.error);
		} catch (e) {
			setMsg(e instanceof Error ? e.message : String(e));
		}
	}, [runnerId]);
	useEffect(() => {
		load();
	}, [load]);
	if (!s) return null;
	const put = async (body: Record<string, unknown>) => {
		await api(`/v1/instances/${runnerId}/application-runner/settings`, { method: "PUT", body: JSON.stringify(body) });
		await load();
		onChanged();
	};
	const save = async () => {
		setMsg("");
		try {
			await put({
				sources: { profile: draft.profile.trim() || null, answers: draft.answers.trim() || null },
				allowDomains: list(draft.allowDomains),
				signInEmail: draft.signInEmail.trim() || null,
			});
			setMsg("Saved.");
		} catch (e) {
			setMsg(e instanceof Error ? e.message : String(e));
		}
	};
	const saveEscalation = async (body: Pick<ApplicationRunnerSettingsView["settings"], "escalationLevel">) => {
		setBusy(true);
		setMsg("");
		try {
			const saved = await api<ApplicationRunnerSettingsView>(`/v1/instances/${runnerId}/application-runner/settings`, { method: "PUT", body: JSON.stringify(body) });
			// This immediate save must not replace unsaved source or submission-rule drafts.
			setS(saved.settings);
			onChanged();
			setMsg("Escalation level saved for new runs.");
		} catch (e) {
			setMsg(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const saveCommandTimeout = async (body: { browserCommandTimeoutSeconds: number }) => {
		setBusy(true); setMsg("");
		try {
			const saved = await api<ApplicationRunnerSettingsView>(`/v1/instances/${runnerId}/application-runner/settings`, { method: "PUT", body: JSON.stringify(body) });
			setS(saved.settings); onChanged(); setMsg("Browser command timeout saved for new runs.");
		} catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
		finally { setBusy(false); }
	};

	const saveToolAccess = async (body: ToolAccessPatch) => {
		setBusy(true);
		setMsg("");
		try {
			const saved = await api<ApplicationRunnerSettingsView>(`/v1/instances/${runnerId}/application-runner/settings`, { method: "PUT", body: JSON.stringify(body) });
			if (saved.settings.toolAccess !== body.toolAccess || (body.toolAccess === "guarded" && saved.settings.toolAccessAcceptance !== null) || (body.toolAccess === "full" && (saved.settings.toolAccessAcceptance?.revision !== body.acknowledgeFullBrowserTools || saved.settings.toolAccessAcceptance.instanceId !== runnerId))) throw new Error("The server did not confirm the requested tool access and acceptance. Reload before trying again.");
			setS(saved.settings);
			setToolDisclosure(saved.toolAccessDisclosure);
			setFullToolsAcknowledged(false);
			onChanged();
			setMsg(body.toolAccess === "full" ? "Full browser tools enabled for new runs; risk acceptance recorded." : "Guarded tools enabled for new runs; full-tool acceptance cleared.");
		} catch (e) {
			setMsg(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const field = (key: keyof typeof draft, label: string, hint: string) => (
		<label className="flex flex-col gap-0.5 text-xs">
			<span className="font-semibold">{label}</span>
			<input value={String(draft[key])} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} className="bg-paper border border-line rounded px-2 py-1 text-sm" placeholder={hint} />
		</label>
	);
	return (
		<Card className="mt-3 sm:mt-4">
			<ApplicationToolAccessSettings settings={s} disclosure={toolDisclosure} busy={busy} acknowledged={fullToolsAcknowledged} onAcknowledge={setFullToolsAcknowledged} onChange={(body) => void saveToolAccess(body)} />
			<ApplicationCommandTimeoutSettings key={s.browserCommandTimeoutSeconds ?? 600} value={s.browserCommandTimeoutSeconds} busy={busy} onChange={(body) => void saveCommandTimeout(body)} />
			<ApplicationEscalationSettings value={s.escalationLevel} fullToolAccess={s.toolAccess === "full"} busy={busy} onChange={(body) => void saveEscalation(body)} />
			<div className="flex flex-wrap items-center gap-2 mb-1">
				<h3 className="text-base font-bold">Runner settings</h3>
				{s.toolAccess === "full" && <span className="text-xs font-semibold">Full tools can perform real actions the submit claim cannot see</span>}
			</div>
			<p className="text-sm text-muted mb-2">
				{s.toolAccess === "full" ? "The model is instructed to respect submission authorization, but arbitrary browser code can perform real actions even when a submit claim is refused." : "Applications are filled on your machine, and the Runner asks the Jobs app for a single-use claim before every submit — nothing is sent without your approval or your Jobs auto-submit rule."} Auto-submit rules, the daily cap and approvals are in the Jobs app.
			</p>
			<div className="grid sm:grid-cols-2 gap-2 mb-2">
				{field("profile", "Profile file (in your workspace)", "profile.md")}
				{field("answers", "Answers file (optional)", "answers.md")}
				{field("signInEmail", "SEEK sign-in email (signs in with the emailed code)", "the address your SEEK account uses")}
				{field("allowDomains", "Extra sites the Runner may visit", "boards.greenhouse.io, jobs.lever.co")}
			</div>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" variant="primary" onClick={save}>
					Save settings
				</Button>
			</div>
			{msg && <p className="text-sm mt-2 break-words">{msg}</p>}
		</Card>
	);
}
