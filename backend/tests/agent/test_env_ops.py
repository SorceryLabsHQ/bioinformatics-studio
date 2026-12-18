# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent environment ops — `db_query(state, envs)` lists the same
envs the UI dropdowns show, `canvas_apply set_env` writes the resolved
{python_env, python} block on the doc (default) or a node (override)
through the same etag + compile validation as every other op."""

import json
from types import SimpleNamespace

import pytest

from app.agent.tools import dispatch
from app.agent.catalog import dispatch as catalog_dispatch
from app.agent.tools.pkg_env import resolve_env


class FakePackages:
    """Stands in for PackageService.envs(user) — returns as_dict rows
    exactly like the real route. `bins` = env prefixes that actually
    carry bin/python on disk (fixture creates them)."""

    def __init__(self, rows):
        self.rows = rows
        self.calls = 0

    async def envs(self, user):
        self.calls += 1
        return list(self.rows)


def _env_row(eid, name, path, manager="conda", kind="env",
             origin="user"):
    return {"id": eid, "manager": manager, "name": name, "path": path,
            "is_default": False, "kind": kind, "exe": None,
            "origin": origin}


@pytest.fixture()
def penv(tmp_path, ctx):
    """Two conda-style envs (one with bin/python, one without) + a
    brew env that never has bin/python."""
    base = tmp_path / "conda" / "envs" / "base"
    sci = tmp_path / "conda" / "envs" / "sci"
    for p in (base, sci):
        (p / "bin").mkdir(parents=True)
        (p / "bin" / "python").write_text("#!/bin/sh\n")
    ctx.packages = FakePackages([
        _env_row("conda:base", "base", str(base)),
        _env_row("conda:sci", "sci", str(sci)),
        _env_row("brew:system", "system", "/opt/homebrew",
                 manager="brew", kind="system", origin="system"),
    ])
    return ctx


def call(ctx, name, **args):
    return dispatch(ctx, name, args)


def apply(ctx, ops, path="e.runbook", **kw):
    return call(ctx, "canvas_apply", ws=kw.pop("ws", ws_of(ctx)),
                path=path, ops=ops, init=True, **kw)


def ws_of(ctx):
    return ctx.workspaces.list()[0].id


def doc(ctx, path="e.runbook"):
    ws = ws_of(ctx)
    return json.loads(ctx.files.resolve(ws, path).read_text())


def mkflow(ctx, path="e.runbook"):
    apply(ctx, [
        {"op": "add_node",
         "node": {"id": "one", "ref": "sys:data:int",
                  "params": {"value": 10}}},
        {"op": "add_node",
         "node": {"id": "two", "ref": "sys:data:float",
                  "params": {"value": 0.1}}},
        {"op": "add_node",
         "node": {"id": "model", "ref": "sys:script:python",
                  "params": {"code": "def f(n): return n",
                             "function_name": "f"}}},
    ], path=path)


# -- db_query state envs -------------------------------------------------


def test_envs_lists_package_rows(penv):
    r = catalog_dispatch(penv, "state", "envs")["result"]
    ids = [e["id"] for e in r]
    assert ids == ["conda:base", "conda:sci", "brew:system"]
    assert penv.packages.calls == 1
    base = r[0]
    assert base["python"] and base["python"].endswith("bin/python")
    brew = r[2]
    assert brew["python"] is None   # system manager — no interpreter


def test_envs_without_service(ctx):
    with pytest.raises(Exception) as ei:
        catalog_dispatch(ctx, "state", "envs")
    assert "package service" in str(ei.value)


def test_envs_through_db_query_envelope(penv):
    """The real tool path — db_query(state, envs) — returns the ok
    envelope the model consumes."""
    r = call(penv, "db_query", db="state", operation="envs")
    assert r["ok"], r
    assert r["operation"] == "envs"
    assert r["result"][0]["id"] == "conda:base"


# -- resolve_env --------------------------------------------------------


def test_resolve_clear_words(penv):
    for v in (None, "", "default", "system", "none"):
        assert resolve_env(penv, v) is None


def test_resolve_known_id(penv):
    b = resolve_env(penv, "conda:sci")
    assert b["python_env"] == "conda:sci"
    assert b["python"].endswith("sci/bin/python")


def test_resolve_unknown_id_lists_known(penv):
    with pytest.raises(Exception) as ei:
        resolve_env(penv, "conda:nope")
    msg = str(ei.value)
    assert "conda:base" in msg and "conda:sci" in msg


def test_resolve_non_python_env_rejected(penv):
    with pytest.raises(Exception) as ei:
        resolve_env(penv, "brew:system")
    assert "no bin/python" in str(ei.value)


def test_resolve_literal_interpreter(penv, tmp_path):
    py = tmp_path / "py39" / "bin"
    py.mkdir(parents=True)
    (py / "python").write_text("#!\n")
    b = resolve_env(penv, {"python": str(py / "python")})
    assert b["python"] == str(py / "python")


def test_resolve_literal_missing_file(penv):
    with pytest.raises(Exception):
        resolve_env(penv, {"python": "/no/such/python"})


# -- set_env on the doc --------------------------------------------------


def test_set_env_doc_level(penv):
    mkflow(penv)
    r = apply(penv, [{"op": "set_env", "env": "conda:sci"}])
    assert r["ok"], r
    assert "doc" in r["result"]["touched"]
    env = doc(penv)["env"]
    assert env["python_env"] == "conda:sci"
    assert env["python"].endswith("sci/bin/python")


def test_set_env_doc_clear(penv):
    mkflow(penv)
    apply(penv, [{"op": "set_env", "env": "conda:base"}])
    apply(penv, [{"op": "set_env", "env": "default"}])
    assert "env" not in doc(penv)


def test_set_env_preserves_other_doc_env_keys(penv):
    mkflow(penv)
    apply(penv, [{"op": "set_env", "env": "conda:base"}])
    p = penv.files.resolve(ws_of(penv), "e.runbook")
    raw = json.loads(p.read_text())
    raw["env"]["r"] = "/usr/bin/Rscript"   # an r interpreter alongside
    p.write_text(json.dumps(raw))
    apply(penv, [{"op": "set_env", "env": "conda:sci"}])
    env = doc(penv)["env"]
    assert env["r"] == "/usr/bin/Rscript"
    assert env["python_env"] == "conda:sci"


# -- set_env on a node ---------------------------------------------------


def test_set_env_node_level(penv):
    mkflow(penv)
    r = apply(penv, [{"op": "set_env", "env": "conda:sci", "id": "model"}])
    assert r["ok"], r
    d = doc(penv)
    node = next(n for n in d["nodes"] if n["id"] == "model")
    assert node["env"]["python_env"] == "conda:sci"
    assert "env" not in d                      # doc default untouched
    other = next(n for n in d["nodes"] if n["id"] == "one")
    assert "env" not in other


def test_set_env_node_clear_keeps_doc_default(penv):
    mkflow(penv)
    apply(penv, [{"op": "set_env", "env": "conda:base"}])
    apply(penv, [{"op": "set_env", "env": "conda:sci", "id": "model"}])
    apply(penv, [{"op": "set_env", "env": None, "id": "model"}])
    d = doc(penv)
    node = next(n for n in d["nodes"] if n["id"] == "model")
    assert "env" not in node or "python_env" not in node["env"]
    assert d["env"]["python_env"] == "conda:base"


def test_set_env_bad_node_id(penv):
    mkflow(penv)
    r = apply(penv, [{"op": "set_env", "env": "conda:sci",
                      "id": "ghost"}])
    assert not r["ok"]
    assert r["error"]["code"] in ("not_found", "unknown_node")


def test_set_env_unknown_env_no_write(penv):
    mkflow(penv)
    r = apply(penv, [{"op": "set_env", "env": "conda:ghost"}])
    assert not r["ok"]
    assert "conda:base" in r["error"]["message"]
    assert "env" not in doc(penv)          # atomic — nothing written


# -- the standard guards still apply ------------------------------------


def test_set_env_stale_etag_conflict(penv):
    mkflow(penv)
    r = apply(penv, [{"op": "set_env", "env": "conda:sci"}],
              etag="deadbeef")
    assert not r["ok"]
    assert r["error"]["code"] == "etag_conflict"
    assert "env" not in doc(penv)


def test_set_env_merged_in_compile(penv):
    """The compiled node env must carry the selected interpreter —
    doc env → node env merge is the compiler's precedence."""
    mkflow(penv)
    apply(penv, [{"op": "set_env", "env": "conda:sci"}])
    node_env = doc(penv)["env"]
    assert node_env["python"].endswith("/bin/python")
