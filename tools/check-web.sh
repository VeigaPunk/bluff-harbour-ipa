#!/usr/bin/env bash
# Runs the source's own Node checks (design/tests/harness.mjs, design/tests/room.mjs) against the synced Web/ copy.
# The checks import ../../logic.js, ../../src/*.js and ../../app/links.js, so Web/ and upstream-checks/ are laid
# out together in a throwaway directory (under $TMPDIR, or /tmp when unset) in the source repository's shape.
# Needs Node 20+ on PATH.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/bh-check-web.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
cp -R "$here/Web/." "$work/"
cp -R "$here/upstream-checks/." "$work/"
cd "$work"
echo "== node design/tests/harness.mjs"
node design/tests/harness.mjs
echo "== node design/tests/room.mjs"
node design/tests/room.mjs
