# Build context is the repo root (see docker-compose.yml).
FROM node:22-alpine

WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY services/consumer ./services/consumer

RUN npm install

CMD ["npm", "run", "-w", "@flashsale/consumer", "start"]
