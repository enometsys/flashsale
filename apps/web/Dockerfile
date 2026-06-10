# Build the SPA to static assets, then serve them from nginx (not `vite preview`,
# which is a dev-only server). Build context is the repo root.
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json ./
COPY packages/contracts/package.json packages/contracts/
COPY services/server/package.json services/server/
COPY services/consumer/package.json services/consumer/
COPY apps/web/package.json apps/web/
# Resolve fresh (no lockfile) so npm installs the platform-correct rollup native
# binary for this image's arch/libc — a lockfile generated on another platform
# omits the linux-musl variant (npm/cli#4828). This is a build stage; only the
# emitted static bundle ships (served by nginx below), so reproducibility of the
# build toolchain matters less than a correct, working build on any arch.
RUN npm install --no-audit --no-fund

COPY tsconfig.base.json ./
# The SPA imports the shared contract from @flashsale/contracts (source), so its files
# must be present for Vite to resolve the workspace package at build time.
COPY packages/contracts ./packages/contracts
COPY apps/web ./apps/web
RUN npm run -w @flashsale/web build

FROM nginx:1.27-alpine AS runner
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://127.0.0.1:80/ || exit 1
