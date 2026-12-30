# The static template

`static` 1.1.1 is for apps that need no server of their own: games, calculators, converters, visualisations, landing pages. It is the same Vite + TypeScript setup as [`web-pocketbase`](./web-pocketbase) without the backend, so it starts faster and uses less memory.

Pick it on the **New app** form, or ask your agent for it:

> Create an app called `blockfall` with App Toolchest, using the static template.

## When to choose it

| You need… | Template |
| --- | --- |
| a game, a tool or a page, with nothing to save or only settings and high scores in the visitor's own browser | `static` |
| accounts, shared data, file uploads, or the same data on two devices | [`web-pocketbase`](./web-pocketbase) |
| your own server code, or SQL | [`node-sqlite`](./node-sqlite) |

An app can't switch templates later. If yours outgrows `static`, create a new app from another template and have your agent copy the frontend over.

## The stack

| Part | What | Version |
| --- | --- | --- |
| Frontend | Vite + TypeScript, no framework | Vite 8, TypeScript 7 |
| Backend | none | |
| Live server | Caddy, serving the promoted build | 2.11.9 |
| Runtime | Node.js on Debian bookworm | 26 |

The starter repository has `index.html`, `src/main.ts`, `src/style.css`, a `public/` directory for static files, and an [`AGENTS.md`](https://github.com/tmac1973/app-toolchest/blob/main/templates/static/starter/AGENTS.md) that tells coding agents how to work on the app. MCP clients can also read that file as the resource `toolchest://templates/static/AGENTS.md`.

## Storage

The only storage is the browser's `localStorage`. It belongs to one browser on one device, and it's gone when the visitor clears their browser data. Preview and live have different addresses, so each has its own.

There is nothing for App Toolchest to back up, which is why the app's page has no backup section. The code and its history are in the app's git repository.

## Preview and live

Every push to `main` updates `http://<app>-preview.localhost:8080`. If `package-lock.json` or the packages in `package.json` changed, the agent in the container runs `npm ci` first, and the push fails when the two don't match.

A promote runs `npm run build` on the commit in a separate directory and switches `http://<app>.localhost:8080` to the result. If the build fails, live stays as it was. Unknown paths serve `index.html`, so client-side routing works. The newest five builds are kept, and a rollback switches back to one of them without rebuilding.

Before the first promote, the live URL answers `503 Not promoted yet`. The path `/_toolchest/health` is reserved on the live site.

## Upgrades

New versions of the template reach existing apps only when you [upgrade them](./web-pocketbase#upgrading-an-app).

| Version | Changes |
| --- | --- |
| 1.1.1 | A push that changes the packages in `package.json` but not `package-lock.json` now fails with npm's error. Before, the preview took it and the promote failed. |
| 1.1.0 | Pushes are checked first: one that lacks a required file or script fails with a list of what is missing, and so does one whose preview can't be reached. `package-lock.json` is now required on preview too, as it always was for a promote. New apps can start [empty](../import-a-project). |
| 1.0.0 | First release. |

## Resources

Each container gets 512 MB of memory and one CPU.
