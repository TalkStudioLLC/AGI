#!/bin/sh
# Sealed snapshot: a consistent copy of memory.db, encrypted with age to a
# PUBLIC key, so only the holder of the matching private key can open it. The
# private key is never needed here and must not be on this machine's backup path.
#
#   F3IL_AGE_RECIPIENT   age public key (age1...). Several, comma-separated, are
#                        allowed (yours and a named successor's).
#   F3IL_SEALED_DIR      where the .age files go (default /sealed)
#
# Nothing is deleted: retention is left to you (or to bucket lifecycle rules).
# Open one with:  age -d -i <your-key-file> memory-<stamp>.db.age > memory.db
set -eu

DB="${F3IL_DB_PATH:-/data/memory.db}"
DEST="${F3IL_SEALED_DIR:-/sealed}"
STATUS="$(dirname "$DB")/.f3il-sealed-backup.json"
: "${F3IL_AGE_RECIPIENT:?set F3IL_AGE_RECIPIENT to your age public key (age1...)}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() {
    printf '{"ts":%s,"ok":false,"detail":"%s"}\n' "$(date +%s)" "$1" > "$STATUS"
    echo "sealed backup FAILED: $1" >&2
    exit 1
}

[ -f "$DB" ] || fail "database not found"
mkdir -p "$DEST"

# .backup takes a consistent snapshot even while the servers are writing.
sqlite3 -cmd '.timeout 10000' "$DB" ".backup '$WORK/memory.db'" || fail "sqlite backup failed"
[ "$(sqlite3 "$WORK/memory.db" 'PRAGMA integrity_check;')" = "ok" ] || fail "snapshot failed integrity_check"
N="$(sqlite3 "$WORK/memory.db" 'SELECT COUNT(*) FROM memories;')" || fail "snapshot has no memories table"

set --
OLDIFS="$IFS"; IFS=','
for r in $F3IL_AGE_RECIPIENT; do set -- "$@" -r "$r"; done
IFS="$OLDIFS"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DEST/memory-$STAMP.db.age"
age "$@" -o "$FILE.partial" "$WORK/memory.db" || fail "age encryption failed"
mv "$FILE.partial" "$FILE"

printf '{"ts":%s,"ok":true,"memories":%s,"bytes":%s,"file":"%s"}\n' \
    "$(date +%s)" "$N" "$(wc -c < "$FILE" | tr -d ' ')" "$(basename "$FILE")" > "$STATUS"
echo "sealed backup written: $FILE ($N memories)"
