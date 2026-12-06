# How long an MCP connection stays authorized (#1749)

A client (Codex, ChatGPT, any MCP host) connects once in a browser and then **renews by itself** until the window you chose ends. The window is a *maximum
renewal period*, not a long-lived bearer token.

| | |
|---|---|
| Access token | **one hour**. This is what travels on every request. |
| Renewal window | **30, 90 or 180 days**, chosen on the consent page, **90 by default**. Enforced by the refresh token's own expiry; it is never extended by renewing and is never perpetual. |
| Refresh token | rotating and bound to the client that was authorized. Each renewal returns a new one; once its successor has been used, every older one is refused. |
| Embedded PAGS session | re-minted on **every** token issue, valid only slightly longer than its access token (an hour plus five minutes), so revoking a grant, or the window ending, cuts the session off within about an hour. |
| Unchanged | the 10-minute sign-in request and one-time codes, PKCE `S256`, the client, resource and scope binding, every tool approval gate, and audit redaction. A refresh never widens scopes. |

## What a client sees

- **Within the window:** an expired access token or a restarted CLI refreshes transparently — same scopes, no browser.
- **After the window, or after the grant is revoked:** the refresh is refused with OAuth `invalid_grant`; the client must reconnect once. The error text names
  reconnecting and contains no token, session or secret.
- **If the platform cannot re-sign the session** (for example its signing key changed): the refresh is refused the same way. It is never answered with the old,
  longer-lived session.

## Existing connections

A grant made before this change has no saved preference and none is invented. It keeps the expiry it already had (the library's 30-day refresh window), starts
getting one-hour access tokens and short sessions on its next renewal, and never gains validity. The saved choice applies from the next explicit authorization.

## Registered clients

A dynamically registered client used to expire 90 days after registration whether or not it was used, which would have ended a 180-day (or a late 90-day)
grant early with `invalid_client`. Registrations now last 200 days (the longest window plus a margin) and are renewed at every explicit authorization.

## What is proven, and what is not

Proven in `workers/mcp/src/oauth-lifecycle.test.ts`, through the real OAuth library on simulated time with synthetic credentials: the three windows and their
caps, unattended renewal across 90 days with the original session long expired, rotation and replay, client binding, PKCE, revocation, fail-closed refusal, and
existing grants. **Not proven here:** that a real scheduled Codex client renews unattended against the deployed build. That needs a real client.

Not built yet: a screen in the Console to see an authorization's expiry, change the preference, or revoke a device/session. Until then the choice is made on the
consent page and a connection is ended by its window running out.
