# YT Audio Server

A standalone, audio-only YouTube Music streaming server. A plain Node.js
service resolves YouTube Music metadata, manages a server-owned queue, and
streams only audio bytes to a browser or any HTTP client on another device. It
runs headlessly (home server, VPS, or Raspberry Pi) without Electron, a display
server, or a desktop environment.

## Requirements

- Node.js 22+
- Optional: `ffmpeg` with `libmp3lame` (only needed when YouTube returns no
  audio-only format for a track)
- Optional: YouTube cookies for reliable streaming

## Install and run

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

## Documentation

- [Documentation index](docs/README.md)
- [Setup and configuration](docs/setup.md)
- [API reference](docs/api.md)
- [Architecture](docs/architecture.md)
- [Security and operations](docs/operations.md)
