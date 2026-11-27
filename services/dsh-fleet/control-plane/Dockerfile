FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node package.json ./
COPY --chown=node:node control-plane ./control-plane

RUN mkdir -p /var/lib/dsh-fleet && chown node:node /var/lib/dsh-fleet

USER node
EXPOSE 3400
CMD ["node", "control-plane/src/server.mjs"]
