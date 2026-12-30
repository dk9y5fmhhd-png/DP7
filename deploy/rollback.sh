#!/usr/bin/env bash
# DP7 rollback. Runs ON the VPS. Points "current" back at the release that was live before the last deploy.
#   deploy/rollback.sh           go back one release
#   deploy/rollback.sh --remove  stop and remove the dp7-* pm2 apps (nginx is left alone)
# Database upgrades are additive, so older code runs on the upgraded database.
set -euo pipefail
RELEASES="${DP7_RELEASES:-/root/dp7-releases}"
CURRENT="${DP7_CURRENT:-/root/dp7-current}"
APPS="${DP7_APPS:-dp7-web,dp7-wa}"

if [ "${1:-}" = "--remove" ]; then
  for app in dp7-web dp7-wa; do
    if pm2 describe "$app" >/dev/null 2>&1; then pm2 stop "$app" || true; pm2 delete "$app" || true; fi
  done
  pm2 save
  echo "Removed the dp7-* apps. The nginx site is untouched."
  exit 0
fi

PREV="$(cat "$RELEASES/.previous" 2>/dev/null || true)"
[ -n "$PREV" ] && [ -d "$PREV" ] || { echo "ERROR: no previous release recorded" >&2; exit 1; }
echo "==> going back to $(basename "$PREV")"
ln -sfn "$PREV" "$CURRENT"
pm2 startOrReload "$PREV/ecosystem.config.js" --only "$APPS" --update-env
pm2 save
for _ in $(seq 1 20); do curl -fsS http://127.0.0.1:5019/health >/dev/null 2>&1 && { echo "Done: back on $(basename "$PREV")."; exit 0; }; sleep 2; done
echo "WARNING: the old release did not answer /health either." >&2; exit 1
