# LAN access

By default App Toolchest is reachable only from the machine it runs on: Caddy listens on `127.0.0.1`. LAN mode makes the manager UI and every app's preview and live URLs reachable from other devices on your network, which is handy for trying an app on your phone.

LAN mode is plain HTTP. It is meant for a home or office network you trust, and it has not been tested on the public internet. Don't forward the port through your router. The [trust model](./trust-model#on-the-network) explains what others on the network can see.

## How names work

Apps are told apart by hostname. On the host itself, `shop.localhost` and `shop-preview.localhost` work without any setup, because browsers resolve every `*.localhost` name to the local machine. Other devices need real names for the same thing, so you pick a LAN host name and make it and all its subdomains resolve to the server's address:

| URL | What |
| --- | --- |
| `http://toolchest.lan:8080` | the manager UI |
| `http://shop.toolchest.lan:8080` | the live site of app `shop` |
| `http://shop-preview.toolchest.lan:8080` | the preview of app `shop` |

## Set it up

1. **Wildcard DNS.** Make `toolchest.lan` and `*.toolchest.lan` resolve to the server's LAN address. With dnsmasq (which many routers and Pi-hole use), one line does both:

   ```
   address=/toolchest.lan/192.168.1.20
   ```

   If you can't change DNS, a wildcard DNS service such as `nip.io` works too: use `lanHost = "192.168.1.20.nip.io"`, and `shop.192.168.1.20.nip.io` resolves to `192.168.1.20` with no setup. That sends the lookups to a third party.

2. **Config.** Add the name to `~/.config/app-toolchest/config.toml`:

   ```toml
   lanHost = "toolchest.lan"
   ```

3. **Re-run the installer** (`scripts/install.sh`). It rewrites the Caddyfile so Caddy listens on all interfaces, and the manager adds routes for the LAN names.

4. **Firewall.** Open `caddyPort` (8080 by default) for your LAN only. With firewalld:

   ```bash
   sudo firewall-cmd --permanent --zone=home --add-port=8080/tcp && sudo firewall-cmd --reload
   ```

   With ufw: `sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp`.

## What changes, and what doesn't

- Previews and live sites have no login of their own. Anyone on the LAN who knows an app's name can open its preview and live URLs. Previews run the Vite dev server, so treat them as visible to the network.
- The manager UI still needs the admin login. Its session cookie is not marked `Secure`, because there's no HTTPS.
- The web terminal accepts connections from the LAN origin as well as from `publicUrl`.
- MCP stays same-machine. The OAuth issuer is `publicUrl` (`http://localhost:8080`), and OAuth refuses plain HTTP for any other host, so coding agents connect from the server itself.
