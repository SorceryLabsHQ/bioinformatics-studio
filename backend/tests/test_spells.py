# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Spells browser routes — the launcher's ready-made workflow search.
Hub IO is monkeypatched: the corpus mechanics live in catalog/skills.py
(and are covered there); these tests pin the HTTP surface."""

import json

import pytest
from fastapi.testclient import TestClient

from app.agent.catalog import skills as skills_catalog
from app.agent.catalog import CatalogError


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture()
def admin(client):
    client.app.state.users.create("root", "root-password-1", is_admin=True)
    user = client.app.state.users.get_by_username("root")
    return client.app.state.sessions.issue(user["id"])["token"]


def auth(t: str) -> dict:
    return {"Authorization": f"Bearer {t}"}


INDEX = [
    {
        "id": "sorcerylab__cheminformatics",
        "slug": "cheminformatics",
        "title": "Cheminformatics",
        "excerpt": "Small-molecule table work — SMILES validation, descriptors",
        "tags": ["rdkit", "smiles", "fingerprints"],
        "category": "recipe",
        "runbook_files": ["pipeline.runbook"],
        "log_count": 3,
    },
    {
        "id": "sorcerylab__rna-seq",
        "slug": "rna-seq",
        "title": "RNA-seq QC",
        "excerpt": "Bulk RNA-seq quality control",
        "tags": ["rna-seq", "qc"],
        "category": "skill",
    },
]


@pytest.fixture()
def hub(monkeypatch):
    monkeypatch.setattr(
        skills_catalog, "_hub_rows", lambda: (list(INDEX), None)
    )
    monkeypatch.setattr(
        skills_catalog,
        "_hub_get_one",
        lambda spell: dict(INDEX[0]) if "chem" in spell else dict(INDEX[1]),
    )
    monkeypatch.setattr(skills_catalog, "_labs_base", lambda: "http://labs.test")
    monkeypatch.setattr(
        skills_catalog,
        "_runbook_bytes",
        lambda base, slug, file: '{"nodes": [], "wires": []}',
    )


def test_search_requires_auth(client):
    assert client.get("/api/spells/search?q=rdkit").status_code in (401, 403)


def test_search_ranks_matches(client, admin, hub):
    r = client.get("/api/spells/search?q=rdkit", headers=auth(admin))
    assert r.status_code == 200
    matches = r.json()["matches"]
    assert matches and matches[0]["id"] == "sorcerylab__cheminformatics"
    assert matches[0]["runbook"] is True
    assert matches[0]["category"] == "recipe"


def test_search_empty_query_browses(client, admin, hub):
    r = client.get("/api/spells/search", headers=auth(admin))
    assert r.status_code == 200
    assert len(r.json()["matches"]) == 2


def test_search_degrades_when_labs_down(client, admin, monkeypatch):
    monkeypatch.setattr(
        skills_catalog, "_hub_rows", lambda: ([], "skills catalog unreachable")
    )
    r = client.get("/api/spells/search?q=rdkit", headers=auth(admin))
    assert r.status_code == 200  # soft-fail: the launcher degrades quietly
    assert r.json()["matches"] == []
    assert "unavailable" in r.json()


def test_fetch_runbook_bytes(client, admin, hub):
    r = client.get("/api/spells/fetch?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    assert r.status_code == 200
    d = r.json()
    assert d["kind"] == "runbook"
    assert d["filename"] == "cheminformatics.runbook"
    assert d["content"] == '{"nodes": [], "wires": []}'


def test_fetch_markdown_fallback(client, admin, hub, monkeypatch):
    spell = dict(INDEX[1]) | {"body": "# RNA-seq QC\nDo the thing."}
    monkeypatch.setattr(skills_catalog, "_hub_get_one", lambda s: spell)
    r = client.get("/api/spells/fetch?id=sorcerylab__rna-seq", headers=auth(admin))
    assert r.status_code == 200
    d = r.json()
    assert d["kind"] == "markdown"
    assert d["filename"] == "rna-seq.md"
    assert "RNA-seq QC" in d["content"]


def test_fetch_nothing_to_download_404(client, admin, hub):
    r = client.get("/api/spells/fetch?id=sorcerylab__rna-seq", headers=auth(admin))
    assert r.status_code == 404


def test_fetch_unknown_spell_404(client, admin, hub, monkeypatch):
    def boom(spell):
        raise CatalogError("not_found", f"no spell '{spell}'")

    monkeypatch.setattr(skills_catalog, "_hub_get_one", boom)
    r = client.get("/api/spells/fetch?id=nope__nope", headers=auth(admin))
    assert r.status_code == 404


def test_require_runbook_filters_skill_only(client, admin, hub):
    # the rna-seq index row carries no runbook — the workflow surface hides it
    r = client.get("/api/spells/search?q=rna&require_runbook=1", headers=auth(admin))
    assert r.status_code == 200
    assert all(m["runbook"] for m in r.json()["matches"])
    r2 = client.get("/api/spells/search?require_runbook=1", headers=auth(admin))
    ids = [m["id"] for m in r2.json()["matches"]]
    assert "sorcerylab__rna-seq" not in ids
    assert "sorcerylab__cheminformatics" in ids


def test_search_without_filter_sees_everything(client, admin, hub):
    r = client.get("/api/spells/search", headers=auth(admin))
    ids = [m["id"] for m in r.json()["matches"]]
    assert "sorcerylab__rna-seq" in ids


def test_search_annotates_runbook_count(client, admin, hub):
    r = client.get("/api/spells/search", headers=auth(admin))
    by_id = {m["id"]: m for m in r.json()["matches"]}
    assert by_id["sorcerylab__cheminformatics"]["runbook_count"] == 1
    assert by_id["sorcerylab__rna-seq"]["runbook_count"] == 0


def test_bundle_multi_runbook_spell(client, admin, hub, monkeypatch):
    spell = dict(INDEX[0]) | {
        "runbook_files": ["prep.runbook", "dock.runbook", "report.runbook"],
        "body": "# Cheminformatics\nRead me first.",
    }
    monkeypatch.setattr(skills_catalog, "_hub_get_one", lambda s: spell)
    seen = []

    def bytes_(base, slug, file):
        seen.append(file)
        return f'{{"file": "{file}"}}'

    monkeypatch.setattr(skills_catalog, "_runbook_bytes", bytes_)
    r = client.get("/api/spells/bundle?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    assert r.status_code == 200
    d = r.json()
    assert d["folder"] == "cheminformatics"
    assert d["runbook_count"] == 3
    runbooks = [f for f in d["files"] if f["kind"] == "runbook"]
    assert [f["filename"] for f in runbooks] == [
        "prep.runbook", "dock.runbook", "report.runbook",
    ]
    # real filenames, not slug-renamed — every runbook fetched by name
    assert seen == ["prep.runbook", "dock.runbook", "report.runbook"]
    md = [f for f in d["files"] if f["kind"] == "markdown"]
    assert len(md) == 1
    assert md[0]["filename"] == "cheminformatics.md"
    assert "Read me first" in md[0]["content"]


def test_bundle_fails_loudly_when_a_runbook_is_missing(client, admin, hub, monkeypatch):
    spell = dict(INDEX[0]) | {"runbook_files": ["a.runbook", "gone.runbook"]}
    monkeypatch.setattr(skills_catalog, "_hub_get_one", lambda s: spell)

    def bytes_(base, slug, file):
        if file == "gone.runbook":
            raise CatalogError("not_found", "no such runbook")
        return "{}"

    monkeypatch.setattr(skills_catalog, "_runbook_bytes", bytes_)
    r = client.get("/api/spells/bundle?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    # a partial install is a broken pipeline — the whole bundle fails
    assert r.status_code == 404
    assert "gone.runbook" in r.json()["detail"]


def test_bundle_markdown_only_spell(client, admin, hub, monkeypatch):
    spell = dict(INDEX[1]) | {"body": "# RNA-seq QC\nDo the thing."}
    monkeypatch.setattr(skills_catalog, "_hub_get_one", lambda s: spell)
    r = client.get("/api/spells/bundle?id=sorcerylab__rna-seq", headers=auth(admin))
    assert r.status_code == 200
    d = r.json()
    assert d["runbook_count"] == 0
    assert len(d["files"]) == 1
    assert d["files"][0]["kind"] == "markdown"


def test_bundle_nothing_to_download_404(client, admin, hub):
    r = client.get("/api/spells/bundle?id=sorcerylab__rna-seq", headers=auth(admin))
    assert r.status_code == 404


def test_bundle_requires_auth(client):
    assert client.get("/api/spells/bundle?id=x__y").status_code in (401, 403)


def test_search_matches_carry_labs_page_url(client, admin, hub):
    r = client.get("/api/spells/search", headers=auth(admin))
    by_id = {m["id"]: m for m in r.json()["matches"]}
    url = by_id["sorcerylab__cheminformatics"].get("page_url") or ""
    # author derives from the id when the row lacks one; the base is the
    # deployment's browser-facing labs URL (testing profile: localhost:3000)
    assert url.endswith("/hub/sorcerylab/spells/cheminformatics"), url
    assert url.startswith("http")


def test_search_single_character_query_matches(client, admin, hub):
    # pressing one letter must surface rows containing it — the old
    # tokenizer dropped len-1 tokens entirely, so 'w' matched NOTHING
    r = client.get("/api/spells/search?q=m", headers=auth(admin))
    ids = [m["id"] for m in r.json()["matches"]]
    assert "sorcerylab__cheminformatics" in ids  # 'm' in cheminformatics


def test_search_substring_prefix_matches(client, admin, hub):
    # partial words must find their completions: 'chem' → cheminformatics,
    # exact-word matching alone never fired on partial input
    r = client.get("/api/spells/search?q=chem", headers=auth(admin))
    ids = [m["id"] for m in r.json()["matches"]]
    assert "sorcerylab__cheminformatics" in ids


def test_search_exact_word_outranks_substring(client, admin, hub):
    # 'smiles' is an exact tag on row 1 and a substring nowhere on row 2;
    # exact hits must dominate the ordering
    r = client.get("/api/spells/search?q=smiles", headers=auth(admin))
    matches = r.json()["matches"]
    assert matches and matches[0]["id"] == "sorcerylab__cheminformatics"


def test_match_score_unit():
    sc = skills_catalog._match_score
    # exact word in name beats substring-only presence
    exact = sc({"dock"}, "dock", "dock setup", [], "")
    substr = sc({"dock"}, "dock", "docking campaign", [], "")
    assert exact > substr > 0
    # single characters score rather than vanish
    assert sc({"w"}, "w", "workflow", [], "") > 0
    # nothing in common stays zero
    assert sc({"zzz"}, "zzz", "workflow", [], "") == 0


# -- pack resolution (one-click hub install) --------------------------------------

def test_runbook_node_refs_parsing():
    from app.hub import packref
    files = [
        {"filename": "a.runbook", "content": json.dumps({
            "nodes": [
                {"ref": "custom:node_ax0001"},
                {"ref": "sys:data:string"},
                {"ref": "custom:node_ax0002"},
            ]})},
        {"filename": "b.runbook", "content": "not json at all"},
        {"filename": "notes.md", "content": "# no refs here"},
        {"filename": "c.runbook", "content": json.dumps({
            "nodes": [{"ref": "custom:node_ax0001"}]})},  # dup across files
    ]
    assert packref.runbook_node_refs(files) == {"node_ax0001", "node_ax0002"}


def test_bundle_reports_required_packs(client, admin, hub, monkeypatch):
    import json as jsonlib
    from app.hub import packref
    # the spell's runbook carries two pack nodes + one unknown node
    monkeypatch.setattr(
        skills_catalog, "_runbook_bytes",
        lambda base, slug, file: jsonlib.dumps({
            "nodes": [
                {"ref": "custom:node_ax0001"},
                {"ref": "custom:node_unknown"},
                {"ref": "sys:data:string"},
            ]}),
    )
    monkeypatch.setattr(
        packref, "reverse_index",
        lambda config=None: {"node_ax0001": "packdev/admet-extras"},
    )
    r = client.get("/api/spells/bundle?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    assert r.status_code == 200, r.text[:200]
    body = r.json()
    assert body["packs"] == [
        {"id": "packdev/admet-extras", "installed": False}]
    assert body["unresolved_nodes"] == ["node_unknown"]


def test_bundle_marks_installed_packs(client, admin, hub, monkeypatch):
    import json as jsonlib
    from app.hub import packref, installer
    monkeypatch.setattr(
        skills_catalog, "_runbook_bytes",
        lambda base, slug, file: jsonlib.dumps({
            "nodes": [{"ref": "custom:node_ax0001"}]}),
    )
    monkeypatch.setattr(
        packref, "reverse_index",
        lambda config=None: {"node_ax0001": "packdev/admet-extras"},
    )
    monkeypatch.setattr(
        installer, "installed_packs",
        lambda state, uid: [{"id": "packdev/admet-extras"}],
    )
    r = client.get("/api/spells/bundle?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    assert r.json()["packs"] == [
        {"id": "packdev/admet-extras", "installed": True}]


def test_bundle_no_refs_no_packs(client, admin, hub):
    # the fixture runbook has zero nodes — no resolution attempted
    r = client.get("/api/spells/bundle?id=sorcerylab__cheminformatics",
                   headers=auth(admin))
    assert r.status_code == 200
    assert r.json()["packs"] == []
    assert r.json()["unresolved_nodes"] == []
