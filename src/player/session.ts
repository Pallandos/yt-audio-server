import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import type { PersistedState, PlayerState, Track } from './types.js';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_RE.test(value);
}

export class SessionStore extends EventEmitter {
  #state: PlayerState;
  readonly #stateFile: string;

  constructor(stateFile: string) {
    super();
    this.#stateFile = stateFile;
    this.#state = {
      queue: [],
      currentIndex: -1,
      isPlaying: false,
      updatedAt: new Date().toISOString(),
    };
    this.#load();
  }

  #load() {
    if (!existsSync(this.#stateFile)) return;

    try {
      const parsed = JSON.parse(
        readFileSync(this.#stateFile, 'utf8'),
      ) as Partial<PersistedState>;
      if (!Array.isArray(parsed.queue)) return;

      const queue = parsed.queue.filter(
        (track): track is Track =>
          Boolean(track) &&
          isValidVideoId(track.videoId) &&
          typeof track.title === 'string' &&
          Array.isArray(track.artists) &&
          typeof track.duration === 'number',
      );
      const rawIndex =
        typeof parsed.currentIndex === 'number' ? parsed.currentIndex : -1;
      const currentIndex =
        queue.length === 0
          ? -1
          : Math.min(Math.max(rawIndex, 0), queue.length - 1);

      this.#state = {
        queue,
        currentIndex,
        isPlaying: false,
        updatedAt: new Date().toISOString(),
      };
    } catch (error) {
      console.warn(
        `[session] Could not load ${this.#stateFile}, starting empty: ${(error as Error).message}`,
      );
    }
  }

  #persist() {
    try {
      mkdirSync(dirname(this.#stateFile), { recursive: true });
      const payload: PersistedState = {
        queue: this.#state.queue,
        currentIndex: this.#state.currentIndex,
      };
      const tmp = `${this.#stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.#stateFile);
    } catch (error) {
      console.warn(
        `[session] Failed to persist state: ${(error as Error).message}`,
      );
    }
  }

  #changed() {
    this.#state.updatedAt = new Date().toISOString();
    this.#persist();
    this.emit('change', this.getState());
  }

  getState(): PlayerState {
    return {
      queue: this.#state.queue.map((track) => ({
        ...track,
        artists: [...track.artists],
      })),
      currentIndex: this.#state.currentIndex,
      isPlaying: this.#state.isPlaying,
      updatedAt: this.#state.updatedAt,
    };
  }

  getCurrentTrack(): Track | undefined {
    if (
      this.#state.currentIndex < 0 ||
      this.#state.currentIndex >= this.#state.queue.length
    ) {
      return undefined;
    }
    return this.#state.queue[this.#state.currentIndex];
  }

  addTrack(track: Track, options?: { playNext?: boolean }): PlayerState {
    const clean: Track = {
      videoId: track.videoId,
      title: track.title,
      artists: track.artists.length > 0 ? track.artists : ['Unknown artist'],
      album: track.album ?? null,
      duration: Math.max(0, Math.round(track.duration || 0)),
      thumbnail: track.thumbnail ?? null,
    };

    const wasEmpty = this.#state.queue.length === 0;
    if (options?.playNext && this.#state.currentIndex >= 0) {
      this.#state.queue.splice(this.#state.currentIndex + 1, 0, clean);
    } else {
      this.#state.queue.push(clean);
    }

    if (wasEmpty) {
      this.#state.currentIndex = 0;
    }

    this.#changed();
    return this.getState();
  }

  removeAt(index: number): PlayerState {
    if (!Number.isInteger(index) || index < 0 || index >= this.#state.queue.length) {
      throw new RangeError('Queue index out of range');
    }

    this.#state.queue.splice(index, 1);

    if (this.#state.queue.length === 0) {
      this.#state.currentIndex = -1;
      this.#state.isPlaying = false;
    } else if (index < this.#state.currentIndex) {
      this.#state.currentIndex -= 1;
    } else if (index === this.#state.currentIndex) {
      this.#state.currentIndex = Math.min(
        this.#state.currentIndex,
        this.#state.queue.length - 1,
      );
      this.#state.isPlaying = false;
    }

    this.#changed();
    return this.getState();
  }

  move(from: number, to: number): PlayerState {
    const length = this.#state.queue.length;
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      throw new RangeError('Queue indices must be integers');
    }
    if (from < 0 || from >= length || to < 0 || to >= length) {
      throw new RangeError('Queue index out of range');
    }
    if (from === to) return this.getState();

    const currentTrack = this.#state.queue[this.#state.currentIndex];
    const [item] = this.#state.queue.splice(from, 1);
    this.#state.queue.splice(to, 0, item!);

    if (currentTrack) {
      const newIndex = this.#state.queue.indexOf(currentTrack);
      if (newIndex >= 0) this.#state.currentIndex = newIndex;
    }

    this.#changed();
    return this.getState();
  }

  select(index: number, playing = true): PlayerState {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= this.#state.queue.length
    ) {
      throw new RangeError('Queue index out of range');
    }
    this.#state.currentIndex = index;
    this.#state.isPlaying = playing;
    this.#changed();
    return this.getState();
  }

  setPlaying(isPlaying: boolean): PlayerState {
    if (this.#state.queue.length === 0) {
      this.#state.isPlaying = false;
    } else {
      this.#state.isPlaying = isPlaying;
    }
    this.#changed();
    return this.getState();
  }

  next(playing = true): PlayerState {
    if (this.#state.queue.length === 0) return this.getState();

    if (this.#state.currentIndex < this.#state.queue.length - 1) {
      this.#state.currentIndex += 1;
      this.#state.isPlaying = playing;
    } else {
      this.#state.isPlaying = false;
    }
    this.#changed();
    return this.getState();
  }

  previous(playing = true): PlayerState {
    if (this.#state.queue.length === 0) return this.getState();

    if (this.#state.currentIndex > 0) {
      this.#state.currentIndex -= 1;
      this.#state.isPlaying = playing;
    }
    this.#changed();
    return this.getState();
  }

  clear(): PlayerState {
    this.#state.queue = [];
    this.#state.currentIndex = -1;
    this.#state.isPlaying = false;
    this.#changed();
    return this.getState();
  }
}
