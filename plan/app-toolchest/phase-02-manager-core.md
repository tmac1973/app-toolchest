# Phase 02 — Manager core: config, database, HTTP server, admin login

**Depends on:** 01 · **Enables:** 06 (apps UI and service), 07 (git routes), 09 (OAuth consent login), 12 (UI pages)

## Goal
A running manager process with configuration, a SQLite database, a Hono HTTP server, a first-run admin setup, password login with session cookies, and a server-rendered UI shell. After this phase the owner can start the manager, create the admin account, log in and see an empty dashboard.

## Files touched
- `packages/manager/src/config.ts` — loads config from env + `~/.config/app-toolchest/config.toml` (via `smol-toml`). Keys and defaults: `dataDir=~/.local/share/app-toolchest`, `listen=127.0.0.1:7700`, `publicUrl=http://localhost:8080`, `appDomain=localhost`, `caddyAdmin=http://127.0.0.1:2019`, `caddyPort=8080`, `portRange=41000-41999`, `lanHost` (optional, no default; e.g. `devbox.lan`), `podmanSocket=$XDG_RUNTIME_DIR/podman/podman.sock`.
- `packages/manager/src/db/schema.ts` — Drizzle schema (all tables the MVP needs, created now so later phases only add code): `admin`, `sessions`, `apps`, `oauth_clients`, `oauth_codes`, `oauth_tokens`, `grants`, `git_tokens`, `promotions`, `backups`, `audit_log`.
- `packages/manager/src/db/index.ts` — opens `better-sqlite3` at `<dataDir>/manager.db`, WAL mode, runs Drizzle migrations on start.
- `packages/manager/drizzle/` — generated migration SQL (`drizzle-kit generate`).
- `packages/manager/src/auth/password.ts` — argon2id hash/verify (`@node-rs/argon2`).
- `packages/manager/src/auth/session.ts` — random 32-byte session ids, stored hashed (SHA-256) in `sessions`, cookie `tc_session` (`HttpOnly`, `SameSite=Lax`, 30-day sliding expiry), CSRF token per session checked on all POST forms.
- `packages/manager/src/http/server.ts` — Hono app on `@hono/node-server`; exposes the raw Node `http.Server` so phase 09 can mount the OAuth router on it.
- `packages/manager/src/http/routes/setup.tsx` — `GET/POST /setup`, only when no admin exists.
- `packages/manager/src/http/routes/login.tsx` — `GET/POST /login`, `POST /logout`.
- `packages/manager/src/http/middleware/require-admin.ts` — redirects to `/login` (or `/setup`).
- `packages/manager/src/ui/layout.tsx` — Hono JSX layout; loads `htmx.min.js` (vendored at `packages/manager/static/htmx.min.js`, v2) and a single `app.css`.
- `packages/manager/src/ui/pages/dashboard.tsx` — "No apps yet" placeholder.
- `packages/manager/src/audit.ts` — `audit(actor, action, appName?, detail?)` writes to `audit_log`.
- `packages/manager/src/index.ts` — `main()`: load config, open DB, start server, log URL.
- Tests: `config.test.ts`, `password.test.ts`, `session.test.ts`, `setup-login.test.ts` (Hono `app.request()`).

## Steps
1. Implement config with zod validation; `dataDir` created with mode 0700 on start.
2. Define the full Drizzle schema. Key columns:
   - `apps`: `name` (pk), `status` (`creating|running|stopped|error|deleting`), `template`, `template_version`, `preview_port`, `live_port`, `agent_port`, `agent_token_hash`, `agent_token_enc` (encrypted, see step 3), `pb_superuser_email`, `pb_superuser_password_enc`, `preview_commit`, `live_commit`, `created_at`.
   - `grants`: `client_id`, `app_name` (nullable), `kind` (`app` | `create_apps`).
   - `git_tokens`: `id`, `token_hash`, `app_name`, `source` (`oauth` with `client_id`, or `personal`), `created_at`, `revoked_at`.
   - `promotions`: `id`, `app_name`, `commit`, `backup_id`, `status` (`building|live|superseded|expired|failed`), `log_tail`, `created_at`.
   - `backups`: `id`, `app_name`, `file_name`, `reason` (`promote|manual`), `created_at`.
3. Secret encryption: generate a 32-byte key at `<dataDir>/secret.key` (0600) on first start; `crypto.ts` provides AES-256-GCM `seal`/`open` for values the manager must read back (agent token, PocketBase superuser password).
4. Setup/login/logout flows with CSRF and rate limiting (5 failed logins per minute per IP, in-memory).
5. Dashboard behind `require-admin`.

## Build gate
- `pnpm gate`

## Test plan
- Unit: config defaults and override; argon2 round-trip; session create/lookup/expire; seal/open round-trip and tamper detection.
- Route tests: `/` redirects to `/setup` on empty DB; setup creates admin and then returns 404; wrong password fails; correct password sets cookie; POST without CSRF token returns 403.
- Manual: `pnpm --filter @toolchest/manager dev`, open `http://127.0.0.1:7700`, run setup, log in, log out.

## Commit
`feat(manager): config, sqlite schema, admin setup and session login`

## Rollback
Revert the commit and delete `<dataDir>/manager.db` and `secret.key`. No other component reads them yet.
