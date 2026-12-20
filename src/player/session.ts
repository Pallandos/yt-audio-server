import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { logger } from '../util/logger.js';
import {
  persistedStateSchema,
  storedTrackSchema,
  VIDEO_ID_RE,
} from '../validation.js';

import type { PlayerState, Track } from './types.js';

export const STATE_SCHEMA_VERSION = 1;

export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_RE.test(value);
}

export function isValidTrack(value: unknown): value is Track {
  return storedTrackSchema.safeParse(value).success;
}

export function normalizeTrack(track: Track): Track {
  const parsed = storedTrackSchema.safeParse(track);
  if (parsed.success) return parsed.data;
  return {
    videoId: track.videoId,
    title: track.title,
    artists: track.artists.length > 0 ? track.artists : ['Unknown artist'],
    album: track.album ?? null,
    duration: Math.max(0, Math.round(track.duration || 0)),
    thumbnail: track.thumbnail ?? null,
  };
}

export interface SessionStoreOptions {
  /** Legacy JSON snapshot path to migrate once. */
  legacyJsonPath?: string;
}

interface ResolvedStatePaths {
  dbPath: string;
  legacyPath?: string;
}

export function resolveStatePaths(
  statePath: string,
  legacyJsonPath?: string,
): ResolvedStatePaths {
  const lower = statePath.toLowerCase();
  if (lower.endsWith('.sqlite') || lower.endsWith('.db')) {
    return {
      dbPath: statePath,
      legacyPath:
        legacyJsonPath ??
        statePath.replace(/\.(?:sqlite|db)$/i, '.json'),
    };
  }
  if (legacyJsonPath) {
    return { dbPath: statePath, legacyPath: legacyJsonPath };
  }
  // Backwards-compatible constructor: SessionStore(".../state.json").
  const dbPath = statePath.replace(/\.json$/i, '.sqlite');
  return {
    dbPath: dbPath === statePath ? `${statePath}.sqlite` : dbPath,
    legacyPath: statePath,
  };
}

export class SessionStore extends EventEmitter {
  #state: PlayerState;
  readonly #dbPath: string;
  readonly #legacyPath?: string;
  #db: DatabaseSync | null = null;
  #stmtSelectState: StatementSync | null = null;
  #stmtSelectQueue: StatementSync | null = null;
  #stmtDeleteQueue: StatementSync | null = null;
  #stmtInsertQueue: StatementSync | null = null;
  #stmtUpsertState: StatementSync | null = null;
  #closed = false;

  constructor(statePath: string, options: SessionStoreOptions = {}) {
    super();
    const paths = resolveStatePaths(statePath, options.legacyJsonPath);
    this.#dbPath = paths.dbPath;
    this.#legacyPath = paths.legacyPath;
    this.#state = this.#emptyState();

    const opened = this.#openDatabase();
    if (opened) {
      this.#loadFromDatabase();
      this.#migrateLegacySnapshot();
    }
  }

  #emptyState(): PlayerState {
    return {
      queue: [],
      currentIndex: -1,
      isPlaying: false,
      updatedAt: new Date().toISOString(),
    };
  }

  #openDatabase(): boolean {
    try {
      mkdirSync(dirname(this.#dbPath), { recursive: true });
      this.#db = new DatabaseSync(this.#dbPath);
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          schema_version INTEGER NOT NULL,
          current_index INTEGER NOT NULL,
          is_playing INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS queue_items (
          position INTEGER PRIMARY KEY,
          track_json TEXT NOT NULL
        );
      `);
      this.#prepareStatements();
      this.#checkSchemaVersion();
      return true;
    } catch (error) {
      logger.warn('Could not open state database, recovering with a fresh store', {
        path: this.#dbPath,
        error: (error as Error).message,
      });
      this.#recoverCorruptDatabase();
      return this.#db !== null;
    }
  }

  #prepareStatements(): void {
    const db = this.#db!;
    this.#stmtSelectState = db.prepare(
      'SELECT current_index, updated_at FROM state WHERE id = 1',
    );
    this.#stmtSelectQueue = db.prepare(
      'SELECT track_json FROM queue_items ORDER BY position ASC',
    );
    this.#stmtDeleteQueue = db.prepare('DELETE FROM queue_items');
    this.#stmtInsertQueue = db.prepare(
      'INSERT INTO queue_items (position, track_json) VALUES (?, ?)',
    );
    this.#stmtUpsertState = db.prepare(`
      INSERT INTO state (id, schema_version, current_index, is_playing, updated_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        schema_version = excluded.schema_version,
        current_index = excluded.current_index,
        is_playing = excluded.is_playing,
        updated_at = excluded.updated_at
    `);
  }

  #checkSchemaVersion(): void {
    const db = this.#db!;
    const existing = db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('schema_version') as { value?: string } | undefined;
    if (!existing) {
      db.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run('schema_version', String(STATE_SCHEMA_VERSION));
      return;
    }
    const version = Number(existing.value);
    if (!Number.isInteger(version) || version <= 0) {
      logger.warn('State database has an invalid schema version, rewriting it', {
        value: existing.value,
      });
      db.prepare(
        'UPDATE meta SET value = ? WHERE key = ?',
      ).run(String(STATE_SCHEMA_VERSION), 'schema_version');
      return;
    }
    if (version > STATE_SCHEMA_VERSION) {
      throw new Error(
        `State database schema version ${version} is newer than supported ${STATE_SCHEMA_VERSION}`,
      );
    }
    if (version < STATE_SCHEMA_VERSION) {
      logger.info('Upgrading state database schema', {
        from: version,
        to: STATE_SCHEMA_VERSION,
      });
      db.prepare(
        'UPDATE meta SET value = ? WHERE key = ?',
      ).run(String(STATE_SCHEMA_VERSION), 'schema_version');
    }
  }

  #recoverCorruptDatabase(): void {
    try {
      this.#db?.close();
    } catch {
      // ignore close errors on a corrupt handle
    }
    this.#db = null;
    this.#stmtSelectState = null;
    this.#stmtSelectQueue = null;
    this.#stmtDeleteQueue = null;
    this.#stmtInsertQueue = null;
    this.#stmtUpsertState = null;

    const stamp = Date.now();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${this.#dbPath}${suffix}`;
      if (!existsSync(file)) continue;
      try {
        renameSync(file, `${file}.corrupt-${stamp}`);
      } catch {
        try {
          rmSync(file, { force: true });
        } catch {
          // best effort
        }
      }
    }

    try {
      this.#db = new DatabaseSync(this.#dbPath);
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          schema_version INTEGER NOT NULL,
          current_index INTEGER NOT NULL,
          is_playing INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS queue_items (
          position INTEGER PRIMARY KEY,
          track_json TEXT NOT NULL
        );
      `);
      this.#prepareStatements();
      this.#checkSchemaVersion();
    } catch (error) {
      logger.error('Could not create a fresh state database', {
        path: this.#dbPath,
        error: (error as Error).message,
      });
      this.#db = null;
    }
  }

  #loadFromDatabase(): void {
    if (!this.#db || !this.#stmtSelectState || !this.#stmtSelectQueue) return;
    try {
      const row = this.#stmtSelectState.get() as
        | { current_index?: number; updated_at?: string }
        | undefined;
      if (!row) return;

      const queueRows = this.#stmtSelectQueue.all() as { track_json?: string }[];
      const queue: Track[] = [];
      for (const queueRow of queueRows) {
        try {
          const raw = JSON.parse(queueRow.track_json ?? '');
          const parsed = storedTrackSchema.safeParse(raw);
          if (parsed.success) queue.push(parsed.data);
        } catch {
          // Skip an unreadable individual row but keep the rest of the queue.
        }
      }

      const rawIndex =
        typeof row.current_index === 'number' ? row.current_index : -1;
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
      logger.warn('Could not load state from database, starting empty', {
        path: this.#dbPath,
        error: (error as Error).message,
      });
      this.#state = this.#emptyState();
    }
  }

  #migrateLegacySnapshot(): void {
    const legacyPath = this.#legacyPath;
    if (!legacyPath || !existsSync(legacyPath)) return;
    // Only migrate into a database that has no persisted state row yet.
    if (this.#stmtSelectState?.get()) return;

    try {
      const raw = JSON.parse(readFileSync(legacyPath, 'utf8')) as unknown;
      const parsed = persistedStateSchema.parse(raw);
      const queue: Track[] = [];
      for (const item of parsed.queue) {
        const track = storedTrackSchema.safeParse(item);
        if (track.success) queue.push(track.data);
      }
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
      this.#persist();
      try {
        renameSync(legacyPath, `${legacyPath}.migrated`);
      } catch {
        // Leaving the old snapshot in place is harmless; the DB now has state.
      }
      logger.info('Migrated legacy JSON state snapshot into SQLite', {
        legacyPath,
        tracks: queue.length,
      });
    } catch (error) {
      logger.warn('Could not migrate legacy JSON state snapshot', {
        legacyPath,
        error: (error as Error).message,
      });
      try {
        renameSync(legacyPath, `${legacyPath}.corrupt-${Date.now()}`);
      } catch {
        // ignore
      }
    }
  }

  #persist(): void {
    const db = this.#db;
    if (!db || this.#closed) return;
    if (
      !this.#stmtDeleteQueue ||
      !this.#stmtInsertQueue ||
      !this.#stmtUpsertState
    ) {
      return;
    }

    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        this.#stmtDeleteQueue.run();
        this.#state.queue.forEach((track, index) => {
          this.#stmtInsertQueue!.run(index, JSON.stringify(track));
        });
        this.#stmtUpsertState!.run(
          STATE_SCHEMA_VERSION,
          this.#state.currentIndex,
          this.#state.isPlaying ? 1 : 0,
          this.#state.updatedAt,
        );
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // transaction may already be rolled back
        }
        throw error;
      }
    } catch (error) {
      logger.warn('Failed to persist state', {
        error: (error as Error).message,
      });
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db?.close();
    } catch {
      // ignore
    }
    this.#db = null;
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
    const clean = normalizeTrack(track);
    if (!isValidVideoId(clean.videoId)) {
      throw new RangeError('Invalid videoId');
    }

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
