import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export interface CacheFileInfo {
  name: string;
  size: number;
  mtimeMs: number;
}

export interface CacheEvictionOptions {
  maxBytes: number;
  maxAgeMs: number;
  now?: number;
}

export interface CacheEvictionPlan {
  removeExpired: string[];
  removeOversize: string[];
  remainingBytes: number;
}

/**
 * Pure eviction planner: remove files older than maxAgeMs, then remove the
 * oldest files until the total size is within maxBytes.
 */
export function planCacheEviction(
  files: CacheFileInfo[],
  options: CacheEvictionOptions,
): CacheEvictionPlan {
  const now = options.now ?? Date.now();
  const removeExpired = new Set<string>();
  const remaining: CacheFileInfo[] = [];

  for (const file of files) {
    if (
      options.maxAgeMs > 0 &&
      now - file.mtimeMs > options.maxAgeMs
    ) {
      removeExpired.add(file.name);
    } else {
      remaining.push(file);
    }
  }

  let totalBytes = remaining.reduce((sum, file) => sum + file.size, 0);
  remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const removeOversize: string[] = [];

  if (options.maxBytes > 0) {
    for (const file of remaining) {
      if (totalBytes <= options.maxBytes) break;
      removeOversize.push(file.name);
      totalBytes -= file.size;
    }
  }

  return {
    removeExpired: [...removeExpired],
    removeOversize,
    remainingBytes: Math.max(0, totalBytes),
  };
}

export interface PruneCacheResult {
  removed: number;
  bytesFreed: number;
}

export function pruneCacheDir(
  cacheDir: string,
  options: CacheEvictionOptions,
): PruneCacheResult {
  if (!existsSync(cacheDir)) return { removed: 0, bytesFreed: 0 };

  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return { removed: 0, bytesFreed: 0 };
  }

  const cacheFiles: CacheFileInfo[] = [];
  const staleTempFiles: string[] = [];
  const now = options.now ?? Date.now();

  for (const name of entries) {
    const fullPath = join(cacheDir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) continue;
      if (name.endsWith('.mp3')) {
        cacheFiles.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
      } else if (
        (name.endsWith('.part') || name.endsWith('.input')) &&
        now - stat.mtimeMs > 60 * 60 * 1000
      ) {
        staleTempFiles.push(name);
      }
    } catch {
      // file disappeared between readdir and stat
    }
  }

  const plan = planCacheEviction(cacheFiles, options);
  const sizes = new Map(cacheFiles.map((file) => [file.name, file.size]));
  const toRemove = [
    ...plan.removeExpired,
    ...plan.removeOversize,
    ...staleTempFiles,
  ];
  let removed = 0;
  let bytesFreed = 0;
  for (const name of new Set(toRemove)) {
    try {
      rmSync(join(cacheDir, name), { force: true });
      removed += 1;
      bytesFreed += sizes.get(name) ?? 0;
    } catch {
      // best effort
    }
  }
  return { removed, bytesFreed };
}

export function ensureCacheDir(cacheDir: string): void {
  mkdirSync(cacheDir, { recursive: true });
}
