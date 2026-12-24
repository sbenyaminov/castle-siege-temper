#!/bin/bash
# One command: bring the whole stack up (tools/run-local.sh, detached), run the live 2-player WebSocket test, stop it all.
set -u
here=$(cd "$(dirname "$0")/../.." && pwd)
run=$here/.run/live-test
DETACH=1 "$here/tools/run-local.sh" "$run" || exit 1
gw=$(sed -n 's/^GATEWAY_URL=//p' "$run/endpoints.txt")
node "$here/tools/live/two-players.ts" "$gw"; code=$?
"$here/tools/stop-local.sh" "$run"
exit $code
