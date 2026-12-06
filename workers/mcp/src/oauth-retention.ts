/**
 * How long an MCP connection stays authorized, and how it stays alive without a browser (#1749).
 *
 * Before: one 30-day OAuth access token carrying a 30-day PAGS session. Now:
 *   · the ACCESS token is short (`ACCESS_TOKEN_TTL_SECONDS`, one hour) — it is what travels on every request;
 *   · the grant lives for the owner's chosen RETENTION (30, 90 or 180 days; 90 by default), the maximum renewal window, enforced by the library's
 *     refresh-token expiry — never a longer-lived bearer token, never perpetual;
 *   · a client renews unattended with a ROTATING, client-bound refresh token (the library rotates it on every use and refuses a replay);
 *   · the PAGS session embedded in the grant is re-minted on every token issue, valid only slightly longer than the access token it rides in, so
 *     revoking the grant (or the retention ending) cuts the session off within that window instead of leaving a 30-day bearer behind.
 *
 * The retention is chosen at an explicit authorization (the consent page). A grant that predates this has no stored preference: it keeps the expiry
 * it already had, gets the same short tokens, and never silently gains validity.
 *
 * Nothing here widens a grant: scopes, client, resource and PKCE are the library's and are untouched; the callback only re-signs the SAME owner's
 * identity from a session this worker's key already signed, and refuses (`invalid_grant`) when it cannot prove that.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** One hour. Short on purpose: a leaked access token, and the session inside it, are useful for at most this long. */
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
/** The embedded session outlives its access token by this much, so a request that starts at the last second still authenticates. */
export const EMBEDDED_SESSION_MARGIN_SECONDS = 300;

export const RETENTION_OPTIONS = [30, 90, 180] as const;
export type RetentionDays = (typeof RETENTION_OPTIONS)[number];
export const DEFAULT_RETENTION_DAYS: RetentionDays = 90;
const DAY_SECONDS = 86_400;

/** The retention a value names: one of the offered options, else the default. Anything else — a number outside the set, text, a missing value — is the default, never "longer". */
export function parseRetentionDays(value: unknown): RetentionDays {
	const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
	return (RETENTION_OPTIONS as readonly number[]).includes(n) ? (n as RetentionDays) : DEFAULT_RETENTION_DAYS;
}

export const retentionSeconds = (days: RetentionDays): number => days * DAY_SECONDS;

/**
 * How long a dynamically registered client stays registered. The library's default is 90 days FROM REGISTRATION, whether or not the client is used — so a
 * 180-day (or a late 90-day) grant would die early with `invalid_client` while its own window was still open. The longest window plus a margin, and the
 * registration is renewed at every explicit authorization ({@link renewClientRegistration}), so a grant is always covered by the client it was made under.
 */
export const CLIENT_REGISTRATION_TTL_SECONDS = (Math.max(...RETENTION_OPTIONS) + 20) * DAY_SECONDS;

/** Re-put the client's record, which restarts its registration lifetime. Best-effort: a client the library does not store (or a failed write) must not stop a sign-in. */
export async function renewClientRegistration(helpers: { updateClient?: (clientId: string, updates: Record<string, never>) => Promise<unknown> } | undefined, clientId: string): Promise<void> {
	try {
		await helpers?.updateClient?.(clientId, {});
	} catch {
		/* the grant is still made; its client keeps the lifetime it already had */
	}
}

/** The props a grant stores (`oauth-provider.ts` writes them, `PagsMcp` reads the first three). */
export interface GrantProps {
	authToken: string;
	mcpScopes: string[];
	mcpSubject?: string;
	/** The retention chosen at authorization; absent on a grant that predates #1749. */
	retentionDays?: RetentionDays;
	/** Set on a grant made for an outside app (#1752): the grant row on the PAGS API this authorization is for. Such a grant reaches only `/v1/instances/…` tasks, never `/mcp`. */
	appGrant?: AppGrantProps;
}

export interface AppGrantProps {
	/** `instance_app_grants.id` on the PAGS API. */
	id: string;
	instanceId: string;
	/** `fas:<appId>`. */
	app: string;
	dailyCap: number;
}

/** The env the token-exchange callback needs: the key that signs grant tokens, and where the PAGS API is. */
export interface ProviderCallEnv {
	SESSION_SIGNING_KEY?: string;
	API_BASE?: string;
}

const envStore = new AsyncLocalStorage<ProviderCallEnv>();

/** The env of the request being served, when there is one — read by the token-exchange callback. */
export const currentProviderEnv = (): ProviderCallEnv | undefined => envStore.getStore();

/** Make the Worker's env readable by the token-exchange callback, which the library calls without it. */
export function withProviderEnv<H extends { fetch: (request: Request, env: never, ctx: ExecutionContext) => Promise<Response> | Response }>(handler: H): H {
	const wrapped = {
		...handler,
		fetch: (request: Request, env: ProviderCallEnv, ctx: ExecutionContext) => envStore.run({ SESSION_SIGNING_KEY: env.SESSION_SIGNING_KEY, API_BASE: env.API_BASE }, () => (handler.fetch as (r: Request, e: unknown, c: ExecutionContext) => Promise<Response> | Response)(request, env, ctx)),
	};
	return wrapped as unknown as H;
}
