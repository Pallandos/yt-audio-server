/**
 * Guarded Media Session / iOS audio-session helpers.
 * Only Safari currently exposes navigator.audioSession; everything here is
 * optional and must never throw when an API is missing or restricted.
 */

export function setAudioSessionType(navigatorLike, type = 'playback') {
  try {
    const session = navigatorLike?.audioSession;
    if (!session) return false;
    if (session.type !== type) session.type = type;
    return true;
  } catch {
    return false;
  }
}

export function absoluteUrl(url, baseUrl) {
  if (!url) return '';
  try {
    const base =
      baseUrl ||
      (typeof globalThis.location !== 'undefined'
        ? globalThis.location.href
        : undefined);
    return new URL(url, base || 'http://localhost/').href;
  } catch {
    return '';
  }
}

export function createMediaSessionController(options = {}) {
  const mediaSession = options.mediaSession;
  const baseUrl = options.baseUrl ?? '';
  const supported =
    mediaSession &&
    typeof mediaSession === 'object' &&
    typeof mediaSession.setActionHandler === 'function';
  const makeMetadata =
    options.makeMetadata ??
    ((init) => {
      if (typeof globalThis.MediaMetadata === 'function') {
        return new globalThis.MediaMetadata(init);
      }
      return init;
    });

  let actionHandlers = null;

  function setAction(name, handler) {
    if (!supported) return;
    try {
      mediaSession.setActionHandler(name, handler);
    } catch {
      // Some browsers reject unknown/unsupported action names.
    }
  }

  function applyMetadata(track, artworkSource) {
    if (!mediaSession) return;
    if (!track) {
      try {
        mediaSession.metadata = null;
      } catch {
        // ignore
      }
      return;
    }
    const artwork = [];
    if (artworkSource) {
      const src = absoluteUrl(artworkSource, baseUrl);
      if (src) {
        artwork.push({ src, sizes: '512x512' });
      }
    }
    const metadata = makeMetadata({
      title: track.title || '',
      artist: (track.artists || []).join(', '),
      album: track.album || '',
      artwork,
    });
    try {
      mediaSession.metadata = metadata;
    } catch {
      // ignore metadata assignment failures
    }
  }

  function setPosition(currentTime, duration, playbackRate = 1) {
    if (!supported || typeof mediaSession.setPositionState !== 'function') {
      return;
    }
    const dur = Number(duration);
    if (!Number.isFinite(dur) || dur <= 0) return;
    const pos = Math.min(
      Math.max(0, Number.isFinite(currentTime) ? currentTime : 0),
      dur,
    );
    const rate =
      Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    try {
      mediaSession.setPositionState({
        duration: dur,
        playbackRate: rate,
        position: pos,
      });
    } catch {
      // Position state updates are best effort.
    }
  }

  function registerHandlers(handlers) {
    actionHandlers = handlers || {};
    if (!supported) return;
    // Clear default 10-second skip actions so iOS shows previous/next.
    setAction('seekbackward', null);
    setAction('seekforward', null);
    setAction('play', () => {
      actionHandlers?.play?.();
    });
    setAction('pause', () => {
      actionHandlers?.pause?.();
    });
    setAction('previoustrack', () => {
      actionHandlers?.previoustrack?.();
    });
    setAction('nexttrack', () => {
      actionHandlers?.nexttrack?.();
    });
    setAction('seekto', (details) => {
      actionHandlers?.seekto?.(details?.seekTime, details);
    });
  }

  function setPlaybackState(state) {
    if (!mediaSession) return;
    try {
      mediaSession.playbackState = state;
    } catch {
      // ignore
    }
  }

  return {
    supported: Boolean(supported),
    setMetadata: applyMetadata,
    setPosition,
    registerHandlers,
    setPlaybackState,
    getHandlers() {
      return actionHandlers;
    },
  };
}
