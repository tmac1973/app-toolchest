# Writing a template

A template decides what an app is made of: the container image it runs in, the starter files in its repository, and what stores its data. App Toolchest loads every directory under `templates/` that has a `template.json`. Start from a copy of [`web-pocketbase`](https://github.com/tmac1973/app-toolchest/tree/main/templates/web-pocketbase) or [`static`](https://github.com/tmac1973/app-toolchest/tree/main/templates/static) and change what you need.

```text
templates/<id>/
  template.json      the manifest
  image/
    Containerfile    how to build the image
    Caddyfile        how the live site is served
  ADAPT.md           a checklist for bringing an existing project
  export/            how an app runs without App Toolchest
    Containerfile, compose.yaml, README.md
  starter/           the first commit of every new app
    AGENTS.md        the manual for coding agents
    package.json, package-lock.json, vite.config.ts, …
```

## The manifest

```json
{
  "id": "web-pocketbase",
  "version": "2.2.1",
  "title": "Web app with PocketBase",
  "description": "Vite + TypeScript frontend with a PocketBase backend, served by Caddy.",
  "stack": "Vite + TypeScript frontend, and PocketBase for accounts, database, files and realtime.",
  "backend": "pocketbase",
  "processes": ["pocketbase-preview", "pocketbase-live", "vite", "caddy"],
  "image": "localhost/toolchest/web-pocketbase:2.2.1",
  "ports": { "preview": 5173, "live": 8080, "agent": 7070 },
  "mounts": { "src": "/app/src", "pb_data": "/app/pb_data", "pb_data_preview": "/app/pb_data_preview", "live": "/app/live", "build": "/app/build" },
  "contract": { "files": ["package.json", "package-lock.json"], "scripts": ["dev", "build"] },
  "resources": { "memoryMb": 1024, "cpus": 1 }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and hyphens. Must match the directory name. |
| `version` | `x.y.z`. See [Releasing a new version](#releasing-a-new-version). |
| `title`, `description` | For people. The **New app** form shows both. |
| `stack` | One sentence for coding agents. They read it when they choose a template, so say what an app can and can't do. |
| `backend` | What stores the app's data. See [Backends](#backends). |
| `processes` | Every process the agent runs in the container. `vite` and `caddy` are always among them; the rest comes from the backend. |
| `image` | The local image name. End it with the version. |
| `ports` | The ports inside the container. |
| `mounts` | Where the app's directories appear in the container. `src`, `live` and `build` are required. `pb_data` (live) and `pb_data_preview` belong to the `pocketbase` backend, and `data` (live) and `data_preview` to `sqlite`; other backends can't have them. |
| `contract` | What a repository must have to run on the template: `files`, and `scripts` in `package.json`. The agent checks this at every push, before it installs anything. `package.json` and the scripts `dev` and `build` are always part of it. |
| `resources` | Memory and CPU limits for each app. |

The manager checks every manifest when it starts, and refuses to start if one is invalid.

## Backends

The agent in each container runs Vite and Caddy, installs dependencies and builds releases in the same way for every template. Whatever is specific to a backend lives in a driver, and `backend` picks it.

| Backend | Data |
| --- | --- |
| `pocketbase` | Two PocketBases in the container, one for preview and one for live, each with its own data |
| `none` | None. Promotes skip the backup, and there is nothing to back up or restore. Used by [`static`](./static). |
| `sqlite` | A directory with a SQLite database, used by the app's own Node server. The server runs twice, once for preview and once for live. Used by [`node-sqlite`](./node-sqlite), whose page describes [what the server must do](./node-sqlite#the-server). |

To add a backend, implement `BackendDriver` from [`packages/agent/src/backends/types.ts`](https://github.com/tmac1973/app-toolchest/blob/main/packages/agent/src/backends/types.ts) and register it in `index.ts` beside it. The driver starts its processes, reacts to new code after a push, switches live to a release, says when it is ready, and makes and restores backups. Preview and live must have separate data, so that a push can never change what live users see. `live-swap.ts` has the sequence for going live safely, and `server-process.ts` starts a server and waits for it.

## The image

The build context is the `image/` directory plus two files the manager adds: `agent.mjs`, the agent, and `template.json`. Copy both to `/opt/toolchest/` and make the agent the main process:

```dockerfile
COPY agent.mjs template.json /opt/toolchest/
WORKDIR /app/src
ENTRYPOINT ["tini", "--", "node", "/opt/toolchest/agent.mjs"]
```

The image also needs Node.js, npm, git, tini and Caddy. The agent expects the Caddyfile at `/etc/caddy/Caddyfile` and the directories at `/app/src`, `/app/live` and `/app/build`, so keep those paths in `mounts`.

### The Caddyfile

Caddy serves the live site on the live port. The promoted build is always at `/app/live/current`. Two rules apply:

- Answer `/_toolchest/health` with status 200, even before the first promote. The manager calls an app healthy only once this route answers.
- Answer 503 on other pages until something has been promoted.

```text
handle /_toolchest/health {
	respond "ok" 200
}
```

## The starter

The starter must work with these commands, because the agent runs them:

- `npm ci` whenever `package-lock.json` or the packages in `package.json` change, so commit a lockfile that matches.
- `npm run dev` for the preview. It has to listen on the preview port, on all interfaces, or the push fails.
- `npm run build` for a promote. It writes the site to `dist/`, and must fail on type errors.

`AGENTS.md` is what coding agents go by after cloning. Explain the stack, the push loop, how to store data, and which App Toolchest tools help. MCP clients can also read it as the resource `toolchest://templates/<id>/AGENTS.md`.

## The guide for existing projects

People can push [a project they already have](../import-a-project) to an app without starter code. `ADAPT.md` tells the coding agent what to change first. Write it as a checklist: whether the project fits at all, the files and scripts in `contract`, the Vite `server` block, where data goes, and what has to stay out of the repository. The tool `template_guide` returns it followed by the starter's `AGENTS.md`, so don't repeat what is already there.

## The export files

`export/` is what an [export](../export) of an app is made with.

`Containerfile` builds the image. Its context has the live commit in `app/` and the `export/` directory itself in `export/`. The build argument `TEMPLATE_IMAGE` is the image the app runs on now, so build in a stage that starts from it. The final stage should start from a small image and copy only what runs. The result has to:

- run as a user other than root;
- listen on port 8080, and answer `/` with status 200, and also `/api/health` unless the backend is `none`;
- start with an empty `/data` volume, and keep everything it stores there.

`compose.yaml` and `README.md` go into the bundle. In both, <code v-pre>{{app}}</code>, <code v-pre>{{image}}</code> and <code v-pre>{{arch}}</code> are filled in. Lines between <code v-pre>{{#data}}</code> and <code v-pre>{{/data}}</code> are kept only when the bundle includes data, and lines between <code v-pre>{{^data}}</code> and <code v-pre>{{/data}}</code> only when it doesn't. Each marker needs a line of its own.

These files aren't part of the template's image, so changing them doesn't need a new version.

## Trying it out

Build the image, then restart App Toolchest and create an app from the template:

```bash
pnpm build
pnpm --filter @toolchest/manager build-template <id> --force
```

App Toolchest builds an image only if its tag doesn't exist yet. While you work on a version, use `--force` after each change to `image/`, the manifest or the agent.

## Releasing a new version

Raise `version` for every change to the image, the manifest or the parts of the agent that the template uses, together with the tag in `image` and the version label in the Containerfile. New apps get the new version. Existing apps keep the image they were created with until their owner [upgrades them](./web-pocketbase#upgrading-an-app).

The manager therefore has to work with agents of every earlier version. The agent's status lists the optional `features` it supports, so check those before relying on something new.
