# Upgrading

There are two separate things to upgrade, and you do them in this order:

1. **App Toolchest itself**: the manager, its web UI and MCP server, and Caddy. Your apps keep the containers they have.
2. **Each app**, when its template has a newer version. You decide when, app by app.

App Toolchest has no version numbers of its own. What you run is a commit of the repository, and an update moves you to the newest one on `main`.

The commands below assume the default locations: the checkout in `~/app-toolchest` and the data in `~/.local/share/app-toolchest`. If you set [`dataDir`](./configuration), use that directory instead.

## Before you start

Note which commit you run now. You need it if you want to go back:

```bash
cd ~/app-toolchest
git rev-parse HEAD
```

Then see what's new:

```bash
git fetch
git log --oneline HEAD..origin/main
```

A `!` after the type, as in `feat!:`, marks a change that needs your attention. The [versions of each template](./templates/web-pocketbase#template-versions) are listed on its page.

Let running jobs finish first. A promote or an upgrade that is cut short is cleaned up at the next start, but you'd have to start it again.

## Back up the data directory

Everything App Toolchest knows is in its data directory: the database, git repositories, app data and the key that decrypts secrets. Stop the units and the app containers, so that nothing changes while you copy:

```bash
systemctl --user stop app-toolchest app-toolchest-caddy
podman stop --filter label=io.toolchest.managed=true
cp -a --reflink=auto ~/.local/share/app-toolchest ~/app-toolchest-before-update
```

Your apps are down from here until the update is done. The containers are stopped separately because they don't stop with the units. If you have a second, test install, this stops its containers too.

Use a new directory name for every backup: `cp` would put the copy *inside* a directory that already exists. The copy is as secret as the original, since it contains the key and all app data.

## Update App Toolchest

```bash
cd ~/app-toolchest
git pull --ff-only
scripts/install.sh
```

The installer checks the prerequisites again, installs dependencies, builds, fetches a new Caddy if the pinned version changed, builds the images of new template versions, and restarts both units. The manager updates its database when it starts and then brings your apps back up. Settings, connections and tokens stay as they are, so coding agents don't have to sign in again. The one exception is described [below](#network-access-moves-to-https).

If you pass options to the installer, such as `--caddy` or `--no-linger`, pass them every time.

### Network access moves to HTTPS

This concerns you only if your config file has `lanHost` or `appDomain`. App Toolchest used to serve other devices over plain HTTP that way. [Network mode](./network) replaces it, and the manager no longer starts with the old settings. The installer converts them.

It shows what will change and asks before it does anything. Without a terminal, for example in a script, it needs your agreement as an option:

```bash
scripts/install.sh --network toolchest.home.arpa
```

In the config file, `lanHost` becomes `networkHost`, and `appDomain` and `publicUrl` go. Everything else stays, comments included, and the old file is kept beside it as `config.toml.before-network-mode`. Apps keep their code, history and data. Afterwards:

- The address is `https://<name>:8443`. The old one redirects there.
- Open port 8443 in the server's firewall, and [trust the certificate](./network#trusting-the-certificate) on each device.
- Log in again, and have your coding agents sign in at the new address. Git clones need the app's new address, which `app_connect` and the app's page show.

Sometimes the installer stops instead, without changing anything, and says what to do:

- **`lanHost` is an IP address or a single word.** Network mode needs [a name with a dot in it](./network#choose-a-name). Choose one and pass it with `--network`.
- **`publicUrl` or `appDomain` is an address of your own.** Then you probably run a reverse proxy, and the installer shows the [settings for that](./network#behind-your-own-proxy).
- **`TC_LAN_HOST`, `TC_APP_DOMAIN` or `TC_PUBLIC_URL` is set** in your environment or in an override of the systemd unit. Remove it there, since the installer doesn't change those.

## Check it

```bash
systemctl --user status app-toolchest app-toolchest-caddy
journalctl --user -u app-toolchest -n 30
```

Both units should be `active (running)`. Then open the manager. Every app that ran before should be **running** again, which can take a minute, and its preview and live addresses should answer.

When you're satisfied, delete the backup, or keep it until you have upgraded your apps too.

## Upgrade the apps

An app whose template has a newer version shows an **update** badge in the app list. Nothing forces you to upgrade it: the manager keeps working with older versions.

Open the app's page and press **Upgrade**. The app gets a new container, and its code, data, addresses and connections stay. It is down for up to a few minutes. Start with an app you can do without for a while.

**If the new container doesn't work**, the old one comes back by itself. App Toolchest keeps the old container and a copy of the app's files until the new one has started and answers. If that doesn't happen, or you cancel, both are put back, and the job shows what went wrong. Data that was written while the new container was being checked is lost then.

Once an upgrade has succeeded, it can't be undone. The page of the template has [the details](./templates/web-pocketbase#upgrading-an-app).

### `web-pocketbase` 2.0.0: preview and live get separate data

This is the one upgrade so far that changes how an app behaves. Before 2.0.0, preview and live shared a database. The upgrade gives each of them a copy of it: live keeps the existing data, and preview starts with the same records, accounts and files. From then on:

- what you or your agent try out on preview no longer shows up on live, and the other way round;
- a pushed migration changes the preview's data only, and reaches live data when you promote;
- live runs the migrations and hooks of the commit that is live, not of the last push. If you pushed some that you never promoted, promote them;
- the app needs a little more memory and disk space, because there are two PocketBases.

The app's repository doesn't change, so its `AGENTS.md` still says that data is shared. Ask your agent to update it from [the current one](https://github.com/tmac1973/app-toolchest/blob/main/templates/web-pocketbase/starter/AGENTS.md).

## Going back to the previous version

You can go back as long as you haven't upgraded any app since the backup. An upgraded app's old container is gone, and its new one doesn't fit the restored data. For the same reason, check the new version properly before you upgrade the first app.

Going back restores the whole data directory. Whatever happened after the backup is gone: pushes, promotes, and everything that users of your apps have entered.

```bash
systemctl --user stop app-toolchest app-toolchest-caddy
podman stop --filter label=io.toolchest.managed=true
mv ~/.local/share/app-toolchest ~/app-toolchest-after-update
cp -a --reflink=auto ~/app-toolchest-before-update ~/.local/share/app-toolchest
cd ~/app-toolchest
git switch --detach <the commit you noted>
scripts/install.sh
```

If the update converted your config file, put the old one back before you run the installer:

```bash
cp ~/.config/app-toolchest/config.toml.before-network-mode ~/.config/app-toolchest/config.toml
```

If you created an app after the backup, its container is still there, but the manager no longer knows it. Remove it with `podman rm -f tc-app-<name>`.

`git switch main` gets you back onto the branch when you want to try the update again.
