# Multi-stage build. Build context is the repo root (see docker-compose.yml).
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/node_modules ./node_modules
COPY package.json tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY services/consumer ./services/consumer

USER node

# Liveness: the consumer touches /tmp/consumer-alive each loop; fail the check if
# it goes stale (wedged loop) so the orchestrator restarts the container. A pure
# crash is already caught by the process exiting.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=4 \
  CMD find /tmp/consumer-alive -mmin -1 -type f | grep -q . || exit 1

# node is PID 1 so SIGTERM reaches the graceful-shutdown handler.
CMD ["node", "--import", "tsx", "services/consumer/src/index.ts"]
