# ---- Build stage: compile native deps (better-sqlite3) --------------------
FROM node:20-bookworm-slim AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
# Use `npm install` when there's no lockfile yet; falls back to `npm ci` in CI.
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public

# ---- Runtime stage ---------------------------------------------------------
FROM node:20-bookworm-slim
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates openssh-client tini \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN useradd -r -u 10001 -d /app -s /usr/sbin/nologin app \
 && mkdir -p /data /keys \
 && chown -R app:app /app /data /keys

COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/src ./src
COPY --from=builder --chown=app:app /app/public ./public
COPY --chown=app:app package.json ./package.json

USER app
ENV NODE_ENV=production \
    DB_PATH=/data/monitoring.db \
    SSH_PRIVATE_KEY_PATH=/keys/id_rsa \
    PORT=4000

EXPOSE 4000
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["node","src/index.js"]
