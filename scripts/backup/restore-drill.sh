#!/bin/sh
# Restore drill: restore memory.db from the replica into a scratch file, check
# it, and compare it with the live database. Never writes to the live database.
#
# "A backup nobody has restored is not yet verified." Exit 0 = drill passed.
# The result is written next to the database as .f3il-restore-drill.json, which
# the memory bridge exposes as f3il_backup_restore_drill_* metrics.
set -eu

DB="${F3IL_DB_PATH:-/data/memory.db}"
STATUS="$(dirname "$DB")/.f3il-restore-drill.json"
WORK="$(mktemp -d)"
OUT="$WORK/restored.db"
trap 'rm -rf "$WORK"' EXIT

finish() { # ok(0|1) restored live detail
    printf '{"ts":%s,"ok":%s,"restored_memories":%s,"live_memories":%s,"detail":"%s"}\n' \
        "$(date +%s)" "$([ "$1" = 0 ] && echo true || echo false)" "${2:-null}" "${3:-null}" "$4" > "$STATUS"
    echo "restore drill: $4 (restored=${2:-?} live=${3:-?})"
    exit "$1"
}

if ! litestream restore -config /etc/litestream.yml -o "$OUT" -integrity-check full "$DB"; then
    finish 1 "" "" "litestream restore failed"
fi

IC="$(sqlite3 "$OUT" 'PRAGMA integrity_check;' 2>&1 || true)"
[ "$IC" = "ok" ] || finish 1 "" "" "integrity_check failed"

count() { sqlite3 -cmd '.timeout 5000' "$1" 'SELECT COUNT(*) FROM memories;'; }
RESTORED="$(count "$OUT")" || finish 1 "" "" "restored file has no memories table"

if [ ! -f "$DB" ]; then
    # Disaster case: nothing live to compare with. The restore itself is the result.
    finish 0 "$RESTORED" "" "restored and intact; no live database to compare"
fi

# The replica trails the live file by about a second, so allow one catch-up.
LIVE="$(count "$DB")"
if [ "$RESTORED" != "$LIVE" ]; then
    sleep "${F3IL_DRILL_RETRY_S:-5}"
    rm -f "$OUT" "$OUT-wal" "$OUT-shm"
    litestream restore -config /etc/litestream.yml -o "$OUT" -integrity-check full "$DB" \
        || finish 1 "" "$LIVE" "litestream restore failed on retry"
    RESTORED="$(count "$OUT")"; LIVE="$(count "$DB")"
fi
[ "$RESTORED" = "$LIVE" ] || finish 1 "$RESTORED" "$LIVE" "restored copy is missing memories"

# Same rows, not just the same number of them.
SUM='SELECT COALESCE(SUM(LENGTH(id) + LENGTH(content)), 0) FROM memories;'
[ "$(sqlite3 "$OUT" "$SUM")" = "$(sqlite3 -cmd '.timeout 5000' "$DB" "$SUM")" ] \
    || finish 1 "$RESTORED" "$LIVE" "restored copy differs from live"

finish 0 "$RESTORED" "$LIVE" "passed"
