import { describeConfig, loadConfig, loadDotEnv } from '../src/config.js';
import { errorMessage } from '../src/errors.js';
import { searchTracks } from '../src/youtube/search.js';
import { YouTubeService } from '../src/youtube/client.js';
import { StreamService } from '../src/youtube/stream.js';

async function main() {
  loadDotEnv();
  const config = loadConfig();
  const query = process.argv[2] || 'Daft Punk Veridis Quo';
  let videoId = process.argv[3];

  console.log('Config:', describeConfig(config));

  const youtube = new YouTubeService(config);
  const stream = new StreamService(youtube, config);

  console.log('Initializing YouTube client (may generate PoToken)...');
  const runtime = await youtube.ready();
  console.log('YouTube ready:', {
    cookieConfigured: runtime.cookieConfigured,
    poTokenConfigured: runtime.poTokenConfigured,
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
  console.log('Playability:', info.playability_status?.status);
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
  }
}

main().catch((error) => {
  console.error('Probe failed:', errorMessage(error));
  console.error(error);
  process.exit(1);
});
