/**
 * The token-exchange callback that applies the retention and re-mints the embedded session (#1749). Its own file because it needs the OAuth library as a
 * VALUE (`OAuthError`), which only loads inside the Workers runtime: `oauth-retention.ts` stays pure so the consent page and its tests can use it anywhere.
 */
import { OAuthError, type TokenExchangeCallbackOptions, type TokenExchangeCallbackResult } from "@cloudflare/workers-oauth-provider";
import { ACCESS_TOKEN_TTL_SECONDS, CLIENT_REGISTRATION_TTL_SECONDS, currentProviderEnv, DEFAULT_RETENTION_DAYS, EMBEDDED_SESSION_MARGIN_SECONDS, type GrantProps, parseRetentionDays, retentionSeconds } from "./oauth-retention.js";
import { readMcpSessionClaims, signMcpSession } from "./session.js";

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
