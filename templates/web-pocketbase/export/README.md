# {{app}}

This bundle runs {{app}} on any {{arch}} Linux machine with Docker or Podman. It was exported from App Toolchest and does not need it to run.

| File | What it is |
| --- | --- |
| `image.tar` | The container image, with the app built and ready |
| `compose.yaml` | How to run it |
| `export.json` | Which app and commit this is, and when it was exported |
{{#data}}
| `data/` | A copy of the app's live data |
{{/data}}

{{#data}}
> **Keep this bundle private.** `data/` holds everything the app has stored: its records, uploaded files, user accounts and password hashes. Anyone who has the bundle can read it.

{{/data}}
## Start it

The commands below use Docker. With Podman, write `podman` instead of `docker`; `podman compose` needs `podman-compose` 1.3 or newer, or `docker-compose`.

```bash
docker load -i image.tar
docker compose up -d
```

Then open <http://localhost:8080>. The app comes back after a reboot if Docker itself starts at boot. With rootless Podman, that also takes `systemctl --user enable podman-restart` and `loginctl enable-linger`.

If `docker load` works but the app exits with `exec format error`, the machine has another CPU architecture. This image is for {{arch}} only.

{{#data}}
The first start copies `data/` into a volume called `{{app}}_data`, and the app uses only the volume from then on. A volume that already has something in it is left alone, so starting a newer bundle never overwrites data. Once the app runs, you can empty `data/`, but leave the directory itself: Compose still looks for it.

{{/data}}
{{^data}}
The app starts with no data. What it stores goes into a volume called `{{app}}_data`.

{{/data}}
## Change the port

Put the port in a file called `.env` next to `compose.yaml`, then run `docker compose up -d` again:

```ini
PORT=3000
```

`PORT=127.0.0.1:3000` makes the app reachable from this machine only, which is what you want behind a reverse proxy.

## Create a PocketBase superuser

The bundle has no account of App Toolchest in it. To use the PocketBase dashboard at `/_/`, create your own superuser:

```bash
docker compose exec app pocketbase superuser upsert you@example.com 'a long password' --dir=/data
```

{{#data}}
These were left out of the copied data, so set them again in the dashboard if the app uses them: the SMTP password, the S3 secrets and the client secrets of OAuth2 providers. Everyone has to sign in again, because sessions from before the export are not valid here.

{{/data}}
## Back up the data

Stop the app so that the copy is complete, then pack the volume into a file:

```bash
docker compose stop app
docker run --rm --user 0 -v {{app}}_data:/data:ro {{image}} tar -czf - -C /data . > {{app}}-data.tar.gz
docker compose start app
```

To put a backup back, empty the volume and unpack the file into it:

```bash
docker compose stop app
docker run --rm -i --user 0 -v {{app}}_data:/data {{image}} sh -c 'find /data -mindepth 1 -delete && tar -xzf - -C /data' < {{app}}-data.tar.gz
docker compose start app
```

`docker compose down` keeps the volume. `docker compose down --volumes` deletes it, and the data with it.

## Put HTTPS in front

The app speaks plain HTTP. On a public server, run a reverse proxy in front of it that handles certificates. With [Caddy](https://caddyserver.com), this is the whole configuration:

```
app.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

## Update it

Export the app again, unpack the new bundle, and run the same two commands there. It has the same Compose project name, so it takes the place of the old version and keeps its volume. New migrations run when it starts, so back up first.
