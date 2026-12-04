import MarkdownText from "./MarkdownText";
import DecisionDetail from "./DecisionDetail";
import { type DecisionView, type DecisionsPage, type DecisionsResponse, decisionLogLine, decisionPath, decisionsPagePath, mergeDecisions, parseDecisionRef, sessionIdOfCard } from "../lib/decisionView";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@proagentstore/sdk/client";
import { usePolling } from "@proagentstore/sdk/hooks";

/**
 * A board card's ordered action log (#1108) — every step the agent took on the card, oldest first,
 * for any task type. Reads `GET /v1/instances/:id/tasks/:taskId/actions`: pages forward with
 * `nextCursor`, and once caught up, polls from `tail` while the task runs so only new steps arrive.
 * Artifact URLs come from the server already reduced to origin + path (#1069).
 */
interface ActionArtifact {
	label: string;
	url: string;
}
interface ActionEntry {
	id: string;
	ts: string;
	actor: string;
	actionType: string;
	summary: string;
	status: "running" | "ok" | "error" | "skipped";
	artifacts: ActionArtifact[];
	/** A coordinator decision's `<sessionId>~<decisionId>` (#1743): what the expandable detail opens. */
	ref?: string;
}
interface ActionLogPage {
	entries: ActionEntry[];
	hasMore: boolean;
	nextCursor: string | null;
	tail: string | null;
	total: number;
}

const STATUS_ICON: Record<ActionEntry["status"], string> = { running: "⏳", ok: "✓", error: "✕", skipped: "–" };
const STATUS_CLASS: Record<ActionEntry["status"], string> = { running: "text-accent", ok: "text-success", error: "text-danger", skipped: "text-muted-soft" };
const stamp = (t: string) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** A decision line's expandable detail (#1743): fetched when opened, so the log itself stays one cheap list. */
export function DecisionToggle({ instanceId, refId }: { instanceId: string; refId: string }) {
	const [open, setOpen] = useState(false);
	const [view, setView] = useState<DecisionView | null>(null);
	const [error, setError] = useState("");
	const parsed = parseDecisionRef(refId);
	const sessionId = parsed?.sessionId;
	const decisionId = parsed?.decisionId;
	useEffect(() => {
		if (!open || !sessionId || !decisionId) return;
		let live = true;
		api<DecisionsResponse>(decisionPath(instanceId, { sessionId, decisionId }))
			.then((r) => {
				if (live) {
					setView(r.decisions[0] ?? null);
					setError("");
				}
			})
			.catch((e: unknown) => {
				if (live) setError(e instanceof Error ? e.message : String(e));
			});
		return () => {
			live = false;
		};
	}, [open, instanceId, sessionId, decisionId]);
	if (!parsed) return null;
	return (
		<div>
			<button type="button" onClick={() => setOpen(!open)} className="text-2xs text-accent underline min-h-11 sm:min-h-0" aria-expanded={open}>
				{open ? "▾ Hide decision details" : "▸ Decision details"}
			</button>
			{open && error && <p className="text-danger">Could not load the decision: {error}</p>}
			{open && !error && !view && <p className="text-muted-soft">Loading…</p>}
			{open && view && <DecisionDetail d={view} />}
		</div>
	);
}

/** One decision as a log row (#1743), with its details inline: the view is already in hand, so opening it costs no request. */
function DecisionRow({ view }: { view: DecisionView }) {
	const [open, setOpen] = useState(false);
	return (
		<div>
			<button type="button" onClick={() => setOpen(!open)} className="text-2xs text-accent underline min-h-11 sm:min-h-0" aria-expanded={open}>
				{open ? "▾ Hide decision details" : "▸ Decision details"}
			</button>
			{open && <DecisionDetail d={view} />}
		</div>
	);
}

export default function ActionLog({ instanceId, taskId, running }: { instanceId: string; taskId: string; running: boolean }) {
	const [entries, setEntries] = useState<ActionEntry[]>([]);
	const [cursor, setCursor] = useState<string | null>(null);
	const [hasMore, setHasMore] = useState(false);
	const [total, setTotal] = useState(0);
	const [error, setError] = useState("");
	// The coordinator's decisions for a coding run's card (#1743), read from the owner-scoped decision timeline — not from stored card lines, so a
	// decision made before its lines existed (or whose lines were never written) is still here, with its outcome joined by id.
	const sessionId = sessionIdOfCard(taskId);
	const [decisions, setDecisions] = useState<Map<string, DecisionView>>(new Map());
	const [decisionError, setDecisionError] = useState("");
	const decisionCursor = useRef(0);
	const base = `/v1/instances/${instanceId}/tasks/${encodeURIComponent(taskId)}/actions?limit=50`;

	const fetchDecisions = useCallback(async () => {
		if (!sessionId) return;
		try {
			for (let page = 0; page < 10; page++) {
				const r = await api<DecisionsPage>(decisionsPagePath(instanceId, sessionId, decisionCursor.current));
				if (r.decisions.length) setDecisions((prev) => mergeDecisions(prev, r.decisions));
				decisionCursor.current = Math.max(decisionCursor.current, r.nextSeq);
				if (!r.hasMore) break;
			}
			setDecisionError("");
		} catch (e) {
			setDecisionError(e instanceof Error ? e.message : String(e));
		}
	}, [instanceId, sessionId]);

	const fetchFrom = useCallback(
		async (from: string | null) => {
			try {
				const page = await api<ActionLogPage>(`${base}${from ? `&cursor=${encodeURIComponent(from)}` : ""}`);
				setEntries((prev) => {
					const seen = new Set(prev.map((e) => e.id));
					return [...prev, ...page.entries.filter((e) => !seen.has(e.id))];
				});
				setHasMore(page.hasMore);
				setTotal(page.total);
				setCursor(page.tail ?? from);
				setError("");
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
		},
		[base],
	);

	useEffect(() => {
		setEntries([]);
		setCursor(null);
		void fetchFrom(null);
	}, [fetchFrom]);

	useEffect(() => {
		setDecisions(new Map());
		decisionCursor.current = 0;
		void fetchDecisions();
	}, [fetchDecisions]);

	// Live: once the whole log is loaded, poll from its tail while the task is still running.
	usePolling(
		() => {
			void fetchDecisions();
			return fetchFrom(cursor);
		},
		3000,
		running && !hasMore,
	);

	// One list, oldest first: the card's lines, with each decision the timeline holds shown ONCE, joined with its outcome — the stored decision/outcome
	// lines for it (written since #1743 shipped) are replaced by that joined row; a stored line for a decision the timeline does not hold is kept.
	const rows = useMemo(() => {
		const known = new Set(decisions.keys());
		const kept = entries.filter((e) => !(e.actionType === "decision" && known.has(parseDecisionRef(e.ref)?.decisionId ?? "")));
		const fromDecisions = [...decisions.values()].map((view) => {
			const line = decisionLogLine(view);
			const entry: ActionEntry = { id: line.id, ts: line.ts, actor: "coordinator", actionType: "decision", summary: line.summary, status: line.status, artifacts: [] };
			return { entry, view };
		});
		return [...kept.map((entry) => ({ entry, view: null as DecisionView | null })), ...fromDecisions].sort((a, b) => Date.parse(a.entry.ts) - Date.parse(b.entry.ts));
	}, [entries, decisions]);

	return (
		<div className="text-xs">
			{error && <p className="text-danger mb-1">Could not load the action log: {error}</p>}
			{decisionError && <p className="text-danger mb-1">Could not load the coordinator's decisions: {decisionError}</p>}
			{!error && rows.length === 0 && <p className="text-muted-soft">No actions recorded on this card yet.</p>}
			<ol className="space-y-1">
				{rows.map(({ entry: e, view }) => (
					<li key={e.id} className="flex gap-2 items-start">
						<span className={`w-4 shrink-0 text-center ${STATUS_CLASS[e.status]}`} title={e.status}>
							{STATUS_ICON[e.status]}
						</span>
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap gap-1.5 items-center text-2xs text-muted-soft">
								<span>{stamp(e.ts)}</span>
								<span className="px-1 rounded border border-line">{e.actionType}</span>
								<span>{e.actor}</span>
							</div>
							<MarkdownText text={e.summary} />
							{view ? <DecisionRow view={view} /> : e.actionType === "decision" && e.ref && <DecisionToggle instanceId={instanceId} refId={e.ref} />}
							{e.artifacts.length > 0 && (
								<div className="flex flex-wrap gap-2 text-2xs">
									{e.artifacts.map((a) => (
										// A phone-sized tap target (#1129) — a 16px-tall commit link is hard to hit; desktop is unchanged.
										<a key={a.url} href={a.url} target="_blank" rel="noopener noreferrer" className="text-accent underline break-all inline-flex items-center min-h-11 sm:min-h-0">
											{a.label}
										</a>
									))}
								</div>
							)}
						</div>
					</li>
				))}
			</ol>
			{hasMore && (
				<button type="button" onClick={() => void fetchFrom(cursor)} className="mt-1 text-2xs text-accent underline min-h-11 sm:min-h-0">
					Load more ({entries.length} of {total})
				</button>
			)}
		</div>
	);
}

/** The board card's toggle: the log opens inline, under the card, and polls only while open. */
export function CardActionLog({ instanceId, taskId, running }: { instanceId: string; taskId: string; running: boolean }) {
	const [open, setOpen] = useState(false);
	return (
		<div className="mt-2">
			<button type="button" onClick={() => setOpen(!open)} className="text-2xs text-muted hover:text-accent min-h-11 sm:min-h-0" aria-expanded={open}>
				{open ? "▾ Hide log" : "▸ Action log"}
			</button>
			{/* The log flows in the board (#1307): a capped box with its own scrollbar inside the tab that already scrolls
			    nested two vertical scrollers. Order, links and Load more are unchanged; the run page's log was never capped. */}
			{open && (
				<div className="mt-1 border-t border-line/60 pt-1">
					<ActionLog instanceId={instanceId} taskId={taskId} running={running} />
				</div>
			)}
		</div>
	);
}
