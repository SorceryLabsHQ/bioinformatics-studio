#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Mirror a private worker tag into the PUBLIC repo for self-hosters —
# the only step of the publish flow that needs a docker daemon, so it
# lives as a script (run on a builder machine), not the admin console:
#
#   scripts/publish-public.sh 68fa609            # → :68fa609
#   scripts/publish-public.sh 68fa609 latest     # → :latest (+ keeps tag)
#
# After a successful publish, set the pack's selfhost_uri in admin →
# pots to the printed public URI so the brew/docs surface shows it.
#
# Requires: aws login (ECR pull) + ecr-public perms (push). The public
# repo is terraform-managed (aws_ecrpublic_repository.studio,
# envs/prod/sorcery-potctl).

set -euo pipefail

SRC_TAG="${1:?usage: publish-public.sh <private-tag> [public-tag]}"
PUB_TAG="${2:-$SRC_TAG}"
REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID="${AWS_ACCOUNT_ID:?set AWS_ACCOUNT_ID}"
PRIVATE_REPO="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/sorcery/sorcery-worker"
PUBLIC_NAME="sorcery-studio"

PUB_URI="$(aws ecr-public describe-repositories \
  --repository-names "$PUBLIC_NAME" --region us-east-1 \
  --query 'repositories[0].repositoryUri' --output text)"
[ "$PUB_URI" != "None" ] || { echo "public repo '$PUBLIC_NAME' not found — terraform apply first" >&2; exit 1; }
DST="${PUB_URI}:${PUB_TAG}"
# SRC_IMAGE overrides the source (e.g. a local selfhost build that was
# never pushed to the private repo); default mirrors a private-repo tag.
SRC="${SRC_IMAGE:-${PRIVATE_REPO}:${SRC_TAG}}"

echo "== auth =="
aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin \
      "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com" >/dev/null
aws ecr-public get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin public.ecr.aws >/dev/null

echo "== mirror $SRC -> $DST =="
[ -n "${SRC_IMAGE:-}" ] || docker pull "$SRC"
docker tag "$SRC" "$DST"
docker push "$DST"

echo "== published: $DST =="
echo "set pack selfhost_uri in admin → pots to make it the public install URI"
