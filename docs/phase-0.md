# Phase 0 — lock it down

Exit gate: **no endpoint without auth.** Check it with `npm run test:gate`.

## What changed

- **One bearer token for every HTTP surface over memory.db** (`src/utils/auth.js`).
  Set `F3IL_API_TOKEN` (see `.env.example`). If it is unset, a random token is
  generated once into `.f3il-token` next to the database (owner-readable only),
  so a fresh install starts locked.
- **`memory-http.js`** — `/metrics`, `/activity`, `/remember` and `/recall` need
  the token. `/health` stays open for liveness and returns only `{"ok":true}`
  (it used to return the memory count). Listens on `127.0.0.1` unless
  `MEMORY_HTTP_HOST` is set.
- **`web-server.js`** — everything under `/api` needs the token; listens on
  `127.0.0.1` unless `HOST` is set; cross-origin requests are refused unless
  `F3IL_ALLOWED_ORIGINS` names an origin; database path can come from
  `F3IL_DB_PATH`.
- **`cloud-memory-server.js`** — the hard-coded service URL is gone. It reads
  `F3IL_CLOUD_API_URL` and `F3IL_API_TOKEN`, sends the token on every request,
  and refuses a non-https URL.
- **Compose** — every published port is bound to `127.0.0.1`. The SR-lab
  backend sends the token to the bridge (`MEMORY_API_TOKEN`).
- **Activity trace** — records the length of the input, never its text. The
  bridge also records the id of the memory it wrote.
- **`Dockerfile.memory`** — base pinned to `node:22-bookworm-slim`, `npm ci`,
  sqlite3 built from source, and the build fails if the binding cannot load.

## What you need to do once

1. `cp .env.example .env`, then put a token in `F3IL_API_TOKEN`.
2. Scrub the old trace, which still holds memory excerpts:
   `npm run scrub:activity` (or pass the path to `f3il-activity.jsonl`).
3. Anything that scrapes `:4300/metrics` (Prometheus) now needs the token as a
   bearer credential in its scrape config.
4. Rebuild the memory image and confirm Claude Desktop reconnects:
   `docker compose --profile memory build`.

## Not verified here

- ~~The image build itself.~~ Verified 2026-12-22: the rebuilt image answers an
  MCP `initialize` handshake over stdio (FINDINGS.md defect 8). Claude Desktop
  reconnecting was not checked.
- Whether the previously hard-coded Cloud Run service is publicly reachable.
  If it is still deployed, redeploy it with `F3IL_API_TOKEN` set, or delete it.
