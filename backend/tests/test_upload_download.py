# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Upload/download endpoints — streaming write lands inside the target
dir (the drop-target contract), nested rel paths mkdir their parents,
and downloads round-trip files raw + folders as zips."""

import io
import zipfile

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
        c.token = r.json()["token"]
        c.headers["Authorization"] = f"Bearer {c.token}"
        c.user_root = c.app.state.user_ctx.workspace_dir(user["id"])
        c.user_root.mkdir(parents=True, exist_ok=True)
        yield c


def _ws(client, tmp_path) -> str:
    ws = client.user_root / "proj"
    ws.mkdir(exist_ok=True)
    return client.post("/api/workspaces", json={"path": str(ws)}).json()["id"]


def test_upload_to_dir_and_root(client, tmp_path):
    fid = _ws(client, tmp_path)
    ws = client.user_root / "proj"

    # drop into root → file at top level
    r = client.put(
        f"/api/files/{fid}/upload?path=top.bam",
        content=b"BAM-bytes" * 100,
    )
    assert r.status_code == 200, r.text
    assert (ws / "top.bam").read_bytes() == b"BAM-bytes" * 100

    # drop into a folder → file inside that folder
    (ws / "sub").mkdir()
    r = client.put(
        f"/api/files/{fid}/upload?path=sub/inner.fastq",
        content=b"@seq\nACGT\n+\n!!!!\n",
    )
    assert r.status_code == 200, r.text
    assert (ws / "sub" / "inner.fastq").read_bytes() == b"@seq\nACGT\n+\n!!!!\n"

    # folder-drop paths carry their tree — missing parents get created
    r = client.put(
        f"/api/files/{fid}/upload?path=reads/lane1/run.vcf",
        content=b"##fileformat=VCFv4.3\n",
    )
    assert r.status_code == 200, r.text
    assert (ws / "reads" / "lane1" / "run.vcf").exists()

    # and it all lists correctly
    names = {e["name"] for e in client.get(f"/api/files/{fid}/list").json()}
    assert {"top.bam", "sub", "reads"} <= names


def test_upload_streamed_not_capped(client, tmp_path):
    """The 32MB JSON write cap does NOT apply to /upload — streaming
    bodies have no ceiling (genomic data hits 10GB+)."""
    fid = _ws(client, tmp_path)
    payload = b"x" * (33 * 1024 * 1024)  # 33MB > MAX_WRITE_BYTES
    r = client.put(f"/api/files/{fid}/upload?path=big.bin", content=payload)
    assert r.status_code == 200, r.text
    assert r.json()["size"] == len(payload)


def test_upload_rejects_escape(client, tmp_path):
    fid = _ws(client, tmp_path)
    r = client.put(
        f"/api/files/{fid}/upload?path=../../escape.txt", content=b"x"
    )
    assert r.status_code in (403, 404)
    r = client.put(
        f"/api/files/{fid}/upload?path=/etc/passwd", content=b"x"
    )
    assert r.status_code in (403, 404, 422)


def test_download_file_and_dir(client, tmp_path):
    fid = _ws(client, tmp_path)
    ws = client.user_root / "proj"

    (ws / "a.txt").write_text("alpha")
    (ws / "d").mkdir()
    (ws / "d" / "b.txt").write_text("beta")

    # file → raw bytes with a download filename; token via query param
    r = client.get(f"/api/files/{fid}/download?path=a.txt&token={client.token}")
    assert r.status_code == 200, r.text
    assert r.content == b"alpha"
    assert "a.txt" in r.headers.get("content-disposition", "")

    # dir → streamed zip containing the tree, parent-relative
    r = client.get(f"/api/files/{fid}/download?path=d&token={client.token}")
    assert r.status_code == 200, r.text
    z = zipfile.ZipFile(io.BytesIO(r.content))
    assert z.namelist() == ["d/b.txt"]
    assert z.read("d/b.txt") == b"beta"


def test_read_ranged_over_http(client, tmp_path):
    """GET /file?offset=&limit= pages a file — offset/limit are byte
    positions, the utf-8 slice never splits a codepoint, next_offset
    always resumes on a char boundary."""
    fid = _ws(client, tmp_path)
    ws = client.user_root / "proj"
    body = "h1,h2\n" + "αβγ,héllo ✓ ünïcode\n" * 20 + "end,row\n"
    (ws / "p.csv").write_bytes(body.encode())

    # page through in small chunks — concatenated text equals the file
    acc, off = "", 0
    while True:
        r = client.get(f"/api/files/{fid}/file?path=p.csv&offset={off}&limit=23")
        assert r.status_code == 200, r.text
        pg = r.json()
        assert pg["offset"] == off and pg["size"] == len(body.encode())
        acc += pg["content"]
        off = pg["next_offset"]
        if pg["eof"]:
            break
    assert acc == body

    # past-end is an empty eof page, not an error
    r = client.get(f"/api/files/{fid}/file?path=p.csv&offset=999999")
    assert r.status_code == 200
    assert r.json()["content"] == "" and r.json()["eof"]

    # unranged reads still carry an etag; ranged reads return "" —
    # a partial page must never be used as a write guard
    assert client.get(f"/api/files/{fid}/file?path=p.csv").json()["etag"]
    assert client.get(
        f"/api/files/{fid}/file?path=p.csv&limit=5"
    ).json()["etag"] == ""


def test_download_requires_auth(client, tmp_path):
    fid = _ws(client, tmp_path)
    # no token param at all → 401; bad token → 401
    assert client.get(f"/api/files/{fid}/download?path=a.txt").status_code == 401
    assert client.get(
        f"/api/files/{fid}/download?path=a.txt&token=bogus"
    ).status_code == 401
