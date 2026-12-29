# Trust model

App Toolchest lets a coding agent build and run software on your machine. This page says what stands between that agent and the rest of your system, and where the protection ends. It's worth reading before you connect a client you don't fully trust or turn on LAN access.

The short version: **anything you grant to an MCP client, you grant to whatever code that client chooses to run.** The container keeps that code away from your files, but it isn't a strong security boundary, and it doesn't restrict the network.

## One owner

There is a single admin account, created the first time you open the manager. It owns every app. There are no roles, and no second user with fewer rights, so anyone who has the password can do everything the web UI can: open a shell in any app, restore backups, delete apps and approve new connections.

The account lives inside App Toolchest. Someone with access to your Linux account doesn't need it, because they can read the data directory and control the containers directly.

## What a connected client can do

A client gets nothing until you approve it on the consent page, and then only the apps you tick. **Create new apps** is a separate permission, and it includes access to the apps the client creates.

For each app it was granted, a client can:

- push code, which runs right away in the preview, including npm install scripts, the Vite config and PocketBase hooks and migrations;
- read every record in the app's database, whatever the app's own access rules say;
- read logs, load pages in a headless browser and restart processes;
- back up the data, promote to live and roll back;
- run shell commands with `app_exec`, unless you switch that off.

It can't see apps you didn't grant, restore a backup, export or delete an app, or change its own permissions.

A client picks its own name. If a connection called "Claude Code" asks for access and you didn't just start one, decline it.

### Switching off shell access

Set `allowExec = false` in the [config file](./configuration) to remove the `app_exec` tool and the web terminal for every app. Restart the manager afterwards. Pushing, previews, logs, backups and promotes all work without it.

This makes agents easier to supervise, since their changes then arrive as commits you can read. **It does not stop a client from running its own code.** A commit can contain any script it likes, and `git push` runs it. If you don't want a client to execute code, don't grant it an app.

## What the container protects

Each app runs in its own rootless Podman container:

- Code that is root inside the container is only your ordinary user outside it, so escaping would not yield root on the host.
- It sees only its own app's directories: the source, the live builds, the build area and, if the app has a backend, the data of preview and of live. Your home directory, other apps and the manager's database aren't mounted.
- Memory, CPU and the number of processes are limited.
- Its ports are published on `127.0.0.1` only. Other devices reach an app only through Caddy.

And what it doesn't protect:

- **The kernel is shared.** A kernel or Podman vulnerability could let code out, and it would then have your user's access to your files. For code you consider hostile, use a virtual machine or a separate computer.
- **The network is open.** Apps can reach the internet and other devices on your local network. With Podman's default networking they can't reach services that listen only on the host's loopback address, which includes the manager and Caddy's admin API. In LAN mode Caddy listens on all interfaces, so apps can reach it like any other device can.
- **Disk space isn't limited.** An app can fill the disk its data directory is on.
- **Preview and live share one container.** They have separate data, so a bad migration or a test account on preview doesn't reach live. That guards against mistakes, not against code that is out to do harm: a script you've only pushed can still open the live data's files. In apps on a `web-pocketbase` version before 2.0.0, preview and live also share the database.

## On the network

Out of the box, only the machine itself can connect. [LAN access](./lan-access) changes that, over plain HTTP:

- Anyone who can watch the traffic can read it, including the admin password when you log in and the session cookie afterwards.
- Preview and live sites have no login of their own, and neither the preview's dev server nor its source code is private.
- PocketBase's admin page (`/_/`) is reachable on both addresses of every app. It asks for the superuser login, which App Toolchest generates at random for each app.

Use it only on a network where you trust every device, and don't expose it to the internet.

Caddy's admin API has no login at all. App Toolchest therefore refuses to start if `caddyAdmin` points at anything but this machine.

## Where secrets and backups are stored

Everything is in the data directory, `~/.local/share/app-toolchest` by default, which only your user can open.

| What | How it is stored |
| --- | --- |
| Admin password | argon2id hash |
| Login sessions, OAuth tokens, git tokens | SHA-256 hashes; the token itself is shown or sent once |
| Each app's PocketBase superuser password and agent token | encrypted in the database with the key in `secret.key` |
| App data and backups | not encrypted, under `apps/<app>/pb_data` (live, with backups in its `backups` folder) and `pb_data_preview`, or `data` and `data_preview` with `node-sqlite` |
| The last [export](./export) of an app | not encrypted, in `exports/<app>/`, readable only by your user. Contains the live data if you included it. |

The key sits next to the database it protects. Encryption helps if the database file alone leaks, but not if someone copies the whole directory, so treat a copy of the data directory as a secret.

An app's own code can read that app's agent token and, with PocketBase, its superuser password, because they are passed to the container. And since backups are kept on the same disk as the data, they guard against a bad migration rather than a broken disk. Include the data directory in your regular backups. Deleting an app deletes its backups and its export too.

A git token is part of the clone URL that `app_connect` hands out, so it ends up in the clone's `.git/config` and possibly in the agent's transcript.

## Taking access away

Open **Connections** in the manager.

- **Revoke connection** ends a client's access at once: its OAuth tokens and every git token it was given stop working. To come back, it has to ask you again.
- Unticking an app removes only that app, along with the client's git tokens for it.

Signing out from the client's side does less. A client that revokes its refresh token loses its access tokens too, but its git tokens still work until you revoke the connection here.

Personal git tokens that you created on an app's page belong to you and not to a client, so revoke those on the app's page.

Revoking doesn't undo anything. Code the client pushed keeps running, and a job it started carries on. If you suspect a client misbehaved, revoke it first and stop the app. Then look at what it did with `pnpm check-audit <app>` and the app's git history, and roll back or restore a backup if you need to. If the app's data might have been read, assume any secrets in it are known.
