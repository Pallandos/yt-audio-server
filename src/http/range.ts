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
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) throw new RangeError('Unsupported Range header');
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) throw new RangeError('Invalid Range header');

  if (size <= 0) throw new RangeError('Range not satisfiable');

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (
      !Number.isSafeInteger(suffixLength) ||
      suffixLength <= 0
    ) {
      throw new RangeError('Invalid Range header');
    }
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end)
    ) {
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

/** Checks only the syntax of a single byte range when total size is unknown. */
export function isValidRangeSyntax(header: string): boolean {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return false;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return false;
  if (rawStart && !Number.isSafeInteger(Number(rawStart))) return false;
  if (rawEnd && !Number.isSafeInteger(Number(rawEnd))) return false;
  if (rawStart && rawEnd && Number(rawStart) > Number(rawEnd)) return false;
  return true;
}

/** Returns true when a synthesized suffix range opens with a byte range. */
export function isSuffixRange(header: string): boolean {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  return Boolean(match && !match[1] && match[2]);
}
