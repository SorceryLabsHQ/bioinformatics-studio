#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# =============================================================================
# Sorcery Studio — stop everything started by scripts/start.sh / dev.sh
# =============================================================================
#   scripts/stop.sh            # stop all Sorcery Studio processes
#   scripts/stop.sh --dry-run  # show what would be killed, touch nothing
#
# Targets (all pattern-matched against repo-specific paths or unique
# process names — a bare Electron/Node from another project is never hit):
#
#   1. the packaged app         (Sorcery Studio.app / sorcery-studio /
#                                Sorcery Studio.exe)
#   2. the dev Electron shell   (binary inside <repo>/dist/electron/)
#   3. the backend sidecar      (sorcery-worker[.exe])
#   4. the dev servers          (uvicorn app.main:app :8899, Vite :5173,
#                                npm run dev wrapper, fake update feed)
#
# Windows (git-bash): native processes are killed via taskkill; the
# node/python dev processes are best-effort through the MSYS process
# table. WSL users should run this inside the WSL distro instead.
# =============================================================================

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; CYAN='\033[0;36m'; NC='\033[0m'
info() { echo -e "${CYAN}[INFO]${NC}  $*"; }
ok()   { echo -e "${GREEN}[OK]${NC}    $*"; }

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n) DRY_RUN=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 1 ;;
  esac
done

case "$(uname -s)" in
  Darwin)               PLATFORM="mac" ;;
  Linux)                PLATFORM="linux" ;;
  MINGW*|MSYS*|CYGWIN*) PLATFORM="windows" ;;
  *) PLATFORM="linux" ;;
esac

KILLED=0

# kill_pids <label> <pid...> — kill a list of pids (or print in dry-run)
kill_pids() {
  local label="$1"; shift
  local pids="$*"
  [ -z "${pids// /}" ] && return 0
  if [ "$DRY_RUN" = 1 ]; then
    echo "  would kill $label: $pids"
  else
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    ok "  stopped $label ($pids)"
  fi
  KILLED=1
}

# match_pids <pattern> — pids whose command line matches, excluding this
# script and the grep pipeline itself
match_pids() {
  ps ax -o pid,command 2>/dev/null \
    | grep -F "$1" \
    | grep -v "scripts/stop.sh" \
    | grep -v grep \
    | awk '{print $1}' || true
}

info "Stopping Sorcery Studio processes$([ "$DRY_RUN" = 1 ] && echo " (dry run)")..."

# --- 1+2: Electron — packaged app and dev shell --------------------------
if [ "$PLATFORM" = "windows" ]; then
  for img in "Sorcery Studio.exe"; do
    if tasklist //FI "IMAGENAME eq $img" 2>/dev/null | grep -qi "$img"; then
      if [ "$DRY_RUN" = 1 ]; then
        echo "  would taskkill $img"
      else
        taskkill //F //IM "$img" //T >/dev/null 2>&1 || true
        ok "  stopped packaged app ($img)"
      fi
      KILLED=1
    fi
  done
  # dev shell / dev servers under git-bash — best effort via MSYS ps
  PIDS=$(ps -W 2>/dev/null | grep -i "sorcery" | awk '{print $1}' || true)
  [ -n "${PIDS// /}" ] && kill_pids "windows sorcery processes" $PIDS
else
  # packaged app — executable path is inside the .app / unpacked dir
  PIDS=$(match_pids "Sorcery Studio.app/Contents/MacOS")
  [ -n "${PIDS// /}" ] && kill_pids "packaged app (macOS bundle)" $PIDS
  if [ "$PLATFORM" = "linux" ]; then
    PIDS=$(pgrep -x sorcery-studio 2>/dev/null || true)
    [ -n "${PIDS// /}" ] && kill_pids "packaged app (sorcery-studio)" $PIDS
  fi
  # dev shell — the real binary lives under <repo>/dist/electron/node_modules;
  # never matches another project's electron (path is repo-specific)
  PIDS=$(match_pids "$REPO_ROOT/dist/electron/node_modules")
  [ -n "${PIDS// /}" ] && kill_pids "dev electron shell" $PIDS
fi

# --- 3: backend sidecar ---------------------------------------------------
if [ "$PLATFORM" = "windows" ]; then
  if tasklist //FI "IMAGENAME eq sorcery-worker.exe" 2>/dev/null | grep -qi sorcery-worker; then
    if [ "$DRY_RUN" = 1 ]; then
      echo "  would taskkill sorcery-worker.exe"
    else
      taskkill //F //IM sorcery-worker.exe //T >/dev/null 2>&1 || true
      ok "  stopped backend sidecar (sorcery-worker.exe)"
    fi
    KILLED=1
  fi
else
  PIDS=$(match_pids "sorcery-worker")
  [ -n "${PIDS// /}" ] && kill_pids "backend sidecar (sorcery-worker)" $PIDS
fi

# --- 4: dev servers ---------------------------------------------------------
# uvicorn serves app.main:app — the pattern is unique to this backend
PIDS=$(match_pids "uvicorn app.main:app")
[ -n "${PIDS// /}" ] && kill_pids "dev backend (uvicorn :8899)" $PIDS

# vite + the npm wrapper — command line carries the repo's frontend path
# (both spellings: node_modules/vite/bin/vite.js and the .bin/vite shim)
PIDS=$( { match_pids "$REPO_ROOT/frontend/node_modules/vite"
          match_pids "$REPO_ROOT/frontend/node_modules/.bin/vite"; } | sort -u )
[ -n "${PIDS// /}" ] && kill_pids "dev frontend (vite :5173)" $PIDS

# fake update feed from dev-electron.sh --update
PIDS=$(match_pids "$REPO_ROOT/scripts/electron/fake-feed.js")
[ -n "${PIDS// /}" ] && kill_pids "fake update feed" $PIDS

echo ""
if [ "$KILLED" = 1 ]; then
  [ "$DRY_RUN" = 1 ] && echo "Dry run — nothing was killed." || ok "Sorcery Studio stopped."
else
  echo "Nothing running — no Sorcery Studio processes found."
fi
