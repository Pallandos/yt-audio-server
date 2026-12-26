# Pear Audio Server documentation

Pear Audio Server is a standalone, audio-only YouTube Music streaming server.
A plain Node.js service resolves YouTube Music metadata and streams only audio
bytes to a browser or any HTTP client on another device. It does not import
Electron or the Pear Desktop application and needs no display server.

## Documentation

- [Docker deployment](docker.md) — **recommended deployment method**: image,
  Compose files, configuration, persistent data, upgrades, security, health
  checks and CI publishing.
- [Architecture](architecture.md) — request flow, module map, process lifecycle
  and design constraints.
- [Setup](setup.md) — reference for requirements, running from source, build,
  scripts, environment variables and cookie configuration.
- [API](api.md) — authentication, REST endpoints, payloads, error codes, SSE
  events and stream Range behavior.
- [Streaming](streaming.md) — YouTube client, BotGuard PoTokens, search, format
  selection, Range proxying, refresh logic and ffmpeg fallback.
- [Player and persistence](player.md) — data model, `SessionStore` queue
  semantics, JSON persistence and change events.
- [Web client](web-client.md) — the built-in vanilla HTML/JS player modules,
  client-owned queue, audio state reconciliation, Media Session and mobile UI.
- [Phone PWA](pwa.md) — HTTPS setup (reverse proxy/Tailscale), iPhone Home
  Screen installation, background playback design, verification checklist and
  known iOS limits.
- [Development](development.md) — tests, typecheck, probe script, conventions,
  known limitations and next steps.
- [Performance](performance.md) — opt-in benchmarking under `perf/`,
  instrumentation, baseline snapshots, comparisons and paired live-YouTube
  baseline/candidate measurements.
- [Operations](operations.md) — security posture, deployment guidance,
  sensitive data and diagnostics.

## Quick start (Docker, recommended)

Docker is the preferred way to run YT Audio Server. Copy `.env.example` to
`.env`, set `YT_AUDIO_VERSION` and preferably `AUTH_TOKEN`, then start Compose:

```bash
cp .env.example .env
docker compose up -d
```

Open `http://127.0.0.1:26539/?token=YOUR_TOKEN` when `AUTH_TOKEN` is set. See
[Docker deployment](docker.md) for local builds, cookies, upgrades and
configuration.

## Quick start from source

Requires Node.js 22 or newer. ffmpeg is optional unless YouTube returns no
audio-only format for a track. Intended for development or custom setups.

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:26539` on the server, or `http://<server-ip>:26539` from
another device. If you set `AUTH_TOKEN`, open
`http://<server-ip>:26539/?token=YOUR_TOKEN`.

See [Setup](setup.md) for configuration and production builds.
