import { useCallback, useEffect, useState } from "react";
import { api } from "@proagentstore/sdk/client";
import { type AppGrant, type AppGrantsResponse, appGrantSource } from "../lib/appGrants";

/**
 * Outside apps the owner has allowed to run read-only web lookups on THIS agent (#1752), each revocable here. Revoking ends the app's access at once: its
 * refresh token stops working and its next call is refused. Shown only when there is at least one, since the grant is made from the app, not here.
 */
export function AppGrantsPanel({ instanceId }: { instanceId: string }) {
	const [grants, setGrants] = useState<AppGrant[] | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(() => {
		api<AppGrantsResponse>(`/v1/instances/${encodeURIComponent(instanceId)}/app-grants`)
			.then((d) => setGrants(d.grants))
			.catch(() => setGrants([]));
	}, [instanceId]);
	useEffect(load, [load]);

	const revoke = async (grant: AppGrant) => {
		setError("");
		try {
			await api(`/v1/instances/${encodeURIComponent(instanceId)}/app-grants/${encodeURIComponent(grant.id)}`, { method: "DELETE" });
			setGrants((current) => (current ?? []).filter((g) => g.id !== grant.id));
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not revoke this app's access.");
		}
	};

	if (!grants || grants.length === 0) return null;
	return (
		<div className="mb-4" data-testid="app-grants-panel">
			<div className="text-sm mb-2">
				<span className="font-semibold">Apps allowed to use this agent</span>
				<p className="text-2xs text-muted-soft mt-0.5">Each can run read-only web lookups here, up to its daily limit, and nothing else. Revoke to end its access immediately.</p>
			</div>
			<div className="pl-0 sm:pl-3 border-l-0 sm:border-l sm:border-line">
				{error && <p className="text-xs text-danger mb-2">{error}</p>}
				<div className="flex flex-col gap-1.5">
					{grants.map((grant) => (
						<div key={grant.id} className="flex items-center justify-between gap-2 text-xs bg-paper border border-line rounded-lg px-2.5 py-2">
							<span className="min-w-0">
								<span className="font-semibold">{grant.appName}</span> <span className="text-muted">· {appGrantSource(grant.app)} · up to {grant.dailyCap} a day</span>
								<span className="block text-muted-soft">{grant.lastUsedAt ? `Last used ${grant.lastUsedAt} UTC` : "Not used yet"}</span>
							</span>
							<button type="button" onClick={() => void revoke(grant)} className="shrink-0 text-muted hover:text-danger" aria-label={`Revoke ${grant.appName}`}>
								Revoke
							</button>
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
