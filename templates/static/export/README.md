# {{app}}

This bundle runs {{app}} on any {{arch}} Linux machine with Docker or Podman. It was exported from App Toolchest and does not need it to run.

| File | What it is |
| --- | --- |
| `image.tar` | The container image, with the app built and ready |
| `compose.yaml` | How to run it |
| `export.json` | Which app and commit this is, and when it was exported |

## Start it

The commands below use Docker. With Podman, write `podman` instead of `docker`; `podman compose` needs `podman-compose` 1.3 or newer, or `docker-compose`.

```bash
docker load -i image.tar
docker compose up -d
```

Then open <http://localhost:8080>. The app comes back after a reboot if Docker itself starts at boot. With rootless Podman, that also takes `systemctl --user enable podman-restart` and `loginctl enable-linger`.

If `docker load` works but the app exits with `exec format error`, the machine has another CPU architecture. This image is for {{arch}} only.

## Change the port

Put the port in a file called `.env` next to `compose.yaml`, then run `docker compose up -d` again:

```ini
PORT=3000
```

`PORT=127.0.0.1:3000` makes the app reachable from this machine only, which is what you want behind a reverse proxy.

## Put HTTPS in front

The app speaks plain HTTP. On a public server, run a reverse proxy in front of it that handles certificates. With [Caddy](https://caddyserver.com), this is the whole configuration:

```
app.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

## Update it

Export the app again, unpack the new bundle, and run the same two commands there. It has the same Compose project name, so it takes the place of the old version.
