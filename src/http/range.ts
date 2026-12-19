export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parses a single-range `Range: bytes=...` header. Returns null when there is
 * no header. Throws RangeError when the header is malformed or unsatisfiable.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) throw new RangeError('Unsupported Range header');
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) throw new RangeError('Invalid Range header');

  if (size <= 0) throw new RangeError('Range not satisfiable');

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      throw new RangeError('Invalid Range header');
    }
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new RangeError('Invalid Range header');
    }
    if (start > end) throw new RangeError('Invalid Range header');
    end = Math.min(end, size - 1);
  }

  if (start < 0 || start >= size || end < start) {
    throw new RangeError('Range not satisfiable');
  }

  return { start, end };
}
