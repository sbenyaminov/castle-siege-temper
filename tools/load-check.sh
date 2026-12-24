#!/usr/bin/env bash
# tools/load-check.sh <authored spec> [module.rs ...]: generator (fill) + Temper's loader, printing the loader's refusal if any.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
target="$here/vendor/temper/target"
. "$HOME/opt/temper-v2-env.sh"
FILL_ONLY=1 "$here/tools/admit.sh" "$1" "$here/.admit/load" >/dev/null || { FILL_ONLY=1 "$here/tools/admit.sh" "$1" "$here/.admit/load"; exit 1; }
bin="$target/our-tools/load-check"
if [ ! -x "$bin" ] || [ "$here/tools/load-check.rs" -nt "$bin" ] || [ "$target/debug/libtemper_check.rlib" -nt "$bin" ]; then
  rustc --edition 2024 -o "$bin" -L "dependency=$target/debug/deps" \
    --extern "temper_check=$target/debug/libtemper_check.rlib" --extern "temper_ir=$target/debug/libtemper_ir.rlib" \
    "$here/tools/load-check.rs" || exit 2
fi
shift; "$bin" "$here/.admit/load/spec.qnt" "$@"
