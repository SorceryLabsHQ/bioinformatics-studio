#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0
# =============================================================================
# Sorcery Studio — PRODUCTION desktop build. The release artifact:
# signed + notarized, consumer tier, prod firebase/posthog/labs config.
#
#   scripts/build-prod.sh [--fast] [output_dir]
#
# Requires scripts/signing.env (gitignored) with the Apple creds — the
# build REFUSES to proceed unsigned: a prod artifact that hits Gatekeeper
# is worse than no artifact. Dev builds: use scripts/build-dev.sh.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f scripts/signing.env ]; then
  echo "ERROR: scripts/signing.env missing — prod builds must sign." >&2
  echo "needs: APPLE_ID / APPLE_TEAM_ID / APPLE_APP_SPECIFIC_PASSWORD" >&2
  exit 1
fi
# shellcheck disable=SC1091
source scripts/signing.env
: "${APPLE_ID:?missing in signing.env}" "${APPLE_TEAM_ID:?missing}" "${APPLE_APP_SPECIFIC_PASSWORD:?missing}"

echo "== prod build: consumer tier + sign + notarize =="
echo "   env: frontend/.env.production (prod firebase, posthog, sorcery-labs.com)"
exec scripts/build.sh --desktop --sign "$@"
