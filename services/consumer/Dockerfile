# Multi-stage build: compile TypeScript, ship only emitted JS + production
# node_modules (no runtime transpiler). Build context is the repo root.
FROM node:24-alpine AS builder
WORKDIR /app

# --ignore-scripts: the contracts `prepare` build can't run before sources land.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/contracts ./packages/contracts
COPY services/consumer ./services/consumer
RUN npm run build -w @flashsale/contracts -w @flashsale/consumer

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /app/services/consumer/dist ./services/consumer/dist

USER node

# Liveness: the consumer touches /tmp/consumer-alive each loop; fail the check if
# it goes stale (wedged loop) so the orchestrator restarts the container. A pure
# crash is already caught by the process exiting.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=4 \
  CMD find /tmp/consumer-alive -mmin -1 -type f | grep -q . || exit 1

# node is PID 1 so SIGTERM reaches the graceful-shutdown handler.
CMD ["node", "services/consumer/dist/index.js"]
