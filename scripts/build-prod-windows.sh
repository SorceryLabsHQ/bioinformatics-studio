#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0
# =============================================================================
# Sorcery Studio — PRODUCTION desktop build for Windows (native host only).
# Consumer tier, prod firebase/posthog/labs config, NSIS installer + zip.
#
#   scripts/build-prod-windows.sh [--fast] [output_dir]
#
# Defaults SORCERY_BUNDLE_CONFIG to config/production.json so the packaged
# app ships resources/backend/config.json and seeds ~/.sorcery/config.json
# on first run. Override with SORCERY_BUNDLE_CONFIG=<path> if needed.
#
# Windows has no Apple-style notarization path yet — packaging runs with
# --no-sign (CSC_IDENTITY_AUTO_DISCOVERY=false). Code-sign the resulting
# .exe separately when a Windows certificate is available.
#
# Must run under git-bash/MSYS2 on a Windows host whose arch matches the
# artifact (today: x64/AMD64). Cross-building Windows from mac/linux is
# not supported — the sorcery-worker sidecar is arch- and OS-specific.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *)
    echo "ERROR: build-prod-windows.sh must run on Windows (git-bash/MSYS2)." >&2
    echo "       detected: $(uname -s)" >&2
    exit 1
    ;;
esac

# Host toolchain (node, resvg for the b_icon .ico, uv) — without this,
# builds fall back to hero.png and the packaged .exe keeps the default
# Electron icon when rcedit can't find a real mark.
if [ -f "$HOME/.local/build-tools/env.sh" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.local/build-tools/env.sh"
elif [ -f /c/Users/Administrator/.local/build-tools/env.sh ]; then
  # shellcheck disable=SC1091
  source /c/Users/Administrator/.local/build-tools/env.sh
fi

# Conda's openssl activate sets SSL_CERT_FILE=$CONDA_PREFIX/ssl/cacert.pem,
# but Windows Miniconda keeps the bundle under Library/ssl/. A missing file
# makes uv fail PyPI fetches with UnknownIssuer (Nuitka/PyInstaller step).
_repair_ssl_cert() {
  local candidates=(
    "${SSL_CERT_FILE:-}"
    "${CONDA_PREFIX:-}/Library/ssl/cacert.pem"
    "${CONDA_PREFIX:-}/ssl/cacert.pem"
    "$HOME/miniconda3/Library/ssl/cacert.pem"
    "$HOME/miniconda3/ssl/cacert.pem"
    "/c/Users/Administrator/miniconda3/Library/ssl/cacert.pem"
  )
  local c
  for c in "${candidates[@]}"; do
    [ -n "$c" ] && [ -f "$c" ] || continue
    export SSL_CERT_FILE="$c"
    export REQUESTS_CA_BUNDLE="$c"
    export CURL_CA_BUNDLE="$c"
    return 0
  done
  if [ -n "${SSL_CERT_FILE:-}" ] && [ ! -f "$SSL_CERT_FILE" ]; then
    unset SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE
  fi
}
_repair_ssl_cert
unset -f _repair_ssl_cert

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64|AMD64) ARCH_LABEL="x64" ;;
  aarch64|arm64|ARM64) ARCH_LABEL="arm64" ;;
  *) ARCH_LABEL="$ARCH" ;;
esac

# Default the embedded deployment config to the committed production
# manifest. Callers can still override with SORCERY_BUNDLE_CONFIG=...
if [ -z "${SORCERY_BUNDLE_CONFIG:-}" ]; then
  export SORCERY_BUNDLE_CONFIG="config/production.json"
fi
if [ ! -f "$SORCERY_BUNDLE_CONFIG" ]; then
  echo "ERROR: SORCERY_BUNDLE_CONFIG=$SORCERY_BUNDLE_CONFIG — file not found" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not installed / not on PATH." >&2
  echo "       source ~/.local/build-tools/env.sh first, or install Node 22+." >&2
  exit 1
fi
if ! command -v resvg >/dev/null 2>&1 && ! command -v resvg.exe >/dev/null 2>&1; then
  echo "ERROR: resvg is required on Windows to rasterize b_icon → .ico." >&2
  echo "       without it the installer/.exe fall back to hero.png / Electron default." >&2
  echo "       install resvg.exe onto PATH (e.g. ~/.local/bin from linebender/resvg)." >&2
  exit 1
fi

echo "== prod Windows build: consumer tier + embedded config =="
echo "   arch: $ARCH_LABEL ($ARCH)"
echo "   node: $(command -v node) ($(node -v 2>/dev/null || echo '?'))"
echo "   resvg: $(command -v resvg.exe 2>/dev/null || command -v resvg)"
echo "   env: frontend/.env.production (prod firebase, posthog, sorcery-labs.com)"
echo "   config: $SORCERY_BUNDLE_CONFIG → resources/backend/config.json"
echo "   signing: unsigned (Windows CSC not configured in this pipeline)"
exec scripts/build.sh --desktop --no-sign "$@"