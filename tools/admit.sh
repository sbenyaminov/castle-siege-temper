#!/usr/bin/env bash
# Our own copy of Temper's authoring loop (vendor/temper/checks/authoring-pilot/admit), kept OUTSIDE vendor/ so Temper
# core stays untouched.
#
#   tools/admit.sh <authored spec.qnt> [out dir]
#
# 1. fill:      Temper's one generator writes the spec's "temper:generated" part (record tables + the wrapper Quint's
#               simulator runs). The loader refuses any spec whose generated part differs, so we always regenerate.
# 2. admission: the production temper-admission program with its pinned tools (cvc5, z3, Verus, Ethos, Logos,
#               module_compile, rustc) proves the spec's rules, runs the explorer + seeds (DST) and writes a verdict.
# Exit 0 = admitted; 1 = refused; 2 = could not run.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
temper="$here/vendor/temper"
spec="$(realpath "$1")"
out="${2:-$here/.admit/$(basename "$spec" .qnt)}"
mkdir -p "$out"
cd "$temper" || exit 2
. "$HOME/opt/temper-v2-env.sh"
target="${CARGO_TARGET_DIR:-$temper/target}"
cargo build -q --locked -p temper-admission -p temper-check -p temper-ir -p temper-sim || exit 2
fill="$target/our-tools/fill"
mkdir -p "$(dirname "$fill")"
if [ ! -x "$fill" ] || [ "$target/debug/libtemper_check.rlib" -nt "$fill" ]; then
    rustc --edition 2024 -o "$fill" -L "dependency=$target/debug/deps" \
        --extern "temper_check=$target/debug/libtemper_check.rlib" \
        --extern "temper_ir=$target/debug/libtemper_ir.rlib" \
        checks/authoring-pilot/fill.rs || exit 2
fi
"$fill" "$spec" "$out/spec.qnt" "$out/read"
filled=$?
if [ "$filled" -ne 0 ]; then echo "fill: refused (exit $filled)"; exit 1; fi
echo "fill: ok -> $out/spec.qnt ($(cat "$out/read"))"
[ "${FILL_ONLY:-0}" = 1 ] && exit 0
rm -rf "$out/store"
tools="${TEMPER_V2_SOLVERS:-$HOME/opt/solvers}:$(dirname "$(rustup which rustc)"):$HOME/opt/verus-0.2026.10.26/verus-x86-linux:$target/debug:$PATH"
extra=()
[ -n "${STAND_IN_PASSES:-}" ] && extra=(--stand-in-passes "$STAND_IN_PASSES")
# The bundle: the filled spec plus the app's module sources (modules/*.rs beside the authored spec), in Temper's bundle form.
app_dir="$(dirname "$spec")"; bundle_dir="$out/bundle"; rm -rf "$bundle_dir"; mkdir -p "$bundle_dir"
cp "$out/spec.qnt" "$bundle_dir/spec.qnt"
[ -d "$app_dir/modules" ] && cp -r "$app_dir/modules" "$bundle_dir/modules"
"$here/tools/bundle.sh" "$bundle_dir" "$out/bundle.txt" >/dev/null
# The stand-in reviewer passes our own module sources (each verdict then says "stand-in reviewer, not a review").
if [ -z "${STAND_IN_PASSES:-}" ] && [ -d "$app_dir/modules" ]; then
  sha256sum "$app_dir"/modules/*.rs | cut -d' ' -f1 > "$out/stand-in-passes"; extra=(--stand-in-passes "$out/stand-in-passes")
fi
admit="$target/debug/temper-admission"
if [ "${DEV_UNPINNED:-0}" = 1 ]; then
  admit="$target/our-tools/admit-dev"
  if [ ! -x "$admit" ] || [ "$here/tools/admit-dev.rs" -nt "$admit" ] || [ "$target/debug/libtemper_admission.rlib" -nt "$admit" ]; then
    rustc --edition 2024 -o "$admit" -L "dependency=$target/debug/deps" \
      --extern "temper_admission=$target/debug/libtemper_admission.rlib" \
      --extern "temper_check=$target/debug/libtemper_check.rlib" "$here/tools/admit-dev.rs" || exit 2
  fi
fi
PATH="$tools" "$admit" --bundle "$out/bundle.txt" --store "$out/store" "${extra[@]}" | tee "$out/admission.log"
status=${PIPESTATUS[0]}
find "$out/store" -type f -name '*.verdict' -exec grep -hE '^(rule|bound|seed|explored) ' {} + 2>/dev/null | tee "$out/rules.log"
exit $status
