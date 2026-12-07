#!/bin/bash
# Build 性能模式—启动器.app for 脚手架+ v1.3.6.
# Usage: bash ci/launcher/macos/build.sh [output-dir]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$HERE/..}"
APP="$OUT/性能模式—启动器.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

swiftc -O -parse-as-library -target arm64-apple-macos13.0 \
  -framework AppKit -framework WebKit \
  -o "$APP/Contents/MacOS/性能模式—启动器" "$HERE/Launcher.swift"

cp "$HERE/Info.plist" "$APP/Contents/Info.plist"
cp "$HERE/Launcher.html" "$APP/Contents/Resources/Launcher.html"
chmod +x "$APP/Contents/MacOS/性能模式—启动器"
plutil -lint "$APP/Contents/Info.plist"
codesign --force --deep --sign - "$APP"
echo "built: $APP"
