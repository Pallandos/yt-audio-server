import { AppError, errorMessage } from '../errors.js';

export interface PlayabilityLike {
  status?: string;
  reason?: string;
}

type FailureKind =
  | 'auth_expired'
  | 'age'
  | 'region'
  | 'account'
  | 'bot_check'
  | 'unknown';

/**
 * Shared keyword classifier for playability reasons and youtubei.js errors.
 * Both playabilityError and mapYouTubeError map the result to their own
 * status/code/message envelope.
 */
function classifyFailure(text: string, loginRequired = false): FailureKind {
  const normalized = text.toLowerCase();
  if (
    /\bexpired\b|\bcookies?\b|\bunauthori[sz]ed\b|invalid session/.test(
      normalized,
    )
  ) {
    return 'auth_expired';
  }
  if (/\bage\b|confirm your age/.test(normalized)) {
    return 'age';
  }
  if (
    /\bcountry\b|\bregion\b|not available in your|\bgeo\b/.test(normalized)
  ) {
    return 'region';
  }
  if (
    /\bmembers?\b|\bpremium\b|\bpurchase\b|\baccount\b|\bprivate\b/.test(
      normalized,
    )
  ) {
    return 'account';
  }
  if (
    loginRequired ||
    /not a bot|bot check|sign in to confirm|login_required/.test(normalized)
  ) {
    return 'bot_check';
  }
  return 'unknown';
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
  const kind = classifyFailure(`${status} ${reason}`, status === 'LOGIN_REQUIRED');

  switch (kind) {
    case 'auth_expired':
      return new AppError(
        422,
        `YouTube authentication failed (${status}: ${reason}). Refresh YT_COOKIE.`,
        'AUTH_REQUIRED',
      );
    case 'age':
      return new AppError(
        422,
        `Track is age restricted (${status}: ${reason})`,
        'AGE_RESTRICTED',
      );
    case 'region':
      return new AppError(
        422,
        `Track is region restricted (${status}: ${reason})`,
        'REGION_RESTRICTED',
      );
    case 'account':
      return new AppError(
        422,
        `Track is account restricted (${status}: ${reason})`,
        'ACCOUNT_RESTRICTED',
      );
    case 'bot_check':
      return new AppError(
        422,
        `YouTube requires a sign-in or bot check (${status}: ${reason}). Refresh YT_COOKIE or try again later.`,
        'BOT_CHECK_REQUIRED',
      );
    case 'unknown':
      return new AppError(
        422,
        `Track is not playable (${status}: ${reason})`,
        'TRACK_NOT_PLAYABLE',
      );
  }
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
  const kind = classifyFailure(message, /login_required/i.test(message));

  switch (kind) {
    case 'auth_expired':
      return new AppError(
        502,
        `${prefix}: YouTube authentication failed (expired or invalid cookies). Refresh YT_COOKIE into the server configuration.`,
        'YT_AUTH_EXPIRED',
        { cause: error },
      );
    case 'age':
      return new AppError(
        502,
        `${prefix}: track is age restricted.`,
        'YT_AGE_RESTRICTED',
        { cause: error },
      );
    case 'region':
      return new AppError(
        502,
        `${prefix}: track is region restricted.`,
        'YT_REGION_RESTRICTED',
        { cause: error },
      );
    case 'account':
      return new AppError(
        502,
        `${prefix}: track is account restricted.`,
        'YT_ACCOUNT_RESTRICTED',
        { cause: error },
      );
    case 'bot_check':
      return new AppError(
        502,
        `${prefix}: YouTube requested a sign-in/bot check. Configure fresh cookies or retry later.`,
        'YT_BOT_CHECK',
        { cause: error },
      );
    case 'unknown':
      return new AppError(502, `${prefix}: ${message}`, fallbackCode, {
        cause: error,
      });
  }
}
