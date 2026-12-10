FROM node:24-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends curl python3 ffmpeg=7:7.1.6-0+deb13u1 && \
    curl -fL https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp \
      -o /usr/local/bin/yt-dlp && \
    echo '72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d  /usr/local/bin/yt-dlp' | sha256sum -c - && \
    chmod a+rx /usr/local/bin/yt-dlp && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY ./src ./src
COPY ./scripts/check-ffmpeg.cjs ./scripts/check-ffmpeg.cjs
COPY ./scripts/check-extractor.mjs ./scripts/check-extractor.mjs
COPY ./scripts/release-smoke.mjs ./scripts/release-smoke.mjs
COPY ./scripts/queue-exhaustion-smoke.mjs ./scripts/queue-exhaustion-smoke.mjs
COPY ./scripts/smoke-voice-adapter.mjs ./scripts/smoke-voice-adapter.mjs

RUN npm run build && node scripts/check-ffmpeg.cjs

USER node
CMD ["node", "--enable-source-maps", "--trace-warnings", "dist/index.js"]
