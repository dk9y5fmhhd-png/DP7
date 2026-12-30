#!/usr/bin/env bash
# DP7 deploy. Runs ON the VPS. Puts a release live safely, and goes back by itself if it does not come up.
#
#   deploy/send.sh                      (on your Mac) packs the current commit and runs this on the server
#   bash /root/dp7-incoming/deploy.sh /root/dp7-incoming/dp7.tgz     (on the server, by hand)
#
# The idea (like Fairplay): the new release is built in its OWN folder while the old one keeps serving; the
# database is upgraded before the switch (a failure stops everything); only then does "current" move.
# Only touches pm2 apps named dp7-*. Never `pm2 restart/delete all`.
set -euo pipefail

TARBALL="${1:?usage: deploy.sh /path/to/dp7.tgz}"
RELEASES="${DP7_RELEASES:-/root/dp7-releases}"
CURRENT="${DP7_CURRENT:-/root/dp7-current}"
ENV_FILE="${DP7_ENV_FILE:-/root/dp7-app.env}"
WEB_PORT=5019
WA_PORT=5021
DB_NAME=dp7_prod
# DP7_APPS=dp7-web deploys the web app only (for a rehearsal that must not touch WhatsApp Web).
APPS="${DP7_APPS:-dp7-web,dp7-wa}"
KEEP=4

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "==> $*"; }

for c in node npm pm2 curl tar; do command -v "$c" >/dev/null || die "$c not found"; done
[ -f "$ENV_FILE" ] || die "$ENV_FILE missing (see deploy/ENV_CHECKLIST.md)"

# The settings file must point at OUR database and ports (so a mix-up can never touch another app).
grep -Eq "^DATABASE_URL=.*/${DB_NAME}([?].*)?\s*$" "$ENV_FILE" || die "DATABASE_URL must point at database '${DB_NAME}'"
grep -Eq "^PORT=${WEB_PORT}\s*$" "$ENV_FILE" || die "set PORT=${WEB_PORT}"
grep -Eq "^HOST=127\.0\.0\.1\s*$" "$ENV_FILE" || die "set HOST=127.0.0.1 (so the app is not reachable from the internet)"
grep -Eq "^WA_PORT=${WA_PORT}\s*$" "$ENV_FILE" || die "set WA_PORT=${WA_PORT}"
grep -Eq "^WA_SERVICE_URL=http://127\.0\.0\.1:${WA_PORT}\s*$" "$ENV_FILE" || die "set WA_SERVICE_URL=http://127.0.0.1:${WA_PORT}"
grep -Eq "^SESSION_SECRET=.{32,}" "$ENV_FILE" || die "SESSION_SECRET must be 32+ characters"
grep -Eq "^CREDENTIALS_ENCRYPTION_KEY=.{32,}" "$ENV_FILE" || die "CREDENTIALS_ENCRYPTION_KEY must be 32+ characters (the SAME value as on Railway)"
grep -Eq "^NODE_ENV=production\s*$" "$ENV_FILE" || die "set NODE_ENV=production"

# Ports: free, or already owned by our own pm2 app.
port_busy() { ss -ltnH "sport = :$1" 2>/dev/null | grep -q . ; }
pm2_online() { pm2 jlist 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.exit(JSON.parse(s).some(p=>p.name===process.argv[1]&&p.pm2_env.status==='online')?0:1)}catch(e){process.exit(1)}})" "$1"; }
if port_busy "$WEB_PORT" && ! pm2_online dp7-web; then die "port $WEB_PORT is used by something that is not dp7-web"; fi
case ",$APPS," in *,dp7-wa,*) WITH_WA=1;; *) WITH_WA=0;; esac
if [ "$WITH_WA" = 1 ] && port_busy "$WA_PORT" && ! pm2_online dp7-wa; then die "port $WA_PORT is used by something that is not dp7-wa"; fi

NAME="$(date +%Y%m%d%H%M%S)"
RELEASE="$RELEASES/$NAME"
PREVIOUS="$(readlink -f "$CURRENT" 2>/dev/null || true)"
mkdir -p "$RELEASE"
log "1/6 Unpacking release $NAME"
tar -xzf "$TARBALL" -C "$RELEASE"
ln -sfn "$ENV_FILE" "$RELEASE/.env"

cd "$RELEASE"
log "2/6 Installing (the old release keeps serving)"
npm ci --omit=dev --no-audit --no-fund

log "3/6 Upgrading the database (a failure here stops everything; nothing new goes live)"
set -a; . "$ENV_FILE"; set +a
npm run migrate

log "4/6 Switching and restarting: $APPS"
ln -sfn "$RELEASE" "$CURRENT"
pm2 startOrReload "$RELEASE/ecosystem.config.js" --only "$APPS" --update-env >/dev/null
pm2 save >/dev/null

log "5/6 Checking it is alive"
ok=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${WEB_PORT}/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
if [ "$ok" != 1 ]; then
  echo "THE NEW RELEASE DID NOT COME UP. Going back to the previous one." >&2
  if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ]; then
    ln -sfn "$PREVIOUS" "$CURRENT"
    pm2 startOrReload "$PREVIOUS/ecosystem.config.js" --only "$APPS" --update-env >/dev/null
  fi
  exit 1
fi
echo "$PREVIOUS" > "$RELEASES/.previous"

log "6/6 Tidying old releases (keeping the last $KEEP)"
(cd "$RELEASES" && ls -1d 2* 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | while read -r old; do
  [ "$RELEASES/$old" = "$(readlink -f "$CURRENT")" ] && continue
  rm -rf -- "${RELEASES:?}/$old"
done)
log "DEPLOYED $NAME"
