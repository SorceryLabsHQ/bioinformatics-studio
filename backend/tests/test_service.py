# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""FileService — CRUD, confinement, etag concurrency."""

import pytest

from app.files.errors import (
    AlreadyExistsError,
    DirectoryNotEmptyError,
    EtagMismatchError,
    InvalidOperationError,
    IsDirectoryError,
    NotFoundError,
    OutsideWorkspaceError,
)
from app.files.types import FileType


def test_list_dirs_first(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    (root / "bdir").mkdir(parents=True)
    (root / "zfile.txt").write_text("z")
    (root / "adir").mkdir()
    (root / "afile.txt").write_text("a")
    ws = workspaces.add(root)

    names = [s.name for s in files.list(files.resolve(ws.id, ""))]
    assert names == ["adir", "bdir", "afile.txt", "zfile.txt"]


def test_stat_and_etag(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    (root / "f.txt").write_text("hello")
    ws = workspaces.add(root)

    stat = files.stat(files.resolve(ws.id, "f.txt"))
    assert stat.type is FileType.FILE
    assert stat.size == 5
    assert stat.etag


def test_read_utf8_and_binary(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    (root / "t.txt").write_text("héllo")
    (root / "b.bin").write_bytes(b"\x00\xff\xfe")
    ws = workspaces.add(root)

    assert files.read(files.resolve(ws.id, "t.txt"))["content"] == "héllo"
    bin_read = files.read(files.resolve(ws.id, "b.bin"))
    assert bin_read["encoding"] == "base64"


def test_read_ranged(workspaces, files, tmp_path):
    """offset/limit pages a file too big for the full-read cap —
    utf-8 boundaries align so a split codepoint never mojibakes."""
    root = tmp_path / "ws"
    root.mkdir()
    body = "h1,h2\n" + "x" * 99 + ",héllo wörld ünïcode ✓\n" * 5 + "tail,row\n"
    (root / "big.csv").write_bytes(body.encode())
    ws = workspaces.add(root)
    p = files.resolve(ws.id, "big.csv")

    full = files.read(p)
    # walk the whole file in small pages — concatenated pages must
    # equal the full read byte-for-char
    acc, off, pages = "", 0, 0
    while True:
        page = files.read(p, offset=off, limit=37)
        acc += page["content"]
        pages += 1
        assert page["offset"] == off
        off = page["next_offset"]
        if page["eof"]:
            break
        assert off < page["size"]
    assert acc == full["content"]
    assert pages > 2

    # a mid-file offset resumes cleanly; past-end is an empty eof page
    mid = files.read(p, offset=100, limit=50)
    assert mid["next_offset"] > mid["offset"]
    end = files.read(p, offset=full["size"] + 10)
    assert end["content"] == "" and end["eof"]


def test_write_creates_parents(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)
    stat = files.write(files.resolve(ws.id, "deep/nested/f.txt"), b"data")
    assert (root / "deep/nested/f.txt").read_bytes() == b"data"
    assert stat.size == 4


def test_write_with_owner_ok_without_unix_chown(workspaces, tmp_path, monkeypatch):
    """Windows desktop: files_for still stamps st_uid/st_gid into
    owner, but os.geteuid/os.chown don't exist — a save must not 500
    with AttributeError on every write."""
    import os
    from app.files.service import FileService

    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)
    owned = FileService(workspaces, owner=(0, 0))
    # Simulate a Windows (or stripped) os: no geteuid / no chown.
    monkeypatch.delattr(os, "geteuid", raising=False)
    monkeypatch.delattr(os, "chown", raising=False)
    stat = owned.write(owned.resolve(ws.id, "win.txt"), b"ok")
    assert (root / "win.txt").read_bytes() == b"ok"
    assert stat.size == 2


def test_write_etag_conflict(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    (root / "f.txt").write_text("v1")
    ws = workspaces.add(root)
    stale = files.read(files.resolve(ws.id, "f.txt"))["etag"]
    (root / "f.txt").write_text("v9")  # same size — mtime may not move on coarse fs

    with pytest.raises(EtagMismatchError):
        files.write(files.resolve(ws.id, "f.txt"), b"v3", etag=stale)


def test_mkdir_exists_and_delete_rules(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)
    files.mkdir(files.resolve(ws.id, "d"))
    with pytest.raises(AlreadyExistsError):
        files.mkdir(files.resolve(ws.id, "d"))

    (root / "d" / "inner.txt").write_text("x")
    with pytest.raises(DirectoryNotEmptyError):
        files.delete(files.resolve(ws.id, "d"))
    files.delete(files.resolve(ws.id, "d"), recursive=True)
    assert not (root / "d").exists()


def test_move_and_copy(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    (root / "a.txt").write_text("aaa")
    ws = workspaces.add(root)

    files.copy(files.resolve(ws.id, "a.txt"), files.resolve(ws.id, "b.txt"))
    assert (root / "b.txt").read_text() == "aaa"
    files.move(files.resolve(ws.id, "a.txt"), files.resolve(ws.id, "c.txt"))
    assert not (root / "a.txt").exists()
    assert (root / "c.txt").exists()
    with pytest.raises(AlreadyExistsError):
        files.copy(files.resolve(ws.id, "c.txt"), files.resolve(ws.id, "b.txt"))


def test_move_copy_self_and_subtree_rejected(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    (root / "a.txt").write_text("aaa")
    (root / "d").mkdir()
    (root / "d" / "inner.txt").write_text("x")
    ws = workspaces.add(root)

    # move(a, a, overwrite=True) would have DELETED a then 500'd —
    # now a clean 400 with the file intact
    with pytest.raises(InvalidOperationError):
        files.move(
            files.resolve(ws.id, "a.txt"),
            files.resolve(ws.id, "a.txt"),
            overwrite=True,
        )
    assert (root / "a.txt").read_text() == "aaa"

    # a dir cannot move/copy into its own subtree
    with pytest.raises(InvalidOperationError):
        files.move(files.resolve(ws.id, "d"), files.resolve(ws.id, "d/sub"))
    with pytest.raises(InvalidOperationError):
        files.copy(files.resolve(ws.id, "d"), files.resolve(ws.id, "d/sub"))
    assert (root / "d" / "inner.txt").exists()


def test_traversal_rejected(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)

    for evil in ["../outside", "..", "sub/../../etc", "/etc/passwd"]:
        with pytest.raises((OutsideWorkspaceError, NotFoundError)):
            files.read(files.resolve(ws.id, evil))


def test_symlink_escape_rejected(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_text("s3cret")
    (root / "link").symlink_to(secret)
    ws = workspaces.add(root)

    with pytest.raises(OutsideWorkspaceError):
        files.read(files.resolve(ws.id, "link"))


def test_read_dir_is_error(workspaces, files, tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)
    with pytest.raises(IsDirectoryError):
        files.read(files.resolve(ws.id, ""))
    with pytest.raises(NotFoundError):
        files.read(files.resolve(ws.id, "missing.txt"))


def test_write_atomic_no_tmp_left(workspaces, files, tmp_path):
    """Atomic writes clean up — no .sorcery-tmp debris ever."""
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)
    for i in range(5):
        files.write(files.resolve(ws.id, "f.txt"), f"v{i}".encode())
    assert not list(root.glob("*.sorcery-tmp"))
    assert (root / "f.txt").read_text() == "v4"


def test_write_atomic_preserves_mode(workspaces, files, tmp_path):
    """chmod +x survives an atomic save."""
    import os, stat as st
    root = tmp_path / "ws"
    root.mkdir()
    target = root / "run.sh"
    target.write_text("#!/bin/sh\n")
    os.chmod(target, 0o755)
    ws = workspaces.add(root)

    files.write(files.resolve(ws.id, "run.sh"), b"#!/bin/sh\necho ok\n")
    assert target.stat().st_mode & st.S_IXUSR


def test_write_atomic_symlink_writes_through(workspaces, files, tmp_path):
    """Symlink → write through to target, never rename over the link."""
    root = tmp_path / "ws"
    root.mkdir()
    target = root / "real.txt"
    target.write_text("old")
    link = root / "link.txt"
    link.symlink_to(target)
    ws = workspaces.add(root)

    files.write(files.resolve(ws.id, "link.txt"), b"new")
    assert link.is_symlink()          # still a link — not replaced by a file
    assert target.read_text() == "new"


def test_write_atomic_tmp_cleaned_on_failure(workspaces, files, tmp_path, monkeypatch):
    """If the rename fails, the temp file must not be left behind."""
    import os
    from app.files import service as svc
    root = tmp_path / "ws"
    root.mkdir()
    ws = workspaces.add(root)

    real_replace = os.replace
    def boom(*a):
        raise OSError("simulated rename failure")
    monkeypatch.setattr(svc.os, "replace", boom)
    with pytest.raises(OSError):
        files.write(files.resolve(ws.id, "f.txt"), b"x")
    assert not list(root.glob("*.sorcery-tmp"))
    monkeypatch.setattr(svc.os, "replace", real_replace)


def test_etag_conflict_carries_current_etag(workspaces, files, tmp_path):
    """412 response gives the client the fresh etag to force-overwrite."""
    root = tmp_path / "ws"
    root.mkdir()
    (root / "f.txt").write_text("v1")
    ws = workspaces.add(root)
    stale = files.read(files.resolve(ws.id, "f.txt"))["etag"]
    (root / "f.txt").write_text("v2")
    fresh = files.read(files.resolve(ws.id, "f.txt"))["etag"]

    with pytest.raises(EtagMismatchError) as exc:
        files.write(files.resolve(ws.id, "f.txt"), b"v3", etag=stale)
    assert exc.value.current_etag == fresh
    assert exc.value.extra["etag"] == fresh


def test_search_fuzzy_recall(workspaces, files, tmp_path):
    """Subsequence queries still surface candidates — 'rdme' finds
    README.md — while substring hits keep ranking above fuzzy ones."""
    root = tmp_path / "ws"
    root.mkdir()
    (root / "README.md").write_text("x")
    (root / "ready_meals.txt").write_text("x")  # substring 're'… not 'rdme'
    (root / "src").mkdir()
    (root / "src" / "render_engine.py").write_text("x")
    ws = workspaces.add(root)

    hits = files.search(ws.id, "rdme")
    names = [h["name"] for h in hits]
    assert "README.md" in names  # fuzzy subsequence r-d-m-e

    # spaced query → space-stripped fuzzy still matches
    hits = files.search(ws.id, "read me")
    assert "README.md" in [h["name"] for h in hits]

    # substring still ranks above fuzzy for the same query
    hits = files.search(ws.id, "render")
    assert hits[0]["name"] == "render_engine.py"

    # single chars stay strict-substring — fuzzy would be noise
    hits = files.search(ws.id, "z")
    assert hits == []


def test_copy_tree_preserves_symlinks_without_following(workspaces, files, tmp_path):
    """P1 regression: a symlink inside a copied tree must arrive as a
    LINK — copytree's default follows it and pastes the outside
    target's contents into the workspace as a regular file."""
    root = tmp_path / "ws"
    (root / "src").mkdir(parents=True)
    (root / "src" / "real.txt").write_text("inside")
    outside = tmp_path / "outside-secret.txt"
    outside.write_text("outside-bytes")
    (root / "src" / "link.txt").symlink_to(outside)
    ws = workspaces.add(root)

    files.copy(files.resolve(ws.id, "src"), files.resolve(ws.id, "dst"))
    copied = root / "dst" / "link.txt"
    assert copied.is_symlink()                    # link preserved, not followed
    assert (root / "dst" / "real.txt").read_text() == "inside"
    # the boundary resolver still confines a directly-named link: its
    # resolved target is outside the workspace and never reaches copy
    import pytest as _pt
    from app.files.errors import OutsideWorkspaceError
    with _pt.raises(OutsideWorkspaceError):
        files.resolve(ws.id, "src/link.txt")


def test_move_tree_symlinks_not_followed_by_chown(workspaces, files, tmp_path):
    """P1 regression: recursive chown after a move must use no-follow
    semantics — otherwise root chowns the outside TARGET of a planted
    link (another user's files, /etc/passwd)."""
    root = tmp_path / "ws"
    (root / "src").mkdir(parents=True)
    outside = tmp_path / "victim.txt"
    outside.write_text("victim")
    (root / "src" / "link.txt").symlink_to(outside)
    ws = workspaces.add(root)
    import os
    before = os.stat(outside, follow_symlinks=False)
    files.move(files.resolve(ws.id, "src"), files.resolve(ws.id, "dst"))
    assert (root / "dst" / "link.txt").is_symlink()
    after = os.stat(outside, follow_symlinks=False)
    assert (after.st_uid, after.st_gid) == (before.st_uid, before.st_gid)
    assert outside.read_text() == "victim"


def test_user_bashrc_write_never_follows_symlink(tmp_path, monkeypatch):
    """P1 regression: the privileged rcfile write must atomically
    replace, never write through a planted symlink in the home dir."""
    import pwd
    from app.routes.terminal import service as ts
    me = pwd.getpwuid(__import__("os").geteuid())
    home = tmp_path / "home"
    home.mkdir()
    victim = tmp_path / "victim-bashrc"
    victim.write_text("victim-contents")
    (home / ".sorcery-bashrc").symlink_to(victim)

    monkeypatch.setattr(pwd, "getpwnam", lambda name: me)
    monkeypatch.setattr(ts.Path, "is_dir", lambda self: True) if False else None
    # point passwd dir at our tmp home
    class FakePw:
        pw_dir = str(home)
        pw_uid = me.pw_uid
        pw_gid = me.pw_gid
    monkeypatch.setattr(pwd, "getpwnam", lambda name: FakePw())

    out = ts._user_bashrc("whoever")
    assert out == str(home / ".sorcery-bashrc")
    assert victim.read_text() == "victim-contents"   # target untouched
    assert not (home / ".sorcery-bashrc").is_symlink()
    assert "Sorcery Studio shell defaults" in (home / ".sorcery-bashrc").read_text()
