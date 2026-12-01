# Phase 08 — Promote to live, rollback and PocketBase backups

**Depends on:** 04, 06, 07 · **Enables:** 10 (`app_promote`, `app_rollback`, `app_backup*` MCP tools), 13 (reference apps promoted)

## Goal
The owner (and, in phase 10, the agent) can promote a commit to live, roll live back to an earlier promotion, and create/restore PocketBase backups. Every promote takes a backup first. A failed build never changes live.

## Files touched
- `packages/manager/src/apps/releases.ts` — `promote(app, ref = "main", actor)`:
  1. `resolve` ref to a sha; refuse if it equals `apps.live_commit`.
  2. Insert `promotions` row `status=building`.
  3. Agent `POST /backup { reason: "promote" }`, wait for job; record `backups` row; store `backup_id` on the promotion. If the backup fails, mark promotion `failed` and stop.
  4. `checkout(app, sha, <dataDir>/apps/<app>/build/<sha>, <temp index file>)` (host side; the dir is bind-mounted at `/app/build`).
  5. Agent `POST /build { commit: sha }`, wait for job (timeout 10 min).
  6. On success: set `apps.live_commit = sha`, promotion `status=live`, previous live promotion `status=superseded`, delete `build/<sha>`; audit.
  7. On failure: promotion `status=failed` with the job's last 200 log lines; live unchanged.
  - `rollback(app, toPromotionId?, actor)`: target = given promotion or the newest `superseded` one; only `superseded` promotions qualify (promotions whose release was pruned are marked `expired` and rejected with a clear error); agent `POST /activate { commit }` (release dir still exists); update `live_commit` and statuses. Does not touch data.
  - Release retention: keep the 5 newest releases under `/app/live/releases`; the agent deletes older ones after a successful build, returns their shas in the job result `pruned`, and the manager marks the matching promotions `expired` (add `keep` param to the agent `build` job; small change in `packages/agent/src/jobs.ts`).
- `packages/manager/src/apps/backups.ts` — `createBackup(app, "manual")`, `listBackups(app)` (merge DB rows with agent `GET /backups` so files created outside the manager are visible), `restoreBackup(app, name)` (agent `POST /restore`; PocketBase restarts itself; manager waits for healthy). Restore is UI-only in the MVP (not an MCP tool), because it destroys current data.
- `packages/agent/src/jobs.ts` — add `keep` retention to `build`.
- `packages/manager/src/ui/pages/app-detail.tsx` — "Live" section: current live commit, Promote button (with commit picker from `listCommits`), promotion history with status and build log, Rollback button per superseded promotion. "Backups" section: list, Create backup, Restore (confirm by typing app name).
- Tests: `releases.test.ts` (fake agent client), `releases.podman.test.ts`.

## Steps
1. Add `keep` retention to the agent build job (+ test).
2. Implement `promote` with the exact step order above; serialize per app (in-process mutex keyed by app name) so two promotes cannot overlap.
3. Implement `rollback` and backups.
4. Add UI sections.

## Build gate
- `pnpm gate`

## Test plan
- Unit (fake agent): backup failure aborts before build; build failure keeps `live_commit`; success supersedes previous; rollback picks newest superseded; concurrent promotes are serialized.
- Podman integration: create app, push a change, promote `main` → `http://<app>.localhost:18080/` serves the built page and a `promote-*.zip` backup exists; push a commit with a TypeScript error, promote → fails, live still serves the previous build; push a fix, promote, then rollback → previous content served.
- Backup/restore: create a record through PocketBase API, manual backup, delete the record, restore → record is back.

## Commit
`feat(manager): promote to live with pre-promote backup, rollback and restore`

## Rollback
Revert the commit (and the agent `keep` change). Live dirs created so far stay on disk and keep serving; no data migration involved.
