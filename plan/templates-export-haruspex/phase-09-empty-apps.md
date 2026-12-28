# Phase 09 — Empty Apps for Existing Projects

**Depends on:** 02, 07, 08 · **Enables:** haruspex phase 07

## Goal
A project that already has git history can be pushed to a new app without a force push, and the agent learns what the template needs before that push.

## Files touched
- `packages/manager/src/git/repos.ts` — `initEmpty`, sharing the configuration code of `init`.
- `packages/manager/src/apps/service.ts`, `mcp/tools/{apps,runtime}.ts`, `mcp/resources.ts`, `http/routes/apps.tsx`, `ui/pages/apps.tsx`, `ui/pages/app-detail.tsx`.
- `packages/shared/src/template.ts`, `packages/agent/src/contract.ts` (new), `agent.ts` — contract check.
- `templates/*/template.json`, `templates/*/image/Containerfile` — the next minor version of all three templates, because the agent changes and an existing image tag is never rebuilt.
- `templates/*/ADAPT.md` (new).
- `docs/import-a-project.md` (new), `docs/.vitepress/config.mts`, `docs/reference/mcp-tools.md`.

## Steps
1. `apps_create` gains `empty: boolean`, default `false`. The web form gets the same choice. `templates_list` now returns `supports_empty: true` for all three templates.
2. An empty app has a bare repository with no commits, no preview commit and no wanted `vite` process. `waitHealthy` checks the preview port only when `vite` is wanted. `app_sync_status` returns the new state `waiting_for_first_push`.
3. The first push to `main` may contain any history. Later pushes keep the no-force rule.
4. Each manifest gains `contract`: required files, and required `package.json` scripts. For `node-sqlite` it includes `server/index.ts`. The agent checks it at the start of every sync and fails with one message that lists everything missing. After Vite starts, the agent also waits up to 30 seconds for port 5173 to answer; if it does not, the sync fails and names the `server` block that `vite.config.ts` needs. It does not parse that file.
5. `ADAPT.md` in each template is a checklist for converting a project: relative URLs, `dist/` output, the Vite `server` block, where data goes, committing `package-lock.json`, and removing secrets from the repository.
6. Add the read-only tool `template_guide {template}`, returning `ADAPT.md` followed by the starter's `AGENTS.md`. The `AGENTS.md` resource falls back to the starter's file while the repository is empty or has none.
7. `app_connect` for an empty app leaves out `clone_command`, keeps every other field, and tells the agent to read the guide first.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- Podman: push a repository with several commits to an empty app of each template; check preview, then promote.
- Podman: push a project with no `dev` script; the error names it, and a fixed commit then syncs.
- Podman: a force push after the first push is refused.
- Unit: the contract check lists every problem in one message, and each starter passes its own contract.

## Commit
`feat: create empty apps that accept an existing project's history`

## Rollback
Revert the commit after deleting apps that never received a push. Apps with a first push behave like any other app. Haruspex hides the feature when `supports_empty` is false or missing.
