#!/usr/bin/env bash
# Pins the module's source hash into parts/90_app.qnt (Temper loads a module only by the sha256 of the exact source
# admission proved), then concatenates apps/castle-siege-temper/parts/*.qnt (in name order) into spec.qnt.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
app="$here/apps/castle-siege-temper"
h=$(sha256sum "$app/modules/castle_engine.rs" | cut -d' ' -f1)
sed -i -E "s/(name: \"castle_engine\", source_hash: \")[0-9a-f]{64}/\1$h/" "$app/parts/90_app.qnt"
cat "$app"/parts/*.qnt > "$app/spec.qnt"
echo "castle_engine source_hash $h"
