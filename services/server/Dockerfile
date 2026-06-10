# Build context is the repo root (see docker-compose.yml) so the workspace and
# the @flashsale/sdk package are available.
FROM node:22-alpine

WORKDIR /app

# Only the files needed to install + run the server workspace.
COPY package.json tsconfig.base.json ./
COPY packages/sdk ./packages/sdk
COPY services/server ./services/server

RUN npm install

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["npm", "run", "-w", "@flashsale/server", "start"]
