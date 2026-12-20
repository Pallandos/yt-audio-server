import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep this destination in sync with resolveWebDir() in src/http/server.ts
// (dist/src/http -> ../web resolves to dist/src/web).
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'src', 'web');
const destination = join(root, 'dist', 'src', 'web');

if (!existsSync(join(source, 'index.html'))) {
  throw new Error(`Web source directory is missing: ${source}`);
}

rmSync(destination, { recursive: true, force: true });
mkdirSync(dirname(destination), { recursive: true });
cpSync(source, destination, { recursive: true });
console.log(`[copy-web] Copied ${source} -> ${destination}`);
