# App Toolchest

Self-hosted manager for web app containers that a coding agent drives through MCP and git. pnpm workspace, TypeScript, Node.js 26. See `docs/architecture.md` for how the parts fit together and `plan/app-toolchest/` for the original design.

## Commands

- `pnpm gate`: typecheck, lint, unit tests, build, Podman integration tests. Run it before every commit that touches code.
- `pnpm test` (unit only) and `pnpm test:podman` (needs rootless Podman with `podman.socket`, Caddy on `PATH`, git).
- `pnpm docs:gen`: regenerate `docs/reference/mcp-tools.md` from the MCP server.
- `pnpm docs:build` / `pnpm docs:dev`: the VitePress site in `docs/`, published to GitHub Pages on push to `main`.
- `pnpm check-audit <app>...`: what an agent did to an app.

## Keep the docs current

Docs change in the same commit as the behaviour they describe. Before committing, check the table in `docs/development.md` ("Documentation") and update every page it names for what you changed. In particular:

- Any MCP tool change (name, description, arguments, annotations, server instructions): run `pnpm docs:gen`, commit the result, and update `templates/*/starter/AGENTS.md` if agents should act differently.
- Config keys or defaults: `docs/configuration.md`.
- Install, units, Caddy, network mode, OAuth, templates: their page under `docs/`.
- New pages go into the sidebar in `docs/.vitepress/config.mts`.

Tests in `packages/manager/src/docs-sync.test.ts` and `mcp-runtime.test.ts` fail when the tool reference, the config page or `AGENTS.md` fall behind, and the docs build fails on dead links. Don't silence them: fix the docs.

User-facing docs (`docs/`, `README.md`, `AGENTS.md`) are written for publication in a natural voice.

## Conventions

- Conventional Commits (`feat(manager): …`, `fix(agent): …`, `docs: …`, `chore: …`, `ci: …`).
- `main` is protected: no direct pushes. Work on a branch (`feat/…`, `fix/…`, `docs/…`, `ci/…`), push it and open a pull request with `gh pr create`. It merges once the CI jobs pass and the branch is up to date with `main`. Merges are squash-only and the PR title becomes the commit on `main`, so make the title a Conventional Commit.
- Commit with `git add -A -- . ':!.claude'`: `.claude/` holds local, machine-specific files and is never committed.
- Exact dependency versions, no ranges, in the workspace packages.
- Caddy's version and checksums live in `deploy/caddy.pin`; bump them there (the comment says how) together with the `caddy:` tag in every template's Containerfile. A unit test checks they match.
- `pnpm-lock.yaml` must record pnpm itself (`packageManagerDependencies`), or CI's `pnpm install --frozen-lockfile` fails with `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`. The maintainer's global pnpm config has `pmOnFail: ignore`, which skips that entry, so after changing dependencies run `pnpm install --lockfile-only --config.pm-on-fail=download`.
- Tests that run containers are `*.podman.test.ts`. They use their own data dir and ports, and must clean up their containers.

## Local install

On the maintainer's machine App Toolchest runs as systemd user units (`app-toolchest`, `app-toolchest-caddy`) from this checkout's `dist/`. After changing code it runs: `pnpm build && systemctl --user restart app-toolchest`. Stop the units before running a dev server on the same ports.
