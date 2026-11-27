FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node package.json ./
COPY --chown=node:node scripts ./scripts

RUN mkdir -p /var/lib/dsh-fleet-backups && chown node:node /var/lib/dsh-fleet-backups

USER node
CMD ["node", "scripts/backup-scheduler.mjs"]
