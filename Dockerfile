FROM node:24-trixie

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends curl ffmpeg=7:7.1.6-0+deb13u1 && \
    curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
      -o /usr/local/bin/yt-dlp && \
    chmod a+rx /usr/local/bin/yt-dlp && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY ./src ./src
COPY ./scripts/check-ffmpeg.cjs ./scripts/check-ffmpeg.cjs

RUN npm run build && node scripts/check-ffmpeg.cjs

CMD ["node", "--enable-source-maps", "--trace-warnings", "dist/index.js"]
