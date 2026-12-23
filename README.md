# dynastio-player-stats

Zero-dependency Dynast.io Player Stats Collector, History Store, Leaderboard API & Discord Webhook publisher built on **Node.js 24 ESM** (`node:http`, `node:fs`, `node:test`, built-in `fetch`).

## Features

- **Confirmed Dynast.io Announcement Collector** (`src/announcement-client.mjs`):
  - Queries `https://announcement-silicon-valley-0-alpaca.dynast.cloud/all` and `https://announcement-amsterdam-0-alpaca.dynast.cloud/all`.
  - Matches your server by `SERVER_LABEL` or `SERVER_DOMAIN`.
  - Extracts `client_count` (`online`), `connections_limit` (`max_players`), `uptime` / `created_at` (`uptime_sec`), `top_player` (`name` + `score`), and `label`.
- **Optional Local Server Adapter** (`src/server-adapter.mjs`):
  - Optionally queries `DYNASTIO_API_URL` (`GET /server_state` or `GET /`) and merges with announcement data with graceful fallback.
- **Atomic Time-Series & Leaderboard Store** (`src/store.mjs`):
  - Persists `data/stats.json` atomically (temp file + rename).
  - Tracks online history points with configurable retention trimming, player sessions, peak scores, and leaderboard rankings.
- **Discord Webhook Publisher** (`src/webhook.mjs`):
  - Supports persistent status messages (`POST ?wait=true` + `PATCH /messages/{id}`).
  - Handles HTTP `429` rate limits via `Retry-After`.
  - Integrates with `EditionGuard` (`stats.webhooks` feature gate).

## Quick Start

```bash
cp .env.example .env
# Edit SERVER_LABEL or SERVER_DOMAIN in .env
npm start
```

Default listen address: `http://127.0.0.1:3101`.

## HTTP API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Service health check (`ok`, `service`, `version`) |
| `GET` | `/api/v1/stats/current` | Current snapshot (`online`, `max_players`, `label`, `uptime_sec`, `top_player`, `players`, `updated_at`) |
| `GET` | `/api/v1/stats/leaderboard?limit=10` | Ranked player leaderboard by peak score |
| `GET` | `/api/v1/stats/history?hours=24` | Time-series online history points |
| `POST` | `/api/v1/stats/poll` | Triggers an immediate poll & optional webhook publish |
| `POST` | `/api/v1/stats/ingest` | Accepts confirmed player snapshot updates (protected by `X-Stats-Secret` when `STATS_SECRET` is set) |

## Verification

```bash
npm run lint
npm test
```
