import {
  describeConfig,
  loadConfig,
  loadDotEnv,
  parseCookieSource,
} from '../src/config.js';
import { errorMessage } from '../src/errors.js';
import { checkFfmpeg } from '../src/util/ffmpeg.js';
import { logger, setLogLevel } from '../src/util/logger.js';
import { YouTubeService } from '../src/youtube/client.js';
import { searchTracks } from '../src/youtube/search.js';
import { StreamService } from '../src/youtube/stream.js';

function printUsage() {
  console.log(
    'Usage: npm run probe -- [query] [videoId]\n' +
      '  query    Search query (default: "Daft Punk Veridis Quo")\n' +
      '  videoId  11-character YouTube video id to inspect / stream',
  );
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printUsage();
    return;
  }

  loadDotEnv();
  const config = loadConfig();
  setLogLevel(config.logLevel ?? 'info');
  const query = process.argv[2] || 'Daft Punk Veridis Quo';
  let videoId = process.argv[3];

  console.log('Config:', describeConfig(config));

  const cookieInfo = parseCookieSource(config);
  console.log('Cookies:', {
    configured: Boolean(config.cookie || config.cookieFile),
    usableCookies: cookieInfo.count,
    expiredSkipped: cookieInfo.expiredSkipped,
  });

  const ffmpeg = await checkFfmpeg(config.ffmpegPath);
  console.log('ffmpeg:', ffmpeg ? `available (${config.ffmpegPath})` : `missing (${config.ffmpegPath})`);

  const youtube = new YouTubeService(config);
  const stream = new StreamService(youtube, config);

  console.log('Initializing YouTube client (may generate PoToken)...');
  const runtime = await youtube.ready();
  console.log('YouTube ready:', {
    cookieConfigured: runtime.cookieConfigured,
    cookieCount: runtime.cookieCount,
    poTokenConfigured: runtime.poTokenConfigured,
    poTokenError: runtime.poTokenError,
    visitorData: runtime.visitorData,
  });

  console.log(`\nSearching: ${query}`);
  const results = await searchTracks(runtime.yt, query);
  for (const track of results.slice(0, 5)) {
    console.log(
      `  ${track.videoId}  ${track.title} — ${track.artists.join(', ')} [${track.duration}s]`,
    );
  }

  if (!videoId) videoId = results[0]?.videoId;
  if (!videoId) {
    console.log(
      '\nNo videoId provided and search returned nothing; skipping stream check.',
    );
    return;
  }

  console.log(`\nInspecting formats for ${videoId}...`);
  const info = await runtime.yt.music.getInfo(videoId);
  console.log('Playability:', {
    status: info.playability_status?.status,
    reason: info.playability_status?.reason,
  });
  const streaming = info.streaming_data;
  const formats = streaming
    ? [...(streaming.formats ?? []), ...(streaming.adaptive_formats ?? [])]
    : [];

  const audioFormats = formats
    .filter((format) => format.has_audio)
    .map((format) => ({
      itag: format.itag,
      mime: format.mime_type,
      audioOnly: !format.has_video,
      bitrate: format.bitrate,
      size: format.content_length,
    }));
  console.log('Audio-capable formats:', audioFormats);

  console.log('\nMinting per-video playback PoToken...');
  try {
    const token = await youtube.playerToken(videoId);
    console.log('Playback PoToken:', token ? `ok (${token.length} chars)` : 'unavailable');
  } catch (error) {
    console.log('Playback PoToken failed:', errorMessage(error));
  }

  const resolved = await stream.resolve(videoId);
  console.log('Selected stream:', {
    itag: resolved.itag,
    mimeType: resolved.mimeType,
    bitrate: resolved.bitrate,
    requiresTranscode: resolved.requiresTranscode,
    hasPotParam: resolved.sourceUrl.includes('pot='),
    urlHost: (() => {
      try {
        return new URL(resolved.sourceUrl).hostname;
      } catch {
        return 'invalid';
      }
    })(),
  });

  console.log('\nTesting a 1KB upstream Range request...');
  const response = await fetch(resolved.sourceUrl, {
    headers: {
      'User-Agent': resolved.userAgent,
      Accept: '*/*',
      Range: 'bytes=0-1023',
      Referer: 'https://music.youtube.com/',
      Origin: 'https://music.youtube.com',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(config.upstreamTimeoutMs ?? 30_000),
  });
  console.log('Upstream response:', {
    status: response.status,
    contentType: response.headers.get('content-type'),
    contentRange: response.headers.get('content-range'),
    contentLength: response.headers.get('content-length'),
  });
  const body = await response.arrayBuffer();
  console.log('Bytes read:', body.byteLength);

  if (!response.ok) {
    console.log('Upstream body:', new TextDecoder().decode(body.slice(0, 300)));
    process.exitCode = 1;
    return;
  }

  console.log('\nTesting StreamService proxy HEAD and partial GET...');
  const head = await stream.open(videoId, 'bytes=0-1023', { method: 'HEAD' });
  console.log('Proxy HEAD:', {
    status: head.status,
    contentType: head.headers.get('content-type'),
    contentRange: head.headers.get('content-range'),
    contentLength: head.headers.get('content-length'),
  });
  const proxy = await stream.open(videoId, 'bytes=0-1023', { method: 'GET' });
  console.log('Proxy GET:', {
    status: proxy.status,
    contentType: proxy.headers.get('content-type'),
    contentRange: proxy.headers.get('content-range'),
    contentLength: proxy.headers.get('content-length'),
  });
  const proxied = await proxy.arrayBuffer();
  console.log('Proxy bytes read:', proxied.byteLength);

  const prune = stream.pruneCache();
  logger.debug('Cache prune result', { ...prune });
  youtube.dispose();
  stream.close();
}

main().catch((error) => {
  console.error('Probe failed:', errorMessage(error));
  if (logger.isLevelEnabled('debug')) console.error(error);
  process.exit(1);
});
