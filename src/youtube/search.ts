import type { Innertube } from 'youtubei.js';

import { AppError, errorMessage } from '../errors.js';
import type { Track } from '../player/types.js';

import { isValidVideoId } from '../player/session.js';

interface SearchItemLike {
  id?: string;
  title?: string;
  duration?: { seconds?: number; text?: string };
  artists?: { name?: string }[];
  authors?: { name?: string }[];
  author?: { name?: string };
  album?: { name?: string } | null;
  thumbnails?: { url?: string; width?: number }[];
  thumbnail?: { contents?: { url?: string }[] } | null;
}

function pickThumbnail(item: SearchItemLike): string | undefined {
  const candidates = (item.thumbnails ?? [])
    .filter((thumb) => Boolean(thumb?.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const direct = candidates[0]?.url;
  if (direct) return direct;
  return item.thumbnail?.contents?.find((thumb) => thumb?.url)?.url;
}

export function mapSearchItem(item: SearchItemLike): Track | null {
  const videoId = item.id;
  if (!isValidVideoId(videoId)) return null;
  if (!item.title) return null;

  const artists = (item.artists ?? item.authors ?? [])
    .map((artist) => artist?.name?.trim())
    .filter((name): name is string => Boolean(name));

  if (artists.length === 0 && item.author?.name) {
    artists.push(item.author.name);
  }

  return {
    videoId,
    title: item.title,
    artists: artists.length > 0 ? artists : ['Unknown artist'],
    album: item.album?.name ?? null,
    duration: Math.max(0, Math.round(item.duration?.seconds ?? 0)),
    thumbnail: pickThumbnail(item) ?? null,
  };
}

export async function searchTracks(
  yt: Innertube,
  query: string,
): Promise<Track[]> {
  const trimmed = query.trim();
  if (!trimmed) throw new AppError(400, 'Search query is required', 'BAD_QUERY');
  if (trimmed.length > 200) {
    throw new AppError(400, 'Search query is too long', 'BAD_QUERY');
  }

  try {
    let result = await yt.music.search(trimmed, { type: 'song' });
    let items = (result.songs?.contents ?? []) as unknown as SearchItemLike[];

    if (items.length === 0) {
      result = await yt.music.search(trimmed, { type: 'video' });
      items = (result.videos?.contents ?? []) as unknown as SearchItemLike[];
    }

    return items
      .map(mapSearchItem)
      .filter((track): track is Track => track !== null)
      .slice(0, 25);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      `YouTube Music search failed: ${errorMessage(error)}`,
      'YT_SEARCH_FAILED',
      { cause: error },
    );
  }
}

export async function getTrackInfo(
  yt: Innertube,
  videoId: string,
): Promise<Track> {
  if (!isValidVideoId(videoId)) {
    throw new AppError(400, 'Invalid videoId', 'BAD_VIDEO_ID');
  }

  try {
    const info = await yt.music.getInfo(videoId);
    const basic = info.basic_info;
    if (!basic?.title) {
      throw new AppError(404, 'Track not found', 'TRACK_NOT_FOUND');
    }

    const thumbnails = (basic.thumbnail ?? [])
      .filter((thumb) => Boolean(thumb?.url))
      .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));

    const title = basic.title;
    const author = basic.author?.trim();

    return {
      videoId,
      title,
      artists: author ? [author] : ['Unknown artist'],
      album: null,
      duration: Math.max(0, Math.round(basic.duration ?? 0)),
      thumbnail: thumbnails[0]?.url ?? null,
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      `Could not fetch track info: ${errorMessage(error)}`,
      'YT_INFO_FAILED',
      { cause: error },
    );
  }
}
