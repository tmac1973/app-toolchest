# Phase 09 — OAuth 2.1 server, MCP endpoint and app-management tools

**Depends on:** 02, 05, 06, 07 · **Enables:** 10 (runtime tools), 11 (browser tools), 13 (harness connection)

## Goal
The manager is an MCP server at `http://localhost:8080/mcp` (streamable HTTP) protected by OAuth 2.1. A harness registers dynamically, the owner logs in and approves a consent screen with per-app grants, and the harness receives a token. This phase ships the grant enforcement layer and the app-management tools: `apps_list`, `apps_create`, `app_status`, `app_connect`, plus the template's `AGENTS.md` as an MCP resource.

## Files touched
- `packages/manager/src/oauth/provider.ts` — implements the MCP TypeScript SDK's `OAuthServerProvider` backed by SQLite: clients store (`oauth_clients`, dynamic registration), `authorize` (redirect to `/oauth/consent` with a pending request id), `exchangeAuthorizationCode` (PKCE S256 required), `exchangeRefreshToken` (rotating refresh tokens), `verifyAccessToken`, `revokeToken`. Access tokens: opaque `tco_<random>`, hashed, 1 h; refresh tokens 30 days.
- `packages/manager/src/oauth/mount.ts` — the SDK's auth router (`mcpAuthRouter`) is Express-based. Mount it as a small Express sub-app on the same Node `http.Server` from phase 02: a request dispatcher sends `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/authorize`, `/token`, `/register`, `/revoke` to Express and everything else to Hono. Issuer and resource URL = `config.publicUrl` (`http://localhost:8080`). The SDK requires an HTTPS issuer except on localhost, so in the MVP the harness must run on the same machine as the manager; MCP from another LAN machine needs TLS and is out of MVP scope; the consent page shows this note, and phase 13 writes it into `docs/lan-access.md`.
- `packages/manager/src/http/routes/consent.tsx` — requires admin login (redirects to `/login?next=`); shows client name and redirect URI; checkboxes: "Allow creating new apps" and one per existing app; Approve/Deny. Approve writes `grants` rows for the client and issues the code.
- `packages/manager/src/mcp/server.ts` — `McpServer` from the SDK, `StreamableHTTPServerTransport` in stateless mode, mounted at `/mcp` in Hono via `@hono/node-server` raw request/response access. Bearer token verified with the provider; the token's `client_id` loads grants into a per-request `McpContext`.
- `packages/manager/src/mcp/guard.ts` — `requireApp(ctx, appName)` throws an MCP error (`Forbidden: this connection has no grant for app '<name>'`) unless a matching grant exists; `requireCreate(ctx)`. Every app tool calls `requireApp` first. Apps created through MCP get an automatic `app` grant for the creating client.
- `packages/manager/src/mcp/tools/apps.ts`:
  - `apps_list` → apps this client may access: name, status, preview/live URL, live commit.
  - `apps_create { name }` → requires create grant; runs `createApp`; returns name, URLs, and a `next_step` text telling the agent to call `app_connect`.
  - `app_status { app }` → container state, agent process states, preview commit, live commit, last promotion status.
  - `app_connect { app }` → creates a git token with `source=oauth` linked to the client id and app (revoked when that client's grant for the app is removed or the client is revoked; access-token rotation does not affect it), returns `{ git_url: "<publicUrl>/git/<app>.git", username: "toolchest", token, clone_command, remote_name: "toolchest", agents_md_resource: "toolchest://templates/web-pocketbase/AGENTS.md" }`. The clone command embeds the token via `git -c credential.helper= clone http://toolchest:<token>@...` and the text tells the agent to keep the token in the remote URL of the local clone only.
- `packages/manager/src/mcp/resources.ts` — `toolchest://templates/<id>/AGENTS.md` (read from the template starter) and `toolchest://apps/<app>/AGENTS.md` (read from the app's current `src/AGENTS.md`, so app-specific edits are visible).
- `packages/manager/src/ui/pages/connections.tsx` — list OAuth clients with their grants and last use; edit grants; revoke client (revokes its OAuth tokens and git tokens).
- Tests: `provider.test.ts`, `guard.test.ts`, `mcp-apps.test.ts` (SDK `Client` + `StreamableHTTPClientTransport` against an in-process server with a pre-issued token), `oauth-flow.test.ts` (full DCR → authorize → consent → token round-trip with PKCE using `fetch`).

## Steps
1. Add `@modelcontextprotocol/sdk` and `express` to the manager.
2. Implement provider and mount; verify metadata documents validate against the MCP authorization spec (issuer, endpoints, `code_challenge_methods_supported: ["S256"]`).
3. Implement consent page and grants.
4. Implement MCP server, guard, tools, resources.
5. Implement connections UI.
6. Audit every tool call (`actor = client:<client_id>`, tool name, app).

## Build gate
- `pnpm gate`

## Test plan
- OAuth flow test: register, authorize (logged in), approve with grant for app A, exchange code with correct verifier → token; wrong verifier → error; refresh rotates.
- Guard: tools on app B with only an A grant fail with the Forbidden message; `apps_create` without create grant fails.
- MCP: `apps_list` returns only granted apps; `app_connect` token clones app A and gets 401 on app B; revoking the client makes both the MCP token and the git token fail.
- Manual: add `http://localhost:8080/mcp` to Claude Code (`claude mcp add --transport http toolchest http://localhost:8080/mcp`), complete OAuth in the browser, run `apps_create`, `app_connect`, clone.

## Commit
`feat(manager): oauth 2.1 + mcp server with per-app grants and app tools`

## Rollback
Revert the commit. Delete OAuth rows (`oauth_*`, `grants`, `git_tokens where source='oauth'`). Personal git tokens and the UI keep working.
