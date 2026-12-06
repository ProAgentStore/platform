/**
 * The token-exchange callback that applies the retention and re-mints the embedded session (#1749). Its own file because it needs the OAuth library as a
 * VALUE (`OAuthError`), which only loads inside the Workers runtime: `oauth-retention.ts` stays pure so the consent page and its tests can use it anywhere.
 */
import { OAuthError, type TokenExchangeCallbackOptions, type TokenExchangeCallbackResult } from "@cloudflare/workers-oauth-provider";
import { ACCESS_TOKEN_TTL_SECONDS, type AppGrantProps, CLIENT_REGISTRATION_TTL_SECONDS, currentProviderEnv, DEFAULT_RETENTION_DAYS, EMBEDDED_SESSION_MARGIN_SECONDS, type GrantProps, parseRetentionDays, retentionSeconds } from "./oauth-retention.js";
import { APP_GRANT_REFRESH_SECONDS, APP_HEADER } from "./oauth-app-grant.js";
import { apiBase } from "./http.js";
import { readMcpSessionClaims, signAppGrantToken, signMcpSession } from "./session.js";

/** The three token options the provider is built with — shared by the worker entry and the lifecycle test, so what is tested is what is deployed. */
export const MCP_TOKEN_OPTIONS = {
	accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
	refreshTokenTTL: retentionSeconds(DEFAULT_RETENTION_DAYS),
	clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
	tokenExchangeCallback: (options: TokenExchangeCallbackOptions) => mcpTokenExchange(options),
};

const reconnect = (description: string): OAuthError => new OAuthError("invalid_grant", { description, statusCode: 400 });

/**
 * Called by the library for every token it issues (the first exchange and every refresh). It re-mints the embedded session so it is short-lived and
 * fresh, and — at the first exchange only — sets this grant's refresh lifetime to the owner's retention.
 */
export async function mcpTokenExchange(options: TokenExchangeCallbackOptions): Promise<TokenExchangeCallbackResult> {
	const props = options.props as Partial<GrantProps> | undefined;
	// An outside app's grant (#1752) has its own lifetime and is asked about at the platform on every token.
	if (props?.appGrant) return appGrantTokenExchange(options, props, props.appGrant);
	const key = currentProviderEnv()?.SESSION_SIGNING_KEY;
	const first = options.grantType === "authorization_code";
	// Can the identity be re-signed? If not, a refresh is REFUSED with a safe, precise error — never answered with the old, longer-lived session.
	const claims = key && props?.authToken ? await readMcpSessionClaims(props.authToken, key) : null;
	if (!claims || !key) {
		if (first) return { accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS, refreshTokenTTL: retentionSeconds(parseRetentionDays(props?.retentionDays)) };
		throw reconnect("This connection can no longer be renewed. Reconnect ProAgentStore from your client.");
	}
	const authToken = await signMcpSession(claims, key, ACCESS_TOKEN_TTL_SECONDS + EMBEDDED_SESSION_MARGIN_SECONDS);
	if (first) {
		const retentionDays = parseRetentionDays(props?.retentionDays);
		return { accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS, refreshTokenTTL: retentionSeconds(retentionDays), newProps: { ...props, authToken, retentionDays } };
	}
	// A refresh keeps the grant's own cap: the library refuses to change it and clamps the new access token to what is left of it.
	return { accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS, newProps: { ...props, authToken } };
}

/**
 * The token-exchange callback for an app grant: at the first exchange and at every refresh it asks the PAGS API whether the grant still stands (a revoked
 * one is `invalid_grant`, so the refresh token is dead the moment the owner revokes), tells it which provider grant this is, and stores a fresh grant token.
 * If the API cannot be asked, nothing is issued (503): a grant is never extended on a guess.
 */
export async function appGrantTokenExchange(options: TokenExchangeCallbackOptions, props: Partial<GrantProps>, grant: AppGrantProps): Promise<TokenExchangeCallbackResult> {
	const env = currentProviderEnv();
	const key = env?.SESSION_SIGNING_KEY;
	const uid = props.mcpSubject;
	if (!key || !uid) throw reconnect("This connection can no longer be renewed. Connect the app again.");
	const first = options.grantType === "authorization_code";
	const authToken = await signAppGrantToken({ gid: grant.id, uid, instanceId: grant.instanceId, app: grant.app }, key, ACCESS_TOKEN_TTL_SECONDS + EMBEDDED_SESSION_MARGIN_SECONDS);
	const res = await fetch(`${apiBase(env)}/v1/app-grants/self/exchange`, {
		method: "POST",
		headers: { Authorization: `Bearer ${authToken}`, [APP_HEADER]: grant.app.replace(/^fas:/, ""), "Content-Type": "application/json" },
		body: JSON.stringify(first ? { kind: "grant", oauth_user_id: options.userId, oauth_grant_id: options.grantId } : { kind: "refresh" }),
	}).catch(() => null);
	if (!res || res.status >= 500) throw new OAuthError("temporarily_unavailable", { description: "ProAgentStore could not confirm this access just now. Try again shortly.", statusCode: 503 });
	if (!res.ok) throw reconnect("This access was revoked. The owner must allow the app again.");
	const newProps: GrantProps = { ...(props as GrantProps), authToken, appGrant: grant };
	return first ? { accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS, refreshTokenTTL: APP_GRANT_REFRESH_SECONDS, newProps } : { accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS, newProps };
}
