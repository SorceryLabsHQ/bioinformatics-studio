# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""System package managers (apt:/brew:) are host administration —
maintainer scripts run as root or backend-uid — so ordinary
authenticated users must never reach them."""
import pytest
from fastapi import HTTPException

from app.routes.packages.packages_router import _require_admin_for_system_manager


class _U:
    def __init__(self, admin):
        self.is_admin = admin


def test_non_admin_blocked_from_apt_and_brew():
    user = _U(False)
    for env_id in ("apt:system", "brew:system"):
        with pytest.raises(HTTPException) as ei:
            _require_admin_for_system_manager(env_id, user)
        assert ei.value.status_code == 403


def test_non_admin_keeps_user_scoped_managers():
    user = _U(False)
    # conda/venv envs install into the user's own prefixes — those stay
    # available (they were never the problem)
    for env_id in ("conda:base", "venv:proj"):
        _require_admin_for_system_manager(env_id, user)  # no raise


def test_admin_retains_system_managers():
    user = _U(True)
    for env_id in ("apt:system", "brew:system"):
        _require_admin_for_system_manager(env_id, user)  # no raise
