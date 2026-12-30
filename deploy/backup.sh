#!/usr/bin/env bash
# Nightly pg_dump of the DP7 database only. Keeps 14 days. Runs ON the VPS.
# Cron (root):  30 2 * * * /root/dp7-current/deploy/backup.sh >> /root/backups/dp7/backup.log 2>&1
# Reads DATABASE_URL from /root/dp7-app.env. Nothing secret is stored here.
set -euo pipefail
ENV_FILE="${DP7_ENV_FILE:-/root/dp7-app.env}"
DEST="${BACKUP_DIR:-/root/backups/dp7}"
KEEP_DAYS=14
mkdir -p "$DEST"; chmod 700 "$DEST"
URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
[ -n "$URL" ] || { echo "DATABASE_URL missing in $ENV_FILE" >&2; exit 1; }
case "$URL" in */dp7_prod|*/dp7_prod\?*) ;; *) echo "refusing: DATABASE_URL is not dp7_prod" >&2; exit 1;; esac
OUT="$DEST/dp7_prod-$(date +%Y%m%d-%H%M%S).sql.gz"
pg_dump --no-owner --dbname="$URL" | gzip > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"; chmod 600 "$OUT"
find "$DEST" -name 'dp7_prod-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) wrote $OUT ($(du -h "$OUT" | cut -f1))"
# Restore into an EMPTY database:  gunzip -c FILE | psql "$URL"
