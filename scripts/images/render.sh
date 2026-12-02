#!/bin/sh
# Renders public/og.png (1200x630) and public/apple-touch-icon.png (180x180) from the HTML in this folder
# with the locally installed Google Chrome. macOS only: it uses sips, and Chrome's macOS path unless CHROME is set.
# Run from the repo root: sh scripts/images/render.sh
set -e
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
DIR="$(cd "$(dirname "$0")" && pwd)"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
  --screenshot="$PWD/public/og.png" "file://$DIR/og.html" 2>/dev/null
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=512,512 \
  --screenshot="$DIR/icon-512.png" "file://$DIR/icon.html" 2>/dev/null
sips -z 180 180 "$DIR/icon-512.png" --out "$PWD/public/apple-touch-icon.png" >/dev/null
rm "$DIR/icon-512.png"
echo "Rendered public/og.png and public/apple-touch-icon.png"
