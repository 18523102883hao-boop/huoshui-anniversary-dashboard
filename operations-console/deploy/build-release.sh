#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
revision="${RELEASE_REVISION:-$(git rev-parse HEAD 2>/dev/null || echo local)}"
out="${ARTIFACT_DIR:-$PWD/.release}"
mkdir -p "$out"
npm run build:web
test -s dist-web/index.html
build="$(shasum -a 256 dist-web/index.html | cut -d ' ' -f 1)"
node -e 'console.log(JSON.stringify({revision:process.argv[1],build:process.argv[2]}))' "$revision" "$build" > dist-web/release.json
name="coachmate-operations-${revision:0:12}.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$out/$name" -C .. \
  operations-console/server.mjs operations-console/package.json operations-console/package-lock.json \
  operations-console/src operations-console/dist-web operations-console/performance \
  operations-console/tv operations-console/report operations-console/deploy operations-console/sql \
  operations-console/scripts/sync-getnote-meetings.mjs \
  operations-sync/sync_deals.py operations-sync/sync_workload.py operations-sync/run_job.py \
  operations-sync/meeting_drafts.py operations-sync/LOCAL-CONFIG.md
(cd "$out" && shasum -a 256 "$name" > "$name.sha256" && shasum -a 256 -c "$name.sha256")
