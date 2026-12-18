#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Dev: FastAPI backend (:8899) + Vite frontend (:5173)
# --prod:  use /Users/Shared/config.json (or config/production.json) and
#          production frontend env instead of the testing stack.
# --local: use config/mac_docker.json + the docker mesh (sorcery-infra
#          compose.dev.yaml) — firebase emulator, hub :8091, relay :9200,
#          labs :3000, gateway :9100, all local. Same endpoints as the
#          SORCERY_FIREBASE_EMULATOR=1 path, plus the frontend emulator
#          wiring is exported for you.
# --nvidia: the --local wiring but the mesh lives on ANOTHER box — this
#          machine runs only the studio backend+frontend and dials every
#          service (firebase emulators, hub, relay, labs, gateway) on the
#          mesh host across the LAN. Uses config/mac_docker.json.
#          Override mesh host with SORCERY_MESH_HOST=<ip>.
#          SORCERY_MESH_HOST when the mesh box's DHCP address drifts.
#
# A config file may also be passed positionally — a bare name resolves in
# config/, or give a path:
#   scripts/dev.sh production.json     # = --prod pinned to this file
#   scripts/dev.sh mac_docker.json     # = --local pinned to this file
# When no mode flag is given the mode is inferred from the config's own
# "env" field ("production" → --prod wiring, anything else → --local mesh
# wiring). An explicit --prod/--local/--nvidia flag always wins; the file
# then only pins SORCERY_CONFIG.
set -euo pipefail
cd "$(dirname "$0")/.."

PROD=false
LOCAL=false
NVIDIA=false
CONFIG_ARG=""
for arg in "$@"; do
  case "$arg" in
    --prod) PROD=true ;;
    --local) LOCAL=true ;;
    --nvidia) NVIDIA=true ;;
    -h|--help) sed -n '1,50p' "$0"; exit 0 ;;
    *.json)
      if [ -n "$CONFIG_ARG" ]; then
        echo "only one config file may be given (got '$CONFIG_ARG' and '$arg')" >&2; exit 1
      fi
      CONFIG_ARG="$arg" ;;
    *) echo "unknown flag: $arg" >&2; exit 1 ;;
  esac
done

# positional config file — bare names resolve in config/, paths used as-is.
# Pins SORCERY_CONFIG up front so every mode's defaulting below honors it.
if [ -n "$CONFIG_ARG" ]; then
  if [ -f "$CONFIG_ARG" ]; then
    RESOLVED_CONFIG="$CONFIG_ARG"
  elif [ -f "config/$CONFIG_ARG" ]; then
    RESOLVED_CONFIG="config/$CONFIG_ARG"
  else
    echo "config not found: $CONFIG_ARG (also tried config/$CONFIG_ARG)" >&2; exit 1
  fi
  case "$RESOLVED_CONFIG" in
    /*) : ;;                       # already absolute
    *) RESOLVED_CONFIG="$PWD/${RESOLVED_CONFIG#./}" ;;
  esac
  if ! python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$RESOLVED_CONFIG" 2>/dev/null; then
    echo "config is not valid JSON: $RESOLVED_CONFIG" >&2; exit 1
  fi
  export SORCERY_CONFIG="$RESOLVED_CONFIG"
  # infer the mode from the config's own env field unless a flag chose one
  if ! $PROD && ! $LOCAL && ! $NVIDIA; then
    CFG_ENV="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("env","") or "")' "$RESOLVED_CONFIG" 2>/dev/null || true)"
    case "$CFG_ENV" in
      production|prod) PROD=true ;;
      *) LOCAL=true ;;
    esac
    echo "[INFO] config $RESOLVED_CONFIG (env=${CFG_ENV:-unknown}) → $( $PROD && echo --prod || echo --local ) mode"
  else
    echo "[INFO] config pinned: $RESOLVED_CONFIG"
  fi
fi
if $PROD && { $LOCAL || $NVIDIA; }; then
  echo "--prod is mutually exclusive with --local/--nvidia" >&2; exit 1
fi
if $LOCAL && $NVIDIA; then
  echo "--local and --nvidia are mutually exclusive" >&2; exit 1
fi

# single-user local dev: matches the desktop sidecar (terminal for
# OS-unbound users, signup). SORCERY_DESKTOP=0 scripts/dev.sh → server tier.
export SORCERY_DESKTOP="${SORCERY_DESKTOP:-1}"

# Sorcery (Firebase) sign-in — configure project/URLs in scripts/dev.local.env
# (or pass a config file such as `scripts/dev.sh opensource.json`).
# Backend + frontend MUST agree on the same project or login 401s.
# SORCERY_FIREBASE_EMULATOR=1 scripts/dev.sh → local emulator suite
# (demo-genome + sorcery-labs `npm run emulators` + emulator vars in
# frontend/.env.local, which are commented out by default).
# --prod uses the production config instead of the testing stack.
if $PROD; then
  if [ -z "${SORCERY_CONFIG:-}" ]; then
    if [ -f /Users/Shared/config.json ]; then
      export SORCERY_CONFIG=/Users/Shared/config.json
    else
      export SORCERY_CONFIG="$PWD/config/production.json"
    fi
  fi
  export SORCERY_ENV=production
  echo "[INFO] production config: $SORCERY_CONFIG"
elif $LOCAL || $NVIDIA || [[ "${SORCERY_FIREBASE_EMULATOR:-0}" == "1" ]]; then
  # host the docker mesh lives on — loopback when it's this machine
  # (--local / emulator mode), the LAN box when only the studio
  # backend+frontend run here and every service is dialed across the
  # network (--nvidia). SORCERY_MESH_HOST overrides both.
  if $NVIDIA; then
    MESH_HOST="${SORCERY_MESH_HOST:?set SORCERY_MESH_HOST for --nvidia}"
  else
    MESH_HOST="${SORCERY_MESH_HOST:-127.0.0.1}"
  fi
  export SORCERY_FIREBASE_PROJECT="${SORCERY_FIREBASE_PROJECT:-demo-genome}"
  export SORCERY_FIREBASE_AUTH_EMULATOR_HOST="$MESH_HOST:9099"
  export SORCERY_FIRESTORE_EMULATOR_HOST="$MESH_HOST:8080"
  export SORCERY_FIREBASE_STORAGE_EMULATOR_HOST="$MESH_HOST:9199"

  # emulator/mesh mode = the full LOCAL stack: extension-hub :8091, relay
  # :9200, sorcery-labs :3000, llm-gateway :9100 — the sorcery-infra docker
  # mesh dual-publishes these same native ports, so one env works against
  # EITHER a host-native emulator suite OR the compose mesh — locally OR
  # across the LAN (--nvidia). Explicit env vars still win.
  export SORCERY_HUB_URL="${SORCERY_HUB_URL:-http://$MESH_HOST:8091}"
  export SORCERY_RELAY_URL="${SORCERY_RELAY_URL:-ws://$MESH_HOST:9200}"
  export SORCERY_RELAY_PUBLIC_URL="${SORCERY_RELAY_PUBLIC_URL:-ws://$MESH_HOST:9200}"
  export SORCERY_LABS_URL="${SORCERY_LABS_URL:-http://$MESH_HOST:3000}"
  export SORCERY_LABS_PUBLIC_URL="${SORCERY_LABS_PUBLIC_URL:-http://$MESH_HOST:3000}"
  export SORCERY_GATEWAY_URL="${SORCERY_GATEWAY_URL:-http://$MESH_HOST:9100}"
  # RUNE-1 via llm-gateway middleware ONLY (uid injection). Do NOT default
  # to :8300 — that bypasses the gateway. Leave SORCERY_RUNE_URL unset so
  # endpoints.resolve() derives {gateway_url}/v1/rune from config; set it
  # explicitly only for offline RUNE smoke tests.
  unset SORCERY_RUNE_URL 2>/dev/null || true
  # unified Labs callables (not the old functions emulator :5001)
  export SORCERY_FUNCTIONS_URL="${SORCERY_FUNCTIONS_URL:-http://$MESH_HOST:3000/demo-genome/us-central1}"
  # matches SORCERY_INGEST_KEY in sorcery-labs functions/.env.demo-genome
  export SORCERY_INGEST_KEY="${SORCERY_INGEST_KEY:-dev-ingest}"
  if $LOCAL || $NVIDIA; then
    # the canonical manifest — documents + pins every endpoint; env vars
    # above agree with it and would win any conflict anyway
    if $NVIDIA; then
      export SORCERY_CONFIG="${SORCERY_CONFIG:-$PWD/config/mac_docker.json}"
    else
      export SORCERY_CONFIG="${SORCERY_CONFIG:-$PWD/config/mac_docker.json}"
    fi
    # vite exposes process-env VITE_* at HIGHEST priority (above every
    # .env* file) — this is what keeps --local hermetic without editing
    # frontend/.env.local, whose committed values point at the deployed
    # dev ALB + the real sorcery-studio-testing project.
    #
    # firebase client MUST be demo-genome, not just the emulator host:
    # the auth emulator namespaces users per project and mints tokens
    # with aud=<project> — with the testing project the backend's
    # emulator verifier rejects every login (wrong aud/iss).
    export VITE_FIREBASE_AUTH_EMULATOR_HOST="$MESH_HOST:9099"
    export VITE_FIREBASE_API_KEY=demo-api-key
    export VITE_FIREBASE_AUTH_DOMAIN=demo-genome.firebaseapp.com
    export VITE_FIREBASE_PROJECT_ID=demo-genome
    export VITE_FIREBASE_APP_ID=emulator-app
    # where "create account"/pricing/upgrade links open — the mesh labs,
    # not the dev ALB (.env.local fallback) nor production (config.ts
    # fallback). Backend /api/auth/mode agrees; this covers the window
    # before that fetch lands and every direct LABS_URL consumer.
    # browser-facing: MESH_HOST (not loopback) so sign-in and labs links
    # work no matter which machine the browser runs on.
    export VITE_LABS_URL="http://$MESH_HOST:3000"
    # analytics off in the mesh — empty string is falsy in posthog.ts's
    # init guard, and process-env still outranks the key in .env.local
    export VITE_POSTHOG_KEY=
    export VITE_POSTHOG_HOST=
    echo "[INFO] local mesh config: $SORCERY_CONFIG"
    echo "[INFO] expects the docker mesh up: (cd sorcery-infra && bin/local-mesh.sh up)"
  fi
else
  # Configure your dev stack URLs in scripts/dev.local.env (gitignored) or env vars.
  export SORCERY_FIREBASE_PROJECT="${SORCERY_FIREBASE_PROJECT:-}"
  export SORCERY_FUNCTIONS_URL="${SORCERY_FUNCTIONS_URL:-}"
  export SORCERY_HUB_URL="${SORCERY_HUB_URL:-http://127.0.0.1:8091}"
  export SORCERY_INGEST_KEY="${SORCERY_INGEST_KEY:-}"
  export SORCERY_RELAY_URL="${SORCERY_RELAY_URL:-}"
  export SORCERY_RELAY_PUBLIC_URL="${SORCERY_RELAY_PUBLIC_URL:-}"
  export SORCERY_LABS_URL="${SORCERY_LABS_URL:-}"
  export SORCERY_LABS_PUBLIC_URL="${SORCERY_LABS_PUBLIC_URL:-}"
  export SORCERY_GATEWAY_URL="${SORCERY_GATEWAY_URL:-}"
  export SORCERY_RUNE_URL="${SORCERY_RUNE_URL:-http://127.0.0.1:8300}"
fi
if ! $PROD && ! $LOCAL && ! $NVIDIA; then
  # local-only overrides (gitignored): minted gateway key, personal ports.
  # NOT sourced in --local/--nvidia: this file personalizes the DEPLOYED
  # dev stack (a gateway key minted against the dev RDS billing db,
  # deployed labs urls) — in the mesh those values are wrong by
  # construction and the stale key is exactly the silent /v1/models 401.
  [[ -f scripts/dev.local.env ]] && source scripts/dev.local.env
  # Set SORCERY_GW_API_KEY in scripts/dev.local.env (gitignored) when
  # targeting a hosted gateway.
  export SORCERY_GW_API_KEY="${SORCERY_GW_API_KEY:-}"
fi

# Port-collision preflight — the packaged desktop app's sidecar binds
# 127.0.0.1:8899 SPECIFICALLY, and a loopback-specific binding always wins
# over this server's wildcard bind for localhost connections: the vite
# proxy would silently talk to the PRODUCTION app (production labs_url,
# production firebase project, production everything) while the dev
# backend looks healthy on the LAN ip. Same trap with a zombie uvicorn
# from an interrupted earlier run. Refuse to start instead.
if (exec 3<>/dev/tcp/127.0.0.1/8899) 2>/dev/null; then
  echo "[ERROR] tcp/127.0.0.1:8899 is already serving — the dev backend" >&2
  echo "        cannot own the dev loopback. Owner(s):" >&2
  lsof -nP -iTCP:8899 -sTCP:LISTEN 2>/dev/null | tail -n +2 | sed 's/^/          /' >&2
  if lsof -nP -iTCP:8899 -sTCP:LISTEN 2>/dev/null | grep -qi 'sorcery-w'; then
    echo "        → the packaged Sorcery Studio app is running. Quit it" >&2
    echo "          (or its backend will keep answering every localhost" >&2
    echo "          API call with PRODUCTION endpoints)." >&2
  else
    echo "        → kill it first (pkill -f 'uvicorn app.main' is usually safe)." >&2
  fi
  exit 1
fi

uv --directory backend run uvicorn app.main:app --reload --reload-dir app --host 0.0.0.0 --port 8899 &
BACKEND_PID=$!
trap 'kill $BACKEND_PID 2>/dev/null' EXIT

cd frontend
if $PROD; then
  npm run dev -- --host 0.0.0.0 --mode production
else
  npm run dev -- --host 0.0.0.0
fi
