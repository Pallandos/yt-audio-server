# YT Audio Server

A standalone, audio-only YouTube Music streaming server. A plain Node.js
service resolves YouTube Music metadata, streams only audio bytes to a browser or
any HTTP client on another device, and keeps a best-effort snapshot of the
client-owned queue for cold-start restore. It
runs headlessly (home server, VPS, or Raspberry Pi) without Electron, a display
server, or a desktop environment.

## Docker deployment (recommended)

Docker is the preferred deployment method. The published image bundles Node.js,
ffmpeg and the built web client, runs as a non-root user, and keeps state and
cache in a volume.

```bash
cp .env.example .env    # set YT_AUDIO_VERSION, and preferably AUTH_TOKEN
docker compose up -d
```

Open `http://127.0.0.1:26539`, or
`http://127.0.0.1:26539/?token=YOUR_TOKEN` if `AUTH_TOKEN` is set. See
[Docker deployment](docs/docker.md) for Compose overrides, local builds,
YouTube cookies, upgrades and CI publishing.

## Running from source

Intended for development or custom setups.

### Requirements

- Node.js 22+
- Optional: `ffmpeg` with `libmp3lame` (only needed when YouTube returns no
  audio-only format for a track)
- Optional: YouTube cookies for reliable streaming

### Install and run

```bash
cd yt-audio-server
npm install        # or pnpm install
cp .env.example .env
npm run dev        # or: npm start
```

Open `http://localhost:26539` on the server, or `http://<server-ip>:26539`
from another device. If you set `AUTH_TOKEN`, open
`http://<server-ip>:26539/?token=YOUR_TOKEN`. The token is stored in
`localStorage` and removed from the address bar.

Production-style run:

```bash
npm run build
npm run start:prod
```

## iPhone / Home Screen PWA

The web client is an installable PWA with client-owned queue/playback, next-track
preload, Lock Screen controls/metadata and a phone-first player layout. Install
from Safari over **HTTPS** with a trusted certificate (reverse proxy or
Tailscale): open the URL (use `?token=YOUR_TOKEN` once if `AUTH_TOKEN` is set),
tap **Share → Add to Home Screen**, then launch from the new icon.

- Playback still requires the phone to be able to reach the running server;
  there is no offline music library.
- Plain `http://<lan-ip>:26539` works as a normal web page but does not enable
  service-worker/installable PWA features.
- Background/lock-screen behaviour must be verified on the target iPhone; see
  [Phone PWA](docs/pwa.md) for HTTPS setup, install steps, the real-device
  checklist and known iOS limits.

## Documentation

- [Documentation index](docs/README.md)
- [Docker deployment (recommended)](docs/docker.md)
- [Setup and configuration](docs/setup.md)
- [API reference](docs/api.md)
- [Architecture](docs/architecture.md)
- [Performance](docs/performance.md) — opt-in benchmarks and baselines under `perf/`
- [Security and operations](docs/operations.md)
- [Phone PWA and background playback](docs/pwa.md)
