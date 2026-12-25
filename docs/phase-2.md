# Phase 2 — memory vault

Proposed exit gate: **a memory flagged "never back up" is provably absent from a
restored backup.** Not met yet; see "Not done" below.

The plan's own Phase 2 text was not available when this was written. The scope
here was proposed and agreed on 2026-12-24:

1. Vault API: per-memory `never_backup` flag, edit and delete routes. **Done (this slice).**
2. Vault page to browse, search, edit, flag and delete memories. **Done (this slice).**
3. Backups honour the flag. Not started.
4. Faro on the page, then Alloy, Loki and Tempo. Not started.

## What changed

- **Schema** (`src/memory/manager.js`): `memories.never_backup INTEGER NOT NULL
  DEFAULT 0`, added by `migrateSchema()` the first time any process built from
  this code opens the database. Additive, so the older MCP image keeps working
  against a migrated file. New methods `list()`, `facets()` and `remove()`;
  `update()` accepts `never_backup`.
- **Bridge** (`memory-http.js`), all behind the bearer token:
  - `GET /memories?query=&context=&type=&flagged=&limit=&offset=` — newest
    first, every search term must match, no embedding vectors returned.
  - `PATCH /memories/:id` — `content`, `context`, `type`, `emotional_weight`,
    `confidence`, `tags`, `never_backup`. Changing `content` re-embeds it.
  - `DELETE /memories/:id` — removes the row and unlinks reasoning history.
  - New metric `f3il_memories_never_backup`. Edits and deletes are traced as
    `revise` and `forget` with the memory id and field names, never text.
- **Page** (`vault/`): three static files served by the bridge at `/vault`.
  They hold no memory data, so they are served without the token, like
  `/health`. The page asks for the token, keeps it in `sessionStorage` for that
  tab only, and sends it as a bearer header. A strict Content-Security-Policy
  allows scripts and styles from the bridge itself only; memory text is written
  with `textContent`.
- **Image** (`Dockerfile.memory`): copies `vault/`.
- Edit and delete are **not** MCP tools. Only a person holding the token can
  change or remove a memory.

## Checks

```
npm run test:vault     # 47 checks, throwaway database with the pre-vault schema
npm run test:gate      # Phase 0 gate, now also covers the three vault routes
npm run vault:dev      # the page on a throwaway database with sample memories
```

All three test scripts passed on 2026-12-24, and the page was exercised in a
browser against the dev server: wrong token refused, unlock, flag, edit,
delete with confirmation, search, and markup in a memory shown as plain text.

## Using it once deployed

Rebuild and recreate the bridge (`docker compose --profile backend up -d
--build memory-api`), then open `http://127.0.0.1:4300/vault` and paste
`F3IL_API_TOKEN`. Take a copy of `memory.db` first: the first start adds the
`never_backup` column to the real database.

## Not done, not verified

- **Not deployed.** The running bridge and the real `memory.db` are unchanged.
  The migration has only run against throwaway databases.
- **Backups ignore the flag.** Litestream replicates the whole file and the
  sealed snapshot copies every row, so a flagged memory still leaves the
  machine. The page says so. The likely design is a second database for
  flagged memories that is never replicated; that is the next slice.
- **Deleted memories stay in backups.** Earlier Litestream generations and
  sealed snapshots still contain a memory after it is deleted in the vault.
- **Recall does not use the flag.** A flagged memory is recalled like any other.
- The page has no tests of its own beyond the manual browser check.
- Faro, OpenTelemetry, Alloy, Loki and Tempo are not started.
