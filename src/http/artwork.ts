import { AppError } from '../errors.js';

const ALLOWED_ARTWORK_HOSTS = [
  'googleusercontent.com',
  'ytimg.com',
  'ggpht.com',
  'youtube.com',
];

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
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  return hostMatchesAllowlist(parsed.hostname);
}

export function artworkUpstreamUrl(value: unknown): string {
  if (!isAllowedArtworkUrl(value)) {
    throw new AppError(400, 'Invalid or unsupported artwork URL', 'BAD_ARTWORK_URL');
  }
  return value;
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
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw new AppError(502, 'Artwork upstream is not an image', 'ARTWORK_FAILED');
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTWORK_BYTES) {
    throw new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new AppError(
      502,
      `Could not read artwork: ${error instanceof Error ? error.message : String(error)}`,
      'ARTWORK_FAILED',
    );
  }
  if (bytes.byteLength > MAX_ARTWORK_BYTES) {
    throw new AppError(413, 'Artwork image is too large', 'ARTWORK_TOO_LARGE');
  }
  return { bytes, contentType };
}
