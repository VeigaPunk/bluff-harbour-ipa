#!/usr/bin/env bash
# Opens URLs in the simulator on request of the release smoke test (UITests/ReleaseSmokeTests.swift), so its deep
# links go through `xcrun simctl openurl` (the system's URL routing, as from another app) rather than XCUITest.
#
# Usage: ci/sim-openurl.sh SIM_UDID DIR
#
# File protocol in DIR (the test writes into it from the simulator; host paths are reachable from simulator
# processes): the test writes openurl-<N>.url holding one URL; this script runs `xcrun simctl openurl SIM_UDID URL`
# and answers with openurl-<N>.done, whose first line is simctl's exit status and the rest its output. A file named
# `stop` ends the loop. Runs on macOS's bash 3.2.
set -u

if [ $# -ne 2 ]; then
  echo "usage: $0 SIM_UDID DIR" >&2
  exit 2
fi
udid=$1
dir=$2
mkdir -p "$dir"
echo "sim-openurl: watching $dir"
while [ ! -e "$dir/stop" ]; do
  for req in "$dir"/openurl-*.url; do
    [ -f "$req" ] || continue
    base=${req%.url}
    [ -e "$base.done" ] && continue
    url=$(head -n 1 "$req")
    out=$(xcrun simctl openurl "$udid" "$url" 2>&1)
    code=$?
    echo "sim-openurl: $(date -u +%H:%M:%S) simctl openurl $url -> exit $code${out:+: $out}"
    printf '%s\n%s\n' "$code" "$out" > "$base.part"
    mv "$base.part" "$base.done"
  done
  sleep 0.2
done
echo "sim-openurl: stopped"
