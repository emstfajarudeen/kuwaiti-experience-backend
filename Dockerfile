# Kuwaiti Experience backend (AdonisJS 7) - production image for Coolify.

# ---- Build: install all deps, compile TypeScript + CMS assets ----
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: skips the ffmpeg-static download (system ffmpeg is used).
RUN npm ci --ignore-scripts
COPY . .
RUN node ace build

# ---- Runtime: production deps only ----
FROM node:24-bookworm-slim AS production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3333 \
    TZ=UTC \
    FFMPEG_PATH=/usr/bin/ffmpeg

WORKDIR /app
COPY --from=build /app/build ./
# ffmpeg comes from apt (FFMPEG_PATH), so skip ffmpeg-static's download script.
RUN npm ci --omit=dev --ignore-scripts \
  && mkdir -p storage/uploads \
  && chown -R node:node /app

USER node
EXPOSE 3333
CMD ["node", "bin/server.js"]
