# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""files.git.status_map — porcelain parsing + subdir re-rooting."""

import shutil
import subprocess

import pytest

from app.files.git import status_map

pytestmark = pytest.mark.skipif(
    shutil.which("git") is None, reason="git not installed"
)


def _git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)


@pytest.fixture
def repo(tmp_path):
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "config", "user.email", "t@t")
    _git(tmp_path, "config", "user.name", "t")
    return tmp_path


def test_not_a_repo(tmp_path):
    assert status_map(tmp_path) is None


def test_statuses(repo):
    (repo / "clean.txt").write_text("x")
    (repo / "staged.txt").write_text("x")
    (repo / ".gitignore").write_text("ignored.txt\n")
    (repo / "ignored.txt").write_text("x")
    (repo / "untracked.txt").write_text("x")
    _git(repo, "add", "clean.txt", "staged.txt", ".gitignore")
    _git(repo, "commit", "-qm", "init")
    (repo / "clean.txt").write_text("dirty")

    s = status_map(repo)
    assert s["clean.txt"] == "modified"
    assert s["untracked.txt"] == "untracked"
    assert s["ignored.txt"] == "ignored"
    assert "staged.txt" not in s


def test_workspace_inside_repo_subdir(repo):
    sub = repo / "sub"
    sub.mkdir()
    (sub / "inner.txt").write_text("x")

    # the workspace root IS a repo subdir — paths re-root to the ws
    s = status_map(sub)
    assert s == {"inner.txt": "untracked"}

    # from the repo root the same file keeps its full rel path
    assert status_map(repo)["sub/inner.txt"] == "untracked"


def test_empty_repo(repo):
    assert status_map(repo) == {}
