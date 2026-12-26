import {
  addTrack as addTrackToState,
  addTracks as addTracksToState,
  advanceAfterEnd,
  clampTime,
  clearQueue as clearQueueState,
  createState,
  currentTrackOf,
  decideStreamErrorAction,
  durationOfState,
  moveTrack as moveTrackInState,
  nextTrack,
  normalizeTrack,
  previousTrack,
  reconcileServerState,
  removeTrack as removeTrackFromState,
  selectTrack,
  setCurrentTime,
  setPlaying,
  snapshotForServer,
} from './player-core.js';
import { createLoopAdvanceGuard } from './loop-guard.js';
import { setAudioSessionType } from './media-session.js';

const PRELOAD_ARM_SECONDS = 15;
const LOAD_WATCH_MS = 4000;
const POSITION_PERSIST_INTERVAL_MS = 5000;

/**
 * Client-owned playback engine.
 *
 * HTMLAudioElements are still the playback engine, but all queue/position
 * decisions happen locally here and are persisted to the server best-effort.
 * Two elements are used: the active one loops (iOS session guard) and the
 * standby one prepares the next queued track.
 */
export function createPlayer(options) {
  const activeAudio = options.activeAudio;
  const standbyAudio = options.standbyAudio;
  if (!activeAudio || !standbyAudio) {
    throw new Error('createPlayer requires activeAudio and standbyAudio elements');
  }
  const streamUrl =
    options.streamUrl ??
    ((videoId, { retry = 0 } = {}) =>
      `/api/stream/${encodeURIComponent(videoId)}${retry ? `?retry=${retry}` : ''}`);
  const artworkUrl = options.artworkUrl ?? (() => '');
  const mediaSession = options.mediaSession ?? null;
  const onStateChange = options.onStateChange ?? (() => {});
  const onTimeUpdate = options.onTimeUpdate ?? (() => {});
  const onStatus = options.onStatus ?? (() => {});
  const onHint = options.onHint ?? (() => {});
  const onPersist = options.onPersist ?? (() => {});
  const navigatorLike =
    options.navigator ?? (typeof navigator !== 'undefined' ? navigator : null);
  const maxRetries = options.maxRetries ?? 2;
  const loadWatchMs = options.loadWatchMs ?? LOAD_WATCH_MS;
  const armPreloadSeconds = options.armPreloadSeconds ?? PRELOAD_ARM_SECONDS;
  const positionPersistIntervalMs =
    options.positionPersistIntervalMs ?? POSITION_PERSIST_INTERVAL_MS;
  const clock = options.now ?? (() => Date.now());
  const guard = createLoopAdvanceGuard({
    ...(options.guardOptions ?? {}),
    now: clock,
  });

  let active = activeAudio;
  let standby = standbyAudio;
  let state = createState();
  let loadedVideoId = null;
  let loadedRetry = 0;
  let pendingSeekTime = null;
  let failureVideoId = null;
  let failureCount = 0;
  let preloadState = { videoId: null, url: null, armed: false };
  let status = { state: 'idle', text: 'Idle', canRetry: false };
  let hintText = '';
  let dirty = false;
  let localRevision = 0;
  let lastServerUpdatedAt = null;
  let playAttempt = 0;
  let handlingEnd = false;
  let loadingWatch = null;
  let manualSeekTimer = null;
  let lastTimeNotifyAt = 0;
  let lastPositionPersistAt = 0;
  let lastMetadataVideoId = null;
  let disposed = false;
  const quietPaused = new Set();

  function configureAudioElement(el) {
    try {
      el.loop = true;
    } catch {
      // ignore read-only mock elements
    }
    try {
      el.preload = 'metadata';
    } catch {
      // ignore
    }
    try {
      el.playsInline = true;
      el.setAttribute?.('playsinline', '');
    } catch {
      // ignore
    }
  }

  function hasSource(el) {
    try {
      return Boolean(el.getAttribute?.('src') || el.src);
    } catch {
      return Boolean(el && el.src);
    }
  }

  function currentDuration(el = active) {
    const elDuration = Number(el?.duration);
    if (Number.isFinite(elDuration) && elDuration > 0) return elDuration;
    return durationOfState(state);
  }

  function setStatus(stateName, text, extra = {}) {
    status = {
      state: stateName,
      text,
      canRetry: extra.canRetry ?? false,
    };
    onStatus({ ...status });
  }

  function setHint(text) {
    const next = text || '';
    if (next === hintText) return;
    hintText = next;
    onHint(hintText);
  }

  function queuePersist() {
    if (disposed) return;
    dirty = true;
    localRevision += 1;
    onPersist(snapshotForServer(state), localRevision);
  }

  function emitStateChange(reason, { persist = true } = {}) {
    const track = currentTrackOf(state);
    const metadataId = track?.videoId ?? null;
    if (metadataId !== lastMetadataVideoId || reason === 'server-snapshot') {
      lastMetadataVideoId = metadataId;
      syncMediaSessionMetadata();
    }
    onStateChange(getState(), { reason });
    if (persist) queuePersist();
  }

  function updateTimeCallback(duration = currentDuration()) {
    onTimeUpdate(getState(), {
      duration,
      currentTime: state.currentTime,
    });
  }

  function syncMediaSessionMetadata() {
    if (!mediaSession) return;
    const track = currentTrackOf(state);
    if (!track) {
      mediaSession.setMetadata?.(null, '');
      return;
    }
    mediaSession.setMetadata?.(track, artworkUrl(track));
  }

  function syncMediaSessionPosition(
    time = state.currentTime,
    duration = currentDuration(),
  ) {
    if (!mediaSession) return;
    const track = currentTrackOf(state);
    const finalDuration = duration > 0 ? duration : track?.duration ?? 0;
    if (!(finalDuration > 0)) return;
    mediaSession.setPosition?.(time, finalDuration, 1);
  }

  function registerMediaSessionHandlers() {
    if (!mediaSession) return;
    mediaSession.registerHandlers?.({
      play: () => {
        void play();
      },
      pause: () => {
        pause();
      },
      previoustrack: () => {
        void previous();
      },
      nexttrack: () => {
        void next();
      },
      seekto: (seekTime) => {
        if (Number.isFinite(seekTime)) seek(seekTime);
      },
    });
  }

  function clearLoadingWatch() {
    if (loadingWatch) {
      clearTimeout(loadingWatch.timer);
      loadingWatch = null;
    }
  }

  function startLoadingWatch(videoId) {
    clearLoadingWatch();
    const timer = setTimeout(() => {
      loadingWatch = null;
      if (disposed || !state.isPlaying) return;
      const track = currentTrackOf(state);
      if (!track || track.videoId !== videoId || loadedVideoId !== videoId) return;
      if (active.readyState >= 3 || (!active.paused && !active.ended)) return;
      setStatus('loading', 'Preparing audio… (conversion may be required)', {
        canRetry: true,
      });
      setHint(
        'Still preparing audio. Tracks that need conversion can take a while — tap Retry audio if it stalls.',
      );
    }, loadWatchMs);
    timer?.unref?.();
    loadingWatch = { timer, videoId };
  }

  function quietPause(el) {
    if (!el) return;
    try {
      if (el.paused) return;
    } catch {
      // assume not paused for mock elements
    }
    quietPaused.add(el);
    try {
      el.pause();
    } catch {
      quietPaused.delete(el);
    }
    const timer = setTimeout(() => quietPaused.delete(el), 1000);
    timer?.unref?.();
  }

  function pauseSideEffects({ quiet = true } = {}) {
    if (quiet) quietPause(active);
    guard.stop();
    clearStandby();
    mediaSession?.setPlaybackState?.('paused');
  }

  function pauseStateAt(current, duration) {
    state = setPlaying(state, false);
    state = setCurrentTime(state, current, duration);
  }

  function swapToPreloaded(nextTrack) {
    quietPause(active);
    const oldActive = active;
    active = standby;
    standby = oldActive;
    loadedVideoId = nextTrack.videoId;
    loadedRetry = 0;
    pendingSeekTime = state.currentTime > 0 ? state.currentTime : null;
    preloadState = { videoId: null, url: null, armed: false };
    failureVideoId = null;
    failureCount = 0;
    try {
      active.preload = 'auto';
      active.currentTime = state.currentTime || 0;
    } catch {
      // ignore
    }
    guard.reset(state.currentTime || 0);
  }

  function clearActiveSource() {
    playAttempt += 1;
    clearLoadingWatch();
    pendingSeekTime = null;
    loadedVideoId = null;
    loadedRetry = 0;
    guard.stop();
    try {
      active.removeAttribute?.('src');
      active.load?.();
    } catch {
      // ignore
    }
  }

  function clearStandby() {
    const hadPrepared = preloadState.videoId !== null || hasSource(standby);
    preloadState = { videoId: null, url: null, armed: false };
    if (!hadPrepared) return;
    try {
      standby.removeAttribute?.('src');
      standby.load?.();
    } catch {
      // ignore
    }
  }

  function prepareNext() {
    if (!state.isPlaying) {
      clearStandby();
      return;
    }
    const next =
      state.currentIndex >= 0 && state.currentIndex + 1 < state.queue.length
        ? state.queue[state.currentIndex + 1]
        : null;
    if (!next) {
      clearStandby();
      return;
    }
    const url = streamUrl(next.videoId, { retry: 0 });
    if (
      preloadState.videoId === next.videoId &&
      preloadState.url === url &&
      hasSource(standby)
    ) {
      return;
    }
    preloadState = { videoId: next.videoId, url, armed: false };
    try {
      standby.loop = true;
      standby.preload = 'metadata';
      standby.src = url;
      standby.load?.();
    } catch {
      // Preloading is best effort; a boundary can still load normally.
    }
  }

  function maybeArmPreload(currentTime, duration) {
    if (!state.isPlaying || !preloadState.videoId || preloadState.armed) return;
    if (!(duration > 0) || !hasSource(standby)) return;
    const nextTrack =
      state.currentIndex >= 0 && state.currentIndex + 1 < state.queue.length
        ? state.queue[state.currentIndex + 1]
        : null;
    if (!nextTrack || nextTrack.videoId !== preloadState.videoId) return;
    if (duration - currentTime > armPreloadSeconds) return;
    preloadState.armed = true;
    try {
      standby.preload = 'auto';
      // Fetch the start of the next stream now, not at the track boundary.
      standby.load?.();
    } catch {
      // ignore
    }
  }

  function applyActivePosition(
    target,
    { manual = false, fastSeek = false } = {},
  ) {
    const duration = currentDuration();
    const clamped = clampTime(target, duration);
    if (manual) {
      guard.markManualSeek();
      if (manualSeekTimer) clearTimeout(manualSeekTimer);
      manualSeekTimer = setTimeout(() => {
        manualSeekTimer = null;
        guard.clearManualSeek();
      }, 1500);
      manualSeekTimer?.unref?.();
    }
    try {
      if (fastSeek && typeof active.fastSeek === 'function') {
        active.fastSeek(clamped);
      } else {
        active.currentTime = clamped;
      }
    } catch {
      pendingSeekTime = clamped;
    }
    guard.noteSeek(clamped, duration);
    state = setCurrentTime(state, clamped, duration);
    return clamped;
  }

  function setActiveSource(track, { position = 0, retry = 0 } = {}) {
    const url = streamUrl(track.videoId, { retry });
    const target = clampTime(position, track.duration || 0);
    playAttempt += 1;
    clearLoadingWatch();
    loadedVideoId = track.videoId;
    loadedRetry = retry;
    pendingSeekTime = target > 0 ? target : null;
    guard.reset(target);
    try {
      active.loop = true;
      active.preload = 'auto';
      active.src = url;
      active.load?.();
      if (target > 0) {
        try {
          active.currentTime = target;
        } catch {
          // applied on loadedmetadata
        }
      }
    } catch {
      pendingSeekTime = target > 0 ? target : null;
    }
    setStatus('loading', 'Loading…');
    startLoadingWatch(track.videoId);
  }

  async function startPlayback() {
    const track = currentTrackOf(state);
    if (!track) return false;
    const attempt = ++playAttempt;
    setAudioSessionType(navigatorLike, 'playback');
    try {
      await active.play();
      return true;
    } catch (error) {
      if (attempt !== playAttempt || disposed) return false;
      if (active.error) {
        // The media error event owns retry/skip/stop handling.
        return false;
      }
      if (!state.isPlaying) return false;
      pauseStateAt(
        Number.isFinite(active.currentTime) ? active.currentTime : state.currentTime,
        currentDuration(),
      );
      pauseSideEffects({ quiet: false });
      const blocked = error?.name === 'NotAllowedError';
      setStatus(blocked ? 'paused' : 'error', blocked ? 'Paused' : 'Playback error', {
        canRetry: !blocked,
      });
      setHint(
        blocked
          ? 'Playback was blocked. Tap Play to start.'
          : 'Audio playback failed. Tap Retry audio or check server logs/health.',
      );
      emitStateChange('play-rejected', { persist: true });
      return false;
    }
  }

  function switchToTrackState(
    nextState,
    {
      reason,
      allowPreloadSwap = false,
      forceSeek = false,
      persist = true,
    } = {},
  ) {
    const previousLoadedVideoId = loadedVideoId;
    state = nextState;
    failureVideoId = null;
    failureCount = 0;
    const track = currentTrackOf(state);
    if (!track) {
      playAttempt += 1;
      quietPause(active);
      guard.stop();
      clearActiveSource();
      clearStandby();
      failureVideoId = null;
      failureCount = 0;
      setStatus('idle', 'Idle');
      mediaSession?.setPlaybackState?.('paused');
      emitStateChange(reason, { persist });
      updateTimeCallback(0);
      return Promise.resolve(false);
    }

    const trackChanged =
      previousLoadedVideoId !== track.videoId || !hasSource(active);
    if (!trackChanged) {
      if (
        forceSeek ||
        Math.abs((Number(active.currentTime) || 0) - state.currentTime) > 0.75
      ) {
        applyActivePosition(state.currentTime);
      }
      if (!state.isPlaying) {
        pauseSideEffects();
        setStatus('paused', 'Paused');
      } else {
        setStatus('loading', active.readyState >= 3 ? 'Playing' : 'Connecting…');
      }
      emitStateChange(reason, { persist });
      if (state.isPlaying) {
        prepareNext();
        return startPlayback();
      }
      syncMediaSessionPosition();
      updateTimeCallback();
      return Promise.resolve(false);
    }

    const canSwap =
      allowPreloadSwap &&
      state.isPlaying &&
      preloadState.videoId === track.videoId &&
      hasSource(standby);
    if (canSwap) {
      swapToPreloaded(track);
    } else {
      quietPause(active);
      setActiveSource(track, {
        position: state.currentTime || 0,
        retry: 0,
      });
    }

    if (state.isPlaying) {
      setStatus('loading', canSwap ? 'Playing next…' : 'Loading…');
      emitStateChange(reason, { persist });
      const playback = startPlayback();
      prepareNext();
      return playback;
    }
    pauseSideEffects({ quiet: false });
    clearLoadingWatch();
    setStatus('paused', 'Paused');
    emitStateChange(reason, { persist });
    syncMediaSessionPosition();
    updateTimeCallback();
    return Promise.resolve(false);
  }

  function play() {
    const track = currentTrackOf(state);
    if (!track) return Promise.resolve(false);
    state = setPlaying(state, true);
    if (!hasSource(active) || loadedVideoId !== track.videoId) {
      setActiveSource(track, { position: state.currentTime, retry: 0 });
    }
    setStatus('loading', active.readyState >= 3 ? 'Playing' : 'Connecting…');
    setHint('');
    lastPositionPersistAt = clock();
    emitStateChange('play', { persist: true });
    prepareNext();
    return startPlayback();
  }

  function pause() {
    const track = currentTrackOf(state);
    if (!track) return;
    playAttempt += 1;
    const currentTime = Number.isFinite(active.currentTime)
      ? active.currentTime
      : state.currentTime;
    pauseStateAt(currentTime, currentDuration());
    pauseSideEffects();
    syncMediaSessionPosition();
    setStatus('paused', 'Paused');
    setHint('');
    emitStateChange('pause', { persist: true });
    updateTimeCallback();
  }

  function toggle() {
    if (state.isPlaying) {
      pause();
      return Promise.resolve(false);
    }
    return play();
  }

  function select(index, { autoplay = true } = {}) {
    if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
      return Promise.resolve(false);
    }
    const nextState = selectTrack(state, index, autoplay);
    return switchToTrackState(nextState, {
      reason: 'select',
      allowPreloadSwap: true,
      forceSeek: true,
    });
  }

  function next() {
    const nextState = nextTrack(state, { playing: true });
    if (nextState === state) return Promise.resolve(false);
    return switchToTrackState(nextState, {
      reason: 'next',
      allowPreloadSwap: true,
      forceSeek: true,
    });
  }

  function previous() {
    const nextState = previousTrack(state, { playing: true });
    if (nextState === state) return Promise.resolve(false);
    return switchToTrackState(nextState, {
      reason: 'previous',
      allowPreloadSwap: true,
      forceSeek: true,
    });
  }

  function addTrack(track, { playNext = false, playNow = false } = {}) {
    const clean = normalizeTrack(track);
    if (!clean) return false;
    const previousTrack = currentTrackOf(state);
    const previousIndex = state.currentIndex;
    const wasEmpty = state.queue.length === 0;
    const nextState = addTrackToState(state, clean, { playNext, playNow });
    if (nextState === state) return false;
    const nextTrack = currentTrackOf(nextState);
    const currentChanged =
      wasEmpty ||
      playNow ||
      nextTrack?.videoId !== previousTrack?.videoId ||
      nextState.currentIndex !== previousIndex;
    if (!currentChanged) {
      state = nextState;
      emitStateChange(playNext ? 'add-play-next' : 'add', { persist: true });
      if (state.isPlaying) prepareNext();
      return true;
    }
    void switchToTrackState(nextState, {
      reason: playNow ? 'add-play' : 'add',
      allowPreloadSwap: false,
      forceSeek: playNow,
    });
    return true;
  }

  function addTracks(tracks, { playNow = false } = {}) {
    if (!Array.isArray(tracks) || tracks.length === 0) return false;
    const previousTrack = currentTrackOf(state);
    const wasEmpty = state.queue.length === 0;
    const nextState = addTracksToState(state, tracks, { playNow });
    if (nextState === state) return false;
    const nextTrack = currentTrackOf(nextState);
    const currentChanged =
      wasEmpty ||
      playNow ||
      nextTrack?.videoId !== previousTrack?.videoId ||
      nextState.currentIndex !== state.currentIndex;
    if (!currentChanged) {
      state = nextState;
      emitStateChange('add-collection', { persist: true });
      if (state.isPlaying) prepareNext();
      return true;
    }
    void switchToTrackState(nextState, {
      reason: playNow ? 'add-collection-play' : 'add-collection',
      allowPreloadSwap: false,
      forceSeek: playNow,
    });
    return true;
  }

  function removeTrack(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
      return false;
    }
    const removedCurrent = index === state.currentIndex;
    const nextState = removeTrackFromState(state, index);
    if (nextState === state) return false;
    if (removedCurrent) {
      void switchToTrackState(nextState, {
        reason: 'remove-current',
        allowPreloadSwap: false,
        forceSeek: true,
      });
      return true;
    }
    state = nextState;
    emitStateChange('remove', { persist: true });
    if (state.isPlaying) prepareNext();
    return true;
  }

  function moveTrack(from, to) {
    const nextState = moveTrackInState(state, from, to);
    if (nextState === state) return false;
    state = nextState;
    emitStateChange('move', { persist: true });
    if (state.isPlaying) prepareNext();
    return true;
  }

  function clear() {
    if (state.queue.length === 0 && state.currentIndex < 0) return false;
    const nextState = clearQueueState(state);
    void switchToTrackState(nextState, {
      reason: 'clear',
      allowPreloadSwap: false,
      forceSeek: true,
    });
    return true;
  }

  function seek(seconds, { fastSeek = false } = {}) {
    const track = currentTrackOf(state);
    if (!track) return;
    const duration = currentDuration();
    const target = clampTime(seconds, duration);
    if (!hasSource(active) || loadedVideoId !== track.videoId) {
      state = setCurrentTime(state, target, duration);
      setActiveSource(track, { position: target, retry: 0 });
      emitStateChange('seek', { persist: true });
      updateTimeCallback(duration);
      return;
    }
    const clamped = applyActivePosition(target, { manual: true, fastSeek });
    syncMediaSessionPosition(clamped, duration);
    emitStateChange('seek', { persist: true });
    updateTimeCallback(duration);
  }

  function retry() {
    const track = currentTrackOf(state);
    if (!track) return Promise.resolve(false);
    const position = Number.isFinite(active.currentTime) && active.currentTime > 0
      ? active.currentTime
      : state.currentTime;
    const nextRetry = (loadedRetry || 0) + 1;
    failureVideoId = null;
    failureCount = 0;
    state = setCurrentTime(state, position, currentDuration());
    setActiveSource(track, { position, retry: nextRetry });
    setHint('');
    emitStateChange('retry', { persist: true });
    if (state.isPlaying) {
      prepareNext();
      return startPlayback();
    }
    return Promise.resolve(false);
  }

  function handleStreamError() {
    const track = currentTrackOf(state);
    if (!track || disposed) return;
    if (!hasSource(active)) return;
    clearLoadingWatch();
    const position =
      Number.isFinite(active.currentTime) && active.currentTime > 0
        ? active.currentTime
        : state.currentTime;
    if (failureVideoId !== track.videoId) {
      failureVideoId = track.videoId;
      failureCount = 0;
    }
    failureCount += 1;
    const hasNextTrack = state.currentIndex + 1 < state.queue.length;
    const action = decideStreamErrorAction({
      failures: failureCount,
      maxRetries,
      isPlaying: state.isPlaying,
      hasNextTrack,
    });
    if (action === 'retry') {
      state = setCurrentTime(state, position, currentDuration());
      setActiveSource(track, {
        position,
        retry: (loadedRetry || 0) + 1,
      });
      setStatus('loading', 'Reconnecting…', { canRetry: true });
      setHint('Playback error — retrying this track…');
      emitStateChange('stream-retry', { persist: false });
      if (state.isPlaying) void startPlayback();
      return;
    }
    if (action === 'skip') {
      const nextState = nextTrack(state, { playing: true });
      const nextQueued = currentTrackOf(nextState);
      setHint('Skipping this track after repeated playback errors.');
      void switchToTrackState(nextState, {
        reason: 'stream-error-skip',
        allowPreloadSwap:
          Boolean(nextQueued) && preloadState.videoId === nextQueued.videoId,
      });
      return;
    }
    playAttempt += 1;
    pauseStateAt(position, currentDuration());
    pauseSideEffects();
    setStatus('error', 'Playback error', { canRetry: true });
    setHint(
      'Audio playback failed. Use Retry audio or check server logs/health.',
    );
    emitStateChange('stream-error', { persist: true });
  }

  function handleNaturalEnd(el) {
    if (handlingEnd || disposed) return;
    handlingEnd = true;
    try {
      const previousState = state;
      const nextState = advanceAfterEnd(state);
      const nextTrack = currentTrackOf(nextState);
      const advanced =
        nextState.currentIndex !== previousState.currentIndex &&
        nextTrack !== null &&
        nextState.isPlaying;
      playAttempt += 1;
      clearLoadingWatch();
      quietPause(el);
      guard.stop();
      if (advanced && nextTrack) {
        state = nextState;
        failureVideoId = null;
        failureCount = 0;
        const preparedUrl = streamUrl(nextTrack.videoId, { retry: 0 });
        const canSwap =
          preloadState.videoId === nextTrack.videoId &&
          preloadState.url === preparedUrl &&
          hasSource(standby);
        if (canSwap) {
          swapToPreloaded(nextTrack);
          setStatus('loading', 'Playing next…');
          emitStateChange('track-end', { persist: true });
          // Start the already-prepared element inside this same event so the
          // iOS audio session continues across the track boundary.
          void startPlayback();
          prepareNext();
        } else {
          setStatus('loading', 'Loading…');
          emitStateChange('track-end', { persist: true });
          setActiveSource(nextTrack, { position: 0, retry: 0 });
          const playback = startPlayback();
          prepareNext();
          void playback;
        }
        return;
      }

      // Natural end at the end of the queue: keep the last track selected,
      // rewound and paused.
      state = nextState;
      try {
        if (hasSource(el)) el.currentTime = 0;
      } catch {
        // ignore
      }
      pauseSideEffects({ quiet: false });
      setStatus('paused', 'Paused');
      emitStateChange('queue-end', { persist: true });
      syncMediaSessionPosition(0, currentDuration());
      updateTimeCallback();
    } finally {
      handlingEnd = false;
    }
  }

  function onTimeUpdateEvent(el) {
    if (el !== active || disposed) return;
    const duration = currentDuration(el);
    const current = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    if (guard.observe(current, duration)) {
      handleNaturalEnd(el);
      return;
    }
    state = setCurrentTime(state, current, duration);
    maybeArmPreload(current, duration);
    const now = clock();
    if (
      state.isPlaying &&
      positionPersistIntervalMs > 0 &&
      now - lastPositionPersistAt >= positionPersistIntervalMs
    ) {
      lastPositionPersistAt = now;
      queuePersist();
    }
    if (now - lastTimeNotifyAt >= 200) {
      lastTimeNotifyAt = now;
      syncMediaSessionPosition(current, duration);
      updateTimeCallback(duration);
    }
  }

  function onLoadedMetadataEvent(el) {
    if (el !== active || disposed) return;
    const duration = currentDuration(el);
    if (pendingSeekTime !== null) {
      const target = clampTime(pendingSeekTime, duration);
      pendingSeekTime = null;
      try {
        el.currentTime = target;
      } catch {
        // ignore
      }
      guard.noteSeek(target, duration);
      state = setCurrentTime(state, target, duration);
    }
    syncMediaSessionPosition(state.currentTime, duration);
    updateTimeCallback(duration);
  }

  function onPlayingEvent(el) {
    if (el !== active || disposed) return;
    clearLoadingWatch();
    failureVideoId = null;
    failureCount = 0;
    setHint('');
    const duration = currentDuration(el);
    const currentTime = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    state = setCurrentTime(state, currentTime, duration);
    if (!state.isPlaying) {
      state = setPlaying(state, true);
      emitStateChange('playing', { persist: true });
    } else {
      onStateChange(getState(), { reason: 'playing' });
    }
    setAudioSessionType(navigatorLike, 'playback');
    mediaSession?.setPlaybackState?.('playing');
    registerMediaSessionHandlers();
    syncMediaSessionMetadata();
    syncMediaSessionPosition(currentTime, duration);
    guard.start(currentTime, duration);
    lastPositionPersistAt = clock();
    setStatus('playing', 'Playing');
    prepareNext();
    updateTimeCallback(duration);
  }

  function onPlayEvent(el) {
    if (el !== active || disposed) return;
    if (!state.isPlaying) {
      state = setPlaying(state, true);
      emitStateChange('play-event', { persist: true });
    }
  }

  function onPauseEvent(el) {
    if (quietPaused.has(el)) {
      quietPaused.delete(el);
      return;
    }
    if (el !== active || disposed) return;
    if (!state.isPlaying) return;
    // External pause (call, Siri, route change, Control Center): never
    // auto-resume; show a clear paused state and let the user resume.
    const duration = currentDuration(el);
    const current = Number.isFinite(el.currentTime) ? el.currentTime : state.currentTime;
    pauseStateAt(current, duration);
    pauseSideEffects({ quiet: false });
    setStatus('paused', 'Paused');
    emitStateChange('interrupted', { persist: true });
    syncMediaSessionPosition(current, duration);
    updateTimeCallback(duration);
  }

  function onEndedEvent(el) {
    if (el !== active || disposed) return;
    // With loop=true this normally does not fire; kept as a fallback.
    handleNaturalEnd(el);
  }

  function onCanPlayEvent(el) {
    if (el !== active || disposed) return;
    clearLoadingWatch();
    if (status.state === 'loading') {
      setStatus(
        state.isPlaying ? (el.paused ? 'loading' : 'playing') : 'paused',
        state.isPlaying ? (el.paused ? 'Ready' : 'Playing') : 'Paused',
      );
    }
    if (hintText.startsWith('Still preparing audio')) setHint('');
    updateTimeCallback();
  }

  function onWaitingEvent(el) {
    if (el !== active || disposed || !state.isPlaying) return;
    setStatus('loading', 'Buffering…');
  }

  function onErrorEvent(el) {
    if (el !== active || disposed) return;
    handleStreamError();
  }

  function attachElement(el) {
    el.addEventListener('timeupdate', () => onTimeUpdateEvent(el));
    el.addEventListener('loadedmetadata', () => onLoadedMetadataEvent(el));
    el.addEventListener('durationchange', () => onLoadedMetadataEvent(el));
    el.addEventListener('playing', () => onPlayingEvent(el));
    el.addEventListener('play', () => onPlayEvent(el));
    el.addEventListener('pause', () => onPauseEvent(el));
    el.addEventListener('ended', () => onEndedEvent(el));
    el.addEventListener('canplay', () => onCanPlayEvent(el));
    el.addEventListener('waiting', () => onWaitingEvent(el));
    el.addEventListener('stalled', () => onWaitingEvent(el));
    el.addEventListener('error', () => onErrorEvent(el));
  }

  configureAudioElement(active);
  configureAudioElement(standby);
  attachElement(active);
  attachElement(standby);

  function getState() {
    return state;
  }

  /**
   * Apply a server/SSE snapshot only when it is safe: ignored while playing or
   * while local edits are unacknowledged. Cold snapshots always load paused.
   */
  function applyServerSnapshot(serverState) {
    const result = reconcileServerState(state, serverState, {
      dirty,
      lastServerUpdatedAt,
    });
    if (!result.adopted) {
      if (result.reason === 'unchanged' && typeof serverState?.updatedAt === 'string') {
        const nextTime = Date.parse(serverState.updatedAt);
        const lastTime = Date.parse(lastServerUpdatedAt ?? '');
        if (Number.isFinite(nextTime) && (!Number.isFinite(lastTime) || nextTime >= lastTime)) {
          lastServerUpdatedAt = serverState.updatedAt;
        }
      }
      return { adopted: false, reason: result.reason };
    }
    state = result.state;
    if (typeof serverState?.updatedAt === 'string') {
      lastServerUpdatedAt = serverState.updatedAt;
    }
    dirty = false;
    failureVideoId = null;
    failureCount = 0;
    pendingSeekTime = null;
    const track = currentTrackOf(state);
    if (!track) {
      playAttempt += 1;
      quietPause(active);
      clearActiveSource();
      clearStandby();
      setStatus('idle', 'Idle');
      mediaSession?.setPlaybackState?.('paused');
      emitStateChange('server-snapshot', { persist: false });
      updateTimeCallback(0);
      return { adopted: true, reason: 'adopted' };
    }
    pauseSideEffects({ quiet: !active.paused });
    setStatus('paused', 'Paused');
    if (
      loadedVideoId === track.videoId &&
      hasSource(active) &&
      Math.abs((Number(active.currentTime) || 0) - state.currentTime) <= 0.75
    ) {
      // Same already-loaded track; no source change needed.
    } else if (loadedVideoId === track.videoId && hasSource(active)) {
      applyActivePosition(state.currentTime);
    } else {
      setActiveSource(track, { position: state.currentTime, retry: 0 });
    }
    emitStateChange('server-snapshot', { persist: false });
    syncMediaSessionPosition();
    updateTimeCallback();
    return { adopted: true, reason: 'adopted' };
  }

  /**
   * Cheap foreground reconciliation from the real audio element. This never
   * auto-resumes playback: if an interruption paused audio while the page was
   * suspended, the visible state becomes paused and waits for the user.
   */
  function reconcileFromAudio() {
    if (disposed) return;
    const track = currentTrackOf(state);
    if (!track) return;
    const duration = currentDuration();
    const current = Number.isFinite(active.currentTime)
      ? active.currentTime
      : state.currentTime;
    if (hasSource(active) && active.error) {
      handleStreamError();
      return;
    }
    if (active.paused && state.isPlaying) {
      pauseStateAt(current, duration);
      pauseSideEffects({ quiet: false });
      setStatus('paused', 'Paused');
      emitStateChange('foreground-reconcile', { persist: true });
      updateTimeCallback(duration);
      return;
    }
    if (!active.paused && !state.isPlaying) {
      state = setPlaying(state, true);
      state = setCurrentTime(state, current, duration);
      mediaSession?.setPlaybackState?.('playing');
      setStatus('playing', 'Playing');
      emitStateChange('foreground-reconcile', { persist: true });
      updateTimeCallback(duration);
      return;
    }
    if (Math.abs(current - state.currentTime) > 0.5) {
      state = setCurrentTime(state, current, duration);
      updateTimeCallback(duration);
    }
  }

  function persistSnapshot() {
    if (disposed) return;
    if (state.queue.length === 0 && state.currentIndex < 0) return;
    queuePersist();
  }

  function acknowledgePersist(revision, serverState) {
    if (typeof serverState?.updatedAt === 'string') {
      lastServerUpdatedAt = serverState.updatedAt;
    }
    if (Number.isInteger(revision) && revision >= localRevision) {
      dirty = false;
    }
  }

  function getSyncStatus() {
    return { dirty, localRevision, lastServerUpdatedAt };
  }

  function dispose() {
    disposed = true;
    playAttempt += 1;
    clearLoadingWatch();
    if (manualSeekTimer) clearTimeout(manualSeekTimer);
    quietPaused.clear();
  }

  return {
    getState,
    getCurrentTrack: () => currentTrackOf(state),
    getDuration: () => currentDuration(),
    getStatus: () => ({ ...status }),
    getHint: () => hintText,
    getSyncStatus,
    applyServerSnapshot,
    reconcileFromAudio,
    persistSnapshot,
    acknowledgePersist,
    play,
    pause,
    toggle,
    select,
    next,
    previous,
    addTrack,
    addTracks,
    removeTrack,
    moveTrack,
    clear,
    seek,
    retry,
    dispose,
  };
}
