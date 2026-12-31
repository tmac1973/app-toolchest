# Trust model

App Toolchest lets a coding agent build and run software on your machine. This page says what stands between that agent and the rest of your system, and where the protection ends. It's worth reading before you connect a client you don't fully trust or turn on network mode.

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
- **The network is open.** Apps can reach the internet and other devices on your local network. With Podman's default networking they can't reach services that listen only on the host's loopback address, which includes the manager and Caddy's admin API. In network mode Caddy listens on all interfaces, so apps can reach it, and with a port for each app one another's ports, like any other device can.
- **Disk space isn't limited.** An app can fill the disk its data directory is on.
- **Preview and live share one container.** They have separate data, so a bad migration or a test account on preview doesn't reach live. That guards against mistakes, not against code that is out to do harm: a script you've only pushed can still open the live data's files. In apps on a `web-pocketbase` version before 2.0.0, preview and live also share the database.

## On the network

Out of the box, only the machine itself can connect. [Network mode](./network) opens App Toolchest to your network over HTTPS, so nobody can read the traffic on the way. These things you should still know:

- Preview and live sites have no login of their own, and neither the preview's dev server nor its source code is private.
- PocketBase's admin page (`/_/`) is reachable on both addresses of every app. It asks for the superuser login, which App Toolchest generates at random for each app.
- A coding agent can connect from any device that reaches the server, once you approve it on the consent page.

Use it only on a network where you trust the other devices, and don't expose it to the internet.

### A port for each app

With [`appAddresses = "port"`](./network#a-port-for-each-app), the manager and every app are on one host name or address. Browsers send cookies to every port of a host, so apps are kept apart less than with names of their own.

On the app ports, Caddy removes the sign-in cookies of App Toolchest (`__Host-tc_*`, `tc_session`, `tc_csrf`) and of haruspex-server (`__Host-haruspex_*`, `haruspex_*`) from requests, and drops any answer's attempt to set them, to clear the site's data, or to force HTTPS on the whole host. The manager also refuses changes that don't come from its own pages. So an app's server never sees who is signed in.

What that can't stop:

- A script in an app's page can't read or overwrite those cookies once set, but it can plant one under the same name **before** someone signs in. That person could then be working in somebody else's account without noticing.
- A script can fill the host with large cookies of its own, until App Toolchest and haruspex-server refuse that browser's requests. Clearing the host's cookies ends it.
- Other programs you run on the same host name don't get this protection. Their cookies reach apps.
- Apps share their own cookies with each other, and each preview with its live site. One app can read or replace another's, unless a cookie is `HttpOnly`, which only keeps scripts from reading it: another app's server still receives it. What an app keeps in `localStorage` or IndexedDB is its own.

Use it only where the people who build apps trust each other. Otherwise give apps names of their own.

### The certificate authority

In network mode Caddy signs certificates with its own authority, unless you [supply a certificate](./network#using-your-own-certificate) or use a proxy. A device that trusts it accepts any certificate the authority signs, for any website, not only for App Toolchest. Whoever gets the authority's private key could therefore pose as other sites to your devices. The key is in the data directory, under `caddy/data`, readable only by your user. It never leaves the server: the HTTP port and the certificate page hand out the public certificate alone.

If the key may have leaked, stop both units, delete `<dataDir>/caddy/data`, run the installer again, and remove the old certificate from your devices.

### Behind a proxy

With `tls = "proxy"`, App Toolchest believes the addresses in `trustedProxies`. Whatever connects from there can say on whose behalf it does, and with that get around the limit on wrong passwords. List only the proxy itself, not your whole network. If the proxy runs on the same machine, every program on it counts as the proxy.

### Caddy's admin API

Caddy's admin API has no login at all. App Toolchest therefore refuses to start if `caddyAdmin` points at anything but this machine.

## Where secrets and backups are stored

Everything is in the data directory, `~/.local/share/app-toolchest` by default, which only your user can open.

| What | How it is stored |
| --- | --- |
| Admin password | argon2id hash |
| Login sessions, OAuth tokens, git tokens | SHA-256 hashes; the token itself is shown or sent once |
| Each app's PocketBase superuser password and agent token | encrypted in the database with the key in `secret.key` |
| The [certificate authority](#the-certificate-authority)'s private key, in network mode | not encrypted, under `caddy/data`, readable only by your user |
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
