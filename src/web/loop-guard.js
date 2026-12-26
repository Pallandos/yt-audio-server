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
  let manualSeekTarget = null;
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
      manualSeekTarget = null;
      expectedWrapAtMs = null;
      active = false;
    },

    /** Call when playback actually starts (play event / playing event). */
    start(currentTime = 0, duration = 0) {
      active = true;
      previousTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      manualSeek = false;
      manualSeekTarget = null;
      scheduleFrom(previousTime, duration);
    },

    /** Call before applying a user or Media Session seek. */
    markManualSeek() {
      manualSeek = true;
      manualSeekTarget = null;
    },

    clearManualSeek() {
      manualSeek = false;
      manualSeekTarget = null;
    },

    /** Call after a programmatic/loadedmetadata seek completes. */
    noteSeek(time, duration) {
      previousTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      if (manualSeek) manualSeekTarget = previousTime;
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
      const wrappedBack = current + 0.05 < previous;
      if (manualSeek) {
        manualSeek = false;
        const target = manualSeekTarget;
        manualSeekTarget = null;
        const targetNearEnd =
          target !== null &&
          target > restartSeconds &&
          target >= Math.max(0, dur - nearEndSeconds);
        // A seek into the last moments of a track can wrap before the next
        // timeupdate arrives; treat that backwards jump as a genuine wrap
        // rather than swallowing it as the manual seek itself.
        if (targetNearEnd && wrappedBack) {
          active = false;
          expectedWrapAtMs = null;
          return true;
        }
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
      // Any non-manual backwards jump from beyond the start window is the loop
      // wrap. This also covers throttled delivery where the first post-wrap
      // timeupdate arrives seconds into the repeated track, or a late
      // pre-wrap update shifted the wall-clock estimate.
      const backwardsWrap = previous > restartSeconds && wrappedBack;
      const classicWrap =
        nearStart && previous > restartSeconds && (nearEnd || clockDue);
      if (backwardsWrap || classicWrap) {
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
