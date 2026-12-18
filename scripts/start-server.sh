#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Production server mode — the compute-instance counterpart of
# scripts/build.sh. Runs the FastAPI backend serving the built
# frontend (SPA + API + WS, same origin) bound to a routable interface.
#
#   scripts/start-server.sh              # serve (builds frontend if needed)
#   scripts/start-server.sh --build      # force a frontend rebuild first
#   scripts/start-server.sh --check      # start, self-test, stop (CI smoke)
#
# Server tier, not desktop: SORCERY_DESKTOP=0 keeps the strict gates —
# no self-serve signup, workspace-root confinement, terminal requires
# OS-bound accounts (scripts/sorcery-os-provision + sudoers).
#
# Env knobs:
#   SORCERY_HOST      bind address        (default 0.0.0.0 — use a proxy/firewall)
#   SORCERY_PORT      bind port           (default 8899)
#   SORCERY_DATA_DIR  users/db/workspaces (default ~/.sorcery)
#
# First sign-in: Sorcery account (Firebase) only — the first login
# on a fresh deployment auto-provisions as admin.
set -euo pipefail
cd "$(dirname "$0")/.."

export SORCERY_DESKTOP=0
export SORCERY_HOST="${SORCERY_HOST:-0.0.0.0}"
export SORCERY_PORT="${SORCERY_PORT:-8899}"

log()  { printf '\033[0;36m[INFO]\033[0m  %s\n' "$*"; }
ok()   { printf '\033[0;32m[OK]\033[0m    %s\n' "$*"; }
fail() { printf '\033[0;31m[FAIL]\033[0m  %s\n' "$*" >&2; exit 1; }

CHECK_ONLY=false
BUILD=false
for arg in "$@"; do
  case "$arg" in
    --build) BUILD=true ;;
    --check) CHECK_ONLY=true ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) fail "unknown flag: $arg" ;;
  esac
done

# -- frontend -------------------------------------------------------------
if $BUILD || [ ! -f frontend/dist/index.html ]; then
  log "Building frontend (Vite → frontend/dist)..."
  (cd frontend && npm install --force --no-audit --no-fund && npm run build)
  ok "frontend/dist built"
else
  ok "frontend/dist present (pass --build to rebuild)"
fi

# -- backend deps -----------------------------------------------------------
command -v uv >/dev/null || fail "uv not found — https://docs.astral.sh/uv/"
log "Syncing backend deps..."
uv --directory backend sync --quiet
ok "backend deps synced"

URL="http://127.0.0.1:${SORCERY_PORT}"

if $CHECK_ONLY; then
  # Smoke test: boot on the chosen port, verify, kill. Uses a throwaway
  # data dir unless SORCERY_DATA_DIR is already set.
  TMP_DATA="${SORCERY_DATA_DIR:-$(mktemp -d -t sorcery-check.XXXXXX)}"
  export SORCERY_DATA_DIR="$TMP_DATA"
  log "Starting server for self-test (data dir: $TMP_DATA)..."
  uv --directory backend run python -m app >/tmp/sorcery-check.log 2>&1 &
  SERVER_PID=$!
  trap 'kill $SERVER_PID 2>/dev/null' EXIT

  for i in $(seq 1 30); do
    curl -sf "$URL/health" >/dev/null 2>&1 && break
    sleep 1
  done
  curl -sf "$URL/health" >/dev/null || { cat /tmp/sorcery-check.log; fail "server never became healthy"; }
  ok "/health"

  curl -sf "$URL/" | grep -q '"/assets/\|src="/assets/\|/assets/index-' \
    && ok "SPA served (production bundle)" \
    || fail "/ did not serve the built SPA"

  MODE=$(curl -sf "$URL/api/auth/mode")
  [ "$MODE" = '{"desktop":false,"signup":false}' ] \
    && ok "auth mode = server (no self-serve signup)" \
    || fail "auth mode unexpected: $MODE"

  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/auth/signup" \
    -H 'content-type: application/json' -d '{"username":"x","password":"password1"}')
  [ "$CODE" = "404" ] \
    && ok "signup route absent (404)" \
    || fail "signup returned $CODE, expected 404"

  CODE=$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/workspaces")
  [ "$CODE" = "401" ] || [ "$CODE" = "403" ] \
    && ok "protected routes still gated ($CODE)" \
    || fail "unauthenticated /api/workspaces returned $CODE"

  kill $SERVER_PID 2>/dev/null
  trap - EXIT
  ok "Self-test passed — server mode verified"
  exit 0
fi

# -- serve ------------------------------------------------------------------
log "Starting Sorcery Studio — http://${SORCERY_HOST}:${SORCERY_PORT}"
log "  mode:      server (SORCERY_DESKTOP=0)"
log "  data dir:  ${SORCERY_DATA_DIR:-~/.sorcery}"
log "  first run: sign in with your Sorcery account — the first login becomes admin"
exec uv --directory backend run python -m app
