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
const searchForm = $('searchForm');
const searchInput = $('searchInput');
const searchResults = $('searchResults');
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

let appState = {
  queue: [],
  currentIndex: -1,
  isPlaying: false,
  currentTrack: null,
};
let loadedVideoId = null;
let suppressAudioEvents = false;
let suppressTimer = null;
let authRequired = false;
let offline = false;
let isSeeking = false;
let loadingWatchTimer = null;
let loadingWatchVideoId = null;
let streamAttempt = 0;

let searchContinuation = null;
let searchQuery = '';
let searchLoading = false;
let searchRequestId = 0;
let searchAbortController = null;
let searchResultCount = 0;

let eventSource = null;
let sseConnected = false;
let sseRetryTimer = null;
let sseRetryDelay = 1000;
let lastSseEventAt = 0;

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

function stateWithQueue(state, queue, currentIndex, isPlaying) {
  const index =
    queue.length === 0
      ? -1
      : Math.min(Math.max(currentIndex, 0), queue.length - 1);
  return {
    ...state,
    queue,
    currentIndex: index,
    isPlaying: index < 0 ? false : Boolean(isPlaying),
    currentTrack: index >= 0 ? queue[index] || null : null,
    updatedAt: new Date().toISOString(),
  };
}

function normalizeClientTrack(track) {
  const artists = Array.isArray(track.artists)
    ? track.artists
        .map((artist) => String(artist || '').trim())
        .filter(Boolean)
        .slice(0, 20)
    : [];
  return {
    videoId: String(track.videoId || ''),
    title: String(track.title || '').trim().slice(0, 500),
    artists: artists.length > 0 ? artists : ['Unknown artist'],
    album:
      typeof track.album === 'string' && track.album.trim()
        ? track.album.trim().slice(0, 500)
        : null,
    duration: Number.isFinite(Number(track.duration))
      ? Math.max(0, Math.round(Number(track.duration)))
      : 0,
    thumbnail:
      typeof track.thumbnail === 'string' && track.thumbnail.startsWith('http')
        ? track.thumbnail
        : null,
  };
}

function optimisticAdd(state, track, playNext = false) {
  const queue = state.queue.slice();
  let insertAt = queue.length;
  if (playNext && state.currentIndex >= 0) insertAt = state.currentIndex + 1;
  queue.splice(insertAt, 0, track);
  const currentIndex = state.queue.length === 0 ? 0 : state.currentIndex;
  return stateWithQueue(state, queue, currentIndex, state.isPlaying);
}

function optimisticRemove(state, index) {
  if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
    return state;
  }
  const queue = state.queue.slice();
  queue.splice(index, 1);
  let currentIndex = state.currentIndex;
  let isPlaying = state.isPlaying;
  if (queue.length === 0) {
    currentIndex = -1;
    isPlaying = false;
  } else if (index < currentIndex) {
    currentIndex -= 1;
  } else if (index === currentIndex) {
    currentIndex = Math.min(currentIndex, queue.length - 1);
    isPlaying = false;
  }
  return stateWithQueue(state, queue, currentIndex, isPlaying);
}

function optimisticMove(state, from, to) {
  const length = state.queue.length;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    from >= length ||
    to < 0 ||
    to >= length ||
    from === to
  ) {
    return state;
  }
  const queue = state.queue.slice();
  const currentTrack = queue[state.currentIndex];
  const [item] = queue.splice(from, 1);
  queue.splice(to, 0, item);
  let currentIndex = state.currentIndex;
  if (currentTrack) {
    const movedCurrentIndex = queue.indexOf(currentTrack);
    if (movedCurrentIndex >= 0) currentIndex = movedCurrentIndex;
  }
  return stateWithQueue(state, queue, currentIndex, state.isPlaying);
}

function optimisticSelect(state, index, playing = true) {
  if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
    return state;
  }
  return stateWithQueue(state, state.queue, index, playing);
}

function optimisticSetPlaying(state, playing) {
  return stateWithQueue(
    state,
    state.queue,
    state.currentIndex,
    state.queue.length === 0 ? false : playing,
  );
}

function optimisticNext(state) {
  if (state.queue.length === 0) return state;
  if (state.currentIndex < state.queue.length - 1) {
    return stateWithQueue(state, state.queue, state.currentIndex + 1, true);
  }
  return stateWithQueue(state, state.queue, state.currentIndex, false);
}

function optimisticPrevious(state) {
  if (state.queue.length === 0) return state;
  if (state.currentIndex > 0) {
    return stateWithQueue(state, state.queue, state.currentIndex - 1, true);
  }
  return state;
}

function optimisticClear(state) {
  return stateWithQueue(state, [], -1, false);
}

async function commitOptimistic(optimisticState, request, previous = appState) {
  handleState(optimisticState);
  try {
    const state = await request();
    handleState(state);
    return state;
  } catch (error) {
    handleState(previous);
    if (error.code !== 'ABORTED') showHint(error.message);
    return null;
  }
}

function currentTrack() {
  return appState.currentTrack || null;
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

function updateSeekUi() {
  const track = currentTrack();
  if (!track) {
    seekBar.value = '0';
    seekBar.disabled = true;
    currentTimeEl.textContent = '0:00';
    durationTimeEl.textContent = '0:00';
    return;
  }
  const duration =
    Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : track.duration > 0
        ? track.duration
        : 0;
  const current =
    Number.isFinite(audio.currentTime) && audio.currentTime > 0
      ? audio.currentTime
      : 0;
  if (!isSeeking) {
    currentTimeEl.textContent = formatTime(current);
    seekBar.value =
      duration > 0
        ? String(Math.round(Math.min(current / duration, 1) * 1000))
        : '0';
  }
  durationTimeEl.textContent = formatTime(duration);
  seekBar.disabled = duration <= 0;
}

function resetSeekUi(track) {
  isSeeking = false;
  seekBar.value = '0';
  currentTimeEl.textContent = '0:00';
  durationTimeEl.textContent = track ? formatTime(track.duration || 0) : '0:00';
  seekBar.disabled = !track || !(track.duration > 0);
}

function setSuppressed(ms = 300) {
  suppressAudioEvents = true;
  if (suppressTimer) clearTimeout(suppressTimer);
  suppressTimer = setTimeout(() => {
    suppressAudioEvents = false;
    suppressTimer = null;
  }, ms);
}

function clearLoadingWatch() {
  if (loadingWatchTimer) {
    clearTimeout(loadingWatchTimer);
    loadingWatchTimer = null;
  }
  loadingWatchVideoId = null;
}

function startLoadingWatch(videoId) {
  clearLoadingWatch();
  loadingWatchVideoId = videoId;
  loadingWatchTimer = setTimeout(() => {
    loadingWatchTimer = null;
    if (loadedVideoId !== loadingWatchVideoId) return;
    if (audio.readyState >= 3 || (!audio.paused && !audio.ended)) return;
    setPlayerStatus(
      'Preparing audio… (conversion may be required)',
      'loading',
    );
    btnRetry.hidden = false;
    showHint(
      'Still preparing audio. Tracks that need conversion can take a while — use Retry audio if it stalls.',
    );
  }, 4000);
}

function reloadCurrentAudio() {
  const track = currentTrack();
  if (!track || !loadedVideoId) return;
  clearLoadingWatch();
  btnRetry.hidden = true;
  showHint('');
  streamAttempt += 1;
  resetSeekUi(track);
  setPlayerStatus('Loading…', 'loading');
  audio.src = withToken(
    `/api/stream/${loadedVideoId}?retry=${streamAttempt}`,
  );
  audio.load();
  startLoadingWatch(loadedVideoId);
  if (appState.isPlaying) {
    setSuppressed(500);
    audio.play().catch(() => {
      setPlayerStatus('Paused', 'paused');
      showHint(
        'Browser blocked autoplay. Tap the audio controls or Play to start.',
      );
    });
  }
}

function applyStateToAudio(state) {
  const track = state.currentTrack;

  if (track) {
    if (loadedVideoId !== track.videoId) {
      clearLoadingWatch();
      btnRetry.hidden = true;
      streamAttempt = 0;
      setSuppressed(800);
      loadedVideoId = track.videoId;
      resetSeekUi(track);
      setPlayerStatus('Loading…', 'loading');
      audio.src = withToken(`/api/stream/${track.videoId}`);
      audio.load();
      startLoadingWatch(track.videoId);
    }
  } else if (loadedVideoId !== null) {
    clearLoadingWatch();
    btnRetry.hidden = true;
    setSuppressed(300);
    loadedVideoId = null;
    audio.removeAttribute('src');
    audio.load();
    resetSeekUi(null);
    setPlayerStatus('Idle', 'idle');
  }

  if (state.isPlaying && track) {
    if (audio.paused) {
      setSuppressed(500);
      audio.play().catch(() => {
        setPlayerStatus('Paused', 'paused');
        showHint(
          'Browser blocked autoplay. Tap the audio controls or Play to start.',
        );
      });
    }
  } else if (!audio.paused) {
    setSuppressed(300);
    audio.pause();
    if (track) setPlayerStatus('Paused', 'paused');
  }
}

function renderNowPlaying(state) {
  const track = state.currentTrack;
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
      ? sizedThumbnail(track.thumbnail, 96)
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

  btnToggle.textContent = state.isPlaying ? 'Pause' : 'Play';
  btnToggle.disabled = !track;
  btnPrev.disabled = !track || state.currentIndex <= 0;
  btnNext.disabled = !track || state.currentIndex >= state.queue.length - 1;
  btnClear.disabled = state.queue.length === 0;
  updateSeekUi();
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
    if (Number.isInteger(index) && index >= 0) void playIndex(index);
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
    if (Number.isInteger(index) && index > 0) void moveTrack(index, index - 1);
  });
  actions.appendChild(refs.moveUp);

  refs.moveDown = el('button', 'btn small ghost icon', '↓');
  refs.moveDown.type = 'button';
  refs.moveDown.title = 'Move down';
  refs.moveDown.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index >= 0) {
      void moveTrack(index, index + 1);
    }
  });
  actions.appendChild(refs.moveDown);

  refs.remove = el('button', 'btn small danger', 'Remove');
  refs.remove.type = 'button';
  refs.remove.addEventListener('click', () => {
    const index = Number(li.dataset.index);
    if (Number.isInteger(index) && index >= 0) void removeTrack(index);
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

  const subText = [
    trackMetaText(track),
    formatDuration(track.duration),
  ]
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

  const thumbSrc = track.thumbnail
    ? sizedThumbnail(track.thumbnail, 44)
    : '';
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
    if (
      child.classList.contains('queue-item') &&
      child.dataset.queueKey
    ) {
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

function handleState(state) {
  if (!state) return;
  appState = state;
  renderNowPlaying(state);
  renderQueue(state);
  applyStateToAudio(state);
}

async function refreshState() {
  if (authRequired) return false;
  try {
    handleState(await api('/api/state'));
    return true;
  } catch (error) {
    if (error.code !== 'UNAUTHORIZED' && error.code !== 'NETWORK') {
      showHint(error.message);
    }
    return false;
  }
}

async function playIndex(index) {
  showHint('');
  await commitOptimistic(
    optimisticSelect(appState, index, true),
    () =>
      api('/api/player/play', {
        method: 'POST',
        body: JSON.stringify({ index }),
      }),
  );
}

async function removeTrack(index) {
  showHint('');
  await commitOptimistic(
    optimisticRemove(appState, index),
    () => api(`/api/queue/${index}`, { method: 'DELETE' }),
  );
}

async function moveTrack(from, to) {
  showHint('');
  await commitOptimistic(
    optimisticMove(appState, from, to),
    () =>
      api('/api/queue/move', {
        method: 'POST',
        body: JSON.stringify({ from, to }),
      }),
  );
}

async function addTrack(track, playNow) {
  showHint('');
  const previous = appState;
  const clientTrack = normalizeClientTrack(track);
  let optimistic = optimisticAdd(previous, clientTrack, false);
  if (playNow) {
    let playIndexValue = -1;
    for (let index = 0; index < optimistic.queue.length; index += 1) {
      if (optimistic.queue[index] === clientTrack) playIndexValue = index;
    }
    if (playIndexValue >= 0) {
      optimistic = optimisticSelect(optimistic, playIndexValue, true);
    }
  }
  handleState(optimistic);
  try {
    let state = await api('/api/queue', {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    if (playNow) {
      const index = state.queue
        .map((item) => item.videoId)
        .lastIndexOf(track.videoId);
      if (index >= 0) {
        try {
          state = await api('/api/player/play', {
            method: 'POST',
            body: JSON.stringify({ index }),
          });
        } catch (error) {
          handleState(state);
          showHint(error.message);
          return;
        }
      }
    }
    handleState(state);
  } catch (error) {
    handleState(previous);
    showHint(error.message);
  }
}

function buildResultItem(track) {
  const item = el('div', 'result');
  if (track.thumbnail) {
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.width = 44;
    img.height = 44;
    img.src = sizedThumbnail(track.thumbnail, 44);
    item.appendChild(img);
  } else {
    const placeholder = el('div', 'art-placeholder', '♪');
    placeholder.style.width = '44px';
    placeholder.style.height = '44px';
    placeholder.style.fontSize = '1.2rem';
    item.appendChild(placeholder);
  }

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

function renderSearchResults(results, append = false) {
  if (!append) searchResults.replaceChildren();

  if (!results || results.length === 0) {
    if (!append) {
      searchResults.appendChild(el('p', 'empty', 'No results found.'));
    }
    return;
  }

  searchResultCount += results.length;
  const fragment = document.createDocumentFragment();
  for (const track of results) {
    fragment.appendChild(buildResultItem(track));
  }
  searchResults.appendChild(fragment);
  searchStatus.textContent = `${searchResultCount} result${
    searchResultCount === 1 ? '' : 's'
  }`;
}

function setSearchBusy(busy) {
  searchLoading = busy;
  const submitBtn = searchForm.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = busy;
  btnLoadMore.disabled = busy;
}

async function runSearch({ query, continuation = null, append = false, emptyMessage }) {
  const isNewSearch = !append;
  if (isNewSearch) {
    if (searchAbortController) {
      try {
        searchAbortController.abort();
      } catch {
        // ignore already aborted requests
      }
    }
    searchAbortController = new AbortController();
  }
  const controller = searchAbortController;
  const requestId = isNewSearch ? ++searchRequestId : searchRequestId;
  if (isNewSearch) {
    searchQuery = query;
    searchContinuation = null;
    searchResultCount = 0;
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
    const params = new URLSearchParams({ q: query });
    if (continuation) params.set('continuation', continuation);
    const data = await api(`/api/search?${params.toString()}`, {
      signal: controller?.signal,
    });
    if (requestId !== searchRequestId) return;
    searchContinuation = data.continuation || null;
    renderSearchResults(data.results || [], append);
    if (!data.results || data.results.length === 0) {
      searchStatus.textContent = emptyMessage;
    }
    btnLoadMore.hidden = !searchContinuation;
  } catch (error) {
    if (requestId !== searchRequestId || error.code === 'ABORTED') return;
    if (append) {
      showHint(error.message);
    } else {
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
    append: false,
    emptyMessage: 'No results found.',
  });
}

async function loadMoreSearch() {
  if (!searchContinuation || searchLoading) return;
  await runSearch({
    query: searchQuery,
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
      handleState(JSON.parse(event.data));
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
  setInterval(() => {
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

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  void refreshHealth();
  if (!authRequired) {
    void refreshState();
    ensureEvents();
  }
});

btnToggle.addEventListener('click', async () => {
  showHint('');
  const path = appState.isPlaying ? '/api/player/pause' : '/api/player/play';
  await commitOptimistic(
    optimisticSetPlaying(appState, !appState.isPlaying),
    () => api(path, { method: 'POST' }),
  );
});

btnNext.addEventListener('click', async () => {
  showHint('');
  await commitOptimistic(optimisticNext(appState), () =>
    api('/api/player/next', { method: 'POST' }),
  );
});

btnPrev.addEventListener('click', async () => {
  showHint('');
  await commitOptimistic(optimisticPrevious(appState), () =>
    api('/api/player/previous', { method: 'POST' }),
  );
});

btnClear.addEventListener('click', async () => {
  showHint('');
  await commitOptimistic(optimisticClear(appState), () =>
    api('/api/queue/clear', { method: 'POST' }),
  );
});

btnRetry.addEventListener('click', () => {
  reloadCurrentAudio();
});

searchForm.addEventListener('submit', doSearch);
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

seekBar.addEventListener('input', () => {
  isSeeking = true;
  const duration = audio.duration;
  if (Number.isFinite(duration) && duration > 0) {
    const target = (Number(seekBar.value) / 1000) * duration;
    currentTimeEl.textContent = formatTime(target);
  }
});

seekBar.addEventListener('change', () => {
  const duration = audio.duration;
  if (Number.isFinite(duration) && duration > 0) {
    const target = (Number(seekBar.value) / 1000) * duration;
    try {
      audio.currentTime = target;
    } catch {
      // ignore seek failures on unloaded streams
    }
  }
  isSeeking = false;
  updateSeekUi();
});

seekBar.addEventListener('blur', () => {
  if (isSeeking) {
    isSeeking = false;
    updateSeekUi();
  }
});

audio.addEventListener('loadstart', () => {
  if (!audio.src) return;
  setPlayerStatus('Loading…', 'loading');
});

audio.addEventListener('waiting', () => {
  if (audio.src) setPlayerStatus('Buffering…', 'loading');
});

audio.addEventListener('stalled', () => {
  if (audio.src) setPlayerStatus('Buffering…', 'loading');
});

audio.addEventListener('canplay', () => {
  clearLoadingWatch();
  btnRetry.hidden = true;
  if (hint.textContent.startsWith('Still preparing audio')) showHint('');
  updateSeekUi();
  if (!audio.paused) setPlayerStatus('Playing', 'playing');
  else if (appState.isPlaying) setPlayerStatus('Ready', 'ready');
});

audio.addEventListener('playing', () => {
  clearLoadingWatch();
  btnRetry.hidden = true;
  if (hint.textContent.startsWith('Still preparing audio')) showHint('');
  updateSeekUi();
  setPlayerStatus('Playing', 'playing');
});

audio.addEventListener('durationchange', updateSeekUi);
audio.addEventListener('loadedmetadata', updateSeekUi);
audio.addEventListener('timeupdate', updateSeekUi);

audio.addEventListener('play', () => {
  if (suppressAudioEvents) return;
  if (!appState.isPlaying) {
    void api('/api/player/play', { method: 'POST' })
      .then(handleState)
      .catch((error) => showHint(error.message));
  }
});

audio.addEventListener('pause', () => {
  if (audio.ended) return;
  if (appState.currentTrack && audio.src) {
    setPlayerStatus('Paused', 'paused');
  }
  if (suppressAudioEvents) return;
  if (appState.isPlaying) {
    void api('/api/player/pause', { method: 'POST' })
      .then(handleState)
      .catch((error) => showHint(error.message));
  }
});

audio.addEventListener('ended', () => {
  setPlayerStatus('Ended', 'idle');
  void api('/api/player/ended', { method: 'POST' })
    .then(handleState)
    .catch((error) => showHint(error.message));
});

audio.addEventListener('error', () => {
  if (!audio.src) return;
  clearLoadingWatch();
  const code = audio.error ? ` (code ${audio.error.code})` : '';
  setPlayerStatus('Playback error', 'error');
  btnRetry.hidden = !currentTrack();
  showHint(
    `Audio playback failed${code}. Use Retry audio or check server logs/health. If AUTH_TOKEN is set, reopen this page with a valid token.`,
  );
  void refreshHealth();
});

window.addEventListener('online', () => {
  void refreshHealth();
  void refreshState();
  ensureEvents();
});
window.addEventListener('offline', () => {
  setOffline(true);
});

async function init() {
  await refreshHealth();
  if (!authRequired) {
    void refreshState();
    connectEvents();
  }
  initPolling();
}

void init();
setInterval(() => {
  if (document.hidden) return;
  void refreshHealth();
}, 15_000);
