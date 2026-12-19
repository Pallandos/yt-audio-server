import { cpSync } from 'node:fs';

cpSync('src/web', 'dist/src/web', { recursive: true });
