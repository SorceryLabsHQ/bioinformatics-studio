# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Differential-test fixtures — proto repos are optional; tests that
need them skip cleanly when the checkouts aren't on this machine."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[4]
PROTO_TOOLS = Path(os.environ.get(
    "PROTO_TOOLS_DIR",
    _REPO_ROOT / "trash" / "proto-tools"))
PROTO_LANGUAGE = Path(os.environ.get(
    "PROTO_LANGUAGE_DIR",
    _REPO_ROOT / "trash" / "proto-language"))


@pytest.fixture
def proto_tools():
    if not (PROTO_TOOLS / "proto_tools").is_dir():
        pytest.skip("proto-tools checkout not present")
    if str(PROTO_TOOLS) not in sys.path:
        sys.path.insert(0, str(PROTO_TOOLS))
    return PROTO_TOOLS


@pytest.fixture
def proto_language_dir():
    if not (PROTO_LANGUAGE / "proto_language").is_dir():
        pytest.skip("proto-language checkout not present")
    return PROTO_LANGUAGE
