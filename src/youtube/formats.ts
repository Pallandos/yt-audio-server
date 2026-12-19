import type { AudioPreference } from '../config.js';

export interface AudioFormatLike {
  itag: number;
  mime_type: string;
  has_audio: boolean;
  has_video: boolean;
  has_text?: boolean;
  bitrate: number;
  is_original?: boolean;
  content_length?: number;
  audio_quality?: string;
}

export interface AudioFormatSelection<T extends AudioFormatLike> {
  format: T;
  requiresTranscode: boolean;
}

/**
 * Picks browser-friendly audio-only formats first. If YouTube only returned
 * combined video+audio formats (e.g. some accounts/regions), returns the
 * smallest combined format and marks it for ffmpeg extraction.
 */
export function selectAudioFormat<T extends AudioFormatLike>(
  formats: T[],
  preference: AudioPreference,
): AudioFormatSelection<T> {
  const audioOnly = formats.filter(
    (format) =>
      format.has_audio &&
      !format.has_video &&
      format.has_text !== true &&
      format.is_original !== false,
  );

  const originalAudioOnly = audioOnly.filter(
    (format) => format.is_original !== undefined,
  );
  const audioPool = originalAudioOnly.length > 0 ? originalAudioOnly : audioOnly;

  if (audioPool.length > 0) {
    let pool = audioPool;
    if (preference === 'aac') {
      const mp4 = audioPool.filter((format) => format.mime_type.includes('mp4'));
      if (mp4.length > 0) pool = mp4;
    } else if (preference === 'opus') {
      const webm = audioPool.filter((format) =>
        format.mime_type.includes('webm'),
      );
      if (webm.length > 0) pool = webm;
    }

    const sorted = [...pool].sort((a, b) => b.bitrate - a.bitrate);
    return { format: sorted[0]!, requiresTranscode: false };
  }

  const combined = formats
    .filter((format) => format.has_audio && format.has_video)
    .sort((a, b) => a.bitrate - b.bitrate);

  if (combined.length > 0) {
    return { format: combined[0]!, requiresTranscode: true };
  }

  throw new Error('No playable audio format returned for this track');
}

export function mimeTypeIsAudio(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith('audio/');
}
