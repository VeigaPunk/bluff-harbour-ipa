#!/usr/bin/env bash
# Turns a released (device, arm64 iphoneos) Bluff Harbour .ipa into an .app the iOS Simulator installs and runs,
# without rebuilding it: the "arm64-to-sim" retarget.
#
# Usage: tools/ipa-to-sim.sh IPA OUT_DIR BUNDLE_ID
#
#   1. unzips the IPA into OUT_DIR (OUT_DIR/Payload/<Name>.app);
#   2. every Mach-O in the bundle: drops its code signature, then rewrites its LC_BUILD_VERSION platform from iOS to
#      iOS Simulator with vtool, keeping minos and sdk (dyld in the simulator loads only IOSSIMULATOR images; the
#      arm64 code itself is the same ABI on an Apple Silicon simulator). Every slice must be arm64;
#   3. Info.plist: CFBundleIdentifier becomes BUNDLE_ID (so `xcodebuild test`, which installs the scheme's Debug app
#      under the original id, cannot overwrite it; sideloading tools rewrite the id the same way), and
#      CFBundleSupportedPlatforms / DTPlatformName say iPhoneSimulator;
#   4. ad-hoc signs the bundle (nested code first), no entitlements, and verifies the seal.
# Writes OUT_DIR/retarget.json (what changed, with sha256 before/after) and prints the .app path as the last line.
# Needs macOS with Xcode (vtool, codesign, lipo, PlistBuddy, plutil).
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: $0 IPA OUT_DIR BUNDLE_ID" >&2
  exit 2
fi
ipa=$1
out=$2
new_id=$3
[ -f "$ipa" ] || { echo "error: no IPA at $ipa" >&2; exit 1; }
for tool in vtool codesign lipo plutil ditto; do
  command -v "$tool" >/dev/null || { echo "error: $tool not found (this step runs on macOS with Xcode)" >&2; exit 1; }
done
buddy=/usr/libexec/PlistBuddy

log() { echo "$(date -u +%H:%M:%S) $*"; }

rm -rf "$out"
mkdir -p "$out"
out=$(cd "$out" && pwd)
ditto -x -k "$ipa" "$out"
log "unzipped $(basename "$ipa")"
shopt -s nullglob
apps=("$out"/Payload/*.app)
shopt -u nullglob
[ ${#apps[@]} -eq 1 ] || { echo "error: expected one Payload/*.app in the IPA, found ${#apps[@]}" >&2; exit 1; }
app=${apps[0]}
plist="$app/Info.plist"
exe=$("$buddy" -c 'Print :CFBundleExecutable' "$plist")
old_id=$("$buddy" -c 'Print :CFBundleIdentifier' "$plist")
[ -f "$app/$exe" ] || { echo "error: CFBundleExecutable $exe is not in the bundle" >&2; exit 1; }

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
# "platform minos sdk" of a Mach-O's LC_BUILD_VERSION (vtool prints platform as a name, e.g. IOS or IOSSIMULATOR).
build_version() {
  vtool -show-build "$1" | awk '$1 == "platform" {p = $2} $1 == "minos" {m = $2} $1 == "sdk" {s = $2} END {print p, m, s}'
}

report="$out/retarget.json.lines"
: > "$report"
count=0
# Every Mach-O, innermost first, found by its magic number rather than its name (frameworks, dylibs, the
# executable): thin 32/64-bit in either byte order, or fat (0xcafebabe / 0xcafebabf).
machos() {
  python3 - "$1" <<'PY'
import os, sys
magics = {bytes.fromhex(m) for m in ("cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe", "cafebabf")}
found = []
for root, _, files in os.walk(sys.argv[1]):
    for name in files:
        path = os.path.join(root, name)
        if not os.path.islink(path):
            with open(path, "rb") as f:
                if f.read(4) in magics:
                    found.append(path)
sys.stdout.write("".join(p + "\0" for p in sorted(found, reverse=True)))
PY
}
while IFS= read -r -d '' f; do
  rel=${f#"$app/"}
  log "$rel: Mach-O"
  archs=$(lipo -archs "$f")
  case " $archs " in *" arm64 "*) ;; *) echo "error: $rel has no arm64 slice ($archs)" >&2; exit 1 ;; esac
  if [ "$archs" != arm64 ]; then
    echo "$rel: thinning [$archs] to arm64"
    lipo "$f" -thin arm64 -output "$f.thin"
    mv "$f.thin" "$f"
  fi
  before_sha=$(sha "$f")
  read -r platform minos sdk <<< "$(build_version "$f")"
  [ -n "$minos" ] && [ -n "$sdk" ] || { echo "error: $rel has no LC_BUILD_VERSION (vtool -show-build: $(vtool -show-build "$f" | tr '\n' ' '))" >&2; exit 1; }
  echo "$rel: arm64, LC_BUILD_VERSION platform $platform minos $minos sdk $sdk, sha256 $before_sha"
  case "$platform" in
    IOS|2)
      codesign --remove-signature "$f"
      vtool -set-build-version iossim "$minos" "$sdk" -replace -output "$f.sim" "$f"
      chmod "$(stat -f '%Lp' "$f")" "$f.sim"
      mv "$f.sim" "$f"
      ;;
    IOSSIMULATOR|7)
      echo "$rel: already built for the simulator"
      ;;
    *)
      echo "error: $rel is built for platform $platform, not iOS" >&2
      exit 1
      ;;
  esac
  read -r new_platform new_minos new_sdk <<< "$(build_version "$f")"
  case "$new_platform" in IOSSIMULATOR|7) ;; *) echo "error: $rel still says platform $new_platform" >&2; exit 1 ;; esac
  echo "$rel: now platform $new_platform minos $new_minos sdk $new_sdk"
  printf '{"path": "%s", "platform_before": "%s", "platform_after": "%s", "minos": "%s", "sdk": "%s", "sha256_before": "%s"}\n' \
    "$rel" "$platform" "$new_platform" "$new_minos" "$new_sdk" "$before_sha" >> "$report"
  count=$((count + 1))
done < <(machos "$app")
[ "$count" -gt 0 ] || { echo "error: no Mach-O found in $app" >&2; exit 1; }

plutil -replace CFBundleIdentifier -string "$new_id" "$plist"
plutil -replace CFBundleSupportedPlatforms -json '["iPhoneSimulator"]' "$plist"
if "$buddy" -c 'Print :DTPlatformName' "$plist" >/dev/null 2>&1; then
  plutil -replace DTPlatformName -string iphonesimulator "$plist"
fi
echo "Info.plist: CFBundleIdentifier $old_id -> $("$buddy" -c 'Print :CFBundleIdentifier' "$plist"), CFBundleSupportedPlatforms iPhoneSimulator"

# Old seals and any profile go; nested bundles are sealed before their container.
find "$app" -name _CodeSignature -type d -prune -exec rm -rf {} +
find "$app" -name embedded.mobileprovision -type f -delete
while IFS= read -r -d '' nested; do
  echo "signing nested ${nested#"$app/"}"
  codesign --force --sign - --timestamp=none "$nested"
done < <(find "$app" -mindepth 1 \( -name '*.framework' -o -name '*.dylib' -o -name '*.appex' \) -print0 | sort -z -r)
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict --verbose=2 "$app"
codesign --display --verbose=2 "$app" 2>&1 | grep -E '^(Identifier|Format|Signature|CodeDirectory)' || true

python3 - "$report" "$out/retarget.json" "$ipa" "$app" "$exe" "$old_id" "$new_id" <<'PY'
import hashlib, json, os, sys
lines, dest, ipa, app, exe, old_id, new_id = sys.argv[1:]
def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
machos = [json.loads(l) for l in open(lines) if l.strip()]
for m in machos:
    m["sha256_after"] = sha(os.path.join(app, m["path"]))
json.dump({
    "ipa": os.path.basename(ipa),
    "ipa_sha256": sha(ipa),
    "app": os.path.basename(app),
    "executable": exe,
    "bundle_id_before": old_id,
    "bundle_id_after": new_id,
    "machos": machos,
    "signature": "ad-hoc (codesign --sign -), no entitlements",
}, open(dest, "w"), indent=2)
PY
rm -f "$report"
echo "$app"
