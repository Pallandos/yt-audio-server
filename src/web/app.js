const params = new URLSearchParams(window.location.search);
let token = params.get('token') || localStorage.getItem('pear-audio-token') || '';
if (params.get('token')) {
  localStorage.setItem('pear-audio-token', params.get('token'));
}

const $ = (id) => document.getElementById(id);

const audio = $('audio');
const searchForm = $('searchForm');
const searchInput = $('searchInput');
const searchResults = $('searchResults');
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

let appState = {
  queue: [],
  currentIndex: -1,
  isPlaying: false,
  currentTrack: null,
};
let loadedVideoId = null;
let suppressAudioEvents = false;
let suppressTimer = null;

function withToken(url) {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

function authHeaders() {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function api(path, options = {}) {
  const response = await fetch(withToken(path), {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders(),
      ...(options.headers || {}),
    },
  });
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
    throw new Error(message);
  }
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
      audio.src = withToken(`/api/stream/${track.videoId}`);
      audio.load();
    }
  } else if (loadedVideoId !== null) {
    setSuppressed(300);
    loadedVideoId = null;
    audio.removeAttribute('src');
    audio.load();
  }

  if (state.isPlaying && track) {
    if (audio.paused) {
      setSuppressed(500);
      audio.play().catch(() => {
        showHint(
          'Browser blocked autoplay. Tap the audio controls or Play to start.',
        );
      });
    }
  } else if (!audio.paused) {
    setSuppressed(300);
    audio.pause();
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
  try {
    handleState(await api('/api/state'));
  } catch (error) {
    showHint(error.message);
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

function renderSearchResults(results) {
  searchResults.replaceChildren();

  if (!results || results.length === 0) {
    searchResults.appendChild(el('p', 'empty', 'No results found.'));
    return;
  }

  for (const track of results) {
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
    searchResults.appendChild(item);
  }
}

async function doSearch(event) {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!query) return;

  searchResults.replaceChildren(el('p', 'empty', 'Searching…'));
  try {
    showHint('');
    const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
    renderSearchResults(data.results || []);
  } catch (error) {
    searchResults.replaceChildren(el('p', 'empty', error.message));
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
    if (yt.state === 'error' && yt.message) {
      healthEl.title = yt.message;
    }
  } catch (error) {
    healthEl.textContent = error.message || 'Server unreachable';
    healthEl.className = 'health error';
    healthEl.title =
      error.message === 'Missing or invalid token'
        ? 'Open this page with ?token=YOUR_TOKEN'
        : error.message;
  }
}

function connectEvents() {
  const source = new EventSource(withToken('/api/events'));

  source.addEventListener('state', (event) => {
    try {
      handleState(JSON.parse(event.data));
    } catch {
      // ignore malformed event
    }
  });
  source.onopen = () => {
    healthEl.className = 'health ok';
  };
  source.onerror = () => {
    // EventSource reconnects automatically; polling fallback keeps state warm.
  };

  return source;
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

audio.addEventListener('play', () => {
  if (suppressAudioEvents) return;
  if (!appState.isPlaying) {
    void api('/api/player/play', { method: 'POST' })
      .then(handleState)
      .catch((error) => showHint(error.message));
  }
});

audio.addEventListener('pause', () => {
  if (suppressAudioEvents) return;
  if (appState.isPlaying) {
    void api('/api/player/pause', { method: 'POST' })
      .then(handleState)
      .catch((error) => showHint(error.message));
  }
});

audio.addEventListener('ended', () => {
  void api('/api/player/ended', { method: 'POST' })
    .then(handleState)
    .catch((error) => showHint(error.message));
});

audio.addEventListener('error', () => {
  if (!audio.src) return;
  const code = audio.error ? ` (code ${audio.error.code})` : '';
  showHint(`Audio playback failed${code}. Check server logs/health.`);
});

refreshHealth();
setInterval(refreshHealth, 15_000);
void refreshState();
connectEvents();
setInterval(() => {
  // Poll as a gentle fallback in case SSE is interrupted by a proxy.
  if (!window.EventSource) void refreshState();
}, 10_000);
