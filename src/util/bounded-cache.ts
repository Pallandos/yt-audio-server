export interface BoundedTtlCacheOptions<K, V> {
  maxEntries: number;
  /** Entry lifetime in milliseconds. 0 expires immediately; negative means no TTL. */
  ttlMs: number;
  now?: () => number;
  onEvict?: (key: K, value: V) => void;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

/**
 * Small LRU + TTL cache used for in-memory maps that would otherwise grow for
 * the lifetime of a long listening session. Reads refresh recency so hot
 * entries survive pruning; expired entries are removed lazily and by prune().
 */
export class BoundedTtlCache<K, V> {
  readonly #entries = new Map<K, CacheEntry<V>>();
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #onEvict?: (key: K, value: V) => void;

  constructor(options: BoundedTtlCacheOptions<K, V>) {
    this.#maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.#ttlMs = options.ttlMs;
    this.#now = options.now ?? (() => Date.now());
    this.#onEvict = options.onEvict;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: K): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (this.#isExpired(entry)) {
      this.#entries.delete(key);
      this.#onEvict?.(key, entry.value);
      return undefined;
    }
    // Refresh LRU recency.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V): void {
    if (this.#maxEntries === 0) {
      this.#onEvict?.(key, value);
      return;
    }
    this.#entries.delete(key);
    const now = this.#now();
    this.#entries.set(key, {
      value,
      expiresAt: this.#ttlMs >= 0 ? now + this.#ttlMs : Number.POSITIVE_INFINITY,
    });
    this.#trim();
  }

  delete(key: K): boolean {
    const entry = this.#entries.get(key);
    if (!entry) return false;
    this.#entries.delete(key);
    this.#onEvict?.(key, entry.value);
    return true;
  }

  clear(): void {
    for (const [key, entry] of this.#entries) {
      this.#onEvict?.(key, entry.value);
    }
    this.#entries.clear();
  }

  /** Remove expired entries and enforce the maximum size. */
  prune(): number {
    const now = this.#now();
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (this.#ttlMs >= 0 && now >= entry.expiresAt) {
        this.#entries.delete(key);
        this.#onEvict?.(key, entry.value);
        removed += 1;
      }
    }
    removed += this.#trim();
    return removed;
  }

  #isExpired(entry: CacheEntry<V>): boolean {
    return this.#ttlMs >= 0 && this.#now() >= entry.expiresAt;
  }

  #trim(): number {
    let removed = 0;
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      const entry = this.#entries.get(oldest);
      this.#entries.delete(oldest);
      if (entry) this.#onEvict?.(oldest, entry.value);
      removed += 1;
    }
    return removed;
  }
}
