#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
LICENSE_URL="${1:-https://voxly-license-master.onrender.com}"

echo "=========================================================="
echo "  VOXLY STUDIO PRO — DONG GOI BO CAI MACOS (.DMG)"
echo "  License Server URL: $LICENSE_URL"
echo "=========================================================="

cleanup() {
  rm -rf runtime/client_config.json
}
trap cleanup EXIT

PY_TOOL="python3"
if [ -x "venv/bin/python3" ]; then
  PY_TOOL="venv/bin/python3"
fi

"$PY_TOOL" scripts/prepare_desktop_runtime.py --target darwin-arm64 --license-url "$LICENSE_URL"
npx electron-builder --mac dmg --arm64

echo "✅ Hoàn tất! File cài đặt nằm tại thư mục dist-desktop/"
ls -lh dist-desktop/*.dmg
