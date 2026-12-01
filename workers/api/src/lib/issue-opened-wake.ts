/**
 * A newly opened GitHub issue wakes the idle coders bound to its repository (#1740).
 *
 * ── The gap
 *
 * Auto-pickup (#1233) is woken two ways: when a run ends with nothing behind it (`wakeIdleCoder`), and by the timer
 * (`sweepAutoPickup`), which leaves a coder that just found nothing eligible alone for `AUTO_PICKUP_IDLE_RECHECK_MS` — thirty minutes.
 * So an eligible issue filed into an idle coder's empty queue waited for the next sweep, and nothing on the authenticated GitHub App webhook
 * (`routes/github.ts`, signature-verified) listened for `issues` events: only `workflow_run` was handled.
 *
 * ── What this is, and is not
 *
 * A HINT to run the picker that already exists. It calls the same `wakeIdleCoder` the end of a run calls, so everything the picker does
 * is unchanged and is NOT re-implemented here: the one switch (`autoPickup.enabled`), triage precedence, the explicit queue going first
 * and a busy or parked coder being left alone (`coderBlocker`), the pause/question/runner/budget gate (`queueGate`), the daily and attempt
 * caps, priority and exclusions, the start guard, and the atomic admission that stops two wakes starting the same issue. The event's own
 * issue number is never passed on: the picker chooses, exactly as it would after a run. A replayed delivery, an overlapping finish or
 * sweep, or a simultaneous manual queue therefore meets the same claim and the same refusals as any two wakes do.
 *
 * ── Who may be woken
 *
 * Only an instance that (1) is active, (2) has auto-pickup switched on, (3) has a repo bound to `repository.full_name` (case-insensitive),
 * and (4) belongs to a user with a verified `github_installations` binding for THIS delivery's installation id AND the repository's owner.
 * A delivery that names an installation nobody here is bound to wakes nobody. Nothing about the instances found is returned to GitHub.
 *
 * The trigger and its result go to the platform event log without the issue's title or body.
 */
import { wakeIdleCoder } from "./auto-pickup.js";
import { clipMarked } from "./clip-marked.js";
import { logEvent } from "./events.js";
import type { Env } from "../types.js";

const FULL_NAME = /^[\w.-]+\/[\w.-]+$/;

/** Coders woken for one delivery: a bound on the GitHub reads one event can cause. The sweep reaches any beyond it. */
export const ISSUE_WAKE_LIMIT = 25;

export interface IssueWakeTarget {
	instanceId: string;
	userId: string;
}

/** The active, auto-pickup-enabled instances with a repo bound to `fullName`, owned by a user bound to this installation and owner. */
export async function codersForIssueEvent(env: Pick<Env, "DB">, fullName: string, installationId: number): Promise<IssueWakeTarget[]> {
	const owner = fullName.split("/")[0];
	const { results } = await env.DB.prepare(
		`SELECT DISTINCT i.id AS instance_id, i.user_id AS user_id
		   FROM coding_repos cr
		   JOIN agent_instances i ON i.id = cr.instance_id AND i.user_id = cr.user_id
		   JOIN github_installations gi ON gi.user_id = i.user_id AND gi.installation_id = ?2 AND lower(gi.account_login) = lower(?3)
		  WHERE lower(cr.github_repo) = lower(?1)
		    AND i.status = 'active' AND json_valid(i.config) AND json_extract(i.config, '$.autoPickup.enabled') = 1
		  ORDER BY i.id LIMIT ?4`,
	)
		.bind(fullName, installationId, owner, ISSUE_WAKE_LIMIT)
		.all<{ instance_id: string; user_id: string }>();
	return (results ?? []).map((r) => ({ instanceId: r.instance_id, userId: r.user_id }));
}

export type IssueOpenedResult = { ignored: string } | { woken: Array<IssueWakeTarget & { result: string }> };

/**
 * Handle one verified `issues` delivery. Returns what it did; never throws. Anything but an `opened` action on a well-formed repository
 * from a known installation is ignored. `wake` is injectable for tests; it defaults to the wake a finished run uses.
 */
export async function wakeCodersOnIssueOpened(env: Env, payload: unknown, wake: typeof wakeIdleCoder = wakeIdleCoder): Promise<IssueOpenedResult> {
	const p = payload as { action?: unknown; repository?: { full_name?: unknown }; installation?: { id?: unknown } } | null;
	if (p?.action !== "opened") return { ignored: "not an issue-opened event" };
	const fullName = typeof p.repository?.full_name === "string" ? p.repository.full_name : "";
	if (!FULL_NAME.test(fullName)) return { ignored: "the event names no valid repository" };
	const installationId = p.installation?.id;
	if (typeof installationId !== "number" || !Number.isSafeInteger(installationId)) return { ignored: "the event names no installation" };

	let targets: IssueWakeTarget[];
	try {
		targets = await codersForIssueEvent(env, fullName, installationId);
	} catch (e) {
		return { ignored: `the bound coders could not be read: ${e instanceof Error ? e.message : String(e)}` };
	}
	if (!targets.length) return { ignored: "no auto-pickup coder is bound to this repository and installation" };

	const woken: Array<IssueWakeTarget & { result: string }> = [];
	for (const t of targets) {
		let result: string;
		try {
			result = await wake(env, t.instanceId, t.userId);
		} catch (e) {
			result = `wake failed: ${e instanceof Error ? e.message : String(e)}`;
		}
		woken.push({ ...t, result });
		// The trigger and what the picker answered — never the issue's title or body, which this function never reads.
		await logEvent(env, {
			source: "coding",
			event: "auto_pickup.issue_opened_wake",
			level: "info",
			userId: t.userId,
			instanceId: t.instanceId,
			message: clipMarked(`A new issue was opened in ${fullName}; woke the idle coder — ${result}`, 300),
		}).catch(() => undefined);
	}
	return { woken };
}
