#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Fresh from-scratch release build — BOTH shipped artifacts:
#
#   1. server images: --target pot (enterprise, $WORKER_TAG) + --target
#      selfhost (standalone, $IMAGE_TAG) — docker build --no-cache, prod
#      VITE_* config extracted from frontend/.env.production
#   2. desktop app: scripts/build.sh --desktop --sign
#
#   scripts/release-build.sh             # both, sequentially
#   scripts/release-build.sh --parallel  # both at once (JOBS is the
#                                        #   TOTAL budget, split between them)
#   scripts/release-build.sh --image     # docker image only
#   scripts/release-build.sh --desktop   # desktop only
#   JOBS=10 scripts/release-build.sh     # override compile parallelism
#
# JOBS caps Nuitka's C-compile workers — each costs ~2.5GB RAM, so
# jobs ≈ min(cores, memGB/2.5). Default 8 fits a 12-core/24GB box. In
# --parallel mode JOBS is divided across the two concurrent builds —
# JOBS=8 gives each compile 4 C workers; raise it on bigger boxes.
#
# --no-cache on the docker build is deliberate: it sidesteps poisoned
# build-cache snapshots entirely (the hollow-image incident — every
# stale layer is re-executed, nothing reused). Prompt corpus compiles
# into the binary via scripts/embed_prompts.py inside the build; no
# plaintext prompts ship in either artifact.

set -euo pipefail
cd "$(dirname "$0")/.."

JOBS="${JOBS:-8}"
IMAGE_TAG="${IMAGE_TAG:-sorcery-studio-selfhost:latest}"
WORKER_TAG="${WORKER_TAG:-sorcery-studio-worker:latest}"
DO_IMAGE=1; DO_DESKTOP=1; PARALLEL=0
for arg in "$@"; do
  case "$arg" in
    --image)    DO_DESKTOP=0 ;;
    --desktop)  DO_IMAGE=0 ;;
    --parallel) PARALLEL=1 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

ENV_FILE=frontend/.env.production
vite_arg() { grep "^$1=" "$ENV_FILE" | cut -d= -f2-; }

# single source of truth for the product version — baked into the image
# as a marker file + OCI label, surfaced by /health
APP_VERSION="$(python3 -c 'import json;print(json.load(open("frontend/package.json"))["version"])')"

build_image() {
  echo "== server image: docker build --no-cache (NUITKA_JOBS=$1) =="
  # --target pot = hosted enterprise tier (tenant sandbox, admin console);
  # --target selfhost = standalone desktop semantics (no admin surface).
  # Same compile + audit underneath — only the baked markers differ, so
  # the second build is cache-hot and finishes in seconds.
  docker build -f Dockerfile.server --no-cache     --target pot     --build-arg NUITKA_JOBS="$1"     --build-arg VITE_FIREBASE_API_KEY="$(vite_arg VITE_FIREBASE_API_KEY)"     --build-arg VITE_FIREBASE_AUTH_DOMAIN="$(vite_arg VITE_FIREBASE_AUTH_DOMAIN)"     --build-arg VITE_FIREBASE_PROJECT_ID="$(vite_arg VITE_FIREBASE_PROJECT_ID)"     --build-arg VITE_FIREBASE_APP_ID="$(vite_arg VITE_FIREBASE_APP_ID)"     --build-arg VITE_LABS_URL="$(vite_arg VITE_LABS_URL)"     --build-arg SORCERY_VERSION="$APP_VERSION"     -t "$WORKER_TAG" .
  docker build -f Dockerfile.server     --target selfhost     --build-arg SORCERY_VERSION="$APP_VERSION"     -t "$IMAGE_TAG" .
}

build_desktop() {
  echo "== desktop app: build.sh --desktop --sign (JOBS=$1) =="
  SORCERY_NUITKA_JOBS="$1" scripts/build.sh --desktop --sign
}

# Desktop cleanup runs before either build so the docker context
# snapshot and the fresh vite output never race each other.
if [ "$DO_DESKTOP" = 1 ]; then
  echo "== clean desktop dists =="
  rm -rf backend/dist frontend/dist dist
fi

if [ "$PARALLEL" = 1 ] && [ "$DO_IMAGE" = 1 ] && [ "$DO_DESKTOP" = 1 ]; then
  IMG_JOBS=$(( JOBS / 2 )); DESK_JOBS=$(( JOBS - IMG_JOBS ))
  mkdir -p dist/build-logs
  echo "== parallel: image (jobs=$IMG_JOBS) + desktop (jobs=$DESK_JOBS) =="
  echo "   logs: dist/build-logs/{image,desktop}.log"
  build_image "$IMG_JOBS"  > dist/build-logs/image.log 2>&1 &
  img_pid=$!
  build_desktop "$DESK_JOBS" > dist/build-logs/desktop.log 2>&1 &
  desk_pid=$!
  fail=0
  wait "$img_pid"  || { echo "!! image build FAILED — dist/build-logs/image.log" >&2;   fail=1; }
  wait "$desk_pid" || { echo "!! desktop build FAILED — dist/build-logs/desktop.log" >&2; fail=1; }
  [ "$fail" = 0 ] || exit 1
else
  [ "$DO_IMAGE" = 1 ]   && build_image "$JOBS"
  [ "$DO_DESKTOP" = 1 ] && build_desktop "$JOBS"
fi

echo "== release build done =="
