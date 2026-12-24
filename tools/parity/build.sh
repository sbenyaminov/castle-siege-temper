#!/usr/bin/env bash
# Builds tools/parity/out/harness.wasm: Temper's generated Input/Answer types + the EXACT module source
# (apps/castle-siege-temper/modules/castle_engine.rs) + harness_tail.rs, with the pinned rustc for wasm32-unknown-unknown,
# erasing Verus-only syntax with the same verus_builtin_macros admission uses.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
work="$here/.admit/castle/store/modules/castle_engine/work/module.rs"
out="$here/tools/parity/out"; mkdir -p "$out"
. "$HOME/opt/temper-v2-env.sh"
cd "$here/vendor/temper"   # picks up the pinned toolchain (rust-toolchain.toml)
open=$(grep -n '^verus! {' "$work" | head -1 | cut -d: -f1)
mod=$(grep -n '^pub mod module_source {' "$work" | cut -d: -f1)
{
  echo '#![allow(unused, non_camel_case_types, non_snake_case, static_mut_refs)]'
  echo 'use verus_builtin_macros::verus;'
  echo 'verus! {'
  sed -n "$((open + 1)),$((mod - 1))p" "$work" | grep -v 'debug_message'
  echo 'pub mod module_source {'
  echo 'use super::*;'
  cat "$here/apps/castle-siege-temper/modules/castle_engine.rs"
  echo '}'
  echo '}'
  cat "$here/tools/parity/harness_tail.rs"
} > "$out/harness.rs"
rustc --edition=2021 --crate-type=cdylib --target=wasm32-unknown-unknown -C opt-level=3 --cap-lints=allow \
  --extern=verus_builtin_macros="$HOME/opt/verus-0.2026.10.26/verus-x86-linux/libverus_builtin_macros.so" \
  -o "$out/harness.wasm" "$out/harness.rs"
ls -la "$out/harness.wasm"
