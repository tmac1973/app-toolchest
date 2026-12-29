# Exporting an app

When an app is finished, you may want to run it somewhere else: on a server, on a friend's computer, or on a machine that has never heard of App Toolchest. An export gives you one file that does that. It needs Docker or Podman on the other side, and nothing more.

Only you can export an app, from its page in the manager. Coding agents have no tool for it.

## Make the bundle

1. Promote the app, if you haven't yet. An export is always of the live version, never of the preview.
2. On the app's page, go to **Export** and press **Export live version**. Tick **Include live data** first if the copy should start with the records and accounts the app has now. That needs the app to be running.
3. Wait a minute or two. App Toolchest builds a production image, starts it with an empty data directory, and checks that it answers. If it doesn't, the export fails and shows the app's log.
4. Download the file from the same place. It stays there until you make a new export or delete the app.

You can cancel an export at any time. Live isn't touched by it.

## What's in it

`<app>-<commit>.tar.gz` unpacks to one directory:

| File | What it is |
| --- | --- |
| `image.tar` | The container image. Both `docker load` and `podman load` read it. |
| `compose.yaml` | Runs the image on port 8080, with a volume for the data. |
| `README.md` | How to start, update and back up this app. It goes with the bundle, so whoever gets the file knows what to do. |
| `export.json` | The app, commit, template, CPU architecture and date. |
| `data/` | The live data, if you included it. |

The image holds only what the live version needs, and runs as an ordinary user rather than root:

| Template | In the image |
| --- | --- |
| [`static`](./templates/static) | Caddy and the built site |
| [`web-pocketbase`](./templates/web-pocketbase) | PocketBase, which also serves the built site, with your migrations and hooks |
| [`node-sqlite`](./templates/node-sqlite) | Node.js, your server with its production packages, migrations, and the built site |

It runs on the same CPU architecture as the machine that made it. A bundle from a PC won't start on a Raspberry Pi.

## Run it

On the other machine:

```bash
tar -xzf notes-1a2b3c4.tar.gz
cd notes-1a2b3c4
docker load -i image.tar
docker compose up -d
```

With Podman, write `podman` instead of `docker`. `podman compose` needs `podman-compose` 1.3 or newer, or `docker-compose`.

The app is then at `http://localhost:8080`. The bundle's README covers the rest: another port, HTTPS, a PocketBase superuser of your own, backups and updates.

## Including the data

::: warning
A bundle with data holds everything the app has stored: records, uploads, user accounts and password hashes. With `node-sqlite`, that includes any secret the app itself saved. Keep the file as safe as the app.
:::

App Toolchest takes a fresh backup and puts a copy of it in the bundle. For PocketBase, it changes that copy first:

- App Toolchest's own superuser is deleted. Superusers you created yourself stay.
- The keys that sign sessions and reset links are replaced, so nobody's session carries over. Users sign in again with the password they already have.
- The SMTP password, the S3 secrets and the client secrets of OAuth2 providers are cleared. Enter them again in the PocketBase dashboard if the app uses them.
- Request logs and old backups are left out.

The first start copies the data into the volume. It only does that when the volume is empty, so starting a newer bundle later can't overwrite what users have added since.

## What never goes in

The agent token, git tokens and the PocketBase superuser password that App Toolchest uses for the app are not part of a bundle. Before it offers you the file, App Toolchest searches all of it for them, including every layer of the image, and the export fails if one turns up. That can happen if somebody committed one to the repository.

The search covers App Toolchest's own secrets only. It can't recognise an API key that you or your agent put into the code.

## If the export fails

- **"does not run on its own"**: the app built, but the image didn't answer with status 200 on `/`, or on `/api/health` for apps with a backend. The job's log has the app's output. With `node-sqlite`, the usual cause is a server that ignores `HOST` or `PUBLIC_DIR`: see [what the server must do](./templates/node-sqlite#the-server).
- **"is gone"**: the image of the template version the app runs on was removed from this machine. [Upgrade the app](./templates/web-pocketbase#upgrading-an-app) and export again.
