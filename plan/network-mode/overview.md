# Network mode and deploying for haruspex users — Project Overview

This project spans two repos. App Toolchest gets an HTTPS network mode, planned here. haruspex gets deploying for the users of `haruspex-server`, planned in `plan/app-toolchest-users/` in the haruspex repo. This overview covers both halves.

## Problem

App Toolchest was meant to run on a machine of its own, where people using `haruspex-server` can put their code online. It can't do that yet. Agents and haruspex sign in with OAuth, which accepts plain HTTP only for `localhost`, and network access (`lanHost`) is plain HTTP. So everything that talks to App Toolchest has to run on the same machine. A container on that machine doesn't qualify either, because its `localhost` is its own. Putting a proxy in front isn't enough: app links are always built as `http` with Caddy's port and, by default, `localhost`, so they don't open from anywhere else.

The haruspex side has a gap too. Only an admin of a `haruspex-server` can deploy, because the single App Toolchest sign-in can create and publish every app. Other users don't see **Deploy to** at all.

## Goals

- App Toolchest runs on one machine, and agents, git, browsers and haruspex use it from others over HTTPS.
- Setting one host name turns network mode on. The certificate, app links, sign-in address, git addresses and live reload all follow from it.
- Certificates come from one of three sources: App Toolchest's own certificate authority (the default), files the owner supplies, or the owner's reverse proxy.
- `localhost` without certificates stays the default for a single machine and needs no new setup.
- haruspex, on the desktop or in a container, connects to an App Toolchest whose certificate comes from its own authority, without anyone editing trust stores by hand on the haruspex side.
- An admin of a `haruspex-server` chooses which users may deploy. Those users create, preview, publish and roll back their own apps, and can't reach anyone else's.
- The docs lead with both ways to run it, and explain network mode from DNS to the first deployed app.

## Non-goals

- User accounts, roles or a second admin in App Toolchest itself. It keeps one owner.
- Automatic public certificates (Let's Encrypt) through a DNS provider. An owner who has such a certificate supplies the files.
- Hosting on the public internet. Network mode is for a trusted home or office network.
- A login in front of previews or live sites.
- Running the DNS server, or changing the router. The docs say what to add.
- Plain HTTP network access. HTTPS replaces it.
- Several App Toolchest servers per haruspex install.
- Sharing one app between haruspex users.
- Installing npm packages for a haruspex user who has no Shell access. Their agent can edit code and push, but changing dependencies needs a lockfile that only a command can update.

## Users & primary flow

There are three people: the **owner** of the App Toolchest machine, the **admin** of a `haruspex-server` (often the same person), and that server's **users**.

1. The owner installs App Toolchest on its own machine, sets the host name, for example `toolbox.example.internal`, and points that name and its wildcard at the machine in their DNS.
2. The installer makes the certificate, or takes the owner's files or proxy, and prints the address and the certificate file that browsers need to trust.
3. The admin connects haruspex to that address. With App Toolchest's own authority, haruspex shows the certificate's fingerprint and asks once whether to trust it.
4. The admin turns on **May deploy** for the users who should have it.
5. A user starts a session with **Deploy to** set to App Toolchest, or deploys an existing project. The app belongs to that user.
6. The agent asks haruspex to push, the user opens the preview from their own computer, and publishes when it's right.

## Constraints

- App Toolchest runs rootless, as systemd user units. It can't listen on ports below 1024 unless the owner allows it.
- Caddy is the pinned upstream release, which has no DNS provider plugins.
- The OAuth issuer is one address. Clients that signed in at the old one have to sign in again after the switch.
- OAuth needs HTTPS for every address except `localhost`.
- App names are the first label of a host name, so the certificate has to cover `<host>` and `*.<host>`.
- A project's own Vite config holds the live-reload port. Existing apps have to keep working without edits, or be told what to change.
- On `haruspex-server`, the agent of a user without Shell access runs no commands, and the command sandbox hides the folder that holds git credentials. So haruspex has to push for these users.
- Rootless Podman can give a container the host's own network address. A `haruspex-server` container on the App Toolchest machine then reaches itself under that name, unless its setup maps the name to the host.
- App Toolchest can't tell haruspex users apart, so haruspex must enforce ownership on its server, for the interface and for the agent's tools alike. A check in the browser client alone doesn't count.
- Each app keeps a git token of its own, so one user's token never opens another user's app.
- Existing installs keep working after an upgrade: `localhost` ones unchanged, `lanHost` ones converted by the installer.
- Both repos: `main` is protected, work lands in pull requests, and docs change in the same commit as behaviour.

## Success criteria

- On two machines, Claude Code on one signs in to App Toolchest on the other, creates an app, pushes, takes a screenshot and publishes.
- A `haruspex-server` container on the App Toolchest machine, and one on another machine, both connect and deploy.
- Every preview, live, app and git address that App Toolchest returns opens from another computer, and an edit pushed to a preview reloads in a browser there.
- Each of the three certificate sources passes an automated test, including renewal of a certificate from the built-in authority.
- A fresh `localhost` install behaves exactly as before, and needs no certificate.
- The `lanHost` install on `toolbox` is converted by running the installer again, and its apps and data are intact.
- A user without **May deploy** can't create or reach an app, by the interface, by a direct call to the server, or through the agent.
- A user with it can't see, push to, read the logs of, or publish another user's app in any of those ways.
- The sixth app of a user with a limit of five is refused with a message that says why.
- Removing a user ends their git access at once, and their sites stay up.

## Decisions

- **Certificate** → App Toolchest's own certificate authority by default. The owner can supply files or use their own reverse proxy instead.
- **Telling users apart** → One App Toolchest sign-in, connected by a haruspex admin. haruspex records who owns which app and enforces it. App Toolchest keeps one owner.
- **Who may deploy** → Admins always. Other users only when an admin turns on **May deploy** for them.
- **Publishing** → Users publish and roll back their own apps without an admin, with the same confirmation as today. The agent still asks each time. Admins can publish any app.
- **App limit** → One number for all non-admin users, 5 by default. Admins have no limit.
- **Access to sites** → Previews and live sites stay open to the network. The docs say so plainly.
- **Plain HTTP network access** → Replaced by HTTPS. The HTTP port only redirects, and the installer converts `lanHost` setups.
- **Removed user, or permission turned off** → The apps keep running and the user's git access ends at once. An admin sees the apps, can give them to another user, or deletes them on App Toolchest's page.
- **HTTPS port** → 8443. Port 443 is optional: the docs give the one `sudo` command it needs, and `httpsPort = 443` removes the port from every address.
- **`localhost` in network mode** → Redirects to the HTTPS address. Existing git remotes and agent connections are connected again once.
- **Pushing for haruspex users** → haruspex commits and pushes to the project's own app itself, through an agent tool and a **Push** item in the header. No Shell access is needed, and neither the user nor the agent sees the git token.
