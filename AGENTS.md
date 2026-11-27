# AGENTS.md

Standalone NovaFlow account, points and payment service. Now API is only an AI model relay; it is not the account system. All users, sessions, points and prices live in this service. It exposes a New API-compatible facade so the existing desktop client and `novaflow-collect` can switch origin without a protocol rewrite.

## Commands

```sh
npm install
npm test
npm start                 # listens on 127.0.0.1:8790 by default
node src/migrate.mjs --source /path/to/one-api.db --target ./data/account.db
```

## Layout

- `src/config.mjs` — environment configuration and point packages
- `src/db.mjs` — SQLite schema, settings and model price seed
- `src/auth.mjs` — Argon2id login, rotating sessions, access tokens
- `src/points.mjs` — wallet, holds, settlement and ledger
- `src/pricing.mjs` — expression pricing for peak/offpeak, cache and tiers
- `src/device-tokens.mjs` — encrypted device tokens for dsh-fleet devices
- `src/internal.mjs` — machine-to-machine introspect/authorize/settle/release
- `src/zpay.mjs` — ZPay signing, orders and callback
- `src/gateway.mjs` — Chat Completions proxy to the Now API relay and point settlement
- `src/compat.mjs` — New API-compatible response shapes
- `src/server.mjs` — HTTP routes
- `src/migrate.mjs` — import users from the New API SQLite database
