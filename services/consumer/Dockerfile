# Multi-stage build: compile TypeScript, ship only emitted JS + production
# node_modules (no runtime transpiler). Build context is the repo root.
FROM node:24-alpine AS builder
WORKDIR /app

# --ignore-scripts: the shared package's `prepare` build can't run before sources land.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/shared ./packages/shared
COPY services/consumer ./services/consumer
RUN npm run build -w @flashsale/shared -w @flashsale/consumer

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/consumer/dist ./services/consumer/dist
# migrate() resolves dist/../drizzle at boot — ship the versioned migrations.
COPY --from=builder /app/services/consumer/drizzle ./services/consumer/drizzle

USER node

# Liveness: the consumer touches /tmp/consumer-alive each loop; fail the check if
# it goes stale (wedged loop) so the orchestrator restarts the container. A pure
# crash is already caught by the process exiting.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=4 \
  CMD find /tmp/consumer-alive -mmin -1 -type f | grep -q . || exit 1

# node is PID 1 so SIGTERM reaches the graceful-shutdown handler.
CMD ["node", "services/consumer/dist/index.js"]
