#!/usr/bin/env bash
# Run on your Mac, from the repo: packs the current commit and deploys it on the VPS.
#   deploy/send.sh              deploys HEAD (the branch you are on)
#   deploy/send.sh <git-ref>    deploys that branch/commit
# Uses your normal SSH key. Settings never travel: they live on the server in /root/dp7-app.env.
set -euo pipefail
HOST="${DP7_HOST:-root@31.97.235.134}"
REF="${1:-HEAD}"
cd "$(git rev-parse --show-toplevel)"
SHA="$(git rev-parse --short "$REF")"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
git archive --format=tar.gz -o "$TMP/dp7.tgz" "$REF"
echo "==> sending $SHA"
ssh "$HOST" 'mkdir -p /root/dp7-incoming'
scp -q "$TMP/dp7.tgz" "$HOST:/root/dp7-incoming/dp7.tgz"
scp -q deploy/deploy.sh "$HOST:/root/dp7-incoming/deploy.sh"
ssh "$HOST" "DP7_APPS=${DP7_APPS:-dp7-web,dp7-wa} bash /root/dp7-incoming/deploy.sh /root/dp7-incoming/dp7.tgz"
