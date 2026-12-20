import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface PackageMetadata {
  name?: string;
  version?: string;
}

function readPackageMetadata(): PackageMetadata {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../package.json'), // src/version.ts
    resolve(here, '../../package.json'), // dist/src/version.js
    resolve(here, '../../../package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as PackageMetadata;
      if (typeof parsed.version === 'string') {
        return parsed;
      }
    } catch {
      // try the next candidate
    }
  }
  return {};
}

const metadata = readPackageMetadata();

export const SERVICE_NAME = metadata.name ?? 'yt-audio-server';
export const SERVICE_VERSION = metadata.version ?? '0.0.0';
