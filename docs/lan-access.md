# LAN access

By default App Toolchest is reachable only from the machine it runs on: Caddy listens on `127.0.0.1`. Network mode opens it to the other devices on your network, over HTTPS. You can then manage it from your laptop and try an app on your phone.

It is meant for a home or office network, and it has not been tested on the public internet. Don't forward the ports through your router. The [trust model](./trust-model#on-the-network) explains what others on the network can see.

## How names work

Apps are told apart by hostname. On the machine itself, `shop.localhost` works without any setup, because browsers resolve every `*.localhost` name to the local machine. Other devices need real names, so you pick one for the server and make it and all its subdomains resolve to the server's address:

| URL | What |
| --- | --- |
| `https://toolchest.home.arpa:8443` | the manager UI |
| `https://shop.toolchest.home.arpa:8443` | the live site of app `shop` |
| `https://shop-preview.toolchest.home.arpa:8443` | the preview of app `shop` |

`home.arpa` is reserved for home networks, so it never clashes with a name on the internet. A subdomain of a domain you own works too. Names ending in `.local` don't, because devices look those up with mDNS, which can't answer for the apps underneath. A plain IP address doesn't work for the same reason.

## Set it up

1. **Wildcard DNS.** Make the name and everything under it resolve to the server. With dnsmasq, which many routers and Pi-hole use, one line does both:

   ```
   address=/toolchest.home.arpa/192.168.1.20
   ```

   The server's address should stay the same, so give it a DHCP reservation in the router if it has none.

   If you can't change DNS, a wildcard DNS service such as `nip.io` works too: `192.168.1.20.nip.io` and every name under it resolve to `192.168.1.20` with no setup. That sends the lookups to a third party, and some routers block such answers.

2. **Run the installer with the name.** This also works on an existing install:

   ```bash
   scripts/install.sh --network toolchest.home.arpa
   ```

   It writes `networkHost` to the config file, checks that the names lead to this machine, and restarts both units. At the end it prints the certificate's fingerprint and the firewall command for your system.

3. **Open the firewall** for `httpsPort` and `caddyPort` (8443 and 8080 by default). With firewalld:

   ```bash
   sudo firewall-cmd --permanent --add-port=8443/tcp --add-port=8080/tcp && sudo firewall-cmd --reload
   ```

   With ufw, limited to one network:

   ```bash
   sudo ufw allow from 192.168.1.0/24 to any port 8443,8080 proto tcp
   ```

4. **Trust the certificate** on each device, as described next.

On a new install, create the admin account right away. Until you do, anyone on the network who opens the setup page can.

## Trusting the certificate

App Toolchest can't get a publicly trusted certificate for a name that exists only on your network. Instead, Caddy creates a certificate authority of its own on the first start and signs the certificates with it. Browsers warn about that until the device trusts the authority. You do it once per device; Caddy renews the certificates behind it without your help.

1. On the device, open `http://toolchest.home.arpa:8080/ca.crt`. That is the authority's public certificate.
2. Compare its SHA-256 fingerprint with the one the installer printed. The download is plain HTTP, so this step is what tells you nobody swapped the file on the way.
3. Install it. `https://toolchest.home.arpa:8443/certificate` has the steps for Linux, macOS, Windows, iPhone, Android and Firefox.

To see the fingerprint again, run this on the server:

```bash
openssl x509 -noout -fingerprint -sha256 -in ~/.local/share/app-toolchest/caddy/data/caddy/pki/authorities/local/root.crt
```

The authority lives in the data directory. If you delete that, or move to a new machine without it, every device has to trust the new one.

## Using port 443

With the standard HTTPS port, addresses need no port at all. Linux reserves ports below 1024 for root, and Caddy doesn't run as root, so allow it once:

```bash
echo net.ipv4.ip_unprivileged_port_start=443 | sudo tee /etc/sysctl.d/50-app-toolchest.conf && sudo sysctl --system
```

This lets any user on the machine open ports from 443 up, so do it only where you trust the other accounts. Then set the port and run the installer again:

```toml
httpsPort = 443
```

## What changes, and what doesn't

- `http://localhost:8080` redirects to the HTTPS address, on the server as well. There is one address for everything.
- Coding agents have to sign in again at the new address, and existing git clones need the app's new remote. `app_connect` and the app's page show it.
- Running apps move to a new container, one after the other, so that live reload connects to the right port. Their code and data stay as they are. Stopped apps follow when you start them.
- Previews and live sites have no login of their own. Anyone on the network who knows an app's name can open its preview and live URLs. Previews run the Vite dev server, so treat them as visible to the network.

To go back, remove `networkHost` from the config file and run the installer again.

## The older way: plain HTTP

Before network mode there was `lanHost`, which serves the same names over plain HTTP on `caddyPort`. It still works, but anyone who can watch the traffic can read it, including your password, and coding agents can't connect that way from another machine. To switch, replace the `lanHost` line in the config file:

```toml
networkHost = "toolchest.lan"
```

Then run the installer again. The two can't be set together.
