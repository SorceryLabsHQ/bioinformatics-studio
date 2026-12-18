#!/usr/bin/env bash
# build-mac-intel.sh — x64 (Intel) mac artifacts for an existing staging tree.
# electron-builder can cross-build the x64 Electron shell on Apple Silicon,
# but the bundled sorcery-worker is arch-specific: this script refuses to
# package unless dist/electron/backend/sorcery-worker actually contains x86_64.
# Produce that backend on real Intel hardware / an Intel CI runner (or a
# verified universal2 build), then use this script for the final packaging.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f scripts/signing.env ]; then
  echo "ERROR: scripts/signing.env missing — intel builds must sign too." >&2
  exit 1
fi
# shellcheck disable=SC1091
source scripts/signing.env

if [ ! -d dist/electron ]; then
  echo "ERROR: dist/electron staging missing — run scripts/build-prod.sh once first" >&2
  exit 1
fi

WORKER_BIN="dist/electron/backend/sorcery-worker"
if [ ! -f "$WORKER_BIN" ]; then
  echo "ERROR: packaged worker missing at $WORKER_BIN" >&2
  exit 1
fi
if ! lipo -info "$WORKER_BIN" 2>/dev/null | grep -q 'x86_64'; then
  echo "ERROR: $WORKER_BIN is not an x86_64 binary ($(lipo -info "$WORKER_BIN" 2>/dev/null || echo 'unknown arch'))." >&2
  echo "       electron-builder --x64 only changes the Electron shell; the backend" >&2
  echo "       must be built for Intel separately (Intel CI runner or Rosetta)." >&2
  exit 1
fi

echo "== intel build: x64 packaging from existing staging =="
cd dist/electron
npm install
export APPLE_ID APPLE_TEAM_ID APPLE_APP_SPECIFIC_PASSWORD
npx electron-builder --mac --x64

echo
echo "== intel artifacts =="
ls -la dist/ | grep -E 'x64' || ls -la dist/*.dmg dist/*.zip 2>/dev/null
