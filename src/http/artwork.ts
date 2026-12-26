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

function artworkTooLargeError(): AppError {
  return new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
}

function artworkCancelledError(): AppError {
  return new AppError(499, 'Artwork request cancelled', 'ARTWORK_CANCELLED');
}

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

async function cancelBody(body: { cancel?: () => Promise<void> } | null | undefined) {
  try {
    await body?.cancel?.();
  } catch {
    // ignore cancellation failures
  }
}

async function cancelReader(reader: {
  cancel: () => Promise<void>;
}) {
  try {
    await reader.cancel();
  } catch {
    // ignore cancellation failures
  }
}

function readChunk(
  reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }> },
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  if (!signal) return reader.read();
  if (signal.aborted) return Promise.reject(artworkCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(artworkCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await cancelBody(response.body);
    throw artworkCancelledError();
  }
  const body = response.body;
  if (!body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (signal?.aborted) throw artworkCancelledError();
    if (bytes.byteLength > maxBytes) throw artworkTooLargeError();
    return bytes;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readChunk(reader, signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw artworkTooLargeError();
      chunks.push(value);
    }
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.code === 'ARTWORK_TOO_LARGE' || error.code === 'ARTWORK_CANCELLED')
    ) {
      await cancelReader(reader);
      throw error;
    }
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      await cancelReader(reader);
      throw artworkCancelledError();
    }
    throw error;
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
    if (options.signal?.aborted) throw artworkCancelledError();
    throw new AppError(
      502,
      `Could not fetch artwork: ${error instanceof Error ? error.message : String(error)}`,
      'ARTWORK_FAILED',
    );
  }
  if (options.signal?.aborted) {
    await cancelBody(response.body);
    throw artworkCancelledError();
  }
  if (!response.ok) {
    await cancelBody(response.body);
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
    await cancelBody(response.body);
    throw new AppError(
      502,
      'Artwork upstream is not a supported raster image',
      'ARTWORK_FAILED',
    );
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTWORK_BYTES) {
    await cancelBody(response.body);
    throw artworkTooLargeError();
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(response, MAX_ARTWORK_BYTES, options.signal);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (options.signal?.aborted) throw artworkCancelledError();
    throw new AppError(
      502,
      `Could not read artwork: ${error instanceof Error ? error.message : String(error)}`,
      'ARTWORK_FAILED',
    );
  }
  return { bytes, contentType };
}
