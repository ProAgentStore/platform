# Scoped OAuth grants for outside apps (#1752, epic #1750)

A FreeAppStore app asks the owner, once, to run `web.extract` on **one** of their instances, always an instance of the dedicated **Web Lookup** agent (#1762). The app (through the FreeAppStore backend) gets a token that can do that and nothing
else. It is never a PAGS session. The task itself is #1751; this is the grant around it.

## Shape

It reuses the `@cloudflare/workers-oauth-provider` instance that serves MCP (`workers/mcp`, see `mcp-oauth-reconnect.md`); there is no second OAuth server.

| Piece | Where |
|---|---|
| Authorize, token, revoke (RFC 7009) | `https://mcp.proagentstore.online/authorize`, `/token` (the provider's own endpoints) |
| Consent screen, instance choice, token callback, API proxy | `workers/mcp/src/oauth-app-grant.ts` |
| The grant row, daily counter, audit, task list | `workers/api/src/lib/app-grants.ts`, migration `0356_instance_app_grants.sql` |
| The only door the grant token opens | `workers/api/src/routes/app-grant-gate.ts` (allowlist; everything else is 403) |
| Owner routes (eligible instances, record consent, list, revoke) | `workers/api/src/routes/app-grants.ts` |
| Console: list and revoke | `store/console/src/components/AppGrantsPanel.tsx` (Permissions & Connections) |

## Flow

1. The FreeAppStore backend sends the owner's browser to `/authorize` with `client_id=freeappstore-backend`, `scope=web.extract`, PKCE `S256`, `app=<appId>` and an optional display `app_name`.
2. The consent screen names the app and the store, the scope and the daily cap. The owner signs in (GitHub or Google, the same sign-in as MCP).
3. The owner confirms the Web Lookup agent. Only the owner's **active instances of the `web-lookup` catalog agent with no connector attached** are eligible (no file-connector grant, write consent, MCP consent, HTTP credential binding or vault login). The screen shows one of three things:
   - **One Web Lookup instance:** it is named, no picker. Several: a picker.
   - **None, and a machine is ready:** the screen says Allow creates a Web Lookup agent and runs it on the owner's computer. A machine is ready when it is connected (seen in the last 15 minutes), has a stable machine id and advertises `web.extract.netguard`. One machine is named; several get a picker (most recently seen first). **Allow** then subscribes the owner to `web-lookup` (the same `subscribeToAgent` as `subscribe_agent`), pins the new instance to that machine and records the grant, in one API call (`POST /v1/app-grants` with `provision: true`). The consent nonce is the idempotency key and is single-use, so a double submit makes one instance; a later consent finds the existing instance and creates nothing.
   - **None, and no machine is ready:** the screen says a computer running a current `pags up` is needed. There is no Allow, and nothing is created.
4. The API records the grant (`instance_app_grants`), the provider issues the code, and the backend exchanges it with its client secret and the PKCE verifier.

The Web Lookup agent is seeded by migration `0359_seed_web_lookup_agent.sql` (`agent_web_lookup`, slug `web-lookup`, published, runtime `browser`, no tools, no workflow, no surfaces). Eligibility is by agent id, in `eligibleAppGrantInstances` and `createAppGrant`, and the gate re-checks it on **every** call (403 `wrong_agent`), so a grant can never run on another agent.

## What the token may do

The token is opaque to everything but the provider. `https://mcp.proagentstore.online/v1/instances/...` and `/v1/app-grants/self` accept it, checks it, and forwards to the API with a `typ:"app-grant"` token that
`verifySession` refuses everywhere. The API's gate (`appGrantGate`, mounted before every other `/v1` route) allows exactly:

- `POST /v1/instances/{its instance}/tasks` (the instance id may be written `self`) with a body of `{ "type": "web.extract", "input": {...} }`, nothing else, at most 32 KB. Counted against the daily cap.
- `GET /v1/instances/{its instance}/tasks/{taskId}` for a task this grant created.
- `GET /v1/app-grants/self`: `{ instanceId, app, appName, dailyCap, usedToday }`. The token response does not name the instance, so the app reads it here once.

Everything else is 403: other instances, other task types, extra body fields, chat, files, the task list, approvals, `/mcp`, admin. A token for an app grant is also refused on `/mcp`, and an MCP token is refused on this surface.

Every call must carry `X-FAS-App: <appId>` (the FAS proxy sets it server-side). It must name the app the owner approved, else 403 `app_mismatch`.

Tasks come back as `{ id, type, status, result?, sources?, error?, createdAt?, updatedAt? }` only: the task's input and the runner's own record are not the app's to read back.

## Lifetime, revoke, cap

- Access token 1 hour; refresh token 90 days (rotating). Every token the provider issues, the first and each refresh, is first confirmed with the API (`POST /v1/app-grants/self/exchange`). If the API cannot be asked, nothing is issued (503).
- **Revoke in the console** (instance Permissions & Connections, "Apps allowed to use this agent"): the row is marked revoked and the provider's grant record is deleted. The app's next call is 403 `grant_revoked`, its next refresh is `invalid_grant`.
- **Revoke by the app** (RFC 7009 on `/token`): the provider deletes the grant; the API sees its record gone and refuses from then on.
- **Daily cap**: 50 runs per grant per UTC day, atomic. The 51st is `429 daily_cap_reached` with `Retry-After`. A run the agent never accepted (runner offline) is not counted.
- **Audit** (`agent_events`, source `app_grant`): `app_grant.grant`, `.refresh`, `.use`, `.revoke`. Ids, the app, the outcome and byte counts only; never the instruction or the result (ADR-0004).

## Operator step: the client secret

The client `freeappstore-backend` exists only while the MCP worker holds its secret, `FAS_OAUTH_CLIENT_SECRET`. The worker registers the client in `OAUTH_KV` from that secret on the first `/authorize` or `/token`
(and re-registers it on rotation). The FreeAppStore backend holds the same value as its client secret for this provider. It is stored with `ops`, never generated or printed in a session.
