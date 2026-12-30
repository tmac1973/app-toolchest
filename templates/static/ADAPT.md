# Bringing an existing project to the static template

Use this checklist when you push a project that already exists to an app created with `empty: true`. Work through it in the project's own repository and commit the changes there. Then call `app_connect`, follow its notes to add the remote, and push.

## Does it fit?

The project should be a web frontend that needs no server. If it calls its own API or stores shared data, use `web-pocketbase` or `node-sqlite` instead.

`templates_list` shows all templates. An app cannot change its template later, so tell the user before you start if another one fits better.

## Before the push

- [ ] **No secrets in the history.** The push sends every commit of the branch, not just the current files. Look for `.env` files, keys and passwords that were ever committed (`git log --all --stat -- '*.env*'`). If you find any, stop and ask the user: they should be replaced, and the history cleaned or left behind.
- [ ] **`.gitignore`** covers `node_modules`, `dist` and `.env*`, and none of them is tracked.
- [ ] **The whole project is in the repository.** Submodules and Git LFS files do not arrive. A shallow clone cannot be pushed: run `git fetch --unshallow` first.
- [ ] **The app is at the root of the repository.** `package.json` in a subdirectory is not found. Move the app up, or split it out of a monorepo.

## Required files

A push fails with a list of what is missing unless the repository has:

- `package.json` with the scripts `dev` and `build`.
- `package-lock.json`. With pnpm, Yarn or Bun, delete the other lockfile and run `npm install`. The container runs `npm ci`.

## Vite

- [ ] `npm run dev` starts Vite with this `server` block in `vite.config.ts`. Without it nobody can reach the preview, and the push fails after 30 seconds. Projects on Create React App or webpack have to move to Vite. Frameworks built on Vite work if their build is a static site.

```ts
export default defineConfig({
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: true,
    hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) },
  },
});
```

- [ ] `npm run build` writes the site to `dist/`, with `index.html` at the top. Server-side rendering does not work: the live site is static files, and unknown paths get `index.html`.
- [ ] Vite's `base` is `/`, the default. The app has its own host name, so remove a base path such as `/my-repo/` from GitHub Pages.
- [ ] URLs are relative to the host: `/api/items`, not `http://localhost:3000/api/items`. The same code runs on preview and live.
- [ ] There are no environment variables to set. Put public settings into the code. `VITE_` variables end up in the page anyway.

## Data

- [ ] The app may store data only in the visitor's browser (`localStorage`, IndexedDB). Remove calls to a backend that will not exist here, or keep them only if they go to a public service that allows other origins.

## Afterwards

- [ ] Add an `AGENTS.md` with the part below this checklist, merged with what the project already has. The next agent works from it.
- [ ] Run `npm ci` and `npm run build` in a fresh clone.
- [ ] Commit, then `git push toolchest HEAD:main`. The first push may have any history. After that, force pushes are refused.
- [ ] Call `app_sync_status` until `state` is `synced`. If it is `failed`, fix what `lastJob` says and push another commit.
- [ ] Look at the result with `preview_console` and `preview_screenshot`, then publish it with `app_promote`.
