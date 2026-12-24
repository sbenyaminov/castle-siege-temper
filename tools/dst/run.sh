#!/bin/bash
# The big deterministic simulation: tools/dst/run.sh [runs=16] [rooms per run=8] [hours=20] [parallel=8]
# Each run is temper-sim-app (vendor/temper, the simulator a node runs) over the ADMITTED bundle with its real WASM engine,
# on a virtual clock; then tools/dst/summarize.ts checks invariants over every trace and final record, and one run is
# repeated to prove the trace hash is reproducible.
set -u
here=$(cd "$(dirname "$0")/../.." && pwd)
runs=${1:-16} rooms=${2:-8} hours=${3:-20} par=${4:-8}
hash=$(basename "$(ls -d "$here"/.admit/castle/store/*/ | head -1)")
bundle=$here/.admit/castle/store/$hash
sim=$here/vendor/temper/target/debug/temper-sim-app
out=$here/.dst/run; rm -rf "$out"; mkdir -p "$out"
start=$(date +%s.%N)
for s in $(seq 1 "$runs"); do node "$here/tools/dst/gen.ts" "$s" "$rooms" "$hours" "$bundle" "$hash" >"$out/req-$s.json"; done
seq 1 "$runs" | xargs -P "$par" -I{} sh -c "'$sim' run '$out/req-{}.json' >'$out/out-{}.json' 2>'$out/err-{}.txt' || echo 'run {} failed' >>'$out/failures.txt'"
"$sim" run "$out/req-1.json" >"$out/again-1.json" 2>/dev/null
end=$(date +%s.%N)
node "$here/tools/dst/summarize.ts" "$out"/out-*.json >"$out/summary.json"
node -e 'const f=require("fs");const a=JSON.parse(f.readFileSync(process.argv[1])).trace_hash,b=JSON.parse(f.readFileSync(process.argv[2])).trace_hash;console.log("replay of run 1: "+(a===b?"identical trace hash "+a:"DIFFERENT "+a+" vs "+b))' "$out/out-1.json" "$out/again-1.json"
echo "wall seconds: $(node -e "console.log(($end-$start).toFixed(1))")  failures: $(cat "$out/failures.txt" 2>/dev/null | wc -l)"
cat "$out/summary.json"
[ "${KEEP:-0}" = 1 ] || rm -f "$out"/req-*.json "$out"/out-*.json "$out"/again-1.json  # ~1 GB of traces; KEEP=1 keeps them
