#!/usr/bin/env bash
# Concatenates apps/castle-siege-temper/parts/*.qnt (in name order) into apps/castle-siege-temper/spec.qnt.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cat "$here"/apps/castle-siege-temper/parts/*.qnt > "$here/apps/castle-siege-temper/spec.qnt"
