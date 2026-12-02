#!/bin/bash
# Pull a consistent copy of the server's Crucible home (database, books, config.toml) into server-backup/ here.
#
# The server holds the live data and no backup credentials; the laptop's daily restic job runs this first
# (ExecStartPre in ~/.config/systemd/user/restic-backup@frequent.service.d/crucible-pull.conf), so the copy ends
# up in the backup.
#
#   scripts/pull_server_backup.sh [ssh-host]     # default: $CRUCIBLE_SERVER, else "rdwhite-vps" (~/.ssh/config)
#
# Restore: on the server, `docker compose stop` in ~/crucible, copy server-backup/crucible.db, books/ and
# config.toml into ~/crucible/data/, then `docker compose start`.
set -euo pipefail

HOST="${1:-${CRUCIBLE_SERVER:-rdwhite-vps}}"
REMOTE_DIR="${CRUCIBLE_SERVER_DIR:-crucible}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/server-backup"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)

# After a resume the network can take a while; the backup job that calls this shouldn't wait for ever.
for attempt in 1 2 3 4 5 6; do
    "${SSH[@]}" "$HOST" true 2>/dev/null && break
    [ "$attempt" -eq 6 ] && { echo "crucible backup: $HOST unreachable, keeping the previous copy" >&2; exit 1; }
    sleep 20
done

umask 077
mkdir -p "$DEST/books"
TMP="$(mktemp -d "$DEST/.incoming.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# SQLite's online backup, run inside the container: safe while the server is writing.
"${SSH[@]}" "$HOST" "cd $REMOTE_DIR && docker compose exec -T web python -c '
import sqlite3
src = sqlite3.connect(\"/app/data/crucible.db\")
dst = sqlite3.connect(\"/app/data/backup-snapshot.db\")
src.backup(dst)
dst.close()
'"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/data/backup-snapshot.db" "$TMP/crucible.db"
"${SSH[@]}" "$HOST" "rm -f $REMOTE_DIR/data/backup-snapshot.db"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/data/config.toml" "$TMP/config.toml"

CHECK="$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("pragma integrity_check").fetchone()[0])' "$TMP/crucible.db")"
[ "$CHECK" = "ok" ] || { echo "crucible backup: the downloaded database failed its integrity check ($CHECK)" >&2; exit 1; }

# Books are only ever added or deleted, never changed: mirror the folder.
rsync -a --delete -e "ssh -o BatchMode=yes" "$HOST:$REMOTE_DIR/data/books/" "$DEST/books/"

mv -f "$TMP/crucible.db" "$DEST/crucible.db"
mv -f "$TMP/config.toml" "$DEST/config.toml"
date -Is > "$DEST/pulled-at"
echo "crucible backup: crucible.db ($(du -h "$DEST/crucible.db" | cut -f1)) and $(find "$DEST/books" -type f | wc -l) book file(s) pulled from $HOST"
