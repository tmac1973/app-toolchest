# Connecting a coding harness

App Toolchest is driven by your own coding agent through MCP. The agent creates apps, clones them, pushes code, checks previews and promotes to live, all with tools. You never need to open a container.

The MCP endpoint is `http://localhost:8080/mcp` (your `publicUrl` plus `/mcp`). It speaks Streamable HTTP and is protected with OAuth 2.1, so the first time a client connects, a browser window asks you to log in to App Toolchest and approve it.

The harness usually runs on the same machine as App Toolchest, because OAuth allows plain HTTP only for `localhost`. In [network mode](./lan-access) the address is HTTPS, so a harness on another machine can connect too. It has to trust the server's certificate first. Node.js programs such as Claude Code have their own list: point `NODE_EXTRA_CA_CERTS` at the downloaded `ca.crt`. Git uses the system's list, or the file you name in `http.<address>.sslCAInfo`.

## Claude Code

```bash
claude mcp add -s user --transport http toolchest http://localhost:8080/mcp
```

`-s user` makes the server available in every project. Then start `claude`, run `/mcp`, pick **toolchest** and choose **Authenticate**. Your browser opens the App Toolchest consent page.

On the consent page you decide what this connection may do:

- **Create apps**: the agent may create new apps, and gets access to each app it creates.
- **Existing apps**: tick the apps this connection may work on. It can't see or touch any other app.

Grants are per connection. You can change or revoke them later under **Connections** in the manager UI. Revoking also kills the git tokens that connection was given.

A client can also sign itself out. When it revokes its refresh token, which some clients do when you disconnect, its access tokens stop working at the same moment. The connection stays listed under **Connections** with its grants, and its git tokens keep working, so revoke it there as well if you want it gone for good.

Some clients register as a new connection every time they sign in. When an earlier connection had the same name, the consent page lists what it was allowed and when it was last used, and **Select these** ticks the same boxes. Nothing is ticked for you, because a client can call itself anything: use the button only for a connection you just started yourself.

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

`GET http://localhost:8080/api/info` needs no token. It returns the server's name (`app-toolchest`), its version and the MCP URL, so a client can check an address before it signs in.

A request without a token gets a `401` with a `WWW-Authenticate` header that points at the resource metadata, so clients that follow the MCP spec find the rest on their own.

## What the agent sees

The server's instructions describe the loop, and each app's repository has an `AGENTS.md` with the details for its template. In short:

1. `apps_create` (or `apps_list`), `job_status` until the app is ready, then `app_connect` for a clone command.
2. Edit, commit and `git push toolchest main`. Every push updates the preview.
3. `app_sync_status` until the push is synced, `app_logs` if it failed.
4. `preview_screenshot` and `preview_console` to check the result in a real browser, `pb_collections` and `pb_records` for the database.
5. `app_promote` to publish to the live URL and `job_status` until it is done, `app_rollback` to undo.

Creating and promoting take longer than many clients allow a tool call to run, so `apps_create` and `app_promote` return a `job_id` at once and the agent polls `job_status`. The other tools answer within about 45 seconds; if the work takes longer, they hand back a `job_id` too. A job keeps running when the client disconnects, and its outcome can be read for 30 days. `job_cancel` stops a create or a promote, but only one the same connection started. Stopping takes a moment, during which `job_status` shows `cancel_requested`; a cancelled promote is listed as `cancelled`, not `failed`. You can cancel any of them on the app's page.

`app_exec` exists as an escape hatch for the rare thing no typed tool covers. Every call is recorded in the audit log, with the command. You can [switch it off](./trust-model#switching-off-shell-access), and the trust model explains what a connected agent can do either way.

## Checking what an agent did

```bash
pnpm check-audit <app> [<app>...]
```

It lists the tools the agent called, any `app_exec` commands (flagged when a typed tool might have done the job), web terminal sessions, and whether every promote has a backup.
