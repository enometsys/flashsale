# Multi-stage build. Build context is the repo root (see docker-compose.yml) so
# the workspace and @flashsale/contracts are available. Pin base images by @sha256 in
# CI for full reproducibility.
FROM node:24-alpine AS builder
WORKDIR /app

# Copy only manifests first so `npm ci` is cached until dependencies change.
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
# Production deps only (tsx is a prod dep and is the runtime loader).
RUN npm ci --omit=dev

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/node_modules ./node_modules
COPY package.json tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY services/server ./services/server

# Run as the image's built-in non-root user.
USER node

EXPOSE 3000

# Use 127.0.0.1 (not localhost): busybox wget resolves "localhost" to ::1 (IPv6)
# first, but the server binds IPv4 0.0.0.0, so localhost would be refused.
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

# node is PID 1 (not npm) so SIGTERM reaches it and graceful shutdown runs.
# tsx is loaded via --import to transpile TS on the fly.
CMD ["node", "--import", "tsx", "services/server/src/index.ts"]
