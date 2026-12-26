/**
 * Isolated iOS loop-and-advance guard.
 *
 * WebKit can close the audio session when an HTMLAudioElement reaches its
 * natural end while the page is locked. To keep the session alive the active
 * element is kept looping; this guard recognizes the loop wrap back to the
 * start so the player can pause, switch to the prepared next track and call
 * play() in that same event. Manual seeks back to 0 are marked explicitly and
 * never mistaken for a track wrap.
 *
 * Replace this module if WebKit's background audio behaviour changes.
 */

export function createLoopAdvanceGuard(options = {}) {
  const nearEndSeconds = Number(options.nearEndSeconds ?? 2);
  const restartSeconds = Number(options.restartSeconds ?? 0.75);
  const wrapToleranceMs = Number(options.wrapToleranceMs ?? 1500);
  const now = options.now ?? (() => Date.now());

  let previousTime = 0;
  let manualSeek = false;
  let expectedWrapAtMs = null;
  let active = false;

  function scheduleFrom(currentTime, duration) {
    const current = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
    const dur = Number(duration);
    if (Number.isFinite(dur) && dur > 0) {
      expectedWrapAtMs = now() + Math.max(0, dur - current) * 1000;
    } else {
      expectedWrapAtMs = null;
    }
  }

  return {
    reset(time = 0) {
      previousTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      manualSeek = false;
      expectedWrapAtMs = null;
      active = false;
    },

    /** Call when playback actually starts (play event / playing event). */
    start(currentTime = 0, duration = 0) {
      active = true;
      previousTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      manualSeek = false;
      scheduleFrom(previousTime, duration);
    },

    /** Call before applying a user or Media Session seek. */
    markManualSeek() {
      manualSeek = true;
    },

    clearManualSeek() {
      manualSeek = false;
    },

    /** Call after a programmatic/loadedmetadata seek completes. */
    noteSeek(time, duration) {
      previousTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      scheduleFrom(previousTime, duration);
    },

    stop() {
      active = false;
      expectedWrapAtMs = null;
    },

    /**
     * Observe a timeupdate. Returns true when the current time wrapped from
     * the end of the track back to the start without a manual seek.
     */
    observe(currentTime, duration) {
      const current = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      const previous = previousTime;
      previousTime = current;
      if (!active) return false;
      const dur = Number(duration);
      if (!Number.isFinite(dur) || dur <= 0) {
        expectedWrapAtMs = null;
        return false;
      }
      if (manualSeek) {
        manualSeek = false;
        scheduleFrom(current, dur);
        return false;
      }
      const nowMs = now();
      const nearStart = current <= restartSeconds;
      const nearEnd =
        previous > restartSeconds &&
        previous >= Math.max(0, dur - nearEndSeconds);
      const clockDue =
        expectedWrapAtMs !== null &&
        nowMs >= expectedWrapAtMs - wrapToleranceMs;
      const wrappedBack = current + 0.05 < previous;
      const classicWrap =
        nearStart && previous > restartSeconds && (nearEnd || clockDue);
      // If background throttling delivers the first post-wrap timeupdate
      // several seconds into the looped track, the start window has passed;
      // the wall clock being due plus a backwards time jump still identifies
      // the wrap so the track advances instead of looping again.
      const delayedClockWrap =
        clockDue && previous > restartSeconds && wrappedBack;
      if (classicWrap || delayedClockWrap) {
        active = false;
        expectedWrapAtMs = null;
        return true;
      }
      scheduleFrom(current, dur);
      return false;
    },

    snapshot() {
      return { previousTime, manualSeek, active };
    },
  };
}
