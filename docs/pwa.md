# Install as a phone PWA (iPhone background playback)

YT Audio Server ships an installable web app shell so an iPhone can play the
server's audio from the Home Screen, including while the phone is locked or
another app is open. The server still does all search, metadata resolution and
audio streaming; the installed client owns the live queue and playback state.

## Requirements

- **HTTPS with a trusted certificate.** iOS only enables service workers,
  installable standalone mode and a stable background audio session in a secure
  context. Plain `http://<lan-ip>:26539` still works in Safari as a normal web
  page, but is not the PWA target.
- **The server must stay reachable.** Playback requires a live connection to
  the server for new track bytes and metadata; there is no offline music
  library. A VPN that lets the phone reach the server (for example Tailscale)
  works.
- **Use Safari on iOS** for installation. Open the HTTPS URL, tap **Share**,
  choose **Add to Home Screen**, then open the new icon (not the Safari tab).

### Reverse proxy with TLS

The server has no built-in TLS; run it on loopback (`HOST=127.0.0.1`) behind a
reverse proxy. Keep the streaming endpoints unbuffered so audio Range responses
and SSE events flow immediately.

Caddy (automatic trusted certificate):

```caddyfile
audio.example.com {
  reverse_proxy 127.0.0.1:26539
}
```

nginx (certificate from your ACME client, for example certbot):

```nginx
server {
  listen 443 ssl;
  server_name audio.example.com;
  ssl_certificate     /etc/letsencrypt/live/audio.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/audio.example.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:26539;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
  }
}
```

### Tailscale

If the phone is on the same tailnet, Tailscale Serve gives a trusted HTTPS
certificate without opening a public port. Run the server on loopback
(`HOST=127.0.0.1`) and expose it with Tailscale, for example:

```bash
tailscale serve --bg http://127.0.0.1:26539
```

Use the printed `https://<machine>.<tailnet>.ts.net/` URL on the phone (check
`tailscale serve --help` for your installed Tailscale version).

### AUTH_TOKEN

If `AUTH_TOKEN` is set, open the HTTPS URL once with `?token=YOUR_TOKEN`. The
client stores it in `localStorage` and removes it from the address bar. The
token is still sent as a query parameter on `<audio>` stream URLs, the next
track preload, Media Session artwork proxy URLs, and the SSE connection because
those browser APIs cannot attach an `Authorization` header. HTTPS protects it
in transit; avoid logging query strings with tokens in the reverse proxy, and
remember that `navigator.serviceWorker` is not available over plain LAN HTTP.

## Install on iPhone

1. On the iPhone, open the HTTPS address in **Safari** (with `?token=...` the
   first time if required).
2. Tap **Share** → **Add to Home Screen** → **Add**.
3. Launch **YT Audio** from the Home Screen icon. It opens full screen without
   Safari chrome and respects the notch/Home Indicator safe areas.
4. Start a track from the Search view, then lock the phone or switch apps. The
   first track must be started from a user tap; playback cannot autostart.

## What the installed client does

- **Client-owned queue and player.** The browser owns the live queue, current
  index, play/pause state and current time. Search still returns track metadata
  from the server and streaming still uses `/api/stream/:videoId`, but queue
  edits and track advances update locally first. The server snapshot is
  persisted best-effort through the idempotent `POST /api/state/sync` endpoint
  (on transitions, about every 5 seconds while playing, and on hide/pagehide)
  and used for a cold start (restored paused at the saved queue and position).
- **Next-track preload.** A second `<audio>` element prepares the next queued
  track (metadata/stream resolution early, then buffer arming shortly before
  the boundary), so track changes do not wait for a fresh API round-trip.
- **iOS loop-and-advance guard.** The active audio element stays looping so
  WebKit does not close the background audio session at a natural end. The
  isolated `loop-guard.js` recognizes the end wrap, pauses, swaps in the
  prepared next track, and starts it in the same event. A manual seek back to
  0 is marked and never mistaken for a track wrap.
- **Lock Screen / Dynamic Island controls and metadata.** The Media Session API
  exposes title, artists, album, artwork and position state, and wires play,
  pause, previous, next and seek actions to the same local player commands as
  the on-screen controls. `seekbackward`/`seekforward` are cleared so iOS shows
  previous/next instead of its default 10-second skip buttons. Artwork is
  served through the same-origin authenticated `/api/artwork` proxy.
- **Interruptions and recovery.** Pauses caused by calls, Siri, route changes,
  Control Center or another app pause the local state; nothing auto-resumes.
  Stream errors retry the active track with its position preserved, then skip
  to the next queued track while playing, or stop with a visible reason and a
  Retry button when there is nowhere left to skip.
- **Foreground reconciliation.** Returning to the app refreshes health/state,
  reconnects SSE if needed, and reconciles the UI with the real audio element
  without replacing the active queue. Background timers are never required for
  playback.
- **Static shell + service worker.** `/manifest.webmanifest`, `/sw.js` and the
  icons are served from `src/web` with proper content types. The service worker
  caches only the app shell/static assets, never `/api/*` or Range requests,
  and uses network-first fetching for unversioned files so a refresh does not
  leave stale static files behind. New worker versions do not activate while
  the app is playing; the page asks a waiting worker to skip waiting only when
  playback is idle, and never reloads the page automatically.

## Phone UI

At phone widths (≤ 820px) the app uses a bottom dock with a persistent
now-playing mini player (artwork, title, play/pause and progress bar) and
Search / Queue tabs. Tapping the mini player or progress bar opens a full-screen
player sheet with large artwork, seek bar, Previous/Play/Next and Clear queue.
The sheet supports Escape/Close, keyboard focus trapping and restores focus to
the mini player. Queue rows have wrapped, 44px+ action targets; search inputs
use 16px text to avoid iOS focus zoom; safe-area insets are respected. Desktop
widths keep the original two-column layout and player card.

## Verification checklist on the target iPhone

The physical iPhone over HTTPS, launched from the Home Screen icon, is the only
authority for background behaviour. Test:

- [ ] Lock the screen for a full track and confirm the next queued track
      starts automatically.
- [ ] Enable the silent switch and switch to another app while audio plays.
- [ ] Check Lock Screen / Dynamic Island artwork, title, seek, play/pause,
      previous and next.
- [ ] Manual seek to the start is not mistaken for a track wrap.
- [ ] Phone-call/Siri interruption (paused, no auto-resume), several-minute
      background/lock, network switch, and return to foreground.
- [ ] Cold restart restores the paused queue and position.
- [ ] Existing mobile Safari and desktop usage still work.
- [ ] Installation shows the icon full screen without Safari chrome, and a
      refresh picks up updated static files.

## Known iOS PWA limits

- Background playback, lock-screen metadata and the audio session depend on
  WebKit/iOS behaviour and can change between iOS releases. Android/desktop
  browsers vary in Media Session and preload support.
- iOS may cap or defer buffering of the preloaded second audio element,
  especially on cellular or Low Power Mode; the guard still switches to the
  prepared URL/stream without waiting for a metadata API call, but a very short
  gap at the boundary is possible if WebKit did not buffer the next track.
- No offline playback, downloads, CarPlay, Apple Watch app, App Store
  distribution, or server-driven playback while the phone is disconnected.
- The server keeps a single shared snapshot for cold-start restore. It is not a
  multi-device synchronized playback system; a playing client ignores server
  snapshots that would replace its queue, stop it, seek, or start another
  track.
