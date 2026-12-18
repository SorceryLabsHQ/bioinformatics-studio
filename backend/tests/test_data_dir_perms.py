# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Data-root permission model — the tier-1 execution fix.

The data root must stay traversable: node processes demoted to
per-user OS accounts cross it en route to their workdirs. An earlier
version chmodded the root itself 0700 every boot, and every demoted
spawn died with 'env: cannot change directory … Permission denied'.
Credential protection is file-level; privacy between users is the
per-user dir boundary, not the shared root."""

import os
import stat

from app.hub.store import HubStore


def test_hub_db_file_is_owner_only(tmp_path):
    data = tmp_path / "data"
    HubStore(data)
    mode = stat.S_IMODE((data / "hub.db").stat().st_mode)
    assert mode == 0o600


def test_data_root_stays_traversable(tmp_path):
    data = tmp_path / "data"
    HubStore(data)
    mode = stat.S_IMODE(data.stat().st_mode)
    assert mode != 0o700
    assert mode & stat.S_IXOTH  # demoted users must cross the root


def test_exactly_0700_root_is_repaired(tmp_path):
    # the state the old boot-time tightening left behind on every
    # server-tier volume — construction must heal it or every existing
    # deployment stays broken after upgrading
    data = tmp_path / "data"
    data.mkdir()
    os.chmod(data, 0o700)
    HubStore(data)
    assert stat.S_IMODE(data.stat().st_mode) == 0o755


def test_other_modes_are_operator_intent(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    os.chmod(data, 0o750)
    HubStore(data)
    assert stat.S_IMODE(data.stat().st_mode) == 0o750
