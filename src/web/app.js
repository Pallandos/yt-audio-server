const params = new URLSearchParams(window.location.search);
let token = params.get('token') || localStorage.getItem('pear-audio-token') || '';
if (params.get('token')) {
  localStorage.setItem('pear-audio-token', params.get('token'));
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

let searchContinuation = null;
let searchQuery = '';
let searchLoading = false;
let searchRequestId = 0;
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
      'Cannot reach the Pear Audio Server. Check that it is running and that this device is on the same network, then retry.';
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
  } catch {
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

function applyStateToAudio(state) {
  const track = state.currentTrack;

  if (track) {
    if (loadedVideoId !== track.videoId) {
      setSuppressed(800);
      loadedVideoId = track.videoId;
      resetSeekUi(track);
      setPlayerStatus('Loading…', 'loading');
      audio.src = withToken(`/api/stream/${track.videoId}`);
      audio.load();
    }
  } else if (loadedVideoId !== null) {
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
    if (track.thumbnail) {
      currentThumb.src = track.thumbnail;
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

function renderQueue(state) {
  queueList.replaceChildren();
  queueCount.textContent = String(state.queue.length);

  if (state.queue.length === 0) {
    queueList.appendChild(
      el('li', 'empty', 'Queue is empty. Search for a song to add it.'),
    );
    return;
  }

  state.queue.forEach((track, index) => {
    const li = el(
      'li',
      `queue-item${index === state.currentIndex ? ' current' : ''}`,
    );
    li.appendChild(el('span', 'queue-index', String(index + 1)));

    if (track.thumbnail) {
      const img = el('img', 'queue-thumb');
      img.loading = 'lazy';
      img.alt = '';
      img.src = track.thumbnail;
      li.appendChild(img);
    }

    const info = el('div', 'queue-info');
    const titleButton = el('button', 'queue-title-button');
    titleButton.type = 'button';
    titleButton.title = 'Play this track';
    titleButton.appendChild(el('div', 'queue-title', track.title));
    titleButton.addEventListener('click', () => {
      void playIndex(index);
    });
    info.appendChild(titleButton);

    const subText = [
      trackMetaText(track),
      formatDuration(track.duration),
    ]
      .filter(Boolean)
      .join(' · ');
    info.appendChild(el('div', 'queue-sub', subText));
    li.appendChild(info);

    const actions = el('div', 'queue-actions');

    const moveUp = el('button', 'btn small ghost icon', '↑');
    moveUp.type = 'button';
    moveUp.title = 'Move up';
    moveUp.setAttribute('aria-label', `Move ${track.title} up`);
    moveUp.disabled = index === 0;
    moveUp.addEventListener('click', () => {
      void moveTrack(index, index - 1);
    });
    actions.appendChild(moveUp);

    const moveDown = el('button', 'btn small ghost icon', '↓');
    moveDown.type = 'button';
    moveDown.title = 'Move down';
    moveDown.setAttribute('aria-label', `Move ${track.title} down`);
    moveDown.disabled = index === state.queue.length - 1;
    moveDown.addEventListener('click', () => {
      void moveTrack(index, index + 1);
    });
    actions.appendChild(moveDown);

    const remove = el('button', 'btn small danger', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      void removeTrack(index);
    });
    actions.appendChild(remove);
    li.appendChild(actions);

    queueList.appendChild(li);
  });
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
  try {
    showHint('');
    const state = await api('/api/player/play', {
      method: 'POST',
      body: JSON.stringify({ index }),
    });
    handleState(state);
  } catch (error) {
    showHint(error.message);
  }
}

async function removeTrack(index) {
  try {
    showHint('');
    const state = await api(`/api/queue/${index}`, { method: 'DELETE' });
    handleState(state);
  } catch (error) {
    showHint(error.message);
  }
}

async function moveTrack(from, to) {
  try {
    showHint('');
    const state = await api('/api/queue/move', {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    });
    handleState(state);
  } catch (error) {
    showHint(error.message);
  }
}

async function addTrack(track, playNow) {
  try {
    showHint('');
    let state = await api('/api/queue', {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    if (playNow) {
      const index = state.queue
        .map((item) => item.videoId)
        .lastIndexOf(track.videoId);
      if (index >= 0) {
        state = await api('/api/player/play', {
          method: 'POST',
          body: JSON.stringify({ index }),
        });
      }
    }
    handleState(state);
  } catch (error) {
    showHint(error.message);
  }
}

function buildResultItem(track) {
  const item = el('div', 'result');
  if (track.thumbnail) {
    const img = el('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = track.thumbnail;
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

async function doSearch(event) {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!query) return;

  const requestId = ++searchRequestId;
  searchQuery = query;
  searchContinuation = null;
  searchResultCount = 0;
  searchResults.replaceChildren(el('p', 'empty', 'Searching…'));
  searchStatus.textContent = 'Searching…';
  btnLoadMore.hidden = true;
  setSearchBusy(true);
  try {
    showHint('');
    const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
    if (requestId !== searchRequestId) return;
    searchContinuation = data.continuation || null;
    renderSearchResults(data.results || [], false);
    if (!data.results || data.results.length === 0) {
      searchStatus.textContent = 'No results found.';
    }
    btnLoadMore.hidden = !searchContinuation;
  } catch (error) {
    if (requestId !== searchRequestId) return;
    searchResults.replaceChildren(el('p', 'empty', error.message));
    searchStatus.textContent = '';
  } finally {
    if (requestId === searchRequestId) {
      setSearchBusy(false);
    }
  }
}

async function loadMoreSearch() {
  if (!searchContinuation || searchLoading) return;
  const continuation = searchContinuation;
  const requestId = searchRequestId;
  const query = searchQuery;
  btnLoadMore.textContent = 'Loading…';
  setSearchBusy(true);
  try {
    showHint('');
    const data = await api(
      `/api/search?q=${encodeURIComponent(query)}&continuation=${encodeURIComponent(continuation)}`,
    );
    if (requestId !== searchRequestId) return;
    searchContinuation = data.continuation || null;
    renderSearchResults(data.results || [], true);
    if (!data.results || data.results.length === 0) {
      searchStatus.textContent = 'No more results.';
    }
    btnLoadMore.hidden = !searchContinuation;
  } catch (error) {
    showHint(error.message);
  } finally {
    btnLoadMore.textContent = 'Load more';
    if (requestId === searchRequestId) {
      setSearchBusy(false);
    }
  }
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

btnToggle.addEventListener('click', async () => {
  try {
    showHint('');
    const path = appState.isPlaying ? '/api/player/pause' : '/api/player/play';
    const state = await api(path, { method: 'POST' });
    handleState(state);
  } catch (error) {
    showHint(error.message);
  }
});

btnNext.addEventListener('click', async () => {
  try {
    showHint('');
    handleState(await api('/api/player/next', { method: 'POST' }));
  } catch (error) {
    showHint(error.message);
  }
});

btnPrev.addEventListener('click', async () => {
  try {
    showHint('');
    handleState(await api('/api/player/previous', { method: 'POST' }));
  } catch (error) {
    showHint(error.message);
  }
});

btnClear.addEventListener('click', async () => {
  try {
    showHint('');
    handleState(await api('/api/queue/clear', { method: 'POST' }));
  } catch (error) {
    showHint(error.message);
  }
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
  localStorage.setItem('pear-audio-token', value);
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
  updateSeekUi();
  if (!audio.paused) setPlayerStatus('Playing', 'playing');
  else if (appState.isPlaying) setPlayerStatus('Ready', 'ready');
});

audio.addEventListener('playing', () => {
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
  const code = audio.error ? ` (code ${audio.error.code})` : '';
  setPlayerStatus('Playback error', 'error');
  showHint(
    `Audio playback failed${code}. Check server logs/health. If AUTH_TOKEN is set, reopen this page with a valid token.`,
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
  void refreshHealth();
}, 15_000);
