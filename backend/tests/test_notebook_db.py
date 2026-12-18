# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notebook db routes — SQL over workspace files via in-memory SQLite:
CSV/TSV/JSON materialize as tables, .db files ATTACH as schemas,
import writes a persistent database, and writes/escapes are refused."""

import json
import sqlite3

import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        user = c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        c.user_root = c.app.state.user_ctx.workspace_dir(user["id"])
        c.user_root.mkdir(parents=True, exist_ok=True)
        yield c


@pytest.fixture()
def ws(client):
    """A registered workspace seeded with a csv, a json and a .db."""
    root = client.user_root / "proj"
    root.mkdir()
    (root / "hits.csv").write_text(
        "gene,score,seq\nBRCA1,9.2,ATGC\nTP53,7.1,GCTA\nEGFR,,AAAA\n"
    )
    (root / "meta.json").write_text(
        json.dumps(
            [
                {"gene": "BRCA1", "chr": 17},
                {"gene": "TP53", "chr": 17},
                {"gene": "EGFR", "chr": 7},
            ]
        )
    )
    conn = sqlite3.connect(root / "ref.db")
    conn.execute("CREATE TABLE ref (gene TEXT, note TEXT)")
    conn.execute("INSERT INTO ref VALUES ('BRCA1', 'tumor suppressor')")
    conn.commit()
    conn.close()
    fid = client.post("/api/workspaces", json={"path": str(root)}).json()["id"]
    return fid


def test_query_csv_typed(client, ws):
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={
            "sql": "SELECT gene, score FROM hits WHERE score > 8",
            "sources": ["hits.csv"],
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    # score parsed numeric (>, not lexicographic), empty cell → NULL
    assert body["columns"] == ["gene", "score"]
    assert body["rows"] == [["BRCA1", 9.2]]
    assert body["tables"][0]["name"] == "hits"


def test_query_join_csv_json(client, ws):
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={
            "sql": (
                "SELECT h.gene, m.chr FROM hits h JOIN meta m USING(gene) "
                "ORDER BY h.score DESC"
            ),
            "sources": ["hits.csv", "meta.json"],
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["rows"] == [["BRCA1", 17], ["TP53", 17], ["EGFR", 7]]


def test_query_attach_db(client, ws):
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={"sql": 'SELECT gene, note FROM ref.ref', "sources": ["ref.db"]},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["rows"] == [["BRCA1", "tumor suppressor"]]
    assert body["attached_dbs"][0]["alias"] == "ref"


def test_query_rejects_writes_and_multi_statement(client, ws):
    for sql in (
        "DROP TABLE hits",
        "INSERT INTO hits VALUES ('x', 1, 'A')",
        "SELECT 1; SELECT 2",
    ):
        r = client.post(
            f"/api/files/{ws}/db/query",
            json={"sql": sql, "sources": ["hits.csv"]},
        )
        assert r.status_code == 400, sql


def test_query_confines_paths(client, ws):
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={"sql": "SELECT 1", "sources": ["../../etc/passwd"]},
    )
    assert r.status_code in (403, 404)


def test_import_and_schema(client, ws):
    r = client.post(
        f"/api/files/{ws}/db/import",
        json={"db_path": "out/assay", "sources": [{"path": "hits.csv"}]},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["rel_path"] == "out/assay.db"
    assert body["tables"] == [{"table": "hits", "rows": 3, "columns": 3}]

    s = client.get(f"/api/files/{ws}/db/schema?path=out/assay.db")
    assert s.status_code == 200, s.text
    schema = s.json()
    assert schema["hits"]["rows"] == 3
    assert {c["name"] for c in schema["hits"]["columns"]} == {
        "gene", "score", "seq",
    }

    # the imported db then attaches as a query source
    q = client.post(
        f"/api/files/{ws}/db/query",
        json={
            "sql": "SELECT COUNT(*) AS n FROM assay.hits",
            "sources": ["out/assay.db"],
        },
    )
    assert q.status_code == 200, q.text
    assert q.json()["rows"] == [[3]]


def test_schema_404(client, ws):
    r = client.get(f"/api/files/{ws}/db/schema?path=nope.db")
    assert r.status_code == 404


def test_unauthenticated(client, ws):
    del client.headers["Authorization"]
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={"sql": "SELECT 1", "sources": []},
    )
    assert r.status_code == 401


def test_import_table_name_with_quote(client, ws):
    """src.table is user input — a quote in it must not break the SQL
    (and can't inject: the identifier is quoted with doubled quotes)."""
    r = client.post(
        f"/api/files/{ws}/db/import",
        json={
            "db_path": "out/q",
            "sources": [{"path": "hits.csv", "table": 'we"ird'}],
        },
    )
    assert r.status_code == 200, r.text
    schema = client.get(f"/api/files/{ws}/db/schema?path=out/q.db").json()
    assert 'we"ird' in schema
    assert schema['we"ird']["rows"] == 3


def test_csv_header_with_quote(client, ws, tmp_path):
    """A header carrying a double-quote used to break CREATE TABLE."""
    root = client.user_root / "proj"
    (root / 'qu"ote.csv').write_text('a"b,x\n1,2\n')
    r = client.post(
        f"/api/files/{ws}/db/query",
        json={
            "sql": 'SELECT "a""b" FROM "qu_ote"',
            "sources": ['qu"ote.csv'],
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["rows"] == [[1]]
