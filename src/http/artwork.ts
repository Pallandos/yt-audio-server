import { AppError } from '../errors.js';

const ALLOWED_ARTWORK_HOSTS = [
  'googleusercontent.com',
  'ytimg.com',
  'ggpht.com',
  'youtube.com',
];

// Raster artwork only. SVG is explicitly rejected so a same-origin response
// can never execute script in the app's origin.
const ALLOWED_ARTWORK_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const MAX_ARTWORK_BYTES = 5 * 1024 * 1024;

function hostMatchesAllowlist(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return ALLOWED_ARTWORK_HOSTS.some(
    (allowed) => lower === allowed || lower.endsWith(`.${allowed}`),
  );
}

export function isAllowedArtworkUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return hostMatchesAllowlist(parsed.hostname);
}

export function artworkUpstreamUrl(value: unknown): string {
  if (!isAllowedArtworkUrl(value)) {
    throw new AppError(400, 'Invalid or unsupported artwork URL', 'BAD_ARTWORK_URL');
  }
  return value;
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const body = response.body;
  if (!body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
    }
    return bytes;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancellation failures
        }
        throw new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function fetchArtwork(
  value: unknown,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const url = artworkUpstreamUrl(value);
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw new AppError(499, 'Artwork request cancelled', 'ARTWORK_CANCELLED');
    }
    throw new AppError(
      502,
      `Could not fetch artwork: ${error instanceof Error ? error.message : String(error)}`,
      'ARTWORK_FAILED',
    );
  }
  if (!response.ok) {
    throw new AppError(
      502,
      `Artwork upstream returned HTTP ${response.status}`,
      'ARTWORK_FAILED',
    );
  }
  const contentType = (response.headers.get('content-type') ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  if (!ALLOWED_ARTWORK_TYPES.has(contentType)) {
    throw new AppError(
      502,
      'Artwork upstream is not a supported raster image',
      'ARTWORK_FAILED',
    );
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTWORK_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancellation failures
    }
    throw new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(response, MAX_ARTWORK_BYTES);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      `Could not read artwork: ${error instanceof Error ? error.message : String(error)}`,
      'ARTWORK_FAILED',
    );
  }
  return { bytes, contentType };
}
