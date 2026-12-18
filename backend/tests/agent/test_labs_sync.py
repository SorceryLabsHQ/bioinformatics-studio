# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Labs routine mirror — best-effort Firestore backup of agent specs.

The mirror is a backup, not a blocker: every failure mode (no key, no
uid, dead Labs) must degrade to silence, never an exception."""

from types import SimpleNamespace

from app.agent import labs_sync


class _Users:
    def __init__(self, row):
        self._row = row

    def get(self, uid):
        return self._row


def _state(row=None):
    return SimpleNamespace(users=_Users(row), config={})


def _routine():
    return {"id": "rt-1", "name": "pixie", "trigger_kind": "manual"}


def _record(monkeypatch):
    sent = []
    monkeypatch.setattr(
        labs_sync, "_send",
        lambda url, m, h, b: sent.append((url, m, h, b)))
    return sent


def test_upsert_posts_agent(monkeypatch):
    sent = _record(monkeypatch)
    monkeypatch.setenv("SORCERY_INGEST_KEY", "k")
    st = _state({"firebase_uid": "fuid", "app_username": "raccoon"})
    labs_sync._push(st, "u1", _routine(), "upsert")
    (url, method, headers, body), = sent
    assert url.endswith("/api/hub/agents")
    assert method == "POST"
    assert headers["authorization"] == "Bearer k"
    assert body["uid"] == "fuid" and body["username"] == "raccoon"
    assert body["agent"]["id"] == "rt-1"
    assert body["source"] == "sorcery-studio"


def test_delete_sends_uid_and_rid(monkeypatch):
    sent = _record(monkeypatch)
    monkeypatch.setenv("SORCERY_INGEST_KEY", "k")
    st = _state({"firebase_uid": "fuid"})
    labs_sync._push(st, "u1", {"id": "rt-1"}, "delete")
    (url, method, _, body), = sent
    assert method == "DELETE"
    assert "uid=fuid" in url and "rid=rt-1" in url
    assert body is None


def test_skips_without_firebase_user(monkeypatch):
    sent = _record(monkeypatch)
    monkeypatch.setenv("SORCERY_INGEST_KEY", "k")
    labs_sync._push(_state({"firebase_uid": None}), "u1",
                    _routine(), "upsert")
    labs_sync._push(_state(None), "u1", _routine(), "upsert")
    assert sent == []


def test_skips_without_ingest_key(monkeypatch):
    sent = _record(monkeypatch)
    monkeypatch.delenv("SORCERY_INGEST_KEY", raising=False)
    labs_sync._push(_state({"firebase_uid": "fuid"}), "u1",
                    _routine(), "upsert")
    assert sent == []


def test_send_failure_is_swallowed(monkeypatch):
    monkeypatch.setenv("SORCERY_INGEST_KEY", "k")
    def boom(*a):
        raise RuntimeError("labs down")
    monkeypatch.setattr(labs_sync, "_send", boom)
    labs_sync._push(_state({"firebase_uid": "fuid"}), "u1",
                    _routine(), "upsert")   # must not raise


def test_mirror_fn_no_state_is_noop():
    labs_sync.mirror_fn(None, "u1")({"id": "rt-1"}, "upsert")
