# Running it for your network

By default App Toolchest is reachable only from the machine it runs on. In network mode it serves every device on your network, over HTTPS. Install it on a server or a spare machine, and anyone at home or in the office can open the apps, manage them, and connect a coding agent from their own computer.

This page goes from installing to opening your first app on a second device. It is meant for a home or office network, and it has not been tested on the public internet. Don't forward the ports through your router.

## Names or ports

Apps can be told apart in two ways:

| | A name for each app (the default) | A port for each app |
| --- | --- | --- |
| Address of app `shop` | `https://shop.toolchest.home.arpa:8443` | `https://192.168.1.20:9000` |
| Setting up DNS | a wildcard entry in your router or DNS server | nothing |
| Cookies | each app has its own | all apps share them |

**Use names if you can add a wildcard DNS entry.** It keeps apps further apart, and the addresses are easier to read. Follow this page from [Choose a name](#choose-a-name).

**Use ports if you can't**, or don't want to touch your router. Follow [A port for each app](#a-port-for-each-app).

::: tip The installer can ask you
Run `scripts/install.sh --interactive`, and it walks you through these choices, shows the command that does the same without questions, and installs. A first install asks by itself.
:::

## A port for each app

On the server, get [the prerequisites](./install#what-you-need), then:

```bash
git clone https://github.com/tmac1973/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh --ports --network auto
```

`auto` looks for a way other devices can reach the machine and takes the first that works:

| What it takes | Example | Works for | Stops working when |
| --- | --- | --- | --- |
| The name your router's DNS already has for the machine | `box.home.arpa` | devices that use the router's DNS | a VPN or a browser's "secure DNS" goes around the router |
| The machine's mDNS name, as [Avahi](https://avahi.org/) publishes it | `box.local` | most computers and phones, not containers and some Android devices | another machine takes the name, and Avahi renames this one (to `box-2.local`, say) |
| Its IP address | `192.168.1.20` | every device | the address changes |

It says which it chose and lists the others. To use a different one, give it instead of `auto`, such as `--network 192.168.1.20`. With an IP address, give the server a DHCP reservation (often called a static lease) in the router, so the address stays. If the host stops leading to the server, the manager's home page says so.

The manager is at `https://<host>:8443`. Each app gets two ports from `9000-9999` (change it with `appPortRange`), one for its preview and one for its live site, and keeps them. The ports of a deleted app are not given out again until the range is used up, because browsers tie what a site has stored to its port.

[Open the firewall](#open-the-firewall) for `8443`, `8080` and the app ports:

```bash
sudo ufw allow 8443/tcp && sudo ufw allow 8080/tcp && sudo ufw allow 9000:9999/tcp
```

Then carry on with [the certificate](#choose-where-the-certificate-comes-from) and [your first app](#open-your-first-app-on-another-device). Your own certificate has to be valid for the host alone, with an IP address listed as an IP address. A [reverse proxy](#behind-your-own-proxy) doesn't work with ports, and a Caddy you pass with `--caddy` has to be 2.11 or newer.

::: warning Apps are not kept apart from each other
Browsers don't separate cookies by port. App Toolchest keeps its own sign-in cookies, and those of haruspex-server, away from apps, but apps share their other cookies with each other, and a preview with its live site. Only let people who trust each other build apps here. [The trust model](./trust-model#a-port-for-each-app) has the details.
:::

To switch between names and ports later, run the installer with `--ports` or `--subdomains`, and the host to use. Apps and data stay. The apps' addresses change, so anything that has them has to be updated, and if the host changes too, coding agents sign in again and git clones need the new address.

## Choose a name

Apps are told apart by hostname. On a single machine, `shop.localhost` works without any setup, because browsers resolve every `*.localhost` name to the local machine. Other devices need real names, so you pick one for the server, and it and all names under it lead there:

| URL | What |
| --- | --- |
| `https://toolchest.home.arpa:8443` | the manager UI |
| `https://shop.toolchest.home.arpa:8443` | the live site of app `shop` |
| `https://shop-preview.toolchest.home.arpa:8443` | the preview of app `shop` |

`home.arpa` is reserved for home networks, so it never clashes with a name on the internet. A subdomain of a domain you own works too. These don't:

- a plain IP address, because apps couldn't have names under it (with [a port for each app](#a-port-for-each-app) it works),
- a single word such as `toolchest`, because browsers don't accept a certificate for every name under one,
- a name ending in `.local`, because devices look those up with mDNS, which can't answer for the apps underneath.

The examples on this page use `toolchest.home.arpa` and a server at `192.168.1.20`.

## Set up DNS

First make sure the server keeps its address: give it a DHCP reservation (often called a static lease) in the router. Then add a **wildcard** entry, one that covers the name and everything under it. An ordinary host entry covers only the name itself, and apps would not be found.

### OpenWrt

Run this on the router, with the server's own MAC address:

```bash
uci add dhcp host
uci set dhcp.@host[-1].name='toolchest'
uci set dhcp.@host[-1].mac='AA:BB:CC:DD:EE:FF'
uci set dhcp.@host[-1].ip='192.168.1.20'
uci add_list dhcp.@dnsmasq[0].address='/toolchest.home.arpa/192.168.1.20'
uci commit dhcp
service dnsmasq restart
```

The first four lines are the reservation, the fifth is the wildcard.

### Pi-hole

Pi-hole 6 takes extra dnsmasq lines as a setting. The command sets the whole list, so include any lines you already have there:

```bash
sudo pihole-FTL --config misc.dnsmasq_lines '[ "address=/toolchest.home.arpa/192.168.1.20" ]'
```

The page for local DNS records in Pi-hole's web interface has no wildcards.

### Any other dnsmasq

Many routers use dnsmasq. If yours lets you add custom options, one line does it:

```
address=/toolchest.home.arpa/192.168.1.20
```

### If you can't change DNS

A wildcard DNS service such as `nip.io` needs no setup: `192.168.1.20.nip.io` and every name under it resolve to `192.168.1.20`. That sends the lookups to a third party, and some routers block such answers.

### Check it

On another device, look up the name and one under it. Both should give the server's address:

```bash
nslookup toolchest.home.arpa
nslookup anything.toolchest.home.arpa
```

If a device doesn't find them, it may be using another DNS server: a VPN, or "secure DNS" in the browser's settings.

## Install

On the server, get [the prerequisites](./install#what-you-need) and run the installer with the name. This also switches an install you already have:

```bash
git clone https://github.com/tmac1973/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh --network toolchest.home.arpa
```

It writes `networkHost` to the config file, checks that the names lead to this machine, and starts both units. At the end it prints the certificate's fingerprint, which you need in a moment, and the firewall command for your system.

## Open the firewall

Other devices need `httpsPort` and `caddyPort`, 8443 and 8080 by default, and with [a port for each app](#a-port-for-each-app) the range `appPortRange` too. With firewalld:

```bash
sudo firewall-cmd --permanent --add-port=8443/tcp --add-port=8080/tcp && sudo firewall-cmd --reload
```

With ufw, limited to one network:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8443,8080 proto tcp
```

## Choose where the certificate comes from

| | What it means |
| --- | --- |
| [App Toolchest's own authority](#trusting-the-certificate) (the default) | Nothing to set up on the server. Every device has to trust it once. |
| [A certificate you have](#using-your-own-certificate) | For a domain you own, or an office with its own authority. Devices trust it already. |
| [Your own reverse proxy](#behind-your-own-proxy) | If something on your network handles HTTPS already. |

Keep the default if you're not sure. You can switch later.

## Trusting the certificate

App Toolchest can't get a publicly trusted certificate for a name that exists only on your network. Instead, Caddy creates a certificate authority of its own on the first start and signs the certificates with it. Browsers warn about that until the device trusts the authority. You do it once per device; Caddy renews the certificates behind it without your help.

1. On the device, open `http://toolchest.home.arpa:8080/ca.crt`. That downloads the authority's public certificate.
2. Compare its SHA-256 fingerprint with the one the installer printed. The download is plain HTTP, so this step is what tells you nobody swapped the file on the way.
3. Install it, as described below for your system. The server has the same steps at `https://toolchest.home.arpa:8443/certificate`.

To see the fingerprint again, run this on the server:

```bash
openssl x509 -noout -fingerprint -sha256 -in ~/.local/share/app-toolchest/caddy/data/caddy/pki/authorities/local/root.crt
```

The same command without the long path, `-in app-toolchest-ca.crt`, shows the fingerprint of a downloaded file.

| System | Steps |
| --- | --- |
| Fedora, Rocky Linux, Arch | `sudo trust anchor app-toolchest-ca.crt` |
| Debian, Ubuntu | `sudo cp app-toolchest-ca.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates`. Chrome keeps its own list there: search its settings for "certificates" and import the file as a trusted authority. |
| macOS | Open the file, which adds it to Keychain Access. Double-click it there, open **Trust** and choose **Always Trust**. |
| Windows | Open the file and choose **Install Certificate**, **Current User**, then place it in **Trusted Root Certification Authorities**. |
| iPhone, iPad | Open the download in Safari and allow the profile. Install it in **Settings → General → VPN & Device Management**, then turn it on in **Settings → General → About → Certificate Trust Settings**. |
| Android | Download the file, then search the settings for **CA certificate** and install it from there. |
| Firefox, if it still warns | **Settings → Privacy & Security → View Certificates → Authorities**, then import the file. |

Restart the browser afterwards. Some programs keep a list of their own: [Connecting from another machine](./connect-harness#from-another-machine) covers coding agents and git.

The authority lives in the data directory. If you delete that, or move to a new machine without it, every device has to trust the new one.

## Open your first app on another device

1. Open `https://toolchest.home.arpa:8443/setup` and create the admin account. On a new install, do this right away: until you do, anyone on the network who opens the page can.
2. On the start page, enter a name such as `hello` and create the app. It is ready when its status says **running**.
3. On your phone, [trust the certificate](#trusting-the-certificate) and open `https://hello-preview.toolchest.home.arpa:8443`. That's the starter page of your app. The live address works once you or your agent have promoted a version.

Now [connect a coding agent](./connect-harness#from-another-machine), from any computer on the network.

If several people should build apps, look at [haruspex-server](https://github.com/tmac1973/haruspex/blob/main/docs/app-toolchest-server.md). App Toolchest itself has a single account, but Haruspex can sit in front of it: everyone signs in there with their own name, and each person sees and changes only their own apps.

## Using your own certificate

If you have a certificate that your devices already trust, nobody has to install anything. It could come from your office's authority, or from Let's Encrypt for a domain you own. It has to cover both the host and everything under it, for example `toolchest.example.com` and `*.toolchest.example.com`. Let's Encrypt issues wildcard certificates only through its DNS challenge.

```toml
networkHost = "toolchest.example.com"
tls = "files"
tlsCert = "/etc/ssl/toolchest/fullchain.pem"
tlsKey = "/etc/ssl/toolchest/privkey.pem"
```

Then run `scripts/install.sh`. It checks that your user can read both files, that they belong together, and that the certificate is valid today for all the names. The certificate file should hold the whole chain, with the server's own certificate first. Without the chain some devices refuse it, and the installer can't tell.

When you renew the certificate, just replace the files. The manager looks at them once a minute and has Caddy load the new ones, without a restart. If the new files don't work, the old certificate stays in use and the manager's home page says what is wrong. The page also warns you when a certificate has 14 days left.

Certbot's files in `/etc/letsencrypt/live` are readable only by root, so copy them from a deploy hook and give the copies to the user App Toolchest runs as.

## Behind your own proxy

If a reverse proxy already handles HTTPS on your network, put App Toolchest behind it. The proxy needs a certificate for the host and the wildcard, and DNS has to send the names to the proxy.

```toml
networkHost = "toolchest.example.com"
tls = "proxy"
trustedProxies = ["192.168.1.5"]
```

`trustedProxies` holds the address the proxy connects from, or `127.0.0.1` if it runs on the same machine. App Toolchest then speaks plain HTTP on `caddyPort` (8080) and refuses everybody else with a 403. That includes `http://localhost:8080` on the server: always use the public address. Addresses are built for port 443; set `httpsPort` if your proxy uses another one.

Traffic between the proxy and App Toolchest isn't encrypted, so keep the two on the same machine or on a network you trust. If they are on different machines, open port 8080 in the server's firewall for the proxy only.

The proxy has to do a few things right:

- pass on the original `Host`, which is how apps are told apart,
- set `X-Forwarded-For`, which the login limit uses to tell people apart,
- let WebSocket connections through, for live reload and the terminal,
- pass answers on as they come, for logs and MCP,
- allow large uploads, for git pushes.

In these examples the server is `192.168.1.20`.

### Caddy

Caddy does all of that by itself:

```
toolchest.example.com, *.toolchest.example.com {
	tls /etc/ssl/toolchest/fullchain.pem /etc/ssl/toolchest/privkey.pem
	reverse_proxy 192.168.1.20:8080
}
```

### nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    server_name toolchest.example.com *.toolchest.example.com;

    ssl_certificate     /etc/ssl/toolchest/fullchain.pem;
    ssl_certificate_key /etc/ssl/toolchest/privkey.pem;

    client_max_body_size 0;

    location / {
        proxy_pass http://192.168.1.20:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

The `map` block belongs in the `http` section, next to `server`.

### Traefik

A file for Traefik's file provider, with an entry point called `websecure` on port 443:

```yaml
http:
  routers:
    toolchest:
      rule: "Host(`toolchest.example.com`) || HostRegexp(`^[a-z0-9-]+\\.toolchest\\.example\\.com$`)"
      entryPoints: [websecure]
      service: toolchest
      tls: {}
  services:
    toolchest:
      loadBalancer:
        responseForwarding:
          flushInterval: "-1"
        servers:
          - url: "http://192.168.1.20:8080"
tls:
  certificates:
    - certFile: /etc/ssl/toolchest/fullchain.pem
      keyFile: /etc/ssl/toolchest/privkey.pem
```

This is the rule syntax of Traefik 3. Traefik passes on the host, WebSockets and large uploads by itself, but it stops reading a request after 60 seconds. For big pushes over a slow line, raise `transport.respondingTimeouts.readTimeout` on the entry point.

### Screenshots

Agents look at previews with a headless browser on the server, which goes through your proxy like any visitor. The server therefore has to resolve the names and trust the proxy's certificate. If the certificate comes from a private authority, add that authority to the browser's list, using `certutil` from `libnss3-tools` (Debian, Ubuntu) or `nss-tools` (Fedora, Rocky Linux):

```bash
mkdir -p ~/.pki/nssdb
certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n office-ca -i office-ca.crt
```

## Using port 443

With the standard HTTPS port, addresses need no port at all. Linux reserves ports below 1024 for root, and Caddy doesn't run as root, so allow it once:

```bash
echo net.ipv4.ip_unprivileged_port_start=443 | sudo tee /etc/sysctl.d/50-app-toolchest.conf && sudo sysctl --system
```

This lets any user on the machine open ports from 443 up, so do it only where you trust the other accounts. Then set the port and run the installer again:

```toml
httpsPort = 443
```

## What others on the network can see

- **With a port for each app, the list of ports.** Anyone can try them one by one, so an app's name doesn't have to be guessed.
- **Every preview and live site.** They have no login of their own, so anyone who knows or guesses an app's name can open both. An app that should be private needs its own accounts.
- **The preview's source code.** Previews run the Vite dev server, which hands out the source files.
- **PocketBase's login page** at `/_/` in apps that use PocketBase. App Toolchest gives each one a random password.
- **The manager's login page.** Everything behind it needs the admin account, and wrong passwords are limited.

They can't read the traffic between other devices and the server, because it is encrypted. The [trust model](./trust-model#on-the-network) has the details.

## Switching an existing install

- `http://localhost:8080` redirects to the HTTPS address, on the server as well. There is one address for everything.
- Coding agents have to sign in again at the new address, and existing git clones need the app's new remote. `app_connect` and the app's page show it. An agent can run [on any machine](./connect-harness#from-another-machine) that reaches the server.
- Running apps move to a new container, one after the other, so that live reload connects to the right port. Their code and data stay as they are. Stopped apps follow when you start them.

To go back, run `scripts/install.sh --localhost`. It takes the network settings out of the config file, keeping a copy of the old file.
