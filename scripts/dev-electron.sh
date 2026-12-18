#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Electron dev shell — runs the generated dist/electron app against the
# dev servers from scripts/dev.sh (backend :8899, Vite :5173). Unlike
# `npm start` in dist/electron, the window loads SORCERY_DEV_URL so the
# frontend gets Vite HMR instead of the stale copied bundle.
# Cross-platform: macOS, Linux, and Windows (git-bash/MSYS2).
#
#   scripts/dev-electron.sh              # launch the shell
#   scripts/dev-electron.sh --prod       # require production dev servers
#   scripts/dev-electron.sh --update     # + fake update feed (:9877) so
#                                        # the restart-to-update banner
#                                        # can be exercised end to end
#
# Prerequisites:
#   scripts/dev.sh [--prod]   # backend :8899 + Vite :5173 (this script
#                             # warns if either is down, doesn't start them;
#                             # --prod fails closed instead)
#   scripts/build.sh --fast   # only needed once — creates
#                             # dist/electron (main.js, node_modules)
#
# Env knobs (all optional):
#   SORCERY_DEV_URL        window target (default http://localhost:5173)
#   SORCERY_UPDATE_URL     update feed base — set it yourself instead of
#                          --update to point at a real feed/emulator
#   FAKE_UPDATE_VERSION    version the fake feed claims (default 9.9.9)
#
# Dev quirks honored here:
#   - ELECTRON_RUN_AS_NODE leaks out of Electron-based shells (Devin
#     Desktop) and makes `require('electron')` return a path string —
#     it is unset for the child.
#   - Electron is launched via the binary in node_modules directly; the
#     npx wrapper detaches and the process dies with the parent shell.
#   - On Windows (git-bash) the .bin shim is a cmd wrapper — launch
#     node_modules/electron/dist/electron.exe directly instead.
set -euo pipefail
cd "$(dirname "$0")/.."

ELECTRON_DIR="dist/electron"
export SORCERY_DEV_URL="${SORCERY_DEV_URL:-http://localhost:5173}"

log()  { printf '\033[0;36m[INFO]\033[0m  %s\n' "$*"; }
warn() { printf '\033[0;33m[WARN]\033[0m  %s\n' "$*"; }
fail() { printf '\033[0;31m[FAIL]\033[0m  %s\n' "$*" >&2; exit 1; }

UPDATE=false
PROD=false
for arg in "$@"; do
  case "$arg" in
    --update) UPDATE=true ;;
    --prod) PROD=true ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) fail "unknown flag: $arg" ;;
  esac
done

# resolve the electron binary per-platform — absolute paths: the launch
# below cd's into dist/electron, so repo-relative paths break there
REPO_ROOT="$(pwd)"
ELECTRON_BIN=""
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    [ -f "$ELECTRON_DIR/node_modules/electron/dist/electron.exe" ] \
      && ELECTRON_BIN="$REPO_ROOT/$ELECTRON_DIR/node_modules/electron/dist/electron.exe" ;;
  *)
    [ -x "$ELECTRON_DIR/node_modules/.bin/electron" ] \
      && ELECTRON_BIN="$REPO_ROOT/$ELECTRON_DIR/node_modules/.bin/electron" ;;
esac
# fall back to whatever exists (covers odd npm layouts)
if [ -z "$ELECTRON_BIN" ]; then
  for cand in "$ELECTRON_DIR/node_modules/.bin/electron" \
              "$ELECTRON_DIR/node_modules/electron/dist/electron.exe"; do
    [ -e "$cand" ] && ELECTRON_BIN="$REPO_ROOT/$cand" && break
  done
fi
[ -n "$ELECTRON_BIN" ] \
  || fail "$ELECTRON_DIR is not generated — run scripts/build.sh --fast first"

# dev servers come up via scripts/dev.sh — warn, don't start them, so
# this script stays usable with a backend running elsewhere
if ! curl -fsS -m 2 http://127.0.0.1:8899/health >/dev/null 2>&1; then
  if $PROD; then
    fail "backend :8899 not answering /health — start scripts/dev.sh --prod first"
  else
    warn "backend :8899 not answering /health — start scripts/dev.sh first"
  fi
elif $PROD; then
  if curl -fsS -m 2 http://127.0.0.1:8899/api/auth/mode 2>/dev/null \
      | python3 -c 'import json,sys; raise SystemExit(0 if json.load(sys.stdin).get("labs_url") == "https://www.sorcery-labs.com" else 1)' \
      >/dev/null 2>&1; then
    log "production backend detected (scripts/dev.sh --prod)"
  else
    fail "backend :8899 does not look like production — restart it with scripts/dev.sh --prod"
  fi
fi
if ! curl -fsS -m 2 -o /dev/null "$SORCERY_DEV_URL"; then
  if $PROD; then
    fail "Vite $SORCERY_DEV_URL not answering — start scripts/dev.sh --prod first"
  fi
  warn "Vite $SORCERY_DEV_URL not answering — the window will show an error page"
fi

if $UPDATE; then
  # SORCERY_UPDATE_URL also enables the updater in dev main.js — the
  # first check fires ~20s after boot, then every 6h
  if [ -z "${SORCERY_UPDATE_URL:-}" ]; then
    export SORCERY_UPDATE_URL="http://127.0.0.1:${FAKE_UPDATE_PORT:-9877}"
    node scripts/electron/fake-feed.js &
    FEED_PID=$!
    trap 'kill $FEED_PID 2>/dev/null' EXIT
    log "fake update feed on $SORCERY_UPDATE_URL (v${FAKE_UPDATE_VERSION:-9.9.9})"
  else
    log "update feed: $SORCERY_UPDATE_URL (external — not starting fake-feed)"
  fi
fi

log "electron → $SORCERY_DEV_URL"
cd "$ELECTRON_DIR"
env -u ELECTRON_RUN_AS_NODE "$ELECTRON_BIN" .
