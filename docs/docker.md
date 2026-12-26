# Docker deployment

Docker is the recommended way to deploy YT Audio Server. The image bundles
Node.js, ffmpeg, the built web client and the server itself, runs as an
unprivileged user, exposes a health check and keeps persistent data in a single
volume. Running from source (see [Setup](setup.md)) is intended for development
or custom setups.

## Image overview

The `Dockerfile` is a three-stage build on `node:24-bookworm-slim`:

- **deps** installs dependencies with `npm ci`.
- **build** compiles TypeScript, copies the web UI, then runs
  `npm prune --omit=dev` so only runtime dependencies remain.
- **runtime** installs `ffmpeg` and `ca-certificates`, creates the
  `yt-audio` user and group (uid/gid `10001`), and copies `package.json`,
  `node_modules`, `dist/` and `scripts/healthcheck.mjs`.

At runtime the container:

- runs as user `yt-audio` (not root) with working directory `/app`;
- listens on `0.0.0.0:26539`;
- stores state and cache in `/data` (`DATA_DIR=/data`), declared as a volume;
- runs `node dist/src/index.js` and handles `SIGTERM` for graceful shutdown;
- defines a `HEALTHCHECK` every 30 seconds (5-second timeout, 20-second start
  period, 3 retries) that runs `node scripts/healthcheck.mjs`.

The health check requests `http://127.0.0.1:$PORT/api/health`, sending
`Authorization: Bearer $AUTH_TOKEN` when the token is set. It succeeds when
the endpoint returns HTTP 200 with `"ok": true`, which is true even while
YouTube is still initializing (`readiness.ready` is `false` in that phase).

## Quick start with Compose

1. Create your environment file and set at least the image version:

   ```bash
   cp .env.example .env
   ```

   Edit `.env`:

   ```dotenv
   YT_AUDIO_VERSION=0.1.0
   AUTH_TOKEN=change-me
   # BIND_ADDR=127.0.0.1
   ```

   `YT_AUDIO_VERSION` is required by `compose.yaml` (use a release version such
   as `0.1.0`). `AUTH_TOKEN` is recommended; leave it empty only on a
   fully trusted network. Add YouTube cookies if you need reliable streaming
   (see [YouTube cookies](#youtube-cookies)).

2. Start the container:

   ```bash
   docker compose up -d
   ```

3. Check status and open the web UI:

   ```bash
   docker compose ps
   curl -H "Authorization: Bearer change-me" http://127.0.0.1:26539/api/health
   ```

   Open `http://127.0.0.1:26539`, or
   `http://127.0.0.1:26539/?token=change-me` when `AUTH_TOKEN` is set. From
   another device, set `BIND_ADDR=0.0.0.0` (or put a reverse proxy in front).
   For iPhone Home Screen installation and background playback, publish it
   behind HTTPS with a trusted certificate (reverse proxy or Tailscale); see
   [Phone PWA](pwa.md).

4. Follow logs:

   ```bash
   docker compose logs -f
   ```

The base `compose.yaml` pulls the published image, restarts `unless-stopped`,
passes `.env` via `env_file`, publishes the port on `127.0.0.1` by default and
mounts the named volume `yt-audio-data` at `/data`.

## Compose files

The repository ships small composable files; pass them together with repeated
`-f` flags.

| File | Purpose |
| --- | --- |
| `compose.yaml` | Base service: published image, port mapping, `.env`, `/data` volume. |
| `compose.build.yaml` | Build the image locally from this checkout instead of pulling it. |
| `compose.cookies.yaml` | Mount a host cookies file as a Compose secret and set `YT_COOKIE_FILE`. |

### Build locally

```bash
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

The override adds `build: { context: . }` to the `yt-audio` service. The image
is still tagged with `ghcr.io/pallandos/yt-audio-server:${YT_AUDIO_VERSION}`.
To build without Compose:

```bash
docker build -t yt-audio-server:local .
docker run --rm -p 127.0.0.1:26539:26539 \
  -e AUTH_TOKEN=change-me \
  -v yt-audio-data:/data \
  yt-audio-server:local
```

`.dockerignore` keeps `node_modules`, `dist`, `data`, `.git`, `.github`,
`docs`, Compose files, `.env*` (except `.env.example`) and cookie files out of
the build context, so secrets and local state are not baked into the image.

### YouTube cookies

Mount a cookie file without copying it into the image:

```bash
YT_COOKIE_HOST_FILE=./cookies.txt \
  docker compose -f compose.yaml -f compose.cookies.yaml up -d
```

`compose.cookies.yaml` declares the `youtube-cookies` secret from
`${YT_COOKIE_HOST_FILE:-./cookies.txt}` (relative to the Compose file), sets
`YT_COOKIE_FILE=/run/secrets/youtube-cookies` in the container and mounts the
file read-only there. Put `YT_COOKIE_HOST_FILE` in `.env` if you prefer not to
set it per command. Alternatively, mount a file yourself and point
`YT_COOKIE_FILE` at it, or set `YT_COOKIE` in `.env`; a mounted secret avoids
placing the cookie string directly in the container environment. Cookie formats
and handling are described in [Setup](setup.md#cookies).

### Combine overrides

```bash
docker compose -f compose.yaml -f compose.build.yaml -f compose.cookies.yaml up -d --build
```

## Container configuration

The image sets these defaults, which Compose re-applies or forwards:

| Variable | Container value | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | Set in the image. |
| `HOST` | `0.0.0.0` | Must stay `0.0.0.0` inside the container to be reachable through Docker port publishing. Restrict access with `BIND_ADDR` or a reverse proxy instead. |
| `PORT` | `26539` | `compose.yaml` passes `${PORT:-26539}` and maps the same host port. |
| `DATA_DIR` | `/data` | Backed by the `yt-audio-data` volume. |

`env_file: .env` forwards every variable in `.env` to the container. Compose
also uses `.env` for interpolation: `YT_AUDIO_VERSION`, `BIND_ADDR` and
`YT_COOKIE_HOST_FILE` are Compose-only settings and are ignored by the server
itself.

Application settings such as `AUTH_TOKEN`, cookies, PoToken options,
`AUDIO_PREFERENCE`, `FFMPEG_PATH`, cache limits (`CACHE_MAX_BYTES`,
`CACHE_MAX_AGE_MS`), timeouts and `LOG_LEVEL` are documented in
[Setup](setup.md#configuration) and `.env.example`. Inside the container the
bundled `ffmpeg` is on `PATH`, so the default `FFMPEG_PATH=ffmpeg` works as-is.

### Persistent data and permissions

The `/data` volume contains:

- `state.sqlite` (plus SQLite WAL files while running) — the queue state;
- `state.json` — legacy snapshot, only read once for migration if present;
- `cache/` — transcoded MP3 files.

Docker initializes a new named volume with the ownership of `/data` in the
image (`10001:10001`), so `yt-audio` can write to it. If you use a host bind
mount instead, make it writable by uid/gid `10001`:

```bash
sudo chown -R 10001:10001 /srv/yt-audio-data
```

Keep `/data` on persistent storage; queue state and cached audio survive
container replacement and upgrades. Back up the volume with `docker run` or
`docker cp` while the container is stopped.

## Upgrading and rollback

1. Change `YT_AUDIO_VERSION` in `.env` to the new release tag.
2. Pull and recreate:

   ```bash
   docker compose pull
   docker compose up -d
   ```

The named volume is reused, so the queue and cache remain. To roll back, pin
the previous version tag and repeat. The server handles `SIGTERM` gracefully;
Compose's default 10-second stop timeout is enough (the server forces exit
after 2 seconds if shutdown stalls).

## Security and exposure

- The container runs as non-root uid `10001` and drops no capabilities
  explicitly; keep the default user.
- `compose.yaml` binds the published port to `127.0.0.1` by default. Put a TLS
  reverse proxy in front of it, or set `BIND_ADDR=0.0.0.0` only on a trusted
  LAN or VPN. The server itself has no TLS, rate limiting or user accounts.
- Set `AUTH_TOKEN` whenever the port is reachable by others. The token protects
  `/api/*`, streams and the SSE endpoint; the health check and web UI both use
  it. The web UI accepts `?token=YOUR_TOKEN` once and stores it in
  `localStorage`.
- Treat `cookies.txt`, `.env` and the data volume as sensitive. Never commit
  cookies, and restrict their file permissions on the host.
- Do not expose the service as a public rebroadcast endpoint or use it to
  bypass YouTube restrictions. See [Operations](operations.md) for the full
  security posture.

## Health, logs and troubleshooting

```bash
docker compose ps                  # includes health status
docker compose logs -f             # structured JSON logs on stderr
docker inspect --format '{{json .State.Health}}' <container>
docker exec <container> node scripts/healthcheck.mjs
```

- **Container is `unhealthy` while YouTube initializes:** the health check only
  requires `"ok": true`; check logs for `[youtube]` initialization or BotGuard
  errors. See [Streaming](streaming.md).
- **Port is unreachable from another device:** the default bind address is
  `127.0.0.1`. Set `BIND_ADDR=0.0.0.0` or use a reverse proxy. Do not change
  the in-container `HOST` away from `0.0.0.0`.
- **Permission errors under `/data`:** with a bind mount, set ownership to
  `10001:10001` as shown above. Named volumes created by Docker are initialized
  correctly.
- **Streaming fails without cookies:** configure `compose.cookies.yaml` or
  `YT_COOKIE`; check `GET /api/health` for `youtube` and cookie flags.
- **Image pull fails:** published images live at
  `ghcr.io/pallandos/yt-audio-server`. For forks, update the `image:` in
  `compose.yaml`. If the GHCR package is private, authenticate first with
  `docker login ghcr.io` using a token that has `read:packages`.

## Published images and CI

`.github/workflows/docker-image.yml` runs on pushes to `master`, tags matching
`v*.*.*`, pull requests and manual dispatch:

1. **checks** — `npm ci`, `npm run check`, verifies on `v*` tags that the tag
   equals `v` + `package.json` version, and validates all three Compose
   combinations with `docker compose config`.
2. **image-smoke** — builds the `linux/amd64` image and runs
   `.github/scripts/smoke-image.sh`, which starts a container with
   `AUTH_TOKEN` and a fresh volume, waits for authenticated `/api/health`,
   checks unauthenticated requests return `401`, verifies the process is not
   root, writes a marker to `/data`, confirms a clean exit on `docker stop`,
   and checks the marker survives replacing the container.
3. **publish** — only on version tag pushes (`v*.*.*`), builds for
   `linux/amd64` and `linux/arm64` and pushes to `ghcr.io/<owner>/<repo>`
   (lowercased), using `docker/metadata-action` for tags. Branch pushes,
   pull requests and manual dispatches do not publish.

Published tags:

| Tag | When |
| --- | --- |
| `X.Y.Z` | Git tag `vX.Y.Z`, matching `package.json`. |
| `X.Y` | Same release tags; tracks the latest patch of that minor. |
| `latest` | Same release tags. |

Images are published with `provenance: false` and use the GitHub Actions cache
as `type=gha,scope=yt-audio`. Packaging is `ghcr.io` only; the project does
not publish to Docker Hub.
