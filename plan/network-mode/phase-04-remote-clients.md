# Phase 04 — Agents, Git and Screenshots From Other Machines

**Depends on:** 02, 03 · **Enables:** the network guide and the CI test (05), and phase 01 of the haruspex plan

## Goal
A coding agent on another computer signs in, creates an app, pushes, checks the preview and publishes. App Toolchest tells each client how to trust its certificate.

## Files touched
- `packages/manager/src/http/routes/info.ts`, `packages/manager/src/db/`: the certificate, an id of this server, and an id for each app.
- `packages/manager/src/mcp/tools/lookup.ts` (new), `packages/manager/src/apps/service.ts`: find an app by its id or by the request that made it.
- `packages/manager/src/mcp/tools/apps.ts`, `mcp/server.ts`: `app_connect` output and instructions.
- `packages/manager/src/ui/pages/{consent,connections,app-detail}.tsx`.
- `packages/manager/src/remote-client.podman.test.ts` (new).
- `docs/{connect-harness,lan-access,import-a-project}.md`, `docs/reference/mcp-tools.md` (generated), `templates/*/starter/AGENTS.md`, `templates/*/ADAPT.md`.

## Steps
1. `GET /api/info` gains `tls`: `none`, `private` (the built-in authority) or `provided` (files or proxy). It also gains `server_id`, a random id made once and kept in the database, so a client can recognise the same server at a new address or after a new sign-in. With `private` it also returns `ca_pem` and `ca_sha256`. A client that has not trusted the server yet must treat both as unproven and have a person compare the fingerprint.
2. With `private`, `app_connect` returns `ca_pem`, and its notes tell the agent to save it outside the repository and to set `http.<base>.sslCAInfo` for this server only. `clone_command` stays one command: `git clone -c http.<base>.sslCAInfo=<file>`, which keeps the setting in the clone for later pushes. The notes say to write the file first. No output ever suggests `sslVerify=false`.
3. Remove the same-machine sentence from the consent page. The connections page shows the right `claude mcp add` command and, with `private`, the `NODE_EXTRA_CA_CERTS` setting that Claude Code needs.
4. Give every app a random `app_id`, existing ones through the migration. `apps_create` takes an optional `request_id` from the client, stores it with the connection, and returns `app_id` beside `job_id`. `apps_list` and `app_status` return `app_id` too.
5. A new read-only tool, `apps_lookup`, takes an `app_id` or one of the connection's own `request_id`s. It answers `exists`, `no_access` (the app exists, but this connection has no grant for it) or `gone`. Without it a client can't tell a deleted app from a withdrawn grant. Only connections that may create apps can use it.
6. OAuth redirects stay as they are: a client's own `localhost` callback is on the computer whose browser is signing in. The test covers it.
7. Update the server instructions, the tool texts and `AGENTS.md`, and run `pnpm docs:gen`.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Podman: a client container on its own network, with git and Node and without access to the host's loopback, does the whole loop with the MCP SDK over HTTPS: sign-in, `apps_create`, clone, push, `preview_screenshot`, `app_promote`. It trusts only `ca_pem`. Without it, every step fails. A second push from the same clone works.
- `server_id` survives a restart, a switch to network mode and a new sign-in.
- The loop runs in all three certificate modes.
- Unit: `apps_lookup` for an app that is there, deleted, without a grant, deleted and made again under the same name, and for another connection's `request_id`, which is unknown to it.
- `ca_pem` contains no private key.
- Manual: Claude Code on the maintainer's computer against a network install on another machine.

## Commit
`feat(manager): let agents on other machines sign in, push and publish`

## Rollback
Revert the commit. Browsers still work in network mode, and agents run on the server's machine only.
