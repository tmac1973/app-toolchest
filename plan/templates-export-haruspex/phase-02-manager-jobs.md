# Phase 02 — Manager Jobs and the MCP Contract

**Depends on:** 01 · **Enables:** every later phase, and the App Toolchest phases of the haruspex plan (02 onwards there)

## Goal
Long operations become persistent jobs that a client starts, polls and cancels. No tool call needs more than about 45 seconds. This phase also gives clients a way to recognise the server and list templates, which completes the contract the first haruspex release uses.

## Files touched
- `packages/manager/src/db/schema.ts`, `drizzle/0001_*.sql` — `jobs` table.
- `packages/manager/src/jobs/service.ts` (new) — start, get, wait, cancel, recover, prune.
- `packages/manager/src/apps/releases.ts`, `service.ts`, `backups.ts`, `reconcile.ts` — run as jobs; clean recovery.
- `packages/manager/src/git/post-receive.ts` — retry a failed sync request.
- `packages/manager/src/mcp/tools/jobs.ts` (new), `apps.ts`, `runtime.ts`, `exec.ts`, `preview.ts`, `mcp/server.ts` — tools and instructions.
- `packages/manager/src/http/routes/info.ts` (new), `apps.tsx`, `consent.tsx`, `ui/pages/app-detail.tsx`, `ui/pages/consent.tsx`.
- `templates/web-pocketbase/starter/AGENTS.md`, `docs/reference/mcp-tools.md`, `docs/connect-harness.md`, `docs/architecture.md`.

## Steps
1. Create `jobs`: `id` (random text), `app_name` (no foreign key, so history survives deletion), `type` (`create`, `promote`, `rollback`, `backup`, `restore`, `restart`, `exec`), `status` (`queued`, `running`, `succeeded`, `failed`, `cancelled`), `actor`, `client_id`, `step`, `result` (JSON), `error`, `log_tail`, and created, started and finished times. Delete finished jobs older than 30 days at start-up.
2. `JobService.start(type, app, actor, body)` writes the row, runs `body` with a context (`step(name)`, `signal`) and stores the outcome. A body that reports a failure without throwing, such as a promote whose build fails, also ends the job as `failed`, with `failedAt` in the result and the log tail. `wait(id, ms)` resolves on completion or timeout and never throws for a failed job. At most five jobs may be waiting per app; more give an `AppError` 429.
3. Add two tools:
   - `job_status {job_id, wait_sec: 0–40, default 20}`, read-only. Returns `job_id`, `type`, `app`, `status`, `step`, `result`, `error` and the log tail on failure.
   - `job_cancel {job_id}`.
   A client may read a job if it started it or holds a grant for its app. It may cancel only a job that it started; the owner can cancel any job in the web UI.
4. `apps_create` and `app_promote` return `{job_id, status, app}` at once. `app_rollback`, `app_backup`, `app_restart` and `app_exec` start a job, wait up to 40 seconds, and return the finished result in today's shape or `{job_id, status: "running"}`. `app_exec` keeps its own 600-second command limit. Cap the total run of `preview_screenshot` and `preview_console` at 40 seconds with a clear error.
5. `apps_create` gains `template` (default `web-pocketbase`). Add the read-only tool `templates_list`, returning for each template `id`, `title`, `description`, `version` and `supports_empty` (always `false` in this phase). Add `title` to `template.json`.
6. Promote through agents that report `build-only`: back up, build without activating, check for cancellation, then activate with `keep`. On timeout or cancel, call `cancelJob` and wait for a terminal state. Then read the agent's live commit: if it is the promoted commit, activation finished first, so record the promotion as live; otherwise record it as `failed`, or as `cancelled` if somebody cancelled it.
7. Promote through older agents: keep the single build call. On timeout or cancel, delete the build directory and wait up to 60 seconds for the agent's job to end. If it is still running then, restart the container, which ends it. Then read the agent's live commit: if it is the promoted commit, record the promotion as live, because that is the truth. Otherwise record it as failed.
8. Every throw inside `promote` ends in `fail(...)`, so no promotion stays `building`.
9. Serialise port allocation plus the row insert in `create` with one manager-wide lock.
10. Recovery at start-up: mark unfinished jobs `failed` with "The manager restarted during this job". End `building` promotions with the procedure of step 6 or 7, whichever fits the agent. For an app still `creating`, remove its container, routes, directories, repository and row, so the name can be used again. A `create` job that fails or is cancelled does the same cleanup. Its error and log tail stay in the job row, so the client can still read them.
11. In `post-receive.ts`, retry a failed sync request after 1, 5 and 15 seconds before writing the audit entry. After every container start and after `app_restart` with `all`, enqueue a sync of the current preview commit. Without it, `app_sync_status` reports `syncing` after a reboot until the next push.
12. Add `GET /api/info` with no authentication: `{"name":"app-toolchest","version":"…","mcp_url":"<publicUrl>/mcp"}`.
13. On the consent page, when an earlier client has the same name, show its app grants under "Previously allowed for <name>" with one **Select these** button. Nothing is ticked in advance, because a client chooses its own name. The note says when that client was last used. This makes access easy to restore after haruspex signs in again, because it registers a new client each time.
14. `preview_screenshot` and `preview_console` refuse `actions` with `target: "live"`, because clicks and form entries there can change live data while the tools are marked read-only.
15. `app_connect` revokes earlier git tokens for the same client and app when called with the new argument `replace: true`. The default stays `false`, so several working copies keep working.
16. The web UI starts the same jobs, shows the current step and has a Cancel button for promotes.
17. Update `SERVER_INSTRUCTIONS`, `AGENTS.md` and the docs: after `apps_create` or `app_promote`, call `job_status` until it is finished. Run `pnpm docs:gen`.

## Build gate
`pnpm gate && pnpm docs:gen && git diff --exit-code docs/reference && pnpm docs:build`

## Test plan
- Unit: job access rules; wait timeout; recovery of each unfinished job type; port allocation under two simultaneous creates.
- Unit with fake agents: timeout and cancel for both agent generations, including the older agent that finishes late.
- Podman: an MCP client with a 60-second limit creates an app, pushes, promotes and reads the real result. A fixture build that sleeps is cancelled; live is unchanged and the promotion is `cancelled`.
- Unit: another client with a grant for the app can read a job but not cancel it; an activation that finishes just before the cancel is recorded as live; a create that fails its health check leaves the name free; live preview actions are refused; `replace: true` revokes only the caller's own token.
- Podman: restart a container and check that `app_sync_status` returns to `synced` with no push.
- Podman: kill the manager during a create, restart it, and create the same name successfully.
- Manual: create and promote from Claude Code against the installed service.

## Commit
`feat(manager): run long operations as jobs that clients can poll and cancel`

## Rollback
Revert the commit. The extra table is harmless to the older manager. Haruspex releases that use the job tools stop deploying until it is restored, so do not revert after haruspex phase 05 ships.
