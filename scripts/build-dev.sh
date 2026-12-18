#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0
# =============================================================================
# Sorcery Studio — DEV desktop build. Never signs, never notarizes, never
# touches the Apple creds — fast iteration for local testing.
#
#   scripts/build-dev.sh [--fast] [output_dir]
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."
unset APPLE_ID APPLE_TEAM_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
echo "== dev build: unsigned, no notarization =="
exec scripts/build.sh --desktop --no-sign "$@"
