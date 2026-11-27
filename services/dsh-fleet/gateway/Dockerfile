FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node package.json ./
COPY --chown=node:node gateway ./gateway

RUN mkdir -p /var/lib/dsh-fleet && chown node:node /var/lib/dsh-fleet

USER node
EXPOSE 3420
CMD ["node", "gateway/src/server.mjs"]
