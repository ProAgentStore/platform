import { ACTION_LABEL, type DecisionView, EVIDENCE_KIND_LABEL, EVIDENCE_STATE_LABEL, STATE_LABEL, TONE_CLASS, evidenceLine, gapText, linkedCallLine, linkedCallTone, outcomeLine } from "../lib/decisionView";

/**
 * One coordinator decision, expanded (#1743): what it chose and why, the evidence it had (and what it did NOT), the linked tool call, and what
 * actually happened. Presentational only — the viewer fetches the joined record and hands it here — so the same words render in the run page's
 * action log and wherever else a decision is opened. Ids, sizes and digests only: the record never held a prompt, an instruction or private reasoning.
 */
export default function DecisionDetail({ d }: { d: DecisionView }) {
	const state = STATE_LABEL[d.state];
	return (
		<div className="mt-1 rounded border border-line/60 p-2 text-2xs space-y-1.5" data-decision-id={d.decisionId}>
			<div>
				<span className="font-semibold">{ACTION_LABEL[d.action] ?? d.action}</span> <span className="text-muted-soft">({d.reasonCode}, round {d.round})</span>
			</div>
			<div>
				<span className="font-semibold">Reason: </span>
				{d.reason ? d.reason : <span className="text-muted-soft">none was given — nothing has been reconstructed</span>}
			</div>
			<div className={TONE_CLASS[state.tone]} data-state={d.state}>
				<span aria-hidden="true">{state.icon} </span>
				{outcomeLine(d)}
			</div>
			<div>
				<div className="font-semibold">Evidence it had</div>
				<ul className="space-y-0.5">
					{d.evidence.map((e, i) => {
						const s = EVIDENCE_STATE_LABEL[e.state];
						return (
							<li key={`${e.kind}-${e.id ?? i}`} data-evidence-state={e.state}>
								<span>{EVIDENCE_KIND_LABEL[e.kind] ?? e.kind}: </span>
								<span className={TONE_CLASS[s.tone]}>{s.label}</span>
								{evidenceLine(e) && <span className="text-muted-soft"> — {evidenceLine(e)}</span>}
							</li>
						);
					})}
				</ul>
			</div>
			{d.linkedCalls.length > 0 && (
				<div>
					<div className="font-semibold">Linked tool call</div>
					<ul className="space-y-0.5">
						{d.linkedCalls.map((c) => (
							<li key={c.requestId} className={TONE_CLASS[linkedCallTone(c)]} data-linked-found={c.found ? "yes" : "no"}>
								{linkedCallLine(c)}
							</li>
						))}
					</ul>
				</div>
			)}
			{d.gaps.length > 0 && (
				<details>
					<summary className="cursor-pointer text-muted-soft">What this record cannot say ({d.gaps.length})</summary>
					<ul className="list-disc pl-4 text-muted-soft">
						{d.gaps.map((g) => (
							<li key={g}>{gapText(g)}</li>
						))}
					</ul>
				</details>
			)}
			<div className="text-muted-soft break-all">Decision id {d.decisionId}</div>
		</div>
	);
}
