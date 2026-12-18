#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# =============================================================================
# Sorcery Studio — free dev ports held by stray processes
# =============================================================================
#   scripts/kill-ports.sh                 # free the Sorcery dev ports
#   scripts/kill-ports.sh --all           # + the whole local stack mesh
#   scripts/kill-ports.sh 4000            # free ONLY the ports you name
#   scripts/kill-ports.sh --dry-run       # show holders, kill nothing
#
# Default ports (the desktop dev stack):
#   8899   backend / sidecar worker
#   5173   Vite dev server
#   9877   fake update feed (dev-electron.sh --update)
#
# --all adds the local mesh every service in the mono-setup listens on:
#   3000 sorcery-labs · 5101 functions-aws · 8080 firestore emulator
#   8091 extension-hub · 9099 auth emulator · 9100 llm-gateway
#   9199 storage emulator · 9200 relay
#
# Unlike scripts/stop.sh (which matches Sorcery processes by name/path),
# this kills WHATEVER listens on the port — a uvicorn you started by hand,
# an orphaned vite, a zombie electron. Escalates TERM → KILL after a
# grace second. Windows (git-bash) is best-effort via netstat/taskkill.
# =============================================================================

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info() { echo -e "${CYAN}[INFO]${NC}  $*"; }
ok()   { echo -e "${GREEN}[OK]${NC}    $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC}  $*"; }
fail() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

DEFAULT_PORTS=(8899 5173 9877)
MESH_PORTS=(3000 5101 8080 8091 9099 9100 9199 9200)
EXPLICIT_PORTS=()
ALL=0
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --all)          ALL=1 ;;
    --dry-run|-n)   DRY_RUN=1 ;;
    -h|--help)      sed -n '2,30p' "$0"; exit 0 ;;
    ''|*[!0-9]*)    fail "unknown flag or bad port: $arg" ;;
    *)              EXPLICIT_PORTS+=("$arg") ;;
  esac
done

# named ports REPLACE the defaults — killing dev ports as an unstated
# side effect of "free port 4000" would take a live dev server down
if [ "${#EXPLICIT_PORTS[@]}" -gt 0 ]; then
  PORTS=("${EXPLICIT_PORTS[@]}")
else
  PORTS=("${DEFAULT_PORTS[@]}")
fi
[ "$ALL" = 1 ] && PORTS+=("${MESH_PORTS[@]}")

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) PLATFORM="windows" ;;
  *)                    PLATFORM="posix" ;;
esac

if [ "$PLATFORM" = "posix" ] && ! command -v lsof >/dev/null 2>&1; then
  fail "lsof not found — needed to map ports to processes"
fi

# listeners <port> → lines of "pid command" for whatever holds the port
# (lsof/grep exit 1 when nothing listens — normal, never fatal)
listeners() {
  local port="$1"
  if [ "$PLATFORM" = "windows" ]; then
    netstat -ano 2>/dev/null | grep "LISTENING" | grep -E "[:.]$port[[:space:]]" \
      | awk '{print $NF}' | sort -u \
      | while read -r pid; do echo "$pid (windows-pid)"; done || true
  else
    lsof -nP -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null | sort -u \
      | while read -r pid; do
          echo "$pid $(ps -p "$pid" -o comm= 2>/dev/null | head -c 60)"
        done || true
  fi
}

kill_pid() {  # pid → TERM, escalate to KILL if it survives the grace second
  local pid="$1"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    sleep 1
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
  fi
}

FOUND=0
for port in "${PORTS[@]}"; do
  HOLDERS="$(listeners "$port")"
  if [ -z "$HOLDERS" ]; then
    echo "  :$port — free"
    continue
  fi
  FOUND=1
  while read -r pid comm; do
    [ -z "$pid" ] && continue
    if [ "$DRY_RUN" = 1 ]; then
      echo "  :$port — would kill $pid ($comm)"
    elif [ "$PLATFORM" = "windows" ]; then
      taskkill //PID "$pid" //F >/dev/null 2>&1 || true
      ok "  :$port — killed $pid"
    else
      kill_pid "$pid"
      ok "  :$port — killed $pid ($comm)"
    fi
  done <<< "$HOLDERS"
done

echo ""
if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run — nothing was killed."
elif [ "$FOUND" = 1 ]; then
  ok "Ports freed."
else
  echo "All ports already free."
fi
