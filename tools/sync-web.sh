#!/usr/bin/env bash
# Copies the Bluff Harbour web game, untouched, from a commit of the source repository into this checkout.
#
# Usage: tools/sync-web.sh [SOURCE_REPO] [COMMIT]
#   SOURCE_REPO  a git checkout of VeigaPunk/bluff-harbour (default: ../bluff-harbour next to this checkout)
#   COMMIT       the commit to copy from (default: the one recorded in web-source.txt)
#
# Web/             exactly the files the Android app bundles as its assets (android/app/build.gradle.kts webPaths:
#                  the git-tracked files under index.html client.js logic.js style.css music.css src vendor
#                  assets-src), byte for byte from COMMIT. The iOS app bundles this folder as-is and serves it.
# upstream-checks/ the source's own Node checks and what they import beyond Web/ (design/tests/harness.mjs,
#                  design/tests/room.mjs, app/links.js); tools/check-web.sh runs them against Web/.
# web-source.txt   the source repository, commit, and the git blob id of every copied file, so a later sync or
#                  a check can tell exactly which game build the app carries.
#
# Files are read from the commit with git, never from the working tree, so local edits in the source never leak in.
# iOS-specific glue lives in App/, never in Web/: re-running this script replaces Web/ wholesale.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
src=${1:-$here/../bluff-harbour}
commit=${2:-}
if [ -z "$commit" ]; then
  commit=$(sed -n 's/^commit: //p' "$here/web-source.txt" 2>/dev/null || true)
  [ -n "$commit" ] || { echo "no COMMIT given and none recorded in web-source.txt" >&2; exit 2; }
fi
git -C "$src" rev-parse --git-dir >/dev/null 2>&1 || { echo "$src is not a git checkout" >&2; exit 1; }
commit=$(git -C "$src" rev-parse --verify "$commit^{commit}")

web_paths="index.html client.js logic.js style.css music.css src vendor assets-src"
check_paths="design/tests/harness.mjs design/tests/room.mjs app/links.js"

copy() { # copy DEST PATHS...: every blob under PATHS at $commit into DEST, listed on stdout as "blob path"
  dest=$1; shift
  rm -rf "$dest"; mkdir -p "$dest"
  # shellcheck disable=SC2086
  git -C "$src" ls-tree -r -z "$commit" -- "$@" | while IFS= read -r -d '' entry; do
    meta=${entry%%	*}; path=${entry#*	}
    set -- $meta
    [ "$2" = blob ] || { echo "unexpected $2 at $path" >&2; exit 1; }
    mkdir -p "$dest/$(dirname "$path")"
    git -C "$src" cat-file blob "$3" > "$dest/$path"
    printf '%s %s\n' "$3" "$path"
  done
}

tmp=$(mktemp "$here/.web-source.XXXXXX")
trap 'rm -f "$tmp"' EXIT HUP INT TERM
{
  echo "# Written by tools/sync-web.sh. Web/ and upstream-checks/ are untouched copies from this commit."
  echo "repository: VeigaPunk/bluff-harbour"
  echo "commit: $commit"
  echo "subject: $(git -C "$src" log -1 --format=%s "$commit")"
  echo "date: $(git -C "$src" log -1 --format=%cI "$commit")"
  echo
  echo "[Web]"
  # shellcheck disable=SC2086
  copy "$here/Web" $web_paths
  echo
  echo "[upstream-checks]"
  # shellcheck disable=SC2086
  copy "$here/upstream-checks" $check_paths
} > "$tmp"

[ -f "$here/Web/index.html" ] || { echo "index.html missing from $commit" >&2; exit 1; }
mv "$tmp" "$here/web-source.txt"
trap - EXIT HUP INT TERM
echo "Synced $(grep -c '^[0-9a-f]\{40\} ' "$here/web-source.txt") files from $commit"
