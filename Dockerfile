# easyPLAY — Full Server + 33-Op Rust N-API Hyper-Engine + Chromium Engine + Stremio/Nuvio Addon
#
# Multi-stage image (linux/amd64 + linux/arm64) that runs everything: the API, the
# bundled web UI, the 33-op FastAnything Rust N-API accelerator, the headless Chromium
# site engine, the stream proxy, and the /stremio addon endpoint.
#
# Build:  docker build -t easyplay .
# Run:    docker run -d --init -p 127.0.0.1:8085:8085 -v easyplay-data:/data --shm-size=1g easyplay
#
# --shm-size=1g matters: Chromium crashes with the default 64 MB /dev/shm.

# ---- Stage 1: build 33-op FastAnything Rust N-API Hyper-Engine ---------------
FROM rust:1.88-slim-bookworm AS native-builder

ARG TARGETARCH
WORKDIR /build/native

COPY packages/server/native/ ./

RUN cargo build --release --locked \
    && ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$ARCH" in \
         amd64|x86_64) NODE_ARCH=x64 ;; \
         arm64|aarch64) NODE_ARCH=arm64 ;; \
         *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; \
       esac \
    && mkdir -p /out \
    && cp target/release/libeasyplay_native.so "/out/easyplay-native.linux-${NODE_ARCH}.node"

# ---- Stage 2: build TypeScript + Vite web UI ---------------------------------
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Copy workspace manifests + shared TS config first so source edits reuse npm ci.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/ui/package.json packages/ui/package.json

RUN npm ci --no-audit --no-fund --include-workspace-root=false \
      --workspace=@easyplay/core \
      --workspace=@easyplay/server \
      --workspace=@easyplay/ui

COPY packages/core packages/core
COPY packages/server packages/server
COPY packages/ui packages/ui
COPY scripts/tsc-retry.mjs scripts/prune-dist.mjs scripts/

RUN npm run build -w @easyplay/core \
    && npm run build -w @easyplay/server \
    && npm run build -w @easyplay/ui \
    && rm -rf packages/core/dist/test packages/server/dist/test

# ---- Stage 3: lean runtime (prod deps + Rust N-API + Chromium + ffmpeg) ------
FROM node:22-bookworm-slim

ARG VERSION=3.9.10

LABEL org.opencontainers.image.title="easyPLAY" \
      org.opencontainers.image.description="Universal open-source cinema media player, IPTV & Stremio/Nuvio addon server powered by the 34-op Rust FastAnything Hyper-Engine" \
      org.opencontainers.image.url="https://mjyoke1111.github.io/EasyPlay" \
      org.opencontainers.image.source="https://github.com/mjyoke1111/EasyPlay" \
      org.opencontainers.image.documentation="https://github.com/mjyoke1111/EasyPlay/blob/main/docs/SELF-HOSTING.md" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="mjyoke1111"

ENV NODE_ENV=production \
    PORT=8085 \
    EASYPLAY_HOST=0.0.0.0 \
    EASYPLAY_DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DEBIAN_FRONTEND=noninteractive

WORKDIR /app

# Base tools + tini (PID 1 zombie reaping for Chromium/ffmpeg) + ffmpeg (remux / subsync).
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    tini \
    && rm -rf /var/lib/apt/lists/*

# Install production server dependencies and Chromium BEFORE copying built code
# so application rebuilds reuse the large Playwright Chromium layer.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json

RUN npm ci --omit=dev --no-audit --no-fund --include-workspace-root=false \
      --workspace=@easyplay/core \
      --workspace=@easyplay/server \
    && ./node_modules/.bin/playwright-core install --with-deps chromium \
    && rm -rf /ms-playwright/ffmpeg-* /ms-playwright/chromium_headless_shell-* \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/* /root/.npm

# Keep /app owned by root:root (read-only to easyplay); only /data is writable.
COPY --from=builder /app/packages/core/dist packages/core/dist
COPY --from=builder /app/packages/server/dist packages/server/dist
COPY --from=builder /app/packages/server/assets packages/server/assets
COPY --from=builder /app/packages/ui/dist packages/ui/dist
COPY --from=native-builder /out/ packages/server/dist/native/

# Non-root user with writable /data volume; Chromium refuses root sandbox in many setups.
RUN mkdir -p /data \
    && useradd -m -u 10001 easyplay \
    && chown easyplay:easyplay /data

USER easyplay

EXPOSE 8085
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||process.env.EASYPLAY_PORT||8085)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps zombie Chromium/ffmpeg processes and forwards SIGTERM/SIGINT cleanly.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "packages/server/dist/src/main.js"]
