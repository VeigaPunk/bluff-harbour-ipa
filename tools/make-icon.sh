#!/usr/bin/env bash
# Renders the iOS app icon from the Android adaptive icon, so both apps show the same die on oak.
#
# Usage: tools/make-icon.sh [SOURCE_REPO]
#   SOURCE_REPO  a checkout of VeigaPunk/bluff-harbour (default: ../bluff-harbour next to this checkout)
#
# Reads android/app/src/main/res/drawable/ic_launcher_background.xml and ic_launcher_foreground.xml (108x108 vector
# drawables), translates their paths into one SVG cropped to the adaptive icon's visible area (viewBox 18 18 72 72),
# and renders App/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png: 1024x1024, opaque RGB (iOS rejects an
# app icon with an alpha channel). Needs python3, rsvg-convert (librsvg) and magick (ImageMagick 7).
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
src=${1:-$here/../bluff-harbour}
drawables=$src/android/app/src/main/res/drawable
out=$here/App/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
for f in ic_launcher_background.xml ic_launcher_foreground.xml; do
  [ -f "$drawables/$f" ] || { echo "missing $drawables/$f" >&2; exit 1; }
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 - "$drawables/ic_launcher_background.xml" "$drawables/ic_launcher_foreground.xml" >"$work/icon.svg" <<'PY'
import sys
import xml.etree.ElementTree as ET
from xml.sax.saxutils import quoteattr

A = '{http://schemas.android.com/apk/res/android}'


def color(value):
    """Android #AARRGGBB / #RRGGBB / #ARGB / #RGB -> (#RRGGBB, opacity)."""
    v = value.lstrip('#')
    if len(v) in (3, 4):
        v = ''.join(c * 2 for c in v)
    if len(v) == 6:
        v = 'FF' + v
    if len(v) != 8:
        sys.exit(f'unsupported colour {value}')
    return '#' + v[2:], int(v[:2], 16) / 255


def path(el):
    attrs = {'d': el.get(A + 'pathData')}
    fill = el.get(A + 'fillColor')
    if fill:
        attrs['fill'], opacity = color(fill)
        opacity *= float(el.get(A + 'fillAlpha', '1'))
        if opacity < 1:
            attrs['fill-opacity'] = f'{opacity:.4g}'
    else:
        attrs['fill'] = 'none'  # Android's default fill is transparent, SVG's is black
    if el.get(A + 'fillType') == 'evenOdd':
        attrs['fill-rule'] = 'evenodd'
    stroke = el.get(A + 'strokeColor')
    if stroke:
        attrs['stroke'], opacity = color(stroke)
        opacity *= float(el.get(A + 'strokeAlpha', '1'))
        if opacity < 1:
            attrs['stroke-opacity'] = f'{opacity:.4g}'
        attrs['stroke-width'] = el.get(A + 'strokeWidth', '0')
        attrs['stroke-linecap'] = el.get(A + 'strokeLineCap', 'butt')
        attrs['stroke-linejoin'] = el.get(A + 'strokeLineJoin', 'miter')
        attrs['stroke-miterlimit'] = el.get(A + 'strokeMiterLimit', '4')
    return '<path ' + ' '.join(f'{k}={quoteattr(v)}' for k, v in attrs.items()) + '/>'


def layer(file):
    root = ET.parse(file).getroot()
    if root.tag != 'vector' or root.get(A + 'viewportWidth') != '108' or root.get(A + 'viewportHeight') != '108':
        sys.exit(f'{file}: expected a 108x108 vector drawable')
    out = []
    for el in root:
        if el.tag != 'path':
            sys.exit(f'{file}: unsupported element <{el.tag}>; extend tools/make-icon.sh')
        out.append('  ' + path(el))
    return out


print('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="18 18 72 72">')
for f in sys.argv[1:]:
    print('\n'.join(layer(f)))
print('</svg>')
PY

rsvg-convert --width 1024 --height 1024 --format png --output "$work/icon-rgba.png" "$work/icon.svg"
mkdir -p "$(dirname "$out")"
# Flatten onto the oak plank colour and drop the alpha channel: PNG colour type 2 (truecolour, no alpha).
magick "$work/icon-rgba.png" -background '#2A1A12' -alpha remove -alpha off -define png:color-type=2 "$out"
magick identify -format '%f %wx%h %[channels]\n' "$out"
