# Development

App Toolchest is a pnpm workspace in TypeScript, run on Node.js 26.

| Path | What |
| --- | --- |
| `packages/manager` | the manager: web UI, MCP server, OAuth, git server, releases, headless browser |
| `packages/agent` | the in-container agent, bundled into the template images |
| `packages/shared` | schemas and rules both sides share |
| `templates/<id>` | each template's manifest, image (`image/`) and starter repository (`starter/`) |
| `deploy/` | the host Caddyfile and systemd unit templates |
| `scripts/` | install, uninstall, test setup |
| `docs/` | this site (VitePress) |
| `acceptance/` | end-to-end acceptance runs and `check-audit.ts` |
| `plan/` | the original design: overview and phased plan |

[Architecture](./architecture) explains how the pieces fit together.

## Setup

```bash
pnpm install          # also downloads headless Chromium for the preview tools
pnpm gate             # everything CI runs
```

`pnpm gate` runs, in order: `typecheck`, `lint`, `test` (unit tests), `build`, and `test:podman` (integration tests against real containers). The Podman tests need rootless Podman with its API socket (`systemctl --user enable --now podman.socket`), Caddy 2.7 or newer on your `PATH` (`scripts/fetch-caddy.sh ~/.local/bin` installs the pinned version) and git. On first run they build the template images, which takes a few minutes.

To run the manager from source while you work on it:

```bash
pnpm --filter @toolchest/manager dev
```

If you have App Toolchest installed with `scripts/install.sh`, stop its units first (`systemctl --user stop app-toolchest app-toolchest-caddy`). They use the same ports and data directory. After changing code that an install runs, `pnpm build && systemctl --user restart app-toolchest` picks it up.

## Tests

- **Unit tests** (`*.test.ts`, `pnpm test`) need no containers. Tests that need a browser use Playwright's Chromium.
- **Podman tests** (`*.podman.test.ts`, `pnpm test:podman`) start a real manager, a throwaway Caddy and real app containers, and drive them over HTTP, MCP and git. Each file uses its own data directory and ports, and removes its containers afterwards.

## Continuous integration

GitHub Actions runs on every push to `main` and on every pull request:

- **Checks**: installs Chromium's libraries from the list in `scripts/check-deps.sh` and checks that Chromium starts (so the list can't quietly go stale), then typecheck, lint, unit tests, build, and a docs build (which fails on broken links).
- **Podman integration**: the Podman tests on an Ubuntu 26.04 runner with Podman 5, and the Caddy pinned in `deploy/caddy.pin`.
- **Install**: `scripts/install-smoke.sh` on a clean machine, once for `localhost` and once in network mode. It runs the installer, opens the setup page through Caddy, restarts the units, uninstalls, and checks that only the data directory is left. In network mode it also fetches the certificate as a new device would, and trusts nothing else. The script refuses to run where App Toolchest is installed; [a second install](./install#a-second-test-install) shows how to run it beside one.

Dependabot keeps the workflow actions current. It can't see Caddy: to bump it, change `deploy/caddy.pin` (the file says where the checksums come from) and the `caddy:` tag in every `templates/*/image/Containerfile` and in `templates/static/export/Containerfile` together. A unit test fails if they disagree.

The docs site is rebuilt and published to GitHub Pages on every push to `main`.

## Documentation

The docs live in `docs/` and are published at <https://tmac1973.github.io/app-toolchest/>. They are part of the change, not an afterthought: **a pull request that changes behaviour updates the docs in the same pull request.**

| If you change… | Update… |
| --- | --- |
| an MCP tool (name, description, arguments, annotations) or the server instructions | run `pnpm docs:gen` and commit `docs/reference/mcp-tools.md`; also `templates/*/starter/AGENTS.md` if agents should use it differently |
| a config key, default or environment variable | `docs/configuration.md` |
| install, uninstall, the systemd units, or a prerequisite and its minimum version | `docs/install.md`, and `docs/upgrading.md` if existing installs need more than a pull and a re-run (and `scripts/check-deps.sh` for prerequisites) |
| the manifest, the backend drivers or what an image must contain | `docs/templates/authoring.md` |
| what an export contains or how it is made | `docs/export.md`, and the template's `export/README.md` |
| a template (stack, versions, rules, push or promote behaviour) | `docs/templates/<template>.md`, `docs/upgrading.md` if an upgrade changes how existing apps behave, and the template's `AGENTS.md` and `ADAPT.md` |
| OAuth, grants or how clients connect | `docs/connect-harness.md` |
| networking, Caddy or network mode | `docs/network.md`, `docs/configuration.md` |
| what a client, a container or the network can reach, or how secrets are stored | `docs/trust-model.md` |
| a new component or a change in how parts talk to each other | `docs/architecture.md` |

Some of this is enforced by tests, so CI fails when the docs fall behind:

- `docs/reference/mcp-tools.md` must match the server's tool list exactly.
- Every config key and its environment variable must appear in `docs/configuration.md`.
- Every tool an agent uses after cloning must be mentioned in each template's `AGENTS.md`.
- Every template needs a page `docs/templates/<id>.md` that names its current version, linked from the sidebar and the README.
- The Chromium package lists in `docs/install.md` must match the ones in `scripts/check-deps.sh`.
- The docs build fails on any broken internal link.

Preview the site locally with:

```bash
pnpm docs:dev
```

## Branches and pull requests

`main` is protected. Every change, the maintainer's included, goes in through a pull request:

1. Branch off `main` (`feat/…`, `fix/…`, `docs/…`, `ci/…`).
2. Commit, run `pnpm gate`, and push the branch.
3. Open a pull request and fill in the template's checklist.
4. Merge once the CI jobs (**Typecheck, lint, unit tests, build, docs**, **Podman integration tests** and **Install and uninstall**) pass and the branch is up to date with `main`. Open review threads have to be resolved first.

Pull requests are squash-merged: each one becomes a single commit on `main`, titled with the pull request's title, so write that title as a Conventional Commit. GitHub deletes the branch after the merge.

Direct pushes, force pushes and deleting `main` are blocked. The docs site deploys when the pull request merges.

## Commits

Commit messages follow Conventional Commits: `feat(manager): …`, `fix(agent): …`, `docs: …`, `chore: …`, `ci: …`. Keep `pnpm gate` green before pushing.

## License

GNU AGPL v3.0. By contributing you agree that your contribution is licensed under it.
