# Connecting a coding harness

App Toolchest is driven by your own coding agent through MCP. The agent creates apps, clones them, pushes code, checks previews and promotes to live, all with tools. You never need to open a container.

The MCP endpoint is `http://localhost:8080/mcp` (your `publicUrl` plus `/mcp`). It speaks Streamable HTTP and is protected with OAuth 2.1, so the first time a client connects, a browser window asks you to log in to App Toolchest and approve it.

For now the harness has to run on the same machine as App Toolchest. OAuth only allows plain HTTP for `localhost`, and LAN mode is HTTP.

## Claude Code

```bash
claude mcp add -s user --transport http toolchest http://localhost:8080/mcp
```

`-s user` makes the server available in every project. Then start `claude`, run `/mcp`, pick **toolchest** and choose **Authenticate**. Your browser opens the App Toolchest consent page.

On the consent page you decide what this connection may do:

- **Create apps**: the agent may create new apps, and gets access to each app it creates.
- **Existing apps**: tick the apps this connection may work on. It can't see or touch any other app.

Grants are per connection. You can change or revoke them later under **Connections** in the manager UI. Revoking also kills the git tokens that connection was given.

If a client can't open a browser for the OAuth step (some desktop apps have this problem), authenticate once from the Claude Code CLI as above. Clients on the same machine then share the result.

## Any other MCP client

Point it at the URL above with HTTP (Streamable HTTP) transport. Everything else is standard MCP authorization:

| | |
| --- | --- |
| Protected resource metadata | `http://localhost:8080/.well-known/oauth-protected-resource/mcp` |
| Authorization server metadata | `http://localhost:8080/.well-known/oauth-authorization-server` |
| Dynamic client registration | `POST http://localhost:8080/register` |
| Authorization (PKCE S256 required) | `http://localhost:8080/authorize` |
| Token and refresh | `POST http://localhost:8080/token` |
| Scope | `mcp` |

A request without a token gets a `401` with a `WWW-Authenticate` header that points at the resource metadata, so clients that follow the MCP spec find the rest on their own.

## What the agent sees

The server's instructions describe the loop, and each app's repository has an `AGENTS.md` with the details for its template. In short:

1. `apps_create` (or `apps_list`), then `app_connect` for a clone command.
2. Edit, commit and `git push toolchest main`. Every push updates the preview.
3. `app_sync_status` until the push is synced, `app_logs` if it failed.
4. `preview_screenshot` and `preview_console` to check the result in a real browser, `pb_collections` and `pb_records` for the database.
5. `app_promote` to publish to the live URL, `app_rollback` to undo.

`app_exec` exists as an escape hatch for the rare thing no typed tool covers. Every call is recorded in the audit log, with the command.

## Checking what an agent did

```bash
pnpm check-audit <app> [<app>...]
```

It lists the tools the agent called, any `app_exec` commands (flagged when a typed tool might have done the job), web terminal sessions, and whether every promote has a backup.
