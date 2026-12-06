# Easy Play — Full Server + Chromium Engine + Stremio/Nuvio Addon
#
# Multi-stage image that runs everything: the API, the bundled web UI, the site
# engine (headless Chromium), the stream proxy, and the /stremio addon endpoint.
#
# Build:  docker build -t easyplay .
# Run:    docker run -d -p 8085:8085 -v easyplay-data:/data --shm-size=1g --init easyplay
#
# --shm-size=1g matters: Chromium crashes with the default 64 MB /dev/shm.

# ---- Stage 1: build TypeScript + Vite web UI --------------------------------
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Copy workspace manifests first so source edits reuse the npm ci layer.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/ui/package.json packages/ui/package.json

RUN npm ci --workspace=@easyplay/core --workspace=@easyplay/server --workspace=@easyplay/ui

COPY packages/core packages/core
COPY packages/server packages/server
COPY packages/ui packages/ui
COPY scripts scripts

RUN npm run build -w @easyplay/core \
    && npm run build -w @easyplay/server \
    && npm run build -w @easyplay/ui

# ---- Stage 2: lean runtime (prod deps + Chromium + ffmpeg + built bundles) ---
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8085 \
    EASYPLAY_HOST=0.0.0.0 \
    EASYPLAY_DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DEBIAN_FRONTEND=noninteractive

WORKDIR /app

# Base tools + ffmpeg (downloads / .ts -> MP4 remux / subsync).
# Chromium's shared system libraries are installed once below by playwright-core.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Install production server dependencies and Chromium BEFORE copying built code
# so application rebuilds reuse the large Playwright Chromium layer.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json

RUN npm ci --omit=dev --workspace=@easyplay/core --workspace=@easyplay/server \
    && ./node_modules/.bin/playwright-core install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/* /root/.npm

COPY --from=builder /app/packages/core/dist packages/core/dist
COPY --from=builder /app/packages/server/dist packages/server/dist
COPY --from=builder /app/packages/server/assets packages/server/assets
COPY --from=builder /app/packages/ui/dist packages/ui/dist

# Non-root user with writable /data volume; Chromium refuses root sandbox in many setups.
RUN mkdir -p /data \
    && useradd -m -u 10001 easyplay \
    && chown -R easyplay:easyplay /data /app

USER easyplay

EXPOSE 8085
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||process.env.EASYPLAY_PORT||8085)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Direct exec-form node entrypoint so PID 1 receives SIGTERM/SIGINT cleanly.
CMD ["node", "packages/server/dist/src/main.js"]
