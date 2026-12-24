#!/usr/bin/env bash
# Builds an app's bundle in Temper's one bundle form: each file framed as "<byte length> <path>\n<text>\n", sorted by path.
# usage: tools/bundle.sh <app dir> <out file>     (the app dir holds spec.qnt and modules/*.rs)
set -euo pipefail
app="$1"; out="$2"
files=("spec.qnt")
for f in "$app"/modules/*.rs; do [ -e "$f" ] && files+=("modules/$(basename "$f")"); done
IFS=$'\n' sorted=($(printf '%s\n' "${files[@]}" | LC_ALL=C sort)); unset IFS
: > "$out"
for p in "${sorted[@]}"; do
  n=$(wc -c < "$app/$p" | tr -d ' ')
  printf '%s %s\n' "$n" "$p" >> "$out"; cat "$app/$p" >> "$out"; printf '\n' >> "$out"
done
echo "$out"
