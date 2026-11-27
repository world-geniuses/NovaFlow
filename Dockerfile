FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY admin ./admin
COPY deploy ./deploy

ENV NODE_ENV=production
EXPOSE 8790

CMD ["node", "src/server.mjs"]
