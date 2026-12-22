# Phase 1 — backup + monitor

Exit gate: **first restore drill passes.** Check it with `npm run test:restore-drill`
(needs Docker; uses a throwaway database, never the real `memory.db`).

Status on 2026-12-22: the backup path is built and the gate passes on a
throwaway database. **Nothing has been turned on against the real `memory.db`**
— that is a decision for its owner; see "Before you turn it on".

## What changed

### Backup

- **`docker-compose.backup.yml`** — a separate, opt-in stack built from
  `Dockerfile.backup` (Litestream 0.5.21, `sqlite3`, `age`, all pinned).
  - `litestream` replicates `memory.db` continuously to `F3IL_REPLICA_URL`
    (`backup/litestream.yml`). The default is a local Docker volume; a
    Cloudflare R2 URL is one setting away (`.env.example`). Litestream 0.5
    allows one replica per database, so it is one or the other.
  - `restore-drill` restores the replica into a scratch file, runs a full
    integrity check, and compares it with the live database (row count and a
    content checksum). It never writes to the live database.
  - `sealed-backup` takes a consistent snapshot (`sqlite3 .backup`), encrypts
    it with `age` to your **public** key and writes
    `sealed-backups/memory-<UTC stamp>.db.age`. The private key is never needed
    to make a backup. `sealed-nightly` repeats it every 24 hours.
- **`src/memory/manager.js`** — every connection now waits up to 5 s for a lock
  instead of failing, because Litestream becomes a third process on the file.
- **Backup metrics** on the bridge's `/metrics`:
  `f3il_backup_restore_drill_last_run_timestamp_seconds`,
  `f3il_backup_restore_drill_last_success_timestamp_seconds`,
  `f3il_backup_restore_drill_ok` and
  `f3il_backup_sealed_last_success_timestamp_seconds`. `0` means "never", so
  `time() - f3il_backup_restore_drill_last_success_timestamp_seconds > 30*86400`
  covers both "never tested" and "not tested in 30 days". Litestream's own
  `litestream_*` metrics are on `127.0.0.1:9092/metrics`.

### Monitoring fixes (FINDINGS.md defects 3, 4, 5)

- A failed `remember` or `recall` is now traced as a failure, through the MCP
  server and through the bridge (defect 3).
- `sr_memories_written_total` counts confirmed writes, not attempts (defect 4).
- The F3!L counters carry `src="desktop"` or `src="bridge"` (defect 5).

Details and evidence are in `sr-lab/observability/FINDINGS.md`, "Phase 1 fixes".

## Tests

| Command | Covers |
|---|---|
| `npm run test:restore-drill` | replicate while writing → restore drill → delete the database and restore it → sealed snapshot opens only with the right key |
| `npm run test:phase1` | defects 3 and 5, backup metrics |
| `python tests/test_memory_client.py` (in `sr-lab/backend`) | defect 4 |
| `npm run test:gate` | Phase 0 gate still passes |

## Before you turn it on

1. **Litestream switches `memory.db` to WAL journaling**, and keeps
   `memory.db-wal` / `memory.db-shm` beside it. Every process that opens the
   file must then run on the same kernel. The containers do (the bridge, the
   per-session MCP container and Litestream all run in the Docker Desktop VM).
   **Host-node mode does not** — running `node mcp-server.js` on Windows against
   the same file while a container has it open in WAL mode can corrupt it. Use
   the container launch only, or do not turn Litestream on.
2. `memory.db` sits on a Windows folder mounted into Linux containers (9p).
   SQLite's WAL is not designed for network-style filesystems. Two containers
   writing a WAL database on this mount, and the whole gate, passed here — that
   is evidence it works on this machine, not a guarantee. Take a plain copy of
   `memory.db` first.
3. To go back: stop Litestream, then
   `sqlite3 memory.db "PRAGMA journal_mode=DELETE;"` with nothing else connected.

## What you need to do

1. Rebuild and recreate the running services so the monitoring fixes take
   effect: `docker compose --profile memory build`, then
   `docker compose up -d --build`. Re-run the MCP `initialize` check afterwards
   (FINDINGS.md defect 8).
2. Decide on WAL (above). If yes:
   `docker compose -f docker-compose.backup.yml up -d litestream`, then
   `docker compose -f docker-compose.backup.yml run --rm restore-drill`.
   The gate is met for real when that drill passes on the real database.
3. Create an R2 bucket and an API token limited to it, put
   `F3IL_REPLICA_URL`, `F3IL_R2_ACCESS_KEY_ID` and `F3IL_R2_SECRET_ACCESS_KEY`
   in `.env`, and recreate `litestream`.
4. Make an age key pair **on a machine you trust, offline if possible**
   (`age-keygen -o key.txt`), put only the public key in `F3IL_AGE_RECIPIENT`,
   print the private key and store it offline. Add your named successor's
   public key after a comma if you want them to be able to open it too.
5. Add a Prometheus scrape job for `host.docker.internal:9092` once Litestream
   is running.

## Not done, not verified

- **R2 was not exercised.** Only the local `file://` replica was tested; the R2
  URL form comes from Litestream's S3-compatible guide and has not been run.
- **Sealed snapshots are not uploaded anywhere.** They are written to
  `sealed-backups/` on this machine; getting them off-site, and the 30-daily /
  12-monthly retention, are still to do. Nothing is ever deleted by the script.
- **The real `memory.db` has not been replicated or restored.**
- **Scrape instead of push** (defect 2) is not done; the backend still pushes
  to the Pushgateway.
- **Faro, OpenTelemetry, Alloy, Loki and Tempo** are not started. Faro needs the
  Phase 2 frontend to instrument.
- **Per-memory "never back up"** needs a schema change and belongs with the
  memory vault in Phase 2.
- The monthly drill is not scheduled; it is a command you run.
