# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=26539 \
    DATA_DIR=/data

WORKDIR /app

# ffmpeg (with libmp3lame) powers the transcoding fallback.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 yt-audio \
    && useradd --system --uid 10001 --gid yt-audio --home-dir /app --shell /usr/sbin/nologin yt-audio \
    && mkdir -p /data \
    && chown -R yt-audio:yt-audio /app /data

COPY --from=build --chown=yt-audio:yt-audio /app/package.json ./
COPY --from=build --chown=yt-audio:yt-audio /app/node_modules ./node_modules
COPY --from=build --chown=yt-audio:yt-audio /app/dist ./dist
COPY --from=build --chown=yt-audio:yt-audio /app/scripts/healthcheck.mjs ./scripts/healthcheck.mjs

USER yt-audio
EXPOSE 26539
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/healthcheck.mjs"]

CMD ["node", "dist/src/index.js"]
