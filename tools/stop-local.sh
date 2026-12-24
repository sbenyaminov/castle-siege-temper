#!/bin/bash
# Stops what tools/run-local.sh started (DETACH=1 mode): tools/stop-local.sh [run directory]
here=$(cd "$(dirname "$0")/.." && pwd)
base=${1:-$here/.run/local}
[ -f "$base/pids" ] || { echo "nothing running"; exit 0; }
while read -r p; do kill "$p" 2>/dev/null; done <"$base/pids"
for _ in $(seq 1 50); do alive=0; while read -r p; do kill -0 "$p" 2>/dev/null && alive=1; done <"$base/pids"; [ $alive = 0 ] && break; sleep 0.2; done
while read -r p; do kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null; done <"$base/pids"
rm -f "$base/pids"
echo stopped
