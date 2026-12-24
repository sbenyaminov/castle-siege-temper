#!/usr/bin/env bash
# Fast inner loop for a module: splice an author source into the proof file Temper's admission generated for its
# contract (the Input/Answer types), add the same opaque f64 stand-ins admission adds (Temper decision 175: Verus reads
# each f64 function as "returns some f64", promising nothing), then run the pinned Verus on it. Seconds, not minutes.
#   tools/verus-module.sh <module source .rs> [generated proof.rs template] [extra verus args...]
# The real gate is still tools/admit.sh, which generates the proof file afresh and also builds the .wasm with rustc.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
src="$(realpath "$1")"
tpl="${2:-$here/.admit/castle/store/modules/castle_engine/work/proof.rs}"
work="$here/.admit/verus-inner"; mkdir -p "$work"
. "$HOME/opt/temper-v2-env.sh"
open=$(grep -n '^pub mod module_source {' "$tpl" | cut -d: -f1)
tail_at=$(grep -n '^pub fn the_contract_holds' "$tpl" | cut -d: -f1)
stand_ins() {
  for f in floor ceil round trunc fract sqrt exp ln sin cos tan asin acos atan abs signum recip to_degrees to_radians; do
    grep -q "\.$f(" "$src" && grep -q "assume_specification\[ <f64>::$f \]" "$tpl" || { grep -q "\.$f(" "$src" && echo "pub assume_specification[ <f64>::$f ](x: f64) -> f64;"; } || true
  done
  for f in hypot atan2 powf max min copysign rem_euclid; do
    grep -q "\.$f(" "$src" && grep -q "assume_specification\[ <f64>::$f \]" "$tpl" || { grep -q "\.$f(" "$src" && echo "pub assume_specification[ <f64>::$f ](x: f64, other: f64) -> f64;"; } || true
  done
  grep -q "\.powi(" "$src" && echo "pub assume_specification[ <f64>::powi ](x: f64, n: i32) -> f64;" || true
  grep -q "\.clamp(" "$src" && echo "pub assume_specification[ <f64>::clamp ](x: f64, min: f64, max: f64) -> f64;" || true
}
{ head -n "$((open - 1))" "$tpl"; stand_ins; sed -n "${open}p" "$tpl"; echo "use super::*;"; cat "$src"; echo "}"; tail -n "+$tail_at" "$tpl"; } > "$work/proof.rs"
cd "$work" && verus proof.rs --crate-type=lib "${@:3}"
