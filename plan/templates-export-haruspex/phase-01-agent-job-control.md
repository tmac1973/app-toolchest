# Phase 01 — Job Control in the Agent

**Depends on:** nothing · **Enables:** manager jobs (02), container upgrades (04)

## Goal
The in-container agent can cancel a job, refuses work when its queue is full, and separates building a release from switching live to it. This gives the manager the controls it needs to make a timed-out or cancelled promote safe.

## Files touched
- `packages/shared/src/agent-api.ts` — `cancelled` job status, `features` on `StatusResponse`, `activate` flag on `BuildRequest`.
- `packages/agent/src/run.ts` — run commands in their own process group and kill the group on abort.
- `packages/agent/src/jobs.ts` — `cancel(id)`, queue limit, abort signal in `JobContext`.
- `packages/agent/src/agent.ts` — abort checks in job bodies, optional activation in `build`, restore readiness.
- `packages/agent/src/server.ts` — `POST /jobs/:id/cancel`, 429 when the queue is full.
- `packages/agent/src/jobs.test.ts`, `server.test.ts` — new cases.
- `packages/manager/src/apps/agent-client.ts` — `cancelJob`, tolerant parsing of older agents.
- `templates/web-pocketbase/template.json`, `image/Containerfile` — version 1.1.0 in the id, image tag and label.

## Steps
1. Add `cancelled` to `JobStatus`. Add `features: z.array(z.string()).default([])` to `StatusResponse`; the new agent reports `["cancel", "build-only"]`. An older agent omits the field, so the manager reads an empty list.
2. In `run.ts`, spawn with `detached: true` and accept an `AbortSignal`. On abort send SIGTERM to the process group, then SIGKILL after 5 seconds.
3. Give each `JobQueue` entry an `AbortController`. `cancel(id)` removes a queued job at once, or aborts a running one. Both end as `cancelled` and resolve waiters. Cancelling a finished job returns it unchanged.
4. Pass the signal through `JobContext`. `ctx.run` uses it, and `ctx.checkpoint()` throws if it is aborted. Call `checkpoint()` in `build` before the copy into `live/` and again immediately before the symlink swap. After the swap a job can no longer be cancelled.
5. Limit the queue to 20 pending jobs. `enqueue` throws `QueueFull`, and the server answers 429.
6. Add `activate: boolean` (default `true`) to `BuildRequest`. With `false`, `build` leaves the finished release in `live/releases/<sha>`, does not swap and does not prune. Add `keep` to `ActivateRequest`; `activate` then prunes after the swap and returns `pruned`, exactly as `build` does today.
7. Replace the fixed one-second sleep in `restore`. PocketBase restarts in place (same pid, and health checks may never fail), so wait for the `Server started at` line it logs at every start, then call `waitForPocketBase()`. If no restart follows within the ready timeout, the job fails: PocketBase also accepts a damaged backup, and then does nothing.
8. In `AgentClient.waitJob`, treat `cancelled` as terminal.
9. Bump the template to 1.1.0 so that new apps get the new agent. Existing apps keep their 1.0.0 containers.

## Build gate
`pnpm gate`

## Test plan
- Unit: cancel a queued job; cancel a running command that has a child process and check that both are gone; cancel after completion; the 21st pending job is refused.
- Unit: a build cancelled between copy and swap leaves `live/current` unchanged.
- Unit: a status body without `features` parses.
- Podman: build with `activate: false`, then `activate`, and check the live commit after each. Repeat six times with `keep: 5` and check that the oldest release is gone.
- Podman: restore a backup and read a restored record immediately after the job succeeds.

## Commit
`feat(agent): cancel jobs, bound the queue and build without activating`

## Rollback
Revert the commit. Apps created on 1.1.0 keep running, and the default for `activate` is the old behaviour. The older manager cannot parse a last job with status `cancelled`, so restart the container of any app where a job was cancelled.
