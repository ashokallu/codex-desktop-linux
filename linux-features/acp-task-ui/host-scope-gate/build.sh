#!/bin/sh
# Builds the static host scope gate from the tracked gate.c source.
#
# The build workflow compares a prepared output and its tracked inputs; it does
# not invoke this script automatically. Its flags are intentionally fixed. This
# script does not establish provenance, a signed admission, or isolation from
# another process running as the same user.
set -eu

here=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
out="$here/target/release"
[ -f "$here/gate.c" ] && [ ! -L "$here/gate.c" ] || {
  echo 'scope gate source is missing or unsafe' >&2
  exit 1
}
for directory in "$here/target" "$out"; do
  [ ! -L "$directory" ] || { echo 'scope gate output directory is a symlink' >&2; exit 1; }
  if [ -e "$directory" ]; then
    [ -d "$directory" ] || { echo 'scope gate output directory is invalid' >&2; exit 1; }
  else
    mkdir -m 0700 "$directory"
  fi
done
destination="$out/codex-acp-scope-gate"
[ ! -e "$destination" ] && [ ! -L "$destination" ] || {
  echo 'scope gate output already exists' >&2
  exit 1
}
temporary=$(mktemp -d "$out/.scope-gate.XXXXXXXX")
cleanup() {
  if ! rmdir -- "$temporary" 2>/dev/null; then
    echo "scope gate candidate retained at $temporary" >&2
  fi
}
trap cleanup 0
cc -std=c11 -O2 -Wall -Wextra -Werror -static \
  "$here/gate.c" -o "$temporary/gate"
chmod 0755 "$temporary/gate"
# A no-clobber move avoids replacing a destination that appeared meanwhile.
# Some mv versions return success when they skip an existing destination, so
# require the source name to have disappeared and retain it if it did not.
mv -n -- "$temporary/gate" "$destination"
if [ -e "$temporary/gate" ] || [ -L "$temporary/gate" ]; then
  echo 'scope gate output appeared during build' >&2
  exit 1
fi
