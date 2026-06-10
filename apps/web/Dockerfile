# Build context is the repo root (see docker-compose.yml).
FROM node:22-alpine

WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY apps/web ./apps/web

RUN npm install && npm run -w @flashsale/web build

EXPOSE 5173

# `vite preview` serves the built static bundle. In Docker the SPA sits behind
# Nginx, which serves it at / and proxies /api to the API workers.
CMD ["npm", "run", "-w", "@flashsale/web", "preview"]
