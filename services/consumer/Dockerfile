# Multi-stage build. Build context is the repo root (see docker-compose.yml).
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/node_modules ./node_modules
COPY package.json tsconfig.base.json ./
COPY packages/sdk ./packages/sdk
COPY services/consumer ./services/consumer

USER node

# node is PID 1 so SIGTERM reaches the graceful-shutdown handler.
CMD ["node", "--import", "tsx", "services/consumer/src/index.ts"]
