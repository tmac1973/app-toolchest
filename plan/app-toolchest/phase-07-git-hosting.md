# Phase 07 — Git hosting over smart HTTP and push-to-preview

**Depends on:** 02, 04, 05, 06 · **Enables:** 08 (promote a commit), 09 (`app_connect` returns git URL + token)

## Goal
Each app has a bare git repo on the host, served by the manager over smart HTTP at `http://localhost:8080/git/<app>.git` with token auth. A new app's repo is seeded with the starter as the first commit. A push to `main` checks the commit out into the app's `src` directory and tells the agent to `sync`, so preview updates with no manual step.

## Files touched
- `packages/manager/src/git/repos.ts` — `<dataDir>/repos/<app>.git`; `initRepo(app, starterDir)`: `git init --bare -b main`, build the first commit from the starter in a temp worktree (author `App Toolchest <toolchest@localhost>`, message `chore: start from web-pocketbase 1.0.0`), push into the bare repo; `checkout(app, commit, destDir, indexFile)`: `GIT_INDEX_FILE=<indexFile> git --git-dir=<bare> --work-tree=<destDir> read-tree --reset -u <commit>`. Each target has its own index file outside the target (`<dataDir>/apps/<app>/index-src` for preview; a temp file for build dirs), so the bare repo's `HEAD` never moves, targets never share an index, files deleted in the new commit are removed, and untracked files such as `node_modules` stay; `listCommits(app, limit)`; `resolve(app, ref)`.
- `packages/manager/src/git/http-backend.ts` — Hono handler for `/git/:app.git/*` that spawns `git http-backend` (CGI) with `GIT_PROJECT_ROOT=<dataDir>/repos`, `GIT_HTTP_EXPORT_ALL=1`, `REMOTE_USER`, streaming request and response bodies.
- `packages/manager/src/git/auth.ts` — HTTP Basic: username ignored, password = git token; lookup by SHA-256 hash in `git_tokens`, must match `:app` and not be revoked. 401 with `WWW-Authenticate: Basic realm="toolchest"` otherwise.
- `packages/manager/src/git/tokens.ts` — `createGitToken(app, source)` returns `tcg_<32 random bytes base62>` once; `revoke(id)`; `revokeForOAuthToken(id)`.
- `packages/manager/src/git/post-receive.ts` — after `http-backend` finishes a `git-receive-pack` request, the handler (not a git hook, so no shell scripts in repos) reads the new `main` sha with `resolve`, compares with `apps.preview_commit`, and if changed: `checkout` into `src`, call agent `POST /sync { commit }`, store `preview_commit`, audit. Pushes to other branches are accepted and ignored.
- `packages/manager/src/git/receive-policy.ts` — reject non-fast-forward pushes to `main` (`receive.denyNonFastForwards=true` set at `initRepo`); reject deleting `main` (`receive.denyDeletes=true`).
- `packages/manager/src/apps/service.ts` — create flow now calls `initRepo` and `checkout` instead of copying the starter, and stores the seed commit sha in `apps.preview_commit`; `deleteApp` also deletes `<dataDir>/repos/<app>.git` and the app's index files.
- `packages/manager/src/ui/pages/app-detail.tsx` — "Git" section: clone URL (`<publicUrl>/git/<app>.git`), "Create personal git token" button (shows token once), list/revoke tokens, last 20 commits with preview marker.
- Tests: `repos.test.ts`, `auth.test.ts`, `git-push.podman.test.ts`.

## Steps
1. Implement repos and tokens.
2. Implement the CGI bridge for `git http-backend`; set `http.receivepack=true` in each repo config.
3. Run the post-receive logic after the receive-pack response stream ends; failures are logged to the app's audit trail and visible in the UI but do not fail the push (the push already succeeded in git).
4. Switch app creation to the git-seeded flow (store the seed sha as `preview_commit`) and extend `deleteApp` to remove the bare repo.
5. Add the UI section.

## Build gate
- `pnpm gate`

## Test plan
- Unit: `initRepo` makes one commit on `main` with the starter files; token auth rejects wrong app, revoked and missing tokens.
- Integration (real git + Podman): create app; `git clone http://x:<token>@localhost:18080/git/<app>.git`; change `src/main.ts` text; commit; push; within 10 s preview HTML/JS contains the new text. Push a lockfile change → agent log shows `npm ci`. Force-push to `main` is rejected. Delete the app and create it again with the same name → succeeds with a fresh one-commit repo. Push with a token for another app gets 401.
- Manual: clone with a personal token from the UI and push.

## Commit
`feat(manager): smart-http git hosting with push-to-preview`

## Rollback
Revert the commit. Existing apps keep working from their `src` dirs; `<dataDir>/repos` can be deleted.
