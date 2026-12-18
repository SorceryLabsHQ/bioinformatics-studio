#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# =============================================================================
# Sorcery Studio — launch the desktop app (macOS + Linux + Windows git-bash)
# =============================================================================
# Lives in scripts/; run from anywhere:
#
#   scripts/start.sh              # packaged app (default)
#   scripts/start.sh --dev        # dev mode: backend :8899 + Vite
#                                 # :5173 + Electron shell with HMR
#   scripts/start.sh --backend    # headless: run the sidecar worker
#                                 # only — SPA at http://localhost:8899
#   scripts/start.sh --detach     # launch packaged app in background
#                                 # (survives terminal close)
#
# What each mode does:
#
#   default    Runs the packaged build from dist/electron/dist/ —
#              mac*:  Sorcery Studio.app's binary, linux: linux-unpacked/
#              sorcery-studio, windows: win-unpacked/Sorcery Studio.exe.
#              It spawns its own sorcery-worker sidecar and serves the
#              bundled SPA; first run shows the admin-setup window.
#
#   --dev      scripts/dev.sh (uvicorn :8899 + Vite :5173) in the
#              background, waits for health, then dev-electron.sh
#              loads http://localhost:5173 in the Electron shell with
#              hot module reload. Requires a build to have generated
#              dist/electron once (scripts/build.sh --fast).
#
#   --backend  Just the compiled worker — no Electron. Serves the same
#              SPA + API at http://localhost:8899; open it in a browser.
#
# Pair with scripts/stop.sh, which stops every mode launched from here.
#
# Quirks handled here:
#   - ELECTRON_RUN_AS_NODE is unset for the child. It leaks out of
#     Electron-based apps (Devin Desktop, VS Code) and makes the
#     binary run as plain Node — silently exiting with no window.
#   - macOS unsigned apps spawned via `open` can die instantly under
#     Gatekeeper provenance checks — the binary is exec'd directly.
#   - The AppImage needs FUSE (sudo apt install fuse libfuse2); the
#     linux-unpacked binary doesn't. If you must run the AppImage:
#     ./Sorcery\ Studio-*.AppImage --appimage-extract-and-run
# =============================================================================

set -euo pipefail
unset ELECTRON_RUN_AS_NODE

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info() { echo -e "${CYAN}[INFO]${NC}  $*"; }
ok()   { echo -e "${GREEN}[OK]${NC}    $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC}  $*"; }
fail() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ELECTRON_DIR="$REPO_ROOT/dist/electron"

case "$(uname -s)" in
  Darwin)               PLATFORM="mac" ;;
  Linux)                PLATFORM="linux" ;;
  MINGW*|MSYS*|CYGWIN*) PLATFORM="windows" ;;
  *) fail "unsupported platform: $(uname -s)" ;;
esac

# --- resolve the packaged app binary per-platform ---
APP_BIN=""
APP_PROC_NAME=""
case "$PLATFORM" in
  mac)
    APP_PATH=$(find "$ELECTRON_DIR/dist" -maxdepth 3 -name "Sorcery Studio.app" -type d 2>/dev/null | head -1)
    [ -n "$APP_PATH" ] && APP_BIN="$APP_PATH/Contents/MacOS/Sorcery Studio"
    APP_PROC_NAME="Sorcery Studio"
    ;;
  linux)
    UNPACKED_DIR="$ELECTRON_DIR/dist/linux-unpacked"
    for d in "$ELECTRON_DIR"/dist/linux-*-unpacked; do
      [ -d "$d" ] && UNPACKED_DIR="$d"
    done
    APP_BIN="$UNPACKED_DIR/sorcery-studio"
    APP_PROC_NAME="sorcery-studio"
    ;;
  windows)
    UNPACKED_DIR="$ELECTRON_DIR/dist/win-unpacked"
    for d in "$ELECTRON_DIR"/dist/win-*-unpacked; do
      [ -d "$d" ] && UNPACKED_DIR="$d"
    done
    APP_BIN="$UNPACKED_DIR/Sorcery Studio.exe"
    APP_PROC_NAME="Sorcery Studio"
    ;;
esac

# sidecar resolution — the packaged copy is flat in backend/, raw builds
# nest it (pyinstaller dist/<name>/ or nuitka *.dist/) — onedir everywhere
WORKER_EXE="sorcery-worker"
[ "$PLATFORM" = "windows" ] && WORKER_EXE="sorcery-worker.exe"
SIDECAR=""
for cand in "$ELECTRON_DIR/backend/$WORKER_EXE" \
            "$REPO_ROOT/backend/dist/$WORKER_EXE" \
            "$REPO_ROOT/backend/dist/sorcery-worker/$WORKER_EXE"; do
  [ -f "$cand" ] && SIDECAR="$cand" && break
done
if [ -z "$SIDECAR" ]; then
  for d in "$REPO_ROOT"/backend/dist/*.dist; do
    [ -f "$d/$WORKER_EXE" ] && SIDECAR="$d/$WORKER_EXE" && break
  done
fi

MODE="app"
DETACH=0
for arg in "$@"; do
  case "$arg" in
    --dev)     MODE="dev" ;;
    --backend|--backend-only) MODE="backend" ;;
    --detach|-d) DETACH=1 ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *) fail "unknown flag: $arg (try --dev, --backend, --detach)" ;;
  esac
done

# The env var that silently breaks Electron launches — see header.
if [ -n "${ELECTRON_RUN_AS_NODE:-}" ]; then
  warn "ELECTRON_RUN_AS_NODE is set in this shell — unsetting for launch"
  warn "  (inherited from an Electron-based app like Devin Desktop)"
fi
unset ELECTRON_RUN_AS_NODE

echo ""
echo "=========================================="
echo "  Sorcery Studio — Launch ($MODE)"
echo "=========================================="
echo ""

wait_health() {  # url, tries → 0/1
  for _ in $(seq 1 "$2"); do
    curl -fsS -m 2 "$1" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  return 1
}

already_running() {  # best-effort single-instance detection
  case "$PLATFORM" in
    mac)     pgrep -f "Sorcery Studio.app/Contents/MacOS" >/dev/null 2>&1 ;;
    linux)   pgrep -x sorcery-studio >/dev/null 2>&1 ;;
    windows) tasklist //FI "IMAGENAME eq Sorcery Studio.exe" 2>/dev/null | grep -qi "Sorcery Studio" ;;
  esac
}

case "$MODE" in

  # ---------------------------------------------------------------------
  backend)
    [ -e "$SIDECAR" ] || fail "no compiled worker — run scripts/build.sh first"
    info "Starting worker: $SIDECAR"
    info "Prefers http://localhost:8899 (falls back to an ephemeral port;"
    info "the bound port lands in ~/.sorcery/port). Ctrl-C to stop."
    echo ""
    # no SORCERY_PORT → stable :8899, so localStorage auth survives restarts
    exec "$SIDECAR"
    ;;

  # ---------------------------------------------------------------------
  dev)
    [ -e "$ELECTRON_DIR/node_modules/.bin/electron" ] \
      || [ -e "$ELECTRON_DIR/node_modules/electron/dist/electron.exe" ] \
      || fail "dist/electron not generated — run scripts/build.sh --fast first"
    command -v uv  >/dev/null || fail "uv missing — https://docs.astral.sh/uv/"
    command -v npm >/dev/null || fail "npm missing — install node.js"

    # dev.sh runs uvicorn in bg + vite in fg — background the whole thing
    info "Starting dev servers (backend :8899, Vite :5173)..."
    "$REPO_ROOT/scripts/dev.sh" > /tmp/sorcery-dev.log 2>&1 &
    DEV_PID=$!
    trap 'kill $DEV_PID 2>/dev/null || true' EXIT

    info "Waiting for backend /health on :8899..."
    if wait_health http://127.0.0.1:8899/health 60; then
      ok "  backend healthy on :8899"
    else
      tail -20 /tmp/sorcery-dev.log
      fail "backend didn't come up — see /tmp/sorcery-dev.log"
    fi

    info "Waiting for Vite on :5173..."
    if wait_health http://127.0.0.1:5173 60; then
      ok "  Vite serving on :5173"
    else
      warn "  Vite slow to start — window may retry/show error briefly"
    fi

    info "Launching Electron shell → http://localhost:5173 (HMR)"
    echo ""
    "$REPO_ROOT/scripts/dev-electron.sh"
    ;;

  # ---------------------------------------------------------------------
  app)
    [ -e "$APP_BIN" ] || fail "packaged app not found at $APP_BIN
       Run scripts/build.sh first (or use --backend/--dev)."

    # A previous instance holds the single-instance lock — a second
    # launch just focuses its window, which looks like "nothing happened"
    if already_running; then
      ok "Sorcery Studio is already running — its window should be focused."
      exit 0
    fi

    if [ "$DETACH" = 1 ]; then
      LOG="$HOME/.sorcery/launcher.log"
      mkdir -p "$HOME/.sorcery"
      if command -v setsid >/dev/null 2>&1; then
        setsid "$APP_BIN" > "$LOG" 2>&1 < /dev/null &
      else
        nohup "$APP_BIN" > "$LOG" 2>&1 < /dev/null &
      fi
      disown 2>/dev/null || true
      sleep 4
      if already_running; then
        ok "Launched detached (log: $LOG)"
      else
        warn "process exited — last log lines:"; tail -15 "$LOG"; exit 1
      fi
      echo ""
      echo "  First run shows the setup window to create the admin account."
      echo "  Backend binds inside the app; user data lives in ~/.sorcery/."
      exit 0
    fi

    info "Launching packaged app: $APP_BIN"
    info "(Ctrl-C here kills the app — use --detach to background it)"
    echo ""
    exec "$APP_BIN"
    ;;
esac
