# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent-layer fixtures — a real Store/FileService on tmp dirs and the
shared test doubles."""

from pathlib import Path

import pytest

from app.agent.tools.base import ToolContext  # noqa: E402
from app.core.store import Store  # noqa: E402
from app.files.service import FileService  # noqa: E402
from app.files.workspaces import WorkspaceManager  # noqa: E402

from agent.fakes import CollectBus, FakeProvider  # noqa: E402, F401


@pytest.fixture()
def store(tmp_path):
    return Store(tmp_path / "data")


@pytest.fixture()
def workspace(tmp_path, store):
    root = tmp_path / "ws"
    root.mkdir()
    mgr = WorkspaceManager(store)
    mgr.add(root, name="ws")
    return mgr


@pytest.fixture()
def files(workspace):
    return FileService(workspace)


@pytest.fixture()
def ws_id(workspace):
    return workspace.list()[0].id


@pytest.fixture()
def bus():
    return CollectBus()


@pytest.fixture()
def ctx(store, workspace, files, bus):
    return ToolContext(
        store=store,
        workspaces=workspace,
        files=files,
        terminal=None,
        orch=None,
        bus=bus,
        user_id="u1",
        session_id="s1",
    )
