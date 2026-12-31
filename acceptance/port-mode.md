# Acceptance: a port for each app

For [network mode](../docs/network.md#a-port-for-each-app) with `appAddresses = "port"`.

## Checked automatically, on one machine

`pnpm gate` covers these, with a bare IP address and with a name:

- [x] The manager, previews and live sites answer over HTTPS with only App Toolchest's authority trusted.
- [x] Sign-in cookies never reach an app, by page load or WebSocket, and no answer of an app can set one.
- [x] A port another program holds costs only its own app, also after Caddy restarts.
- [x] Switching between names and ports keeps apps, and returns them to the same ports.
- [x] Screenshots work, with live reload over `wss` on the preview's own port.

The installer was run for real with an IP address: install, restart, uninstall, `--network auto`, and a host that no longer leads to the machine.

## To check on real devices

Do this with a router DNS name, an mDNS name and an IP address. None of it has been run yet.

- [ ] A second Linux computer, Windows or macOS, an Android phone and an iPhone trust the certificate and open the manager, a preview and a live site. Note which names each resolves.
- [ ] The same in Chrome, Firefox and Safari.
- [ ] An edit that is pushed reloads in a preview open on another device.
- [ ] Claude Code on another machine signs in, pushes, takes a screenshot and publishes.
- [ ] haruspex on the desktop connects and deploys.
- [ ] A `haruspex-server` container on the same machine connects and deploys, also with App Toolchest known by its IP address.
- [ ] A `haruspex-server` on another machine does the same.
- [ ] Reboot the server: the manager and every app come back on the same ports.
