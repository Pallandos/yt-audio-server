import { createMediaSessionController } from './media-session.js';
import { currentTrackOf } from './player-core.js';
import { createPlayer } from './player.js';

const params = new URLSearchParams(window.location.search);
let token = params.get('token') || localStorage.getItem('yt-audio-token') || '';
if (params.get('token')) {
  localStorage.setItem('yt-audio-token', params.get('token'));
  // Keep the token out of the address bar/history once it has been stored.
  params.delete('token');
  const remaining = params.toString();
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${remaining ? `?${remaining}` : ''}${window.location.hash}`,
  );
}

const $ = (id) => document.getElementById(id);

const audio = $('audio');
const nextAudio = $('nextAudio');
const searchForm = $('searchForm');
const searchInput = $('searchInput');
const searchTabs = $('searchTabs');
const searchDetail = $('searchDetail');
const searchResults = $('searchResults');
const searchFooter = $('searchFooter');
const searchStatus = $('searchStatus');
const btnLoadMore = $('btnLoadMore');
const queueList = $('queueList');
const queueCount = $('queueCount');
const currentTitle = $('currentTitle');
const currentArtists = $('currentArtists');
const currentAlbum = $('currentAlbum');
const currentThumb = $('currentThumb');
const artPlaceholder = $('artPlaceholder');
const btnPrev = $('btnPrev');
const btnNext = $('btnNext');
const btnToggle = $('btnToggle');
const btnClear = $('btnClear');
const hint = $('hint');
const healthEl = $('health');
const seekBar = $('seekBar');
const currentTimeEl = $('currentTime');
const durationTimeEl = $('durationTime');
const playerStatus = $('playerStatus');
const connectionBanner = $('connectionBanner');
const bannerTitle = $('bannerTitle');
const bannerMessage = $('bannerMessage');
const tokenForm = $('tokenForm');
const tokenInput = $('tokenInput');
const btnRetry = $('btnRetry');
const btnClosePlayer = $('btnClosePlayer');
const playerBackdrop = $('playerBackdrop');
const miniOpen = $('miniOpen');
const miniThumb = $('miniThumb');
const miniArtPlaceholder = $('miniArtPlaceholder');
const miniTitle = $('miniTitle');
const miniArtists = $('miniArtists');
const miniToggle = $('miniToggle');
const miniProgressTrack = $('miniProgressTrack');
const miniProgressFill = $('miniProgressFill');
const mobileQueueCount = $('mobileQueueCount');
const mobileNavButtons = Array.from(
  document.querySelectorAll('.mobile-nav-btn[data-mobile-view]'),
);

let appState = {
  queue: [],
  currentIndex: -1,
  isPlaying: false,
  currentTime: 0,
  updatedAt: null,
};
let player = null;
let mediaSessionController = null;
let authRequired = false;
let offline = false;
let isSeeking = false;
let swRegistration = null;
let pendingPersist = null;
let persistTimer = null;
let persistInFlight = false;
let persistRetryTimer = null;
let persistRetryDelay = 1000;
let persistGeneration = 0;
let activePersistGeneration = 0;
let activePersistController = null;

const SEARCH_TYPES = ['song', 'album', 'playlist', 'artist'];
let searchType = 'song';
let searchContinuation = null;
let searchQuery = '';
let searchLoading = false;
let searchRequestId = 0;
let searchAbortController = null;
let searchResultCount = 0;
let currentSearchResults = [];
const searchViewCache = new Map();

let detailStack = [];
let activeDetail = null;
let detailLoading = false;
let detailBusy = false;
let detailRequestId = 0;
let detailAbortController = null;

let eventSource = null;
let sseConnected = false;
let sseRetryTimer = null;
let sseRetryDelay = 1000;
let lastSseEventAt = 0;
let pollTimer = null;
let healthTimer = null;

class ApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = options.code || 'UNKNOWN';
    this.status = options.status;
  }
}

function withToken(url) {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

function authHeaders() {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function ensureEvents() {
  if (authRequired) return;
  if (!window.EventSource) return;
  if (!eventSource && !sseRetryTimer) connectEvents();
}

function updateConnectionBanner() {
  if (authRequired) {
    connectionBanner.hidden = false;
    connectionBanner.className = 'banner error';
    bannerTitle.textContent = 'Authentication required';
    bannerMessage.textContent = token
      ? 'The server rejected the saved token. Enter the correct AUTH_TOKEN below.'
      : 'This server requires AUTH_TOKEN. Enter it below or open this page with ?token=YOUR_TOKEN.';
    tokenForm.hidden = false;
  } else if (offline) {
    connectionBanner.hidden = false;
    connectionBanner.className = 'banner warn';
    bannerTitle.textContent = 'Server unreachable';
    bannerMessage.textContent =
      'Cannot reach the YT Audio Server. Check that it is running and that this device is on the same network, then retry.';
    tokenForm.hidden = true;
  } else {
    connectionBanner.hidden = true;
    tokenForm.hidden = true;
  }
}

function setAuthRequired(value) {
  if (authRequired === value) return;
  authRequired = value;
  if (value) stopEvents();
  updateConnectionBanner();
  if (!value) ensureEvents();
}

function setOffline(value) {
  if (offline === value) return;
  offline = value;
  updateConnectionBanner();
  if (!value) ensureEvents();
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(withToken(path), {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(),
        ...(options.headers || {}),
      },
    });
  } catch (error) {
    if (options.signal?.aborted || (error && error.name === 'AbortError')) {
      throw new ApiError('Request cancelled', { code: 'ABORTED' });
    }
    setOffline(true);
    throw new ApiError(
      'Server unreachable. Check that the server is running and reachable.',
      { code: 'NETWORK' },
    );
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message =
      (data && data.error && data.error.message) || `HTTP ${response.status}`;
    const code = (data && data.error && data.error.code) || `HTTP_${response.status}`;
    if (response.status === 401) {
      setAuthRequired(true);
    }
    throw new ApiError(message, { code, status: response.status });
  }
  setOffline(false);
  if (authRequired) setAuthRequired(false);
  return data;
}

function showHint(message) {
  hint.textContent = message || '';
}

function formatDuration(seconds) {
  if (!seconds || seconds < 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return formatDuration(Math.max(0, Math.floor(seconds))) || '0:00';
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function sizedThumbnail(url, displayPx) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const dpr = window.devicePixelRatio || 1;
    const px = Math.min(1280, Math.max(48, Math.ceil(displayPx * dpr)));
    if (parsed.hostname.endsWith('googleusercontent.com')) {
      const base = parsed.pathname
        .replace(/=w\d+-h\d+.*$/i, '')
        .replace(/=s\d+.*$/i, '');
      parsed.pathname = `${base}=w${px}-h${px}-l90-rj`;
      return parsed.toString();
    }
    if (
      /(^|\.)ytimg\.com$/i.test(parsed.hostname) ||
      /(^|\.)youtube\.com$/i.test(parsed.hostname)
    ) {
      const file = px <= 160 ? 'mqdefault.jpg' : 'hqdefault.jpg';
      parsed.pathname = parsed.pathname.replace(/\/[^/]+$/, `/${file}`);
      return parsed.toString();
    }
  } catch {
    // Keep unknown thumbnail hosts untouched.
  }
  return url;
}

function trackMetaText(track) {
  const artists = (track.artists || []).join(', ');
  const album = track.album ? ` · ${track.album}` : '';
  return `${artists}${album}`;
}

function setPlayerStatus(text, state) {
  playerStatus.textContent = text;
  playerStatus.dataset.state = state || 'idle';
}

function updateSeekUi(state = appState, info = {}) {
  const track = currentTrackOf(state);
  if (!track) {
    seekBar.value = '0';
    seekBar.disabled = true;
    currentTimeEl.textContent = '0:00';
    durationTimeEl.textContent = '0:00';
    miniProgressFill.style.width = '0%';
    return;
  }
  const engineDuration = player?.getDuration?.() ?? 0;
  const duration =
    Number.isFinite(info.duration) && info.duration > 0
      ? info.duration
      : Number.isFinite(engineDuration) && engineDuration > 0
        ? engineDuration
        : track.duration > 0
          ? track.duration
          : 0;
  const current =
    Number.isFinite(state.currentTime)
      ? state.currentTime
      : Number.isFinite(info.currentTime)
        ? info.currentTime
        : 0;
  const ratio = duration > 0 ? Math.min(Math.max(current / duration, 0), 1) : 0;
  if (!isSeeking) {
    currentTimeEl.textContent = formatTime(current);
    seekBar.value = String(Math.round(ratio * 1000));
    miniProgressFill.style.width = `${(ratio * 100).toFixed(2)}%`;
  }
  durationTimeEl.textContent = formatTime(duration);
  seekBar.disabled = duration <= 0;
}

function renderNowPlaying(state) {
  const track = currentTrackOf(state);
  if (!track) {
    currentTitle.textContent = 'Nothing playing';
    currentArtists.textContent = 'Add a track from search to begin.';
    currentAlbum.textContent = '';
    currentThumb.hidden = true;
    currentThumb.removeAttribute('src');
    artPlaceholder.hidden = false;
  } else {
    currentTitle.textContent = track.title;
    currentArtists.textContent = (track.artists || []).join(', ');
    currentAlbum.textContent = track.album || '';
    const nowThumbSrc = track.thumbnail
      ? sizedThumbnail(track.thumbnail, 320)
      : '';
    if (nowThumbSrc) {
      if (currentThumb.getAttribute('src') !== nowThumbSrc) {
        currentThumb.src = nowThumbSrc;
      }
      currentThumb.hidden = false;
      artPlaceholder.hidden = true;
    } else {
      currentThumb.hidden = true;
      currentThumb.removeAttribute('src');
      artPlaceholder.hidden = false;
    }
  }

  if (track) {
    miniTitle.textContent = track.title;
    miniArtists.textContent = (track.artists || []).join(', ');
    const miniThumbSrc = track.thumbnail
      ? sizedThumbnail(track.thumbnail, 88)
      : '';
    if (miniThumbSrc) {
      if (miniThumb.getAttribute('src') !== miniThumbSrc) {
        miniThumb.src = miniThumbSrc;
      }
      miniThumb.hidden = false;
      miniArtPlaceholder.hidden = true;
    } else {
      miniThumb.hidden = true;
      miniThumb.removeAttribute('src');
      miniArtPlaceholder.hidden = false;
    }
    miniOpen.setAttribute('aria-label', `Open player: ${track.title}`);
  } else {
    miniTitle.textContent = 'Nothing playing';
    miniArtists.textContent = 'Search to add music';
    miniThumb.hidden = true;
    miniThumb.removeAttribute('src');
    miniArtPlaceholder.hidden = false;
    miniOpen.setAttribute('aria-label', 'Open now playing');
  }
  miniToggle.textContent = state.isPlaying ? '❚❚' : '▶';
  miniToggle.setAttribute('aria-label', state.isPlaying ? 'Pause' : 'Play');
  miniToggle.disabled = !track;

  btnToggle.textContent = state.isPlaying ? 'Pause' : 'Play';
  btnToggle.disabled = !track;
  btnPrev.disabled = !track || state.currentIndex <= 0;
  btnNext.disabled = !track || state.currentIndex >= state.queue.length - 1;
  btnClear.disabled = state.queue.length === 0;
  updateSeekUi(state);
}

function createQueueRow() {
  const li = el('li', 'queue-item');
  const refs = {};
  refs.index = el('span', 'queue-index');
  li.appendChild(refs.index);

  refs.info = el('div', 'queue-info');
  const titleButton = el('button', 'queue-title-button');
  titleButton.type = 'button';
  titleButton.title = 'Play this track';
  refs.title = el('div', 'queue-title');
  titleButton.appendChild(refs.title);
  titleButton.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index >= 0) playIndex(index);
  });
  refs.info.appendChild(titleButton);
  refs.sub = el('div', 'queue-sub');
  refs.info.appendChild(refs.sub);
  li.appendChild(refs.info);

  const actions = el('div', 'queue-actions');

  refs.moveUp = el('button', 'btn small ghost icon', '↑');
  refs.moveUp.type = 'button';
  refs.moveUp.title = 'Move up';
  refs.moveUp.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index > 0) moveTrack(index, index - 1);
  });
  actions.appendChild(refs.moveUp);

  refs.moveDown = el('button', 'btn small ghost icon', '↓');
  refs.moveDown.type = 'button';
  refs.moveDown.title = 'Move down';
  refs.moveDown.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index >= 0) {
      moveTrack(index, index + 1);
    }
  });
  actions.appendChild(refs.moveDown);

  refs.remove = el('button', 'btn small danger', 'Remove');
  refs.remove.type = 'button';
  refs.remove.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index >= 0) removeTrack(index);
  });
  actions.appendChild(refs.remove);
  li.appendChild(actions);

  li._queueRefs = refs;
  return li;
}

function updateQueueRow(li, track, index, isCurrent, queueLength) {
  const refs = li._queueRefs;
  if (li.dataset.index !== String(index)) li.dataset.index = String(index);

  const indexText = String(index + 1);
  if (refs.index.textContent !== indexText) refs.index.textContent = indexText;

  const title = track.title || '';
  if (refs.title.textContent !== title) refs.title.textContent = title;

  const subText = [trackMetaText(track), formatDuration(track.duration)]
    .filter(Boolean)
    .join(' · ');
  if (refs.sub.textContent !== subText) refs.sub.textContent = subText;

  if (li.classList.contains('current') !== isCurrent) {
    li.classList.toggle('current', isCurrent);
  }

  refs.moveUp.disabled = index === 0;
  refs.moveDown.disabled = index === queueLength - 1;
  const upLabel = `Move ${title} up`;
  if (refs.moveUp.getAttribute('aria-label') !== upLabel) {
    refs.moveUp.setAttribute('aria-label', upLabel);
  }
  const downLabel = `Move ${title} down`;
  if (refs.moveDown.getAttribute('aria-label') !== downLabel) {
    refs.moveDown.setAttribute('aria-label', downLabel);
  }
  const removeLabel = `Remove ${title}`;
  if (refs.remove.getAttribute('aria-label') !== removeLabel) {
    refs.remove.setAttribute('aria-label', removeLabel);
  }

  const thumbSrc = track.thumbnail ? sizedThumbnail(track.thumbnail, 44) : '';
  if (thumbSrc) {
    if (!refs.thumb) {
      const img = el('img', 'queue-thumb');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.width = 44;
      img.height = 44;
      li.insertBefore(img, refs.info);
      refs.thumb = img;
    }
    if (refs.thumb.getAttribute('src') !== thumbSrc) {
      refs.thumb.src = thumbSrc;
    }
  } else if (refs.thumb) {
    refs.thumb.remove();
    refs.thumb = null;
  }
}

function renderQueue(state) {
  queueCount.textContent = String(state.queue.length);
  mobileQueueCount.textContent = String(state.queue.length);

  if (state.queue.length === 0) {
    const first = queueList.firstElementChild;
    if (
      queueList.children.length !== 1 ||
      !first ||
      !first.classList.contains('empty')
    ) {
      queueList.replaceChildren(
        el('li', 'empty', 'Queue is empty. Search for a song to add it.'),
      );
    }
    return;
  }

  const existing = new Map();
  for (const child of Array.from(queueList.children)) {
    if (child.classList.contains('queue-item') && child.dataset.queueKey) {
      existing.set(child.dataset.queueKey, child);
    }
  }

  const occurrences = new Map();
  const desired = [];
  for (let index = 0; index < state.queue.length; index += 1) {
    const track = state.queue[index];
    const occurrence = occurrences.get(track.videoId) || 0;
    occurrences.set(track.videoId, occurrence + 1);
    const key = `${track.videoId}#${occurrence}`;
    let li = existing.get(key);
    if (li) existing.delete(key);
    else li = createQueueRow();
    if (li.dataset.queueKey !== key) li.dataset.queueKey = key;
    updateQueueRow(
      li,
      track,
      index,
      index === state.currentIndex,
      state.queue.length,
    );
    desired.push(li);
  }

  for (let index = 0; index < desired.length; index += 1) {
    const li = desired[index];
    const current = queueList.children[index];
    if (current !== li) queueList.insertBefore(li, current || null);
  }
  while (queueList.children.length > desired.length) {
    queueList.lastElementChild.remove();
  }
}

function renderAll(state = appState) {
  renderNowPlaying(state);
  renderQueue(state);
}

function mediaArtworkUrl(track) {
  if (!track || !track.thumbnail) return '';
  const sized = sizedThumbnail(track.thumbnail, 512);
  try {
    const parsed = new URL(sized, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    // Same-origin proxy keeps lock-screen artwork reliable and avoids
    // exposing cross-origin thumbnail hosts to the system media UI.
    return withToken(`/api/artwork?url=${encodeURIComponent(parsed.toString())}`);
  } catch {
    return '';
  }
}

function schedulePersist(snapshot, revision) {
  pendingPersist = { snapshot, revision };
  if (persistInFlight || persistRetryTimer || authRequired) return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void sendPersist(false);
  }, 200);
}

async function sendPersist(keepalive = false, { force = false } = {}) {
  if (persistInFlight && !force) return;
  if (!pendingPersist || authRequired) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const request = pendingPersist;
  pendingPersist = null;
  const previousController = activePersistController;
  persistInFlight = true;
  const generation = ++persistGeneration;
  activePersistGeneration = generation;
  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  activePersistController = controller;
  if (force && previousController) {
    try {
      previousController.abort();
    } catch {
      // ignore abort failures
    }
  }
  const body = JSON.stringify(request.snapshot);
  const useKeepalive = keepalive && body.length < 60000;
  try {
    const data = await api('/api/state/sync', {
      method: 'POST',
      ...(useKeepalive ? { keepalive: true } : {}),
      ...(controller ? { signal: controller.signal } : {}),
      body,
    });
    if (generation !== activePersistGeneration) return;
    player.acknowledgePersist(request.revision, data);
    persistRetryDelay = 1000;
    if (pendingPersist) {
      schedulePersist(pendingPersist.snapshot, pendingPersist.revision);
    }
  } catch (error) {
    if (generation !== activePersistGeneration) return;
    if (!pendingPersist || request.revision >= pendingPersist.revision) {
      pendingPersist = request;
    }
    if (error?.code === 'UNAUTHORIZED' || authRequired) return;
    if (error?.code !== 'ABORTED' && !persistRetryTimer) {
      const delay = persistRetryDelay;
      persistRetryDelay = Math.min(persistRetryDelay * 2, 15000);
      persistRetryTimer = setTimeout(() => {
        persistRetryTimer = null;
        if (pendingPersist) void sendPersist(false);
      }, delay);
    }
  } finally {
    if (generation === activePersistGeneration) {
      persistInFlight = false;
      activePersistController = null;
      if (pendingPersist && !persistRetryTimer && !persistTimer && !authRequired) {
        persistTimer = setTimeout(() => {
          persistTimer = null;
          void sendPersist(false);
        }, 0);
      }
    }
  }
}

function flushPersist(keepalive = false) {
  if (keepalive) {
    // Hidden/pagehide: capture the current position immediately and supersede
    // any in-flight request so unload cannot drop this final snapshot.
    player?.persistSnapshot?.();
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (persistRetryTimer) {
      clearTimeout(persistRetryTimer);
      persistRetryTimer = null;
    }
    void sendPersist(true, { force: true });
    return;
  }
  // Foreground/idle flush: retry an already-pending local change without
  // marking clean state dirty.
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (persistRetryTimer) {
    clearTimeout(persistRetryTimer);
    persistRetryTimer = null;
  }
  if (pendingPersist && !persistInFlight && !authRequired) {
    void sendPersist(false);
  }
}

function maybeActivateUpdate() {
  if (!swRegistration?.waiting) return;
  if (player?.getState().isPlaying) return;
  try {
    swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
  } catch {
    // ignore
  }
}

mediaSessionController = createMediaSessionController({
  mediaSession:
    typeof navigator !== 'undefined' ? navigator.mediaSession : undefined,
  baseUrl: window.location.href,
});

player = createPlayer({
  activeAudio: audio,
  standbyAudio: nextAudio,
  streamUrl: (videoId, options = {}) =>
    withToken(
      `/api/stream/${encodeURIComponent(videoId)}${
        options.retry ? `?retry=${options.retry}` : ''
      }`,
    ),
  artworkUrl: mediaArtworkUrl,
  mediaSession: mediaSessionController,
  onStateChange(state) {
    appState = state;
    renderAll(state);
    maybeActivateUpdate();
  },
  onTimeUpdate(state, info) {
    appState = state;
    updateSeekUi(state, info);
  },
  onStatus(status) {
    setPlayerStatus(status.text, status.state);
    btnRetry.hidden = !status.canRetry;
  },
  onHint(text) {
    showHint(text);
  },
  onPersist(snapshot, revision) {
    schedulePersist(snapshot, revision);
  },
});

appState = player.getState();
renderAll(appState);
setPlayerStatus('Idle', 'idle');

function applyServerStateSnapshot(state) {
  if (!state) return false;
  return player.applyServerSnapshot(state).adopted;
}

async function refreshState() {
  if (authRequired) return false;
  try {
    const state = await api('/api/state');
    applyServerStateSnapshot(state);
    return true;
  } catch (error) {
    if (error.code !== 'UNAUTHORIZED' && error.code !== 'NETWORK') {
      showHint(error.message);
    }
    return false;
  }
}

function playIndex(index) {
  showHint('');
  void player.select(index);
}

function removeTrack(index) {
  showHint('');
  player.removeTrack(index);
}

function moveTrack(from, to) {
  showHint('');
  player.moveTrack(from, to);
}

function addTrack(track, playNow) {
  showHint('');
  return player.addTrack(track, { playNow });
}

function buildArtNode(url, size = 44) {
  if (url) {
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.width = size;
    img.height = size;
    img.src = sizedThumbnail(url, size);
    return img;
  }
  const placeholder = el('div', 'art-placeholder', '♪');
  placeholder.style.width = `${size}px`;
  placeholder.style.height = `${size}px`;
  placeholder.style.fontSize = '1.2rem';
  return placeholder;
}

function buildResultItem(track) {
  const item = el('div', 'result');
  item.appendChild(buildArtNode(track.thumbnail, 44));

  const info = el('div', 'result-info');
  info.appendChild(el('div', 'result-title', track.title));
  const subText = [
    trackMetaText(track),
    formatDuration(track.duration),
  ]
    .filter(Boolean)
    .join(' · ');
  info.appendChild(el('div', 'result-sub', subText));
  item.appendChild(info);

  const actions = el('div', 'result-actions');

  const addBtn = el('button', 'btn small secondary', 'Add');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => {
    void addTrack(track, false);
  });
  actions.appendChild(addBtn);

  const playBtn = el('button', 'btn small primary', 'Play');
  playBtn.type = 'button';
  playBtn.addEventListener('click', () => {
    void addTrack(track, true);
  });
  actions.appendChild(playBtn);

  item.appendChild(actions);
  return item;
}

const SEARCH_TYPE_LABELS = {
  song: 'Songs',
  album: 'Albums',
  playlist: 'Playlists',
  artist: 'Artists',
};

const ENTITY_TYPE_LABELS = {
  album: 'Album',
  playlist: 'Playlist',
  artist: 'Artist',
};

function formatTrackCount(count) {
  if (!Number.isFinite(count) || count <= 0) return '';
  return `${Math.round(count)} track${count === 1 ? '' : 's'}`;
}

function entitySubtitle(entity) {
  if (!entity) return '';
  if (entity.type === 'album') {
    return [
      'Album',
      (entity.artists || []).join(', '),
      entity.year || '',
      formatTrackCount(entity.trackCount),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (entity.type === 'playlist') {
    return [
      'Playlist',
      entity.author || '',
      formatTrackCount(entity.trackCount),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return ['Artist', entity.subtitle || ''].filter(Boolean).join(' · ');
}

function searchEmptyMessage(type) {
  return `No ${(SEARCH_TYPE_LABELS[type] || 'results').toLowerCase()} found.`;
}

function buildEntityResultItem(entity) {
  const item = el('div', 'result entity-result');
  item.appendChild(buildArtNode(entity.thumbnail, 44));

  const info = el('div', 'result-info');
  info.appendChild(el('div', 'result-title', entity.title));
  info.appendChild(el('div', 'result-sub', entitySubtitle(entity)));
  item.appendChild(info);

  const actions = el('div', 'result-actions');
  const openBtn = el('button', 'btn small secondary', 'Open');
  openBtn.type = 'button';
  openBtn.setAttribute('aria-label', `Open ${entity.title}`);
  openBtn.addEventListener('click', () => {
    void openEntityDetail(entity);
  });
  actions.appendChild(openBtn);
  item.appendChild(actions);
  return item;
}

function renderSearchResults(type, results, append = false, emptyMessage = 'No results found.') {
  if (!results || results.length === 0) {
    if (!append) {
      searchResults.replaceChildren(el('p', 'empty', emptyMessage));
      searchStatus.textContent = '';
    } else {
      searchStatus.textContent = emptyMessage;
    }
    return;
  }

  if (!append) {
    searchResults.replaceChildren();
    searchResultCount = 0;
  }
  searchResultCount += results.length;
  const fragment = document.createDocumentFragment();
  for (const item of results) {
    fragment.appendChild(
      type === 'song' ? buildResultItem(item) : buildEntityResultItem(item),
    );
  }
  searchResults.appendChild(fragment);
  searchStatus.textContent = `${searchResultCount} result${
    searchResultCount === 1 ? '' : 's'
  }`;
}

function updateSearchTabs() {
  for (const btn of searchTabs.querySelectorAll('[data-search-type]')) {
    btn.setAttribute(
      'aria-selected',
      btn.dataset.searchType === searchType ? 'true' : 'false',
    );
  }
}

function setSearchBusy(busy) {
  searchLoading = busy;
  const submitBtn = searchForm.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = busy;
  btnLoadMore.disabled = busy;
}

function closeDetail() {
  if (detailAbortController) {
    try {
      detailAbortController.abort();
    } catch {
      // ignore already aborted requests
    }
    detailAbortController = null;
  }
  detailRequestId += 1;
  detailStack = [];
  activeDetail = null;
  detailBusy = false;
  searchDetail.replaceChildren();
  searchDetail.hidden = true;
  searchResults.hidden = false;
  searchFooter.hidden = false;
}

function detailBack() {
  if (detailAbortController) {
    try {
      detailAbortController.abort();
    } catch {
      // ignore already aborted requests
    }
    detailAbortController = null;
  }
  detailRequestId += 1;
  detailBusy = false;
  if (detailStack.length > 0) {
    activeDetail = detailStack.pop();
    renderDetail();
    return;
  }
  closeDetail();
}

function detailDisplayInfo() {
  const detail = activeDetail;
  if (!detail) return null;
  const key = detail.item.type;
  const fetched = detail.data && detail.data[key] ? detail.data[key] : null;
  let entity = { ...(fetched || detail.item) };
  if (detail.item.type === 'playlist') {
    entity = {
      ...entity,
      author: entity.author || detail.item.author || null,
      thumbnail: entity.thumbnail || detail.item.thumbnail || null,
      trackCount:
        entity.trackCount ?? detail.item.trackCount ?? null,
    };
  } else if (detail.item.type === 'album') {
    entity = {
      ...entity,
      artists:
        entity.artists && entity.artists.length
          ? entity.artists
          : detail.item.artists || [],
      year: entity.year || detail.item.year || null,
      thumbnail: entity.thumbnail || detail.item.thumbnail || null,
      trackCount:
        entity.trackCount ?? detail.item.trackCount ?? null,
    };
  } else {
    entity = {
      ...entity,
      subtitle: entity.subtitle || detail.item.subtitle || null,
      thumbnail: entity.thumbnail || detail.item.thumbnail || null,
    };
  }
  return {
    entity,
    description:
      detail.item.type === 'artist' ? detail.data?.description || null : null,
  };
}

function buildAlbumCard(album) {
  const card = el('button', 'album-card');
  card.type = 'button';
  card.setAttribute('aria-label', `Open album ${album.title}`);
  if (album.thumbnail) {
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = sizedThumbnail(album.thumbnail, 160);
    card.appendChild(img);
  } else {
    const placeholder = el('div', 'art-placeholder', '♪');
    placeholder.style.aspectRatio = '1';
    placeholder.style.height = 'auto';
    placeholder.style.fontSize = '1.5rem';
    card.appendChild(placeholder);
  }
  card.appendChild(el('div', 'album-card-title', album.title));
  const sub = [(album.artists || []).join(', '), album.year || '']
    .filter(Boolean)
    .join(' · ');
  card.appendChild(el('div', 'album-card-sub', sub));
  card.addEventListener('click', () => {
    void openEntityDetail(album, { pushCurrent: true });
  });
  return card;
}

function renderDetail() {
  searchDetail.replaceChildren();
  const detail = activeDetail;
  if (!detail) return;

  const head = el('div', 'detail-head');
  const backBtn = el('button', 'btn small ghost', '← Back');
  backBtn.type = 'button';
  backBtn.addEventListener('click', detailBack);
  head.appendChild(backBtn);
  head.appendChild(
    el('span', 'eyebrow', ENTITY_TYPE_LABELS[detail.item.type] || 'Collection'),
  );
  const status = el('span', 'muted small detail-status');
  status.setAttribute('aria-live', 'polite');
  head.appendChild(status);
  detail.statusEl = status;
  searchDetail.appendChild(head);

  if (detail.error) {
    searchDetail.appendChild(el('p', 'empty', detail.error));
    return;
  }
  if (detail.loading || !detail.data) {
    searchDetail.appendChild(
      el(
        'p',
        'empty',
        `Loading ${(ENTITY_TYPE_LABELS[detail.item.type] || 'collection').toLowerCase()}…`,
      ),
    );
    return;
  }

  const { entity, description } = detailDisplayInfo();
  const hero = el('div', 'detail-hero');
  if (entity.thumbnail) {
    const img = el('img', 'detail-art');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.width = 72;
    img.height = 72;
    img.src = sizedThumbnail(entity.thumbnail, 72);
    hero.appendChild(img);
  } else {
    const placeholder = el('div', 'art-placeholder detail-placeholder', '♪');
    hero.appendChild(placeholder);
  }
  const info = el('div', 'detail-info');
  info.appendChild(el('h4', '', entity.title));
  info.appendChild(el('p', 'muted small', entitySubtitle(entity)));
  if (description) info.appendChild(el('p', 'detail-desc', description));

  const actions = el('div', 'detail-actions');
  const addAllBtn = el(
    'button',
    'btn small secondary',
    detail.item.type === 'artist' ? 'Add top songs' : 'Add all',
  );
  addAllBtn.type = 'button';
  addAllBtn.dataset.collectionAction = 'add';
  addAllBtn.disabled = detailBusy || detail.tracks.length === 0;
  addAllBtn.addEventListener('click', () => {
    void addCollection(detail.item, false);
  });
  actions.appendChild(addAllBtn);

  const playAllBtn = el(
    'button',
    'btn small primary',
    detail.item.type === 'artist' ? 'Play top songs' : 'Play all',
  );
  playAllBtn.type = 'button';
  playAllBtn.dataset.collectionAction = 'play';
  playAllBtn.disabled = detailBusy || detail.tracks.length === 0;
  playAllBtn.addEventListener('click', () => {
    void addCollection(detail.item, true);
  });
  actions.appendChild(playAllBtn);
  info.appendChild(actions);
  hero.appendChild(info);
  searchDetail.appendChild(hero);

  if (detail.item.type === 'artist') {
    searchDetail.appendChild(
      el('div', 'detail-section-title', `Top songs (${detail.tracks.length})`),
    );
    if (detail.tracks.length === 0) {
      searchDetail.appendChild(el('p', 'empty', 'No top songs found.'));
    } else {
      const list = el('div', 'detail-list');
      for (const track of detail.tracks) {
        list.appendChild(buildResultItem(track));
      }
      searchDetail.appendChild(list);
    }

    if (detail.albums.length > 0) {
      searchDetail.appendChild(
        el('div', 'detail-section-title', `Albums & singles (${detail.albums.length})`),
      );
      const albums = el('div', 'detail-albums');
      for (const album of detail.albums) {
        albums.appendChild(buildAlbumCard(album));
      }
      searchDetail.appendChild(albums);
    }
    return;
  }

  if (detail.tracks.length === 0) {
    searchDetail.appendChild(el('p', 'empty', 'No tracks found.'));
  } else {
    const list = el('div', 'detail-list');
    for (const track of detail.tracks) {
      list.appendChild(buildResultItem(track));
    }
    searchDetail.appendChild(list);
  }

  if (detail.item.type === 'playlist' && detail.playlistContinuation) {
    const more = el('button', 'btn small secondary', 'Load more tracks');
    more.type = 'button';
    more.dataset.loadMoreTracks = 'true';
    more.disabled = detailBusy;
    more.addEventListener('click', () => {
      void loadMoreDetailTracks();
    });
    searchDetail.appendChild(more);
  }
}

async function openEntityDetail(entity, options = {}) {
  if (options.pushCurrent && activeDetail && !activeDetail.loading) {
    detailStack.push(activeDetail);
  } else if (!options.pushCurrent) {
    detailStack = [];
  }
  if (detailAbortController) {
    try {
      detailAbortController.abort();
    } catch {
      // ignore already aborted requests
    }
  }
  detailAbortController = new AbortController();
  const controller = detailAbortController;
  const requestId = ++detailRequestId;
  detailBusy = false;
  activeDetail = {
    item: entity,
    loading: true,
    data: null,
    tracks: [],
    albums: [],
    playlistContinuation: null,
    error: null,
    statusEl: null,
  };
  searchDetail.hidden = false;
  searchResults.hidden = true;
  searchFooter.hidden = true;
  renderDetail();
  try {
    const path =
      entity.type === 'album'
        ? `/api/albums/${encodeURIComponent(entity.id)}`
        : entity.type === 'playlist'
          ? `/api/playlists/${encodeURIComponent(entity.id)}`
          : `/api/artists/${encodeURIComponent(entity.id)}`;
    const data = await api(path, { signal: controller.signal });
    if (requestId !== detailRequestId || !activeDetail) return;
    activeDetail = {
      item: entity,
      loading: false,
      data,
      tracks: data.tracks || [],
      albums: data.albums || [],
      playlistContinuation:
        entity.type === 'playlist' ? data.continuation || null : null,
      error: null,
      statusEl: activeDetail.statusEl,
    };
    renderDetail();
  } catch (error) {
    if (
      requestId !== detailRequestId ||
      !activeDetail ||
      error.code === 'ABORTED'
    ) {
      return;
    }
    activeDetail = {
      ...activeDetail,
      loading: false,
      error: error.message,
    };
    renderDetail();
  }
}

async function loadMoreDetailTracks() {
  const detail = activeDetail;
  if (
    !detail ||
    detail.item.type !== 'playlist' ||
    !detail.playlistContinuation ||
    detailBusy
  ) {
    return;
  }
  const continuation = detail.playlistContinuation;
  detailBusy = true;
  if (detail.statusEl) detail.statusEl.textContent = 'Loading more tracks…';
  for (const btn of searchDetail.querySelectorAll(
    '[data-collection-action], [data-load-more-tracks]',
  )) {
    btn.disabled = true;
  }
  try {
    const data = await api(
      `/api/playlists/${encodeURIComponent(detail.item.id)}?continuation=${encodeURIComponent(continuation)}`,
      { signal: detailAbortController?.signal },
    );
    if (activeDetail !== detail) return;
    detail.tracks = detail.tracks.concat(data.tracks || []);
    detail.playlistContinuation = data.continuation || null;
    if (data.playlist) {
      detail.data.playlist = { ...detail.data.playlist, ...data.playlist };
    }
    detailBusy = false;
    renderDetail();
  } catch (error) {
    if (activeDetail !== detail || error.code === 'ABORTED') return;
    detailBusy = false;
    renderDetail();
    if (activeDetail?.statusEl) activeDetail.statusEl.textContent = error.message;
  }
}

async function addCollection(entity, playNow) {
  if (detailBusy) return;
  const detail = activeDetail;
  detailBusy = true;
  if (detail?.statusEl) {
    detail.statusEl.textContent = playNow ? 'Adding and starting…' : 'Adding…';
  }
  for (const btn of searchDetail.querySelectorAll(
    '[data-collection-action], [data-load-more-tracks]',
  )) {
    btn.disabled = true;
  }
  try {
    const data = await api('/api/collections/tracks', {
      method: 'POST',
      body: JSON.stringify({
        type: entity.type,
        id: entity.id,
      }),
    });
    const tracks = Array.isArray(data.tracks) ? data.tracks : [];
    const addedCount = tracks.length;
    player.addTracks(tracks, { playNow: Boolean(playNow) });
    if (data.truncated) {
      showHint(
        `Collection was larger than ${addedCount} tracks; added the first ${addedCount}.`,
      );
    } else {
      showHint('');
    }
    if (detail?.statusEl) {
      detail.statusEl.textContent = `Added ${addedCount} track${
        addedCount === 1 ? '' : 's'
      }`;
    }
  } catch (error) {
    if (error.code === 'ABORTED') return;
    if (detail?.statusEl) {
      detail.statusEl.textContent = error.message;
    } else {
      showHint(error.message);
    }
  } finally {
    detailBusy = false;
    for (const btn of searchDetail.querySelectorAll('[data-collection-action]')) {
      btn.disabled = false;
    }
    for (const btn of searchDetail.querySelectorAll('[data-load-more-tracks]')) {
      btn.disabled = false;
    }
  }
}

function renderCachedSearchView(type, query) {
  const view = searchViewCache.get(type);
  if (!view || view.query !== query) return false;
  searchType = type;
  updateSearchTabs();
  searchQuery = query;
  searchContinuation = view.continuation;
  currentSearchResults = view.items.slice();
  searchResultCount = 0;
  renderSearchResults(
    type,
    currentSearchResults,
    false,
    searchEmptyMessage(type),
  );
  btnLoadMore.textContent = 'Load more';
  btnLoadMore.hidden = !searchContinuation;
  searchResults.hidden = false;
  searchFooter.hidden = false;
  return true;
}

async function runSearch({ query, type = searchType, continuation = null, append = false, emptyMessage }) {
  const isNewSearch = !append;
  if (isNewSearch) {
    if (searchAbortController) {
      try {
        searchAbortController.abort();
      } catch {
        // ignore already aborted requests
      }
    }
    closeDetail();
    searchType = type;
    updateSearchTabs();
    searchAbortController = new AbortController();
  }
  const controller = searchAbortController;
  const requestId = isNewSearch ? ++searchRequestId : searchRequestId;
  if (isNewSearch) {
    searchQuery = query;
    searchContinuation = null;
    searchResultCount = 0;
    currentSearchResults = [];
    searchResults.replaceChildren(el('p', 'empty', 'Searching…'));
    searchStatus.textContent = 'Searching…';
    btnLoadMore.hidden = true;
    btnLoadMore.textContent = 'Load more';
  } else {
    btnLoadMore.textContent = 'Loading…';
  }
  setSearchBusy(true);
  try {
    showHint('');
    const params = new URLSearchParams({ q: query, type });
    if (continuation) params.set('continuation', continuation);
    const data = await api(`/api/search?${params.toString()}`, {
      signal: controller?.signal,
    });
    if (requestId !== searchRequestId) return;
    const pageResults = Array.isArray(data.results) ? data.results : [];
    searchContinuation = data.continuation || null;
    if (append) {
      currentSearchResults = currentSearchResults.concat(pageResults);
      renderSearchResults(type, pageResults, true, emptyMessage);
    } else {
      currentSearchResults = pageResults.slice();
      renderSearchResults(type, currentSearchResults, false, emptyMessage);
    }
    searchViewCache.set(type, {
      query,
      items: currentSearchResults.slice(),
      continuation: searchContinuation,
    });
    btnLoadMore.hidden = !searchContinuation;
  } catch (error) {
    if (requestId !== searchRequestId || error.code === 'ABORTED') return;
    if (append) {
      showHint(error.message);
    } else {
      searchViewCache.delete(type);
      searchResults.replaceChildren(el('p', 'empty', error.message));
      searchStatus.textContent = '';
    }
  } finally {
    if (requestId === searchRequestId) {
      btnLoadMore.textContent = 'Load more';
      setSearchBusy(false);
    }
  }
}

async function doSearch(event) {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!query) return;
  await runSearch({
    query,
    type: searchType,
    append: false,
    emptyMessage: searchEmptyMessage(searchType),
  });
}

async function switchSearchType(type) {
  if (!SEARCH_TYPES.includes(type)) return;
  if (searchAbortController) {
    try {
      searchAbortController.abort();
    } catch {
      // ignore already aborted requests
    }
  }
  searchRequestId += 1;
  searchLoading = false;
  setSearchBusy(false);
  closeDetail();
  searchType = type;
  updateSearchTabs();
  const query = searchInput.value.trim() || searchQuery;
  if (!query) {
    searchResults.replaceChildren();
    searchStatus.textContent = '';
    btnLoadMore.hidden = true;
    return;
  }
  if (renderCachedSearchView(type, query)) return;
  await runSearch({
    query,
    type,
    append: false,
    emptyMessage: searchEmptyMessage(type),
  });
}

async function loadMoreSearch() {
  if (!searchContinuation || searchLoading || activeDetail) return;
  await runSearch({
    query: searchQuery,
    type: searchType,
    continuation: searchContinuation,
    append: true,
    emptyMessage: 'No more results.',
  });
}

function describeHealth(health) {
  const parts = ['server ok'];
  const yt = health.youtube || { state: 'unknown' };
  if (yt.state === 'ready') {
    parts.push(yt.cookieConfigured ? 'cookies' : 'no cookies');
    parts.push(yt.poTokenConfigured ? 'PoToken' : 'no PoToken');
  } else if (yt.state === 'initializing') {
    parts.push('YouTube initializing…');
  } else if (yt.state === 'error') {
    parts.push('YouTube error');
  } else {
    parts.push('YouTube idle');
  }
  parts.push(health.ffmpeg ? 'ffmpeg' : 'no ffmpeg');
  if (health.authEnabled) parts.push('auth');
  return parts.join(' · ');
}

async function refreshHealth() {
  try {
    const health = await api('/api/health');
    healthEl.textContent = describeHealth(health);
    const yt = health.youtube || {};
    if (yt.state === 'ready') {
      healthEl.className = 'health ok';
    } else if (yt.state === 'error' || !health.ffmpeg) {
      healthEl.className = 'health warn';
    } else {
      healthEl.className = 'health';
    }
    if ((yt.state === 'error' || yt.state === 'ready') && yt.message) {
      healthEl.title = yt.message;
    } else if (yt.poTokenError) {
      healthEl.title = yt.poTokenError;
    } else {
      healthEl.title = '';
    }
  } catch (error) {
    healthEl.textContent = error.message || 'Server unreachable';
    healthEl.className = 'health error';
    healthEl.title =
      error.status === 401 || error.code === 'UNAUTHORIZED'
        ? 'Enter the server AUTH_TOKEN or open this page with ?token=YOUR_TOKEN'
        : error.message;
    if (error.message !== 'Missing or invalid token') {
      showHint(error.message);
    }
  }
}

function stopEvents() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // ignore
    }
    eventSource = null;
  }
  sseConnected = false;
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = null;
  }
}

function scheduleEventReconnect() {
  if (sseRetryTimer || authRequired) return;
  const delay = sseRetryDelay;
  sseRetryDelay = Math.min(sseRetryDelay * 2, 15_000);
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = null;
    connectEvents();
  }, delay);
}

function connectEvents() {
  if (authRequired) return;
  if (!window.EventSource) {
    sseConnected = false;
    return;
  }
  if (eventSource) return;

  const source = new EventSource(withToken('/api/events'));
  eventSource = source;

  source.addEventListener('state', (event) => {
    if (eventSource !== source) return;
    sseConnected = true;
    lastSseEventAt = Date.now();
    try {
      applyServerStateSnapshot(JSON.parse(event.data));
    } catch {
      // ignore malformed event
    }
  });
  source.onopen = () => {
    if (eventSource !== source) return;
    sseConnected = true;
    lastSseEventAt = Date.now();
    sseRetryDelay = 1000;
    setOffline(false);
  };
  source.onerror = () => {
    if (eventSource !== source) return;
    sseConnected = false;
    try {
      source.close();
    } catch {
      // ignore
    }
    eventSource = null;
    // Probe health so a revoked token or offline server is shown clearly.
    void refreshHealth();
    scheduleEventReconnect();
  };
}

function initPolling() {
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (!window.EventSource) {
      void refreshState();
      return;
    }
    if (!sseConnected || Date.now() - lastSseEventAt > 30_000) {
      void refreshState();
    }
  }, 10_000);
}

function reconcileAfterForeground() {
  if (document.hidden) return;
  player.reconcileFromAudio();
  appState = player.getState();
  renderAll(appState);
  updateSeekUi(appState);
  flushPersist(false);
  void refreshHealth();
  if (!authRequired) {
    void refreshState();
    ensureEvents();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    flushPersist(true);
    return;
  }
  reconcileAfterForeground();
});
window.addEventListener('pageshow', () => {
  reconcileAfterForeground();
});
window.addEventListener('pagehide', () => {
  flushPersist(true);
});

btnToggle.addEventListener('click', () => {
  showHint('');
  void player.toggle();
});

btnNext.addEventListener('click', () => {
  showHint('');
  void player.next();
});

btnPrev.addEventListener('click', () => {
  showHint('');
  void player.previous();
});

btnClear.addEventListener('click', () => {
  showHint('');
  player.clear();
});

btnRetry.addEventListener('click', () => {
  void player.retry();
});

searchForm.addEventListener('submit', doSearch);
searchTabs.addEventListener('click', (event) => {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const tab = target.closest('[data-search-type]');
  if (!tab) return;
  void switchSearchType(tab.dataset.searchType);
});
btnLoadMore.addEventListener('click', () => {
  void loadMoreSearch();
});

tokenForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = tokenInput.value.trim();
  if (!value) {
    bannerMessage.textContent = 'Enter the server AUTH_TOKEN.';
    tokenInput.focus();
    return;
  }
  localStorage.setItem('yt-audio-token', value);
  token = value;
  window.location.reload();
});

function seekDuration() {
  const engineDuration = player?.getDuration?.() ?? 0;
  if (Number.isFinite(engineDuration) && engineDuration > 0) {
    return engineDuration;
  }
  const track = currentTrackOf(appState);
  return track && track.duration > 0 ? track.duration : 0;
}

seekBar.addEventListener('input', () => {
  isSeeking = true;
  const duration = seekDuration();
  if (duration > 0) {
    const ratio = Number(seekBar.value) / 1000;
    const target = ratio * duration;
    currentTimeEl.textContent = formatTime(target);
    miniProgressFill.style.width = `${(Math.min(Math.max(ratio, 0), 1) * 100).toFixed(2)}%`;
  }
});

seekBar.addEventListener('change', () => {
  const duration = seekDuration();
  isSeeking = false;
  if (duration > 0) {
    const target = (Number(seekBar.value) / 1000) * duration;
    player.seek(target);
  }
  updateSeekUi();
});

seekBar.addEventListener('blur', () => {
  if (isSeeking) {
    isSeeking = false;
    updateSeekUi();
  }
});

window.addEventListener('online', () => {
  reconcileAfterForeground();
});
window.addEventListener('offline', () => {
  setOffline(true);
});

function setMobileView(view) {
  if (view !== 'search' && view !== 'queue') return;
  document.body.dataset.mobileView = view;
  for (const btn of mobileNavButtons) {
    btn.setAttribute(
      'aria-pressed',
      btn.dataset.mobileView === view ? 'true' : 'false',
    );
  }
}

function isMobileLayout() {
  try {
    return window.matchMedia?.('(max-width: 820px)')?.matches ?? false;
  } catch {
    return false;
  }
}

function openPlayerSheet() {
  document.body.classList.add('player-open');
  playerBackdrop.hidden = false;
  try {
    btnClosePlayer.focus();
  } catch {
    // ignore focus failures
  }
}

function closePlayerSheet({ restoreFocus = true } = {}) {
  document.body.classList.remove('player-open');
  playerBackdrop.hidden = true;
  if (restoreFocus) {
    try {
      miniOpen.focus();
    } catch {
      // ignore focus failures
    }
  }
}

for (const btn of mobileNavButtons) {
  btn.addEventListener('click', () => {
    setMobileView(btn.dataset.mobileView);
  });
}
btnClosePlayer.addEventListener('click', () => closePlayerSheet());
playerBackdrop.addEventListener('click', () => closePlayerSheet());
miniOpen.addEventListener('click', openPlayerSheet);
miniProgressTrack.addEventListener('click', openPlayerSheet);
miniToggle.addEventListener('click', () => {
  showHint('');
  void player.toggle();
});

document.addEventListener('keydown', (event) => {
  if (!document.body.classList.contains('player-open')) return;
  if (event.key === 'Escape') {
    closePlayerSheet();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = Array.from(
    document.querySelectorAll('.player button, .player input, .player [tabindex="0"]'),
  ).filter((element) => {
    if (element.disabled || element.hidden || element.hasAttribute('hidden')) {
      return false;
    }
    if (element.getAttribute('aria-hidden') === 'true') return false;
    try {
      const style = window.getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden';
    } catch {
      return true;
    }
  });
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

window.addEventListener('resize', () => {
  if (
    !isMobileLayout() &&
    document.body.classList.contains('player-open')
  ) {
    closePlayerSheet({ restoreFocus: false });
  }
});

function registerServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  try {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        swRegistration = registration;
        maybeActivateUpdate();
        registration.addEventListener?.('updatefound', () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener?.('statechange', () => {
            if (
              installing.state === 'installed' &&
              navigator.serviceWorker.controller
            ) {
              maybeActivateUpdate();
            }
          });
        });
      })
      .catch(() => {
        // Service workers require HTTPS (or localhost). Plain LAN HTTP still
        // works as a normal web client.
      });
  } catch {
    // ignore unsupported environments
  }
}

async function init() {
  registerServiceWorker();
  await refreshHealth();
  if (!authRequired) {
    void refreshState();
    connectEvents();
  }
  initPolling();
}

function disposeApp() {
  stopEvents();
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = null;
  }
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (healthTimer !== null) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (persistRetryTimer) {
    clearTimeout(persistRetryTimer);
    persistRetryTimer = null;
  }
  persistGeneration += 1;
  activePersistGeneration = persistGeneration;
  try {
    activePersistController?.abort();
  } catch {
    // ignore abort failures
  }
  activePersistController = null;
  pendingPersist = null;
  persistInFlight = false;
  player?.dispose?.();
}

// Tests dynamically import app.js with ?test= so they can stop timers and
// listeners before restoring browser globals; production bundles never get it.
if (import.meta.url.includes('?test=')) {
  window.__ytAudioDispose = disposeApp;
}

void init();
healthTimer = setInterval(() => {
  if (document.hidden) return;
  void refreshHealth();
}, 15_000);
