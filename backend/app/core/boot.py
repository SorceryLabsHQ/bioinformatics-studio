# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Per-process boot nonce.

Generated once at import — every uvicorn worker boot (and every
--reload respawn) mints a fresh one. Exposed on /health so the remote
peer's backend probe can tell THIS process apart from any other
backend sharing the data dir (installed app next to a dev server):
pair state lives in per-process memory, so a tunneled request landing
on any other process — even a healthy same-binary one — can never
redeem a code minted here."""

import secrets

BOOT_NONCE = secrets.token_hex(8)
