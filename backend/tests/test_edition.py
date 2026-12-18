# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""edition() resolution — env > edition marker > SORCERY_DESKTOP >
legacy build_mode > server; admin_surface() gates the console UI."""

import pytest

from app.core import desktop


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for var in ("SORCERY_EDITION", "SORCERY_DESKTOP", "SORCERY_BUILD_MODE"):
        monkeypatch.delenv(var, raising=False)


def test_default_is_server():
    assert desktop.edition() == "server"
    assert desktop.admin_surface() is False


def test_edition_env_wins(monkeypatch):
    monkeypatch.setenv("SORCERY_EDITION", "enterprise")
    assert desktop.edition() == "enterprise"
    assert desktop.admin_surface() is True


def test_desktop_env_maps_to_desktop(monkeypatch):
    monkeypatch.setenv("SORCERY_DESKTOP", "1")
    assert desktop.edition() == "desktop"
    assert desktop.admin_surface() is False


def test_teams_and_enterprise_show_admin(monkeypatch):
    for e in ("teams", "enterprise"):
        monkeypatch.setenv("SORCERY_EDITION", e)
        assert desktop.edition() == e
        assert desktop.admin_surface() is True


def test_invalid_edition_falls_through(monkeypatch):
    monkeypatch.setenv("SORCERY_EDITION", "bogus")
    assert desktop.edition() == "server"


def test_desktop_zero_suppresses_legacy_build_mode(monkeypatch, tmp_path):
    # SORCERY_DESKTOP=0 pins non-desktop like desktop_mode() does — a
    # desktop build_mode marker must not resurrect the desktop tier
    monkeypatch.setenv("SORCERY_DESKTOP", "0")
    monkeypatch.setenv("SORCERY_BUILD_MODE", "desktop")
    assert desktop.edition() == "server"
    assert desktop.desktop_mode() is False


def test_legacy_build_mode_still_maps(monkeypatch):
    monkeypatch.setenv("SORCERY_BUILD_MODE", "desktop")
    assert desktop.edition() == "desktop"
