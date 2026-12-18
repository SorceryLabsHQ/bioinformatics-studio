# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Auth mode — legacy shim. Sign-in is Sorcery-account (Firebase) ONLY:
the local username+password surface was removed product-wide, so the
edition machinery (firebase/local/both) collapsed to a single mode.
This module remains so existing imports keep working; every accessor
is a firebase-only constant. The `auth_mode` marker file baked by older
builds and SORCERY_AUTH_MODE/config.json are now inert."""

from typing import Any


def auth_mode(config: Any = None) -> str:
    return "firebase"


def firebase_enabled(config: Any = None) -> bool:
    return True


def local_enabled(config: Any = None) -> bool:
    return False
