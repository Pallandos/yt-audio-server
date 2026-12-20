export interface ByteRange {
  start: number;
  end: number;
}

export type RangeSpec =
  | { readonly type: 'bounded'; readonly start: number; readonly end: number }
  | { readonly type: 'open'; readonly start: number }
  | { readonly type: 'suffix'; readonly length: number };

const RANGE_RE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Parses a single-range `Range: bytes=...` header into a size-independent
 * spec. Returns null when there is no header. Throws RangeError when the
 * header is malformed.
 */
export function parseRangeHeader(header: string | undefined): RangeSpec | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (!trimmed) throw new RangeError('Unsupported Range header');
  const match = RANGE_RE.exec(trimmed);
  if (!match) throw new RangeError('Unsupported Range header');
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) throw new RangeError('Invalid Range header');

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      throw new RangeError('Invalid Range header');
    }
    return { type: 'suffix', length: suffixLength };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start)) {
    throw new RangeError('Invalid Range header');
  }
  if (!rawEnd) return { type: 'open', start };
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end)) {
    throw new RangeError('Invalid Range header');
  }
  if (start > end) throw new RangeError('Invalid Range header');
  return { type: 'bounded', start, end };
}

/** Resolves a parsed range spec against the total resource size. */
export function resolveRange(spec: RangeSpec, size: number): ByteRange {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new RangeError('Range not satisfiable');
  }

  if (spec.type === 'suffix') {
    if (spec.length <= 0 || !Number.isSafeInteger(spec.length)) {
      throw new RangeError('Invalid Range header');
    }
    const start = Math.max(size - spec.length, 0);
    return { start, end: size - 1 };
  }

  const start = spec.start;
  if (start < 0 || start >= size) {
    throw new RangeError('Range not satisfiable');
  }
  const end = spec.type === 'bounded' ? Math.min(spec.end, size - 1) : size - 1;
  if (end < start) throw new RangeError('Range not satisfiable');
  return { start, end };
}

/** Formats a range spec back into a Range header value for upstream fetches. */
export function formatRangeHeader(spec: RangeSpec): string {
  switch (spec.type) {
    case 'bounded':
      return `bytes=${spec.start}-${spec.end}`;
    case 'open':
      return `bytes=${spec.start}-`;
    case 'suffix':
      return `bytes=-${spec.length}`;
  }
}

/**
 * Convenience wrapper for callers that parse and resolve in one step.
 * Returns null when there is no header.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | null {
  const spec = parseRangeHeader(header);
  return spec ? resolveRange(spec, size) : null;
}
