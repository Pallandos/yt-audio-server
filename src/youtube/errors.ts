import { AppError, errorMessage } from '../errors.js';

export interface PlayabilityLike {
  status?: string;
  reason?: string;
}

function lowerText(value: string | undefined): string {
  return (value ?? '').toLowerCase();
}

/**
 * Converts a YouTube playability_status into a specific AppError so clients
 * can tell bot checks, region locks, account restrictions and expired cookies
 * apart. Returns null when the track is playable.
 */
export function playabilityError(
  playability: PlayabilityLike | undefined,
): AppError | null {
  if (!playability || !playability.status || playability.status === 'OK') {
    return null;
  }

  const status = playability.status;
  const reason = playability.reason?.trim() || status;
  const text = `${status} ${reason}`.toLowerCase();

  if (text.includes('age') || text.includes('confirm your age')) {
    return new AppError(
      422,
      `Track is age restricted (${status}: ${reason})`,
      'AGE_RESTRICTED',
    );
  }

  if (
    text.includes('country') ||
    text.includes('region') ||
    text.includes('not available in your') ||
    text.includes('geo')
  ) {
    return new AppError(
      422,
      `Track is region restricted (${status}: ${reason})`,
      'REGION_RESTRICTED',
    );
  }

  if (
    text.includes('members') ||
    text.includes('premium') ||
    text.includes('purchase') ||
    text.includes('account') ||
    text.includes('private')
  ) {
    return new AppError(
      422,
      `Track is account restricted (${status}: ${reason})`,
      'ACCOUNT_RESTRICTED',
    );
  }

  if (
    status === 'LOGIN_REQUIRED' ||
    text.includes('not a bot') ||
    text.includes('bot check') ||
    text.includes('sign in to confirm')
  ) {
    return new AppError(
      422,
      `YouTube requires a sign-in or bot check (${status}: ${reason}). Refresh YT_COOKIE or try again later.`,
      'BOT_CHECK_REQUIRED',
    );
  }

  return new AppError(
    422,
    `Track is not playable (${status}: ${reason})`,
    'TRACK_NOT_PLAYABLE',
  );
}

/**
 * Wraps errors thrown by youtubei.js/search calls with clearer failure modes
 * for expired cookies, bot checks and region restrictions.
 */
export function mapYouTubeError(
  error: unknown,
  fallbackCode: string,
  prefix: string,
): AppError {
  if (error instanceof AppError) return error;
  const message = errorMessage(error);
  const text = message.toLowerCase();

  if (
    text.includes('expired') ||
    text.includes('cookie') ||
    text.includes('unauthorized') ||
    text.includes('invalid session')
  ) {
    return new AppError(
      502,
      `${prefix}: YouTube authentication failed (expired or invalid cookies). Refresh YT_COOKIE into the server configuration.`,
      'YT_AUTH_EXPIRED',
      { cause: error },
    );
  }

  if (
    text.includes('not a bot') ||
    text.includes('bot check') ||
    text.includes('sign in to confirm') ||
    text.includes('login_required')
  ) {
    return new AppError(
      502,
      `${prefix}: YouTube requested a sign-in/bot check. Configure fresh cookies or retry later.`,
      'YT_BOT_CHECK',
      { cause: error },
    );
  }

  if (text.includes('country') || text.includes('region')) {
    return new AppError(
      502,
      `${prefix}: track is region restricted.`,
      'YT_REGION_RESTRICTED',
      { cause: error },
    );
  }

  if (text.includes('age restricted') || text.includes('confirm your age')) {
    return new AppError(
      502,
      `${prefix}: track is age restricted.`,
      'YT_AGE_RESTRICTED',
      { cause: error },
    );
  }

  return new AppError(
    502,
    `${prefix}: ${message}`,
    fallbackCode,
    { cause: error },
  );
}
