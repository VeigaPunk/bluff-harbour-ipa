#!/usr/bin/env bash
# Builds App/Sources/LocalServer.swift (with Log.swift) for this machine and checks it over loopback sockets against a
# copy of Web/ (tools/check-server/check.py). The copy also gets symlinks that point out of it and one that stays inside.
# Needs swiftc (Linux or macOS) and python3; works under $TMPDIR (or /tmp when unset).
# SWIFTC_FLAGS adds compiler flags, for example "-sanitize=address" or "-sanitize=thread".
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/bh-check-server.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
swiftc ${SWIFTC_FLAGS:--O} -swift-version 5 -o "$work/server" \
  "$here/App/Sources/LocalServer.swift" "$here/App/Sources/Log.swift" "$here/tools/check-server/main.swift"
cp -R "$here/Web" "$work/web"
mkdir -p "$work/outside"
echo "outside Web/" > "$work/outside/hostname"
ln -s "$work/outside" "$work/web/escape"
ln -s "$work/outside/hostname" "$work/web/host.txt"
ln -s index.html "$work/web/inside.html"
mkdir -p "$work/home"
# The server remembers its port in UserDefaults; keep that out of the real home directory.
HOME="$work/home" python3 "$here/tools/check-server/check.py" "$work/server" "$work/web"
