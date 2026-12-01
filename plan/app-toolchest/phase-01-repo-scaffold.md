# Phase 01 — Repository scaffold and tooling

**Depends on:** nothing · **Enables:** every later phase (shared build, lint, test and package layout)

## Goal
Create the monorepo that all later code lives in. After this phase, `pnpm install && pnpm gate` runs typecheck, lint, unit tests and Podman integration tests across empty-but-wired packages. Nothing functional ships yet, but every later phase has one obvious place to put code and one command to verify it.

## Files touched
- `package.json` — root, private, `"packageManager": "pnpm@12.23.0"`, scripts `build`, `typecheck`, `lint`, `test`, `test:podman`, `gate`.
- `pnpm-workspace.yaml` — workspaces `packages/*`, `templates/*`.
- `tsconfig.base.json` — strict TS, `module`/`moduleResolution` `NodeNext`, target `ES2023`.
- `eslint.config.js` — typescript-eslint flat config, `no-floating-promises` on.
- `vitest.config.ts` — `test.projects` with two projects: `unit` (default) and `podman` (files matching `*.podman.test.ts`).
- `.nvmrc` — `26`.
- `LICENSE` — AGPL-3.0 full text.
- `README.md` — one-paragraph description, link to `plan/app-toolchest/overview.md`.
- `.gitignore` — `node_modules`, `dist`, `.data/`, `*.db`.
- `packages/manager/package.json`, `packages/manager/tsconfig.json`, `packages/manager/src/index.ts` — `@toolchest/manager`, empty `main()`.
- `packages/agent/package.json`, `packages/agent/tsconfig.json`, `packages/agent/src/index.ts` — `@toolchest/agent`, empty `main()`.
- `packages/shared/package.json`, `packages/shared/src/index.ts` — `@toolchest/shared`, holds types shared by manager and agent (agent control API request/response types, app name validation).
- `packages/shared/src/app-name.ts` + `app-name.test.ts` — `isValidAppName()` : `^[a-z][a-z0-9-]{1,30}[a-z0-9]$`, must not end in `-preview` (that suffix is the preview hostname), so later phases share one rule.
- `scripts/require-podman.ts` — used by the `podman` vitest project's `globalSetup`; sends `GET /_ping` over the user socket (`$XDG_RUNTIME_DIR/podman/podman.sock`) and fails fast with a clear "start podman.socket" message if the request fails. It also checks that `caddy` (2.11.x) and `git` are on PATH, because later Podman-lane tests start their own Caddy and use git.

## Steps
1. `git init` in `/home/tim/Projects/app-toolchest`; default branch `main`.
2. Create root files above. Use pnpm workspaces; Node 26 (current LTS).
3. Create the three packages with `tsc -b` project references (`manager` and `agent` reference `shared`). Each package builds to `dist/`.
4. Add `isValidAppName` with unit tests (valid, too short, uppercase, trailing dash, reserved names `toolchest`, `localhost`, `www`, `api`, and any name ending in `-preview`).
5. Wire vitest (projects in `vitest.config.ts`; workspace files are removed in Vitest 4): `pnpm test` runs project `unit`; `pnpm test:podman` runs project `podman` with `globalSetup: scripts/require-podman.ts`.
6. `gate` script = `pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm test:podman` (build before Podman tests, because image builds need `packages/agent/dist/agent.mjs`).
7. Add one trivial `packages/manager/src/smoke.podman.test.ts` that requests `GET /v5.0.0/libpod/info` over the socket (`undici` with `socketPath`) and asserts `host.security.rootless === true`. This proves the integration lane works on the dev machine.

## Build gate
- `pnpm install`
- `pnpm gate`

## Test plan
- `pnpm test` passes the app-name tests.
- `pnpm test:podman` passes the rootless smoke test on the dev machine.
- Set `XDG_RUNTIME_DIR` to an empty temp dir for one run and confirm `pnpm test:podman` fails with the clear "start podman.socket" message.

## Commit
`chore: scaffold pnpm monorepo with manager, agent and shared packages`

## Rollback
Delete the repository contents. Nothing depends on this outside the repo.
