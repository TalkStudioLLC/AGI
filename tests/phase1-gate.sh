#!/usr/bin/env bash
# Phase 1 exit gate: "first restore drill passes".
#
# Runs the whole backup path against a THROWAWAY database in a temp folder —
# never the real memory.db — in its own compose project, and removes that
# project (containers and its replica volume) at the end:
#
#   1. Litestream replicates the database while rows are being written.
#   2. The restore drill restores it elsewhere and it matches the live file.
#   3. Disaster: the database is deleted, restored from the replica, and intact.
#   4. A sealed (age-encrypted) snapshot is made, opens only with the private
#      key, and matches.
#
#   bash tests/phase1-gate.sh        (exit 0 = gate passed; needs Docker)
set -u
export MSYS_NO_PATHCONV=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT="f3il-phase1-gate-$$"
TMP="$(mktemp -d)"
mkdir -p "$TMP/data" "$TMP/sealed" "$TMP/key"
hostpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else echo "$1"; fi; }
export F3IL_DATA_DIR="$(hostpath "$TMP/data")"
export F3IL_SEALED_HOST_DIR="$(hostpath "$TMP/sealed")"
export F3IL_LITESTREAM_METRICS_PORT="${F3IL_GATE_METRICS_PORT:-19092}"
unset F3IL_AGE_RECIPIENT

# By default the replica is a local volume. To run the same gate against real
# object storage (Cloudflare R2), set F3IL_GATE_REPLICA_URL to an s3:// URL
# under a THROWAWAY path, plus F3IL_R2_ACCESS_KEY_ID / F3IL_R2_SECRET_ACCESS_KEY.
# The real replica path from .env is never used: compose is given an empty env
# file below, so nothing is read from the repo's .env.
if [ -n "${F3IL_GATE_REPLICA_URL:-}" ]; then
    export F3IL_REPLICA_URL="$F3IL_GATE_REPLICA_URL"
    echo "replica: object storage (throwaway path)"
else
    unset F3IL_REPLICA_URL F3IL_R2_ACCESS_KEY_ID F3IL_R2_SECRET_ACCESS_KEY
    echo "replica: local volume"
fi
: > "$TMP/empty.env"

dc() { docker compose --env-file "$(hostpath "$TMP/empty.env")" -p "$PROJECT" -f "$(hostpath "$ROOT/docker-compose.backup.yml")" --project-directory "$(hostpath "$ROOT")" "$@"; }
# sqlite3 / age inside the backup image, with the temp folders mounted.
tool() { docker run --rm -v "$F3IL_DATA_DIR:/data" -v "$F3IL_SEALED_HOST_DIR:/sealed" -v "$(hostpath "$TMP/key"):/key" f3il-backup "$@"; }
sql() { tool sqlite3 -cmd '.timeout 10000' /data/memory.db "$1"; }

failed=0
check() { if [ "$2" = "ok" ]; then echo "PASS  $1"; else echo "FAIL  $1${3:+  — $3}"; failed=$((failed+1)); fi; }
is() { [ "$1" = "$2" ] && echo ok || echo "no"; }
cleanup() { dc --profile tools --profile nightly down -v --remove-orphans >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT

echo "building backup image..."
dc build -q litestream >/dev/null 2>&1; check "backup image builds" "$(is $? 0)"

# A database shaped like memory.db, in the default (non-WAL) journal mode.
sql "CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, context TEXT, timestamp TEXT NOT NULL);
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50)
     INSERT INTO memories SELECT 'seed-'||i, 'synthetic gate memory '||i, 'gate', datetime('now') FROM n;" >/dev/null
check "throwaway database created (50 rows)" "$(is "$(sql 'SELECT COUNT(*) FROM memories;')" 50)"

dc up -d litestream >/dev/null 2>&1; check "litestream starts" "$(is $? 0)"
up=no; for _ in $(seq 1 30); do
    curl -fs "http://127.0.0.1:$F3IL_LITESTREAM_METRICS_PORT/metrics" 2>/dev/null | grep -q '^litestream_' && { up=ok; break; }; sleep 1
done
check "litestream serves litestream_* metrics" "$up"
check "database is now in WAL mode" "$(is "$(sql 'PRAGMA journal_mode;')" wal)"

# Writes that arrive while replication is running.
sql "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25)
     INSERT INTO memories SELECT 'live-'||i, 'written during replication '||i, 'gate', datetime('now') FROM n;" >/dev/null
check "25 rows written during replication" "$(is "$(sql 'SELECT COUNT(*) FROM memories;')" 75)"
sleep 4

dc run --rm restore-drill; check "restore drill exits 0" "$(is $? 0)"
status="$(cat "$TMP/data/.f3il-restore-drill.json" 2>/dev/null)"
check "drill status records ok with 75 memories" \
    "$(case "$status" in *'"ok":true'*'"restored_memories":75'*'"live_memories":75'*) echo ok;; *) echo no;; esac)" "$status"

# Disaster: lose the database entirely, bring it back from the replica.
dc stop litestream >/dev/null 2>&1
rm -rf "$TMP/data/memory.db" "$TMP/data/memory.db-wal" "$TMP/data/memory.db-shm" "$TMP/data/.memory.db-litestream"
check "database deleted (disaster)" "$([ ! -e "$TMP/data/memory.db" ] && echo ok || echo no)"
dc run --rm restore-drill litestream restore -config /etc/litestream.yml -integrity-check full /data/memory.db >/dev/null 2>&1
check "restore to the original path exits 0" "$(is $? 0)"
check "restored database has all 75 memories" "$(is "$(sql 'SELECT COUNT(*) FROM memories;')" 75)"
check "restored database passes integrity_check" "$(is "$(sql 'PRAGMA integrity_check;')" ok)"
check "last row written before the disaster is there" "$(is "$(sql "SELECT content FROM memories WHERE id='live-25';")" "written during replication 25")"

# Sealed snapshot with a throwaway key pair made for this run only.
tool sh -c 'age-keygen -o /key/gate.key 2>/dev/null && age-keygen -y /key/gate.key > /key/gate.pub'
export F3IL_AGE_RECIPIENT="$(cat "$TMP/key/gate.pub")"
dc run --rm sealed-backup >/dev/null 2>&1; check "sealed backup exits 0" "$(is $? 0)"
sealed="$(ls "$TMP/sealed"/memory-*.db.age 2>/dev/null | head -1)"
check "sealed file written" "$([ -n "$sealed" ] && echo ok || echo no)"
if [ -n "$sealed" ]; then
    f="/sealed/$(basename "$sealed")"
    check "sealed file is not readable as a database" "$(tool sh -c "sqlite3 $f 'SELECT COUNT(*) FROM memories;' >/dev/null 2>&1 && echo no || echo ok")"
    check "sealed file contains no memory text" "$(grep -q 'synthetic gate memory' "$sealed" && echo no || echo ok)"
    check "wrong key cannot open it" "$(tool sh -c "age-keygen -o /key/other.key 2>/dev/null; age -d -i /key/other.key $f >/dev/null 2>&1 && echo no || echo ok")"
    check "right key opens it: 75 memories, intact" "$(is "$(tool sh -c "age -d -i /key/gate.key $f > /tmp/o.db && sqlite3 /tmp/o.db 'PRAGMA integrity_check; SELECT COUNT(*) FROM memories;' | tr '\n' ' '")" "ok 75 ")"
fi
unset F3IL_AGE_RECIPIENT
dc run --rm sealed-backup >/dev/null 2>&1; check "sealed backup refuses to run without a recipient key" "$([ $? -ne 0 ] && echo ok || echo no)"

echo
[ "$failed" = 0 ] && echo "GATE PASSED: first restore drill passes" || echo "GATE FAILED: $failed check(s)"
exit "$failed"
