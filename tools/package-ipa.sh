#!/usr/bin/env bash
# Packages a built BluffHarbour.app into a sideloadable .ipa: Payload/<Name>.app, ad-hoc signed, no entitlements.
#
# Usage: tools/package-ipa.sh APP_PATH OUT_IPA
#
# The .app comes from `xcodebuild build -sdk iphoneos ... CODE_SIGNING_ALLOWED=NO`. AltStore, SideStore and
# Sideloadly re-sign the bundle with the user's free Apple ID, so the ad-hoc signature only has to be valid and
# carry no entitlements (a free Apple ID cannot provision any capability). Needs macOS (codesign; zip, or ditto when zip
# is absent). Prints the IPA's size and SHA-256.
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 APP_PATH OUT_IPA" >&2
  exit 2
fi
app=${1%/}
out=$2
[ -d "$app" ] || { echo "error: no app bundle at $app" >&2; exit 1; }
case "$app" in *.app) ;; *) echo "error: $app is not a .app bundle" >&2; exit 1 ;; esac
command -v codesign >/dev/null || { echo "error: codesign not found (this step runs on macOS)" >&2; exit 1; }

out_dir=$(cd "$(dirname "$out")" && pwd)
out="$out_dir/$(basename "$out")"
work=$(mktemp -d "${TMPDIR:-/tmp}/bh-package-ipa.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM

mkdir "$work/Payload"
# -R keeps symlinks as symlinks and the tree as it is; -p keeps modes (the executable bit matters).
cp -Rp "$app" "$work/Payload/"
bundle="$work/Payload/$(basename "$app")"

# Leftovers of any earlier signing: a profile would be wrong for the re-signer, and stale seals would be replaced anyway.
find "$bundle" -name _CodeSignature -type d -prune -exec rm -rf {} +
find "$bundle" -name embedded.mobileprovision -type f -delete
find "$bundle" -name .DS_Store -type f -delete

# Nested code first (none expected for this app, but a framework or dylib must be sealed before its container).
while IFS= read -r -d '' nested; do
  echo "signing nested $(basename "$nested")"
  codesign --force --sign - --timestamp=none "$nested"
done < <(find "$bundle" -mindepth 1 \( -name '*.framework' -o -name '*.dylib' -o -name '*.appex' \) -print0 | sort -z -r)
codesign --force --sign - --timestamp=none "$bundle"
codesign --verify --strict --verbose=2 "$bundle"
codesign --display --verbose=2 "$bundle" 2>&1 | grep -E '^(Identifier|Format|Signature|CodeDirectory)' || true
if codesign --display --entitlements - --xml "$bundle" 2>/dev/null | grep -q '<key>'; then
  echo "error: the signature carries entitlements" >&2
  exit 1
fi

rm -f "$out"
# zip -y keeps symlinks, -X drops extra file attributes: no AppleDouble or __MACOSX entries. ditto when zip is absent.
if command -v zip >/dev/null; then
  (cd "$work" && zip -qry -X "$out" Payload)
else
  (cd "$work" && ditto -c -k --norsrc --keepParent Payload "$out")
fi

size=$(wc -c < "$out" | tr -d ' ')
if command -v shasum >/dev/null; then sum=$(shasum -a 256 "$out" | cut -d' ' -f1); else sum=$(sha256sum "$out" | cut -d' ' -f1); fi
echo "ipa: $out"
echo "size: $size bytes"
echo "sha256: $sum"
