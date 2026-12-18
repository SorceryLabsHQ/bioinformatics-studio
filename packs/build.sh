#!/bin/bash
# Copyright (c) 2026 Sorcery Labs, Inc. All rights reserved.

# Pack-image builder — every pack is a thin layer on the worker image:
# seed payload under /opt/seed (workspaces.json + nodes/*.json + data)
# plus anything the pack's own Dockerfile adds (conda envs, tools).
#
# Usage:
#   packs/build.sh <pack-id> [options]
#     --base <image>   base worker image (default: ECR :prod — what real
#                      pots boot; pass a local tag to test unreleased code)
#     --tag <name>     image tag (default: <pack-id>)
#     --bump           increment workspaces.json "version" — seeds re-run
#                      for existing users (data changed since last ship)
#     --push           push to the private ECR repo after build
#     --platform <p>   default linux/arm64 (Fargate task defs pin ARM64)
#
# Examples:
#   packs/build.sh bio-databases                       # local test image
#   packs/build.sh bio-databases --bump --push         # ship an update
#   packs/build.sh bio-databases --base sorcery-studio-worker:latest
set -euo pipefail
cd "$(dirname "$0")/.."

ECR="${AWS_ACCOUNT_ID:?set AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION:-us-east-1}.amazonaws.com"
BASE="${ECR}/sorcery/sorcery-worker:prod"
PLATFORM="linux/arm64"
PUSH=0
BUMP=0
PACK=""
TAG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --push) PUSH=1; shift ;;
    --bump) BUMP=1; shift ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    -h|--help) sed -n '6,24p' "$0"; exit 0 ;;
    *) [ -z "$PACK" ] && PACK="$1" || { echo "unexpected arg: $1" >&2; exit 2; }; shift ;;
  esac
done

[ -n "$PACK" ] || { echo "usage: packs/build.sh <pack-id> [--base|--tag|--bump|--push]" >&2; exit 2; }
DIR="packs/$PACK"
[ -f "$DIR/Dockerfile" ] || { echo "no pack dir: $DIR (needs Dockerfile + workspaces.json)" >&2; exit 1; }
TAG="${TAG:-$PACK}"

if [ "$BUMP" = 1 ]; then
  python3 - "$DIR/workspaces.json" <<'PY'
import json, sys
p = sys.argv[1]
mf = json.load(open(p))
mf["version"] = int(mf.get("version", 1)) + 1
json.dump(mf, open(p, "w"), indent=2)
print(f"manifest version -> {mf['version']}")
PY
fi

IMAGE="${ECR}/sorcery/sorcery-worker:${TAG}"
echo "==> building ${IMAGE} (base: ${BASE}, ${PLATFORM})"
docker build --platform "$PLATFORM" --build-arg "BASE=${BASE}" \
  -t "sorcery-worker:${TAG}" -t "$IMAGE" "$DIR"

if [ "$PUSH" = 1 ]; then
  aws ecr get-login-password --region us-east-1 \
    | docker login --username AWS --password-stdin "$ECR"
  docker push "$IMAGE"
fi
echo "==> done: ${IMAGE}"
