#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
LAN_IP="${1:-$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo 127.0.0.1)}"
LICENSE_URL="http://${LAN_IP}:3000"
if [[ "$LAN_IP" == http* ]]; then
  LICENSE_URL="$LAN_IP"
fi

echo "=========================================================="
echo "  VOXLY STUDIO PRO — BUILD BO CAI WINDOWS (.EXE) QUA LAN"
echo "  License Server URL: $LICENSE_URL"
echo "=========================================================="

cleanup() {
  rm -rf runtime
}
trap cleanup EXIT

PY_TOOL="python3"
if [ -x "venv/bin/python3" ]; then
  PY_TOOL="venv/bin/python3"
fi

"$PY_TOOL" scripts/prepare_desktop_runtime.py --clean --target win32-x64 --skip-pip --license-url "$LICENSE_URL"
npx electron-builder --win nsis --x64

echo "✅ Hoàn tất! File cài đặt Windows LAN nằm tại thư mục dist-desktop/"
ls -lh dist-desktop/*.exe
