# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Share-to-spell route — POST /api/profile/labs/spells/publish bridges
the explorer into labs' uploadSpellFile + publishSpell callables over
the caller's own Firebase token. The verifier is a fake (same pattern
as test_firebase_auth.py); everything after verify runs end to end —
workspace confinement, extension/size gates, slug rules, and the exact
field payload the labs composer produces.
"""

import pytest
from fastapi.testclient import TestClient

from app.hub.firebase import FirebaseTokenError


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SORCERY_AUTH_MODE", raising=False)  # default "both"
    from app.main import app

    with TestClient(app) as c:
        yield c


class FakeVerifier:
    def __init__(self, claims=None, fail=False, slug="ada"):
        self.claims = claims or {
            "sub": "fb-uid-1",
            "email": "ada@example.com",
            "name": "Ada",
        }
        self.fail = fail
        self.slug = slug
        self.calls = []

    def verify(self, _token):
        if self.fail:
            raise FirebaseTokenError("bad signature")
        return self.claims

    def enrich(self, claims, _token):
        return claims

    def labs_user_doc(self, _uid, _token):
        return {"name": "Ada", "username": "ada"}

    def labs_avatar(self, _uid, _token):
        return None

    def labs_my_slug(self, _uid, _token):
        return self.slug

    def labs_spell_upload(self, _uid, _token, spell_id, name, data, ctype):
        self.calls.append(("upload", spell_id, name, data, ctype))
        return {"url": "http://x/storage"}

    def labs_spell_publish(self, _uid, _token, spell_id, fields):
        self.calls.append(("publish", spell_id, fields))
        return {"ok": True, "id": spell_id, "visibility": fields["visibility"]}


def _install(client: TestClient, verifier: FakeVerifier):
    client.app.state.firebase_verifier = verifier


def _fb_login(client: TestClient):
    return client.post("/api/auth/firebase", json={"id_token": "fake.jwt.token"})


def _ws(client: TestClient, sess: str, user_id: str):
    root = client.app.state.user_ctx.workspace_dir(user_id) / "proj"
    root.mkdir(parents=True, exist_ok=True)
    fid = client.post(
        "/api/workspaces",
        json={"path": str(root)},
        headers={"Authorization": f"Bearer {sess}"},
    ).json()["id"]
    return fid, root


def _publish(client: TestClient, sess: str, fid: str, path="exp.runbook", **kw):
    body = {
        "folder_id": fid,
        "path": path,
        "title": "My experiment",
        "tags": ["rna", "chip"],
        "visibility": "public",
        "body": "# Notes\n\nSome **workflow** text.",
    }
    body.update(kw)
    return client.post(
        "/api/profile/labs/spells/publish",
        json=body,
        headers={
            "Authorization": f"Bearer {sess}",
            "x-firebase-token": "fb.jwt.token",
        },
    )


RUNBOOK = b'{"nodes": [{"id": "n1"}], "edges": []}'


def test_publish_spell_happy_path(client):
    """File → uploadSpellFile, then publishSpell with the composer's
    exact runbook metadata — upload always precedes publish (the doc
    references the storage_path the upload just wrote)."""
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "exp.runbook").write_bytes(RUNBOOK)

    r = _publish(client, login["token"], fid)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] and body["id"] == "ada__my-experiment"
    assert body["slug"] == "my-experiment"
    assert body["visibility"] == "public"
    assert body["url"].endswith("/hub/ada/spells/my-experiment")

    (kind, sid, name, data, ctype), (kind2, sid2, fields) = v.calls
    assert (kind, kind2) == ("upload", "publish")
    assert sid == sid2 == "ada__my-experiment"
    assert name == "exp.runbook" and data == RUNBOOK
    assert ctype == "application/json"
    assert fields["title"] == "My experiment"
    assert fields["visibility"] == "public"
    assert fields["runbook_file"] == "exp.runbook"
    assert fields["runbook_files"] == ["exp.runbook"]
    assert fields["runbooks"] == [
        {"name": "exp.runbook", "storage_path": "spells/ada__my-experiment/exp.runbook"}
    ]
    assert fields["runbook"] is None and fields["runbook_raw"] is None


def test_publish_nbook_is_content_only(client):
    """A .nbk/.nbook IS the spell — its markdown ships in body and the
    file itself never uploads; nothing claims the canvas slot."""
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "notes.nbk").write_bytes(b'{"cells": []}')

    r = _publish(client, login["token"], fid, path="notes.nbk",
               body="# Notebook\n\nConverted content.")
    assert r.status_code == 200, r.text
    # no upload call at all — publish is the only callable hit
    assert [c[0] for c in v.calls] == ["publish"]
    fields = v.calls[-1][2]
    assert fields["body"] == "# Notebook\n\nConverted content."
    assert fields["runbook_file"] is None
    assert fields["runbook_files"] == []
    assert fields["runbooks"] == []


def test_publish_nbook_with_runbook_canvas(client):
    """A notebook share can attach a .runbook on top — the runbook
    uploads and takes the pinned canvas slot, the nbk stays body-only."""
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "notes.nbk").write_bytes(b'{"cells": []}')
    (root / "flow.runbook").write_bytes(RUNBOOK)

    r = _publish(client, login["token"], fid, path="notes.nbk",
                 attach_path="flow.runbook")
    assert r.status_code == 200, r.text
    (kind, sid, name, data, _ctype), (kind2, _sid2, fields) = v.calls
    assert (kind, kind2) == ("upload", "publish")
    assert name == "flow.runbook" and data == RUNBOOK
    assert fields["runbook_file"] == "flow.runbook"
    assert fields["runbooks"] == [
        {"name": "flow.runbook",
         "storage_path": "spells/ada__my-experiment/flow.runbook"}
    ]


def test_publish_spell_empty_file_denied(client):
    """A 0-byte file base64s to "" — the callable would answer
    'data_b64 required' and mask the real problem as a 502."""
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "empty.runbook").write_bytes(b"")
    r = _publish(client, login["token"], fid, path="empty.runbook")
    assert r.status_code == 400
    assert "empty" in r.json()["detail"]


def test_publish_attach_must_be_runbook(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "notes.nbk").write_bytes(b'{"cells": []}')
    (root / "data.csv").write_bytes(b"a,b\n1,2\n")
    r = _publish(client, login["token"], fid, path="notes.nbk",
                 attach_path="data.csv")
    assert r.status_code == 415


def test_publish_spell_explicit_slug(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "exp.runbook").write_bytes(RUNBOOK)
    r = _publish(client, login["token"], fid, slug="Custom Slug!")
    assert r.status_code == 200
    assert r.json()["id"] == "ada__custom-slug"


def test_publish_spell_reserved_slug_denied(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "exp.runbook").write_bytes(RUNBOOK)
    r = _publish(client, login["token"], fid, slug="new")
    assert r.status_code == 400


def test_publish_spell_bad_extension_denied(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "notes.txt").write_bytes(b"hello")
    assert _publish(client, login["token"], fid, path="notes.txt").status_code == 415


def test_publish_spell_directory_denied(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "d.runbook").mkdir()
    assert _publish(client, login["token"], fid, path="d.runbook").status_code == 400


def test_publish_spell_oversized_denied(client):
    v = FakeVerifier()
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "big.runbook").write_bytes(b" " * (5 * 1024 * 1024 + 1))
    assert _publish(client, login["token"], fid, path="big.runbook").status_code == 413


def test_publish_spell_no_username_denied(client):
    """labs_my_slug returns None when the profile has no username —
    publishSpell would refuse the id anyway, so we fail first with a
    readable error."""
    v = FakeVerifier(slug=None)
    _install(client, v)
    login = _fb_login(client).json()
    fid, root = _ws(client, login["token"], login["user"]["id"])
    (root / "exp.runbook").write_bytes(RUNBOOK)
    assert _publish(client, login["token"], fid).status_code == 409


def test_publish_spell_unlinked_account_denied(client):
    admin = client.app.state.users.create("root", "root-password-1", is_admin=True)
    sess = client.app.state.sessions.issue(admin["id"])
    assert _publish(client, sess["token"], "any").status_code == 409


def test_publish_spell_bad_firebase_token_denied(client):
    _install(client, FakeVerifier())
    sess = _fb_login(client).json()["token"]
    _install(client, FakeVerifier(fail=True))
    assert _publish(client, sess, "any").status_code == 403


def test_publish_spell_mismatched_uid_denied(client):
    _install(client, FakeVerifier())
    sess = _fb_login(client).json()["token"]
    _install(
        client,
        FakeVerifier(claims={"sub": "fb-uid-2", "email": "x@x", "name": "x"}),
    )
    assert _publish(client, sess, "any").status_code == 403
