# Phase 1 — backup + monitor

Exit gate: **first restore drill passes.** Check it with `npm run test:restore-drill`
(needs Docker; uses a throwaway database, never the real `memory.db`).

**Gate met on 2026-12-22.** Litestream is replicating the real `memory.db` to
the private Cloudflare R2 bucket `f3il-memory` (path `tom/memory.db`), and the
restore drill passed against that replica:

```
post-restore integrity check passed  db=memory.db replica=s3
restore drill: passed (restored=135 live=135)
```

Other evidence from the same run:

- A plain copy was taken first: `memory.db.backup-20261222-pre-wal`
  (`integrity_check` ok, 135 memories).
- Before: `journal_mode=delete`. After: `journal_mode=wal`, `integrity_check`
  ok, 135 memories. No Windows `node` process had the file open, and Claude
  Desktop's config had no entry launching the server on the host.
- `litestream_sync_error_count 0`; Prometheus targets `f3il_litestream` and
  `sr_lab_memory_api` are UP; `f3il_backup_restore_drill_ok` reads 1.
- The memory image was rebuilt from `main` and still answers an MCP
  `initialize` handshake, before and after the switch to WAL.
- The same gate (`tests/phase1-gate.sh`) also passes end to end against R2 with
  a throwaway database under a throwaway path (set `F3IL_GATE_REPLICA_URL`);
  those test objects were deleted afterwards.

**The R2 key in use is temporary.** It is limited to the one bucket and expires
on 2026-12-23. Replace it before then (steps under "What you need to do"), or
replication stops.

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

1. **Rotate the R2 key (today).** Create an R2 account API token (Object Read &
   Write, bucket `f3il-memory` only), put its two values in `.env`
   (`F3IL_R2_ACCESS_KEY_ID`, `F3IL_R2_SECRET_ACCESS_KEY`), then
   `docker compose -f docker-compose.backup.yml up -d --force-recreate litestream`
   and `docker compose -f docker-compose.backup.yml run --rm restore-drill`.
   Delete the temporary token `f3il-litestream-temp-rotate-2026-12-22`.
2. **Make an age key pair** on a machine you trust, offline if possible
   (`age-keygen -o key.txt`), put only the public key in `F3IL_AGE_RECIPIENT`,
   print the private key and store it offline. Add your named successor's public
   key after a comma if you want them to be able to open it too. Then
   `docker compose -f docker-compose.backup.yml run --rm sealed-backup`.
3. **Do not run `node mcp-server.js` on Windows against this file any more**
   (see "Before you turn it on"). Use the container launch only.
4. Re-run the drill monthly. `f3il_backup_restore_drill_last_success_timestamp_seconds`
   is there to alert on when it goes stale.

## Not done, not verified

- ~~Sealed snapshots have not been made for the real database.~~ Done
  2026-12-23: `F3IL_AGE_RECIPIENT` is set, the first snapshot was made (135
  memories) and the `sealed-nightly` service (`--profile nightly`) makes one
  every 24 hours. The file starts with the age header and holds no readable
  database text. **Opening one has not been tested**: only the private key can,
  and it is not on this machine. Snapshots are written to `sealed-backups/` on
  this machine; getting them off-site, and the 30-daily / 12-monthly retention,
  are still to do. Nothing is ever deleted by the script.
- **Litestream to R2 is not client-side encrypted** (Litestream 0.5 dropped
  `age` support). R2 encrypts at rest, but Cloudflare can read the replica. The
  sealed snapshot is the copy only your key can open.
- ~~Scrape instead of push (defect 2).~~ Done 2026-12-22: Prometheus scrapes the
  backend, and run totals come from the run database so a restart cannot zero
  them. See FINDINGS.md defect 2. The four old orphaned runs (3, 20, 24, 25)
  were marked `failed` by hand on 2026-12-23, after copying the database to
  `srlab.duckdb.backup-20261223-pre-orphan-fix` in the same volume.
- **Faro, OpenTelemetry, Alloy, Loki and Tempo** are not started. Faro needs the
  Phase 2 frontend to instrument.
- **Per-memory "never back up"** needs a schema change and belongs with the
  memory vault in Phase 2.
- ~~The drill is not scheduled.~~ Done 2026-12-22: the `restore-drill-scheduled`
  service (`--profile drill`) runs it at start and every 7 days
  (`F3IL_DRILL_INTERVAL_S`). It is running and its first drill passed, 135 of
  135 from R2.
- ~~No alert rules.~~ Done 2026-12-22: 11 rules in
  `sr-lab/observability/alerts/f3il.rules.yml`, loaded by Prometheus.
  Delivery added 2026-12-23: Alertmanager 0.28.1 in the monitoring stack sends
  them to one Telegram chat (config shape in
  `sr-lab/observability/alerts/alertmanager.example.yml`; the bot token lives
  in a file beside the live config and is not in this repo). A test alert
  posted to Alertmanager was delivered. A real rule firing through Prometheus
  has not been observed since, because nothing is firing.
- Claude Desktop reconnecting to the memory server was not checked, and its
  config currently has no entry for it.

## Outside heartbeat (prepared, not switched on)

Prometheus and Alertmanager run on the machine they watch, so a dead machine
sends nothing. The fix is a dead man's switch:

- `sr-lab/observability/alerts/f3il.heartbeat.rules.yml` holds `Watchdog`, an
  alert that always fires.
- `alertmanager.example.yml` routes it to a `heartbeat` receiver that calls a
  ping address every 5 minutes and keeps it away from Telegram.
- The ping address belongs to a check on an outside service (for example
  healthchecks.io: period 5 minutes, grace 10 minutes, alert to Telegram or
  email). Save it as one line in `heartbeat-url` beside the live
  `alertmanager.yml`.

All three go in together: the rule without the route would message Telegram
twice a day. Both files pass `promtool check rules` and `amtool check-config`.
Nothing is live until the check exists and its address is saved.

