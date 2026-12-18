# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""_python_fallback — bare python nodes in packaged builds must never
exec the sorcery-worker binary itself (it has no script mode; on the
server tier /srv is o-rwx so a demoted pot user dies with exit 126)."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.orchestrator.executor.scripts as scripts  # noqa: E402
from app.orchestrator.executor.scripts import (  # noqa: E402
    _python_fallback, _is_packaged, build_script,
)


def _nuitka_mode(monkeypatch):
    # Nuitka injects __compiled__ into every compiled module's globals
    monkeypatch.setitem(scripts.__dict__, "__compiled__", "4.3.5")
    monkeypatch.delattr(sys, "frozen", raising=False)
    monkeypatch.delattr(sys, "_MEIPASS", raising=False)


def _pyinstaller_mode(monkeypatch):
    monkeypatch.delitem(scripts.__dict__, "__compiled__", raising=False)
    monkeypatch.setattr(sys, "frozen", True, raising=False)


def test_dev_uses_sys_executable(monkeypatch):
    # not packaged → the running interpreter (dev venv carries the deps)
    monkeypatch.delitem(scripts.__dict__, "__compiled__", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    monkeypatch.delattr(sys, "_MEIPASS", raising=False)
    assert not _is_packaged()
    assert _python_fallback() == sys.executable


def test_nuitka_marker_triggers_fallback(monkeypatch, tmp_path):
    # regression: sys.frozen is NOT set by Nuitka — the first fix keyed
    # on it and never fired; __compiled__ is Nuitka's real marker
    fake = tmp_path / "python3"
    fake.write_text("#!/bin/sh\n")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    _nuitka_mode(monkeypatch)
    assert _is_packaged()
    assert _python_fallback() == str(fake)


def test_pyinstaller_marker_triggers_fallback(monkeypatch, tmp_path):
    fake = tmp_path / "python3"
    fake.write_text("#!/bin/sh\n")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    _pyinstaller_mode(monkeypatch)
    assert _is_packaged()
    assert _python_fallback() == str(fake)


def test_packaged_no_python_on_path(monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path))  # empty dir — nothing to find
    _nuitka_mode(monkeypatch)
    with pytest.raises(FileNotFoundError):
        _python_fallback()


def _py_node():
    from app.orchestrator.plan import PlanNode

    return PlanNode(
        id="n1", ref="sys:script:python", kind="script", language="python",
        code="x = 1", entry_fn="x", params={}, env={},
        in_ports=(), out_ports=())


def test_build_script_uses_fallback_when_unpinned(monkeypatch, tmp_path):
    # regression: an unpinned sys:script:python node used to exec
    # sys.executable — the worker binary in packaged builds
    fake = tmp_path / "python3"
    fake.write_text("#!/bin/sh\n")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    _nuitka_mode(monkeypatch)
    argv, _ = build_script(_py_node(), set())
    assert argv[0] == str(fake)
    assert argv[1:] == ["-u", "wrapper.py"]


def test_build_script_env_pin_still_wins(monkeypatch, tmp_path):
    # a pack/env pin must outrank the fallback
    from app.orchestrator.plan import PlanNode

    node = PlanNode(
        id="n1", ref="sys:script:python", kind="script", language="python",
        code="x = 1", entry_fn="x", params={},
        env={"python": "/opt/env/bin/python"},
        in_ports=(), out_ports=())
    monkeypatch.setenv("PATH", str(tmp_path))
    _nuitka_mode(monkeypatch)
    argv, _ = build_script(node, set())
    assert argv[0] == "/opt/env/bin/python"
