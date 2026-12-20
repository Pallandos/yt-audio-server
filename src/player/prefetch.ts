import { errorMessage } from '../errors.js';
import { logger } from '../util/logger.js';
import type { StreamService } from '../youtube/stream.js';

import type { SessionStore } from './session.js';

export interface NextTrackPrefetchHandle {
  dispose: () => void;
}

/**
 * Prepares only the track that would play next, and only while playback is
 * active. Preparing resolves metadata and the stream URL; it never requests
 * audio bytes. Any queue or playback change cancels the pending preparation.
 */
export function attachNextTrackPrefetch(
  session: SessionStore,
  stream: Pick<StreamService, 'prepare'>,
  options: { createAbortController?: () => AbortController } = {},
): NextTrackPrefetchHandle {
  const createAbortController =
    options.createAbortController ?? (() => new AbortController());
  let controller: AbortController | null = null;
  let targetVideoId: string | null = null;
  let disposed = false;

  const cancel = () => {
    if (controller) {
      try {
        controller.abort();
      } catch {
        // ignore double-abort races
      }
      controller = null;
    }
    targetVideoId = null;
  };

  const update = () => {
    if (disposed) return;
    const state = session.getState();
    const next =
      state.isPlaying &&
      state.currentIndex >= 0 &&
      state.currentIndex + 1 < state.queue.length
        ? state.queue[state.currentIndex + 1]
        : undefined;
    const nextId = next?.videoId ?? null;

    if (nextId !== null && nextId === targetVideoId) {
      if (controller && !controller.signal.aborted) return;
      return;
    }

    cancel();
    if (!nextId) return;

    const nextController = createAbortController();
    controller = nextController;
    targetVideoId = nextId;
    void Promise.resolve(
      stream.prepare(nextId, nextController.signal),
    ).catch((error: unknown) => {
      if (nextController.signal.aborted) return;
      logger.debug('Next track preparation failed', {
        videoId: nextId,
        error: errorMessage(error),
      });
    });
  };

  const onChange = () => update();
  session.on('change', onChange);
  update();

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      session.off('change', onChange);
      cancel();
    },
  };
}
