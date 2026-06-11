# Multi-stage build: compile TypeScript with the full toolchain, ship only the
# emitted JS + production node_modules — the deployed artifact is exactly what
# tsc type-checked, with no runtime transpiler (tsx) in the image. Build context
# is the repo root (see docker-compose.yml) so the workspace and
# @flashsale/contracts are available. Pin base images by @sha256 in CI for full
# reproducibility.
FROM node:24-alpine AS builder
WORKDIR /app

# Copy only manifests first so `npm ci` is cached until dependencies change.
# --ignore-scripts: the contracts `prepare` build can't run before sources land.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/contracts ./packages/contracts
COPY services/server ./services/server
RUN npm run build -w @flashsale/contracts -w @flashsale/server

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

# Production dependencies only (no tsc/tsx/vitest in the runtime image).
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# Compiled output: contracts dist (resolved via its exports map) + server dist
# (including the copied purchase.lua asset).
COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /app/services/server/dist ./services/server/dist

# Run as the image's built-in non-root user.
USER node

EXPOSE 3000

# Use 127.0.0.1 (not localhost): busybox wget resolves "localhost" to ::1 (IPv6)
# first, but the server binds IPv4 0.0.0.0, so localhost would be refused.
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

# node is PID 1 (not npm) so SIGTERM reaches it and graceful shutdown runs.
CMD ["node", "services/server/dist/index.js"]
