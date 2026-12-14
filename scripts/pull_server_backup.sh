#!/bin/bash
# Pull a consistent copy of the server's Margin home (database, books, card images, read-aloud audio, config.toml)
# into server-backup/ here. Not colab/: it holds the Google sign-in of the `colab` command, which stays on the server
# (sign in again after a restore: `margin colab sign-in`, docs/reference.md).
#
# The server holds the live data and no backup credentials; the laptop's daily restic job runs this first
# (ExecStartPre in ~/.config/systemd/user/restic-backup@frequent.service.d/margin-pull.conf), so the copy ends
# up in the backup.
#
#   scripts/pull_server_backup.sh [ssh-host]     # default: $MARGIN_SERVER, else "rdwhite-vps" (~/.ssh/config)
#
# Restore: on the server, `docker compose stop` in ~/margin, copy server-backup/margin.db, books/, media/, audio/
# and config.toml into ~/margin/data/, then `docker compose start`.
set -euo pipefail

HOST="${1:-${MARGIN_SERVER:-rdwhite-vps}}"
REMOTE_DIR="${MARGIN_SERVER_DIR:-margin}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/server-backup"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)

# After a resume the network can take a while; the backup job that calls this shouldn't wait for ever.
for attempt in 1 2 3 4 5 6; do
    "${SSH[@]}" "$HOST" true 2>/dev/null && break
    [ "$attempt" -eq 6 ] && { echo "margin backup: $HOST unreachable, keeping the previous copy" >&2; exit 1; }
    sleep 20
done

umask 077
mkdir -p "$DEST/books" "$DEST/media" "$DEST/audio"
TMP="$(mktemp -d "$DEST/.incoming.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# SQLite's online backup, run inside the container: safe while the server is writing.
"${SSH[@]}" "$HOST" "cd $REMOTE_DIR && docker compose exec -T web python -c '
import sqlite3
src = sqlite3.connect(\"/app/data/margin.db\")
dst = sqlite3.connect(\"/app/data/backup-snapshot.db\")
src.backup(dst)
dst.close()
'"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/data/backup-snapshot.db" "$TMP/margin.db"
"${SSH[@]}" "$HOST" "rm -f $REMOTE_DIR/data/backup-snapshot.db"
scp -q -o BatchMode=yes "$HOST:$REMOTE_DIR/data/config.toml" "$TMP/config.toml"

CHECK="$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("pragma integrity_check").fetchone()[0])' "$TMP/margin.db")"
[ "$CHECK" = "ok" ] || { echo "margin backup: the downloaded database failed its integrity check ($CHECK)" >&2; exit 1; }

# Books are only ever added or deleted, never changed: mirror the folder.
rsync -a --delete -e "ssh -o BatchMode=yes" "$HOST:$REMOTE_DIR/data/books/" "$DEST/books/"
# Card images likewise (named by their content); the folder appears with the first one.
if "${SSH[@]}" "$HOST" "test -d $REMOTE_DIR/data/media"; then
    rsync -a --delete -e "ssh -o BatchMode=yes" "$HOST:$REMOTE_DIR/data/media/" "$DEST/media/"
fi
# Read-aloud audio rendered on Colab (hours of GPU time to make again); the folder appears with the first book.
if "${SSH[@]}" "$HOST" "test -d $REMOTE_DIR/data/audio"; then
    rsync -a --delete -e "ssh -o BatchMode=yes" "$HOST:$REMOTE_DIR/data/audio/" "$DEST/audio/"
fi

mv -f "$TMP/margin.db" "$DEST/margin.db"
mv -f "$TMP/config.toml" "$DEST/config.toml"
date -Is > "$DEST/pulled-at"
echo "margin backup: margin.db ($(du -h "$DEST/margin.db" | cut -f1)), $(find "$DEST/books" -type f | wc -l) book file(s), $(find "$DEST/media" -type f | wc -l) image(s) and $(find "$DEST/audio" -name '*.opus' | wc -l) audio file(s) pulled from $HOST"
