#!/bin/sh
# Monta "Senhor Sapo Code.app" a partir do binário release (sem precisar do CLI do Tauri).
set -e
cd "$(dirname "$0")/.."
cargo build --release -p senhor-sapo-code
OUT="${CARGO_TARGET_DIR:-target}/release"
APP="$OUT/Senhor Sapo Code.app"
rm -rf "$APP" && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$OUT/senhor-sapo-code" "$APP/Contents/MacOS/"
ICONSET="$(mktemp -d)/sapo.iconset" && mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s apps/desktop/icons/icon.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) apps/desktop/icons/icon.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/icon.icns"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Senhor Sapo Code</string>
  <key>CFBundleDisplayName</key><string>Senhor Sapo Code</string>
  <key>CFBundleIdentifier</key><string>dev.senhorsapo.code</string>
  <key>CFBundleExecutable</key><string>senhor-sapo-code</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
echo "$APP"
