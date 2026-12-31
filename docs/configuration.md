# Configuration

The defaults suit a single machine, so most installs need no configuration at all. When you do need to change something, App Toolchest reads its settings from three places, each overriding the one before it:

1. built-in defaults,
2. the config file, `~/.config/app-toolchest/config.toml` (or the path in `TC_CONFIG`),
3. `TC_*` environment variables.

After changing the file, run `scripts/install.sh` again. It re-reads the config, rewrites the Caddyfile and restarts both units. An unknown key in the file is an error, so typos don't go unnoticed.

## Settings

| Key | Environment variable | Default | What it does |
| --- | --- | --- | --- |
| `dataDir` | `TC_DATA_DIR` | `~/.local/share/app-toolchest` | Everything App Toolchest stores: the database, git repositories, app sources, app data, builds, backups and exports. |
| `listen` | `TC_LISTEN` | `127.0.0.1:7700` | Where the manager listens. Caddy proxies to it, so keep it on loopback. |
| `publicUrl` | `TC_PUBLIC_URL` | `http://localhost:8080` | The URL you open in a browser. It is also the OAuth issuer that MCP clients use, and the origin the web terminal accepts. |
| `caddyPort` | `TC_CADDY_PORT` | `8080` | The HTTP port of the host Caddy, for the manager and every app. In network mode it only hands out the certificate and redirects to HTTPS, or takes the requests from your proxy. |
| `caddyAdmin` | `TC_CADDY_ADMIN` | `http://127.0.0.1:2019` | The host Caddy's admin API. The manager adds and removes app routes through it. It must be on this machine (`localhost`, `127.x.x.x` or `[::1]`), because that API has no login. |
| `portRange` | `TC_PORT_RANGE` | `41000-41999` | Host ports for app containers, three per app (preview, live, agent), all bound to `127.0.0.1`. |
| `networkHost` | `TC_NETWORK_HOST` | not set | A DNS name for this machine. Setting it turns on [network mode](./network): Caddy listens on all interfaces and serves everything over HTTPS under this name. It decides `publicUrl`, so that can't be set beside it. |
| `appAddresses` | `TC_APP_ADDRESSES` | `subdomain` | How apps are told apart in network mode. `subdomain`: each has names under `networkHost`. `port`: each gets two ports of its own on `networkHost`, which then needs no wildcard DNS and may be an IPv4 address or a `.local` name. `port` doesn't work with `tls = "proxy"`. |
| `appPortRange` | `TC_APP_PORT_RANGE` | `9000-9999` | With `appAddresses = "port"`: the HTTPS ports apps are served on, on every interface, two per app. The firewall has to let them in. |
| `httpsPort` | `TC_HTTPS_PORT` | `8443` | The HTTPS port in network mode. With `tls = "proxy"` it is the proxy's port, `443` unless you set it. With `443`, addresses have no port, but the system has to [allow it](./network#using-port-443). |
| `tls` | `TC_TLS` | `internal` | Where the certificate comes from in network mode: `internal` (Caddy's own authority), `files` ([a certificate you have](./network#using-your-own-certificate)) or `proxy` ([a reverse proxy in front](./network#behind-your-own-proxy)). |
| `tlsCert` | `TC_TLS_CERT` | not set | With `files`: the certificate in PEM format, followed by its chain. |
| `tlsKey` | `TC_TLS_KEY` | not set | With `files`: the certificate's private key, without a password. |
| `trustedProxies` | `TC_TRUSTED_PROXIES` | not set | With `proxy`: the addresses or networks your proxy connects from, such as `["192.168.1.5"]`. Everyone else is refused. The environment variable takes them separated by commas. |
| `podmanSocket` | `TC_PODMAN_SOCKET` | `$XDG_RUNTIME_DIR/podman/podman.sock` | The rootless Podman API socket. The installer turns on `podman.socket`, which creates it. |
| `allowExec` | `TC_ALLOW_EXEC` | `true` | Whether there is shell access to app containers. `false` removes the `app_exec` tool and the web terminal. Clients still run code by pushing it: see the [trust model](./trust-model#switching-off-shell-access). The environment variable takes `true`, `false`, `1` or `0`. |

`~` at the start of `dataDir`, `podmanSocket`, `tlsCert` and `tlsKey` means your home directory.

Two settings from earlier versions are gone. `lanHost` served other devices over plain HTTP, and `appDomain` chose the name apps are served under. `networkHost` replaces both. The installer [converts](./upgrading#network-access-moves-to-https) a config file that still has them, and the manager doesn't start until it has.

## Example

```toml
# ~/.config/app-toolchest/config.toml
dataDir = "/srv/toolchest"
caddyPort = 8081
caddyAdmin = "http://127.0.0.1:2020"
portRange = "45000-45999"
publicUrl = "http://localhost:8081"
```

When you change `caddyPort`, change `publicUrl` to match, as here. In network mode there is nothing to match, because the addresses follow from `networkHost` and `httpsPort`. Either way, existing MCP connections need to authenticate again when the public address changes, because it is the OAuth issuer. Running apps get a new container on the next start of the manager, with the same data, so that live reload uses the new port.

## A second install on the same machine

Give it its own config file with different ports and data directory, and its own unit name:

```bash
scripts/install.sh --name tc-test --config /path/to/test-config.toml
```

See [Installing](./install#a-second-test-install).
