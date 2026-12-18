# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Coverage for the breadth layer: skills/tasks catalog dbs, web_op,
bio_fetch, cron, capabilities block, context recall."""

import time

import httpx
import pytest

from app.agent import cron
from app.agent.catalog import REGISTRY, dispatch as catalog_dispatch
from app.agent.context import compose_system
from app.agent.tools import dispatch
from app.agent.tools import _http


class _MockTransport:
    """Swap _http.new_client for an httpx.Client on MockTransport —
    no network, same code path as production."""

    def __init__(self, handler):
        self.handler = handler

    def __call__(self, timeout=20.0, **_kw):
        return httpx.Client(transport=httpx.MockTransport(self.handler),
                            timeout=timeout)


def _patch_http(monkeypatch, handler):
    monkeypatch.setattr(_http, "new_client", _MockTransport(handler))
    # the SSRF guard resolves hostnames — tests run offline with fake
    # hosts, so DNS answers a public IP for everything
    import socket as _socket
    monkeypatch.setattr(
        "app.agent.tools.web_ops.socket.getaddrinfo",
        lambda host, *a, **k: [
            (_socket.AF_INET, _socket.SOCK_STREAM, 6, "",
             ("93.184.216.34", 443))])


# -- catalog: skills db -------------------------------------------------------


def _seed_skill(workspace):
    root = workspace.list()[0].path
    d = f"{root}/.sorcery/skills"
    import os
    os.makedirs(d, exist_ok=True)
    with open(f"{d}/hic-playbook.md", "w") as f:
        f.write("---\nname: hic-playbook\ndescription: Hi-C pipeline "
                "playbook\n---\n\n1. align 2. dedup 3. call loops\n")


def test_skills_db_lists_and_invokes(ctx, workspace):
    _seed_skill(workspace)
    names = catalog_dispatch(ctx, "skills", "list")["result"]["skills"]
    assert "local:hic-playbook" in names          # suite skills list too
    first = catalog_dispatch(
        ctx, "skills", "get", {"name": "hic-playbook"})["result"]
    assert "align" in first["content"]
    inv = catalog_dispatch(
        ctx, "skills", "invoke", {"name": "hic-playbook"})["result"]
    assert inv["invoked"] == "hic-playbook"


def test_skills_db_missing_is_typed_error(ctx):
    with pytest.raises(Exception) as e:
        catalog_dispatch(ctx, "skills", "get", {"name": "nope"})
    assert "no local skill" in str(e.value)


# -- catalog: tasks db --------------------------------------------------------


def test_tasks_db_lists_rows(ctx):
    from app.agent import tasks as tasks_mod
    import asyncio

    async def done():
        return "ok"

    tasks_mod._store_row(ctx.store, tasks_mod.TaskInfo(
        id="task-t1", kind="subagent", name="demo", status="completed"))
    rows = catalog_dispatch(ctx, "tasks", "list")["result"]
    assert any(r["id"] == "task-t1" for r in rows)
    got = catalog_dispatch(
        ctx, "tasks", "get", {"task_id": "task-t1"})["result"]
    assert got["name"] == "demo"
    assert catalog_dispatch(
        ctx, "tasks", "list", {"status": "running"})["result"] == []


# -- web_op -------------------------------------------------------------------


def test_web_fetch_strips_html(ctx, monkeypatch):
    def handler(request):
        return httpx.Response(
            200, headers={"content-type": "text/html"},
            text="<html><style>x{}</style><body><h1>Hi</h1>"
                 "<script>evil()</script><p>body text</p></body></html>")

    _patch_http(monkeypatch, handler)
    out = dispatch(ctx, "web_op",
                   {"action": "fetch", "url": "https://x.test/p"})
    assert out["ok"], out
    assert "body text" in out["result"]["text"]
    assert "evil()" not in out["result"]["text"]
    assert "<h1>" not in out["result"]["text"]


def test_web_fetch_large_body_offloads_to_artifact(ctx, monkeypatch):
    """A 163KB PMC XML can't sit in the transcript — the model gets a
    bounded preview + a file_op-readable artifact path."""
    big = "abstract-ish text " + ("SEQUENCE XYZ " * 8000)
    _patch_http(monkeypatch, lambda request: httpx.Response(
        200, headers={"content-type": "text/xml"}, text=big))
    out = dispatch(ctx, "web_op",
                   {"action": "fetch", "url": "https://x.test/pmc"})
    assert out["ok"], out
    res = out["result"]
    assert res["full_body"] and res["chars"] == len(big)
    assert len(res["text"]) <= 8_100
    assert "file_op" in res["note"]
    from pathlib import Path
    assert Path(res["full_body"]).read_text() == big


def test_web_search_parses_results(ctx, monkeypatch):
    def handler(request):
        return httpx.Response(200, text=(
            '<a class="result__a" href="//duckduckgo.com/l/?uddg='
            'https%3A%2F%2Freal.test%2Fpage">A title</a>'
            '<a class="result__snippet">a snippet</a>'))

    _patch_http(monkeypatch, handler)
    out = dispatch(ctx, "web_op",
                   {"action": "search", "query": "hi-c analysis"})
    assert out["ok"], out
    assert out["result"]["results"][0]["url"] == "https://real.test/page"
    assert out["result"]["results"][0]["title"] == "A title"


def test_web_op_flag_disabled(ctx):
    ctx.store.set_setting("agent.flags", {"web_enabled": False})
    out = dispatch(ctx, "web_op",
                   {"action": "fetch", "url": "https://x.test"})
    assert out["ok"] is False and "disabled" in out["error"]["message"]


def test_web_fetch_rejects_non_http(ctx):
    out = dispatch(ctx, "web_op", {"action": "fetch", "url": "file:///x"})
    assert out["ok"] is False


# -- bio_fetch -----------------------------------------------------------------


def test_bio_fetch_providers_and_operations(ctx):
    out = dispatch(ctx, "bio_fetch", {"action": "providers"})
    assert out["ok"] and any(p["provider"] == "uniprot"
                             for p in out["result"])
    ops = dispatch(ctx, "bio_fetch",
                   {"action": "operations", "provider": "kegg"})
    assert ops["ok"]
    ep = next(e for e in ops["result"]["endpoints"]
              if e["endpoint"] == "/get/{id}")
    assert ep["required_params"] == ["id"]


def test_operations_search_fields_are_slimmed():
    """the raw schema nests groups deep — operations() must return the
    field facts, not a context-eating dump"""
    from app.agent.tools.bio_ops import _slim_fields
    fields = [
        {"id": "g", "term": "group", "items": [
            {"id": "a", "term": "alpha", "example": "x",
             "items": [{"id": "deep", "term": "leaf", "regex": ".*"}]},
        ], "dataType": "string", "fieldType": "general", "regex": ".*"},
        {"id": "b", "term": "beta", "example": "y"},
    ]
    slim = _slim_fields(fields)
    # leaf facts kept, noise (regex/fieldType/3rd-level) dropped
    assert slim[0]["id"] == "g" and "regex" not in slim[0]
    kid = slim[0]["items"][0]
    assert kid["example"] == "x"
    assert kid["items"] == "[1 sub-fields]"
    assert slim[1]["term"] == "beta"


def test_bio_fetch_call_fills_template_and_queries(ctx, monkeypatch):
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"accession": "P53"})

    _patch_http(monkeypatch, handler)
    out = dispatch(ctx, "bio_fetch", {
        "action": "call", "provider": "kegg",
        "endpoint": "/get/{id}",
        "params": {"id": "hsa00010", "format": "json"}})
    assert out["ok"], out
    assert seen["url"].startswith("https://rest.kegg.jp/get/hsa00010")
    assert "format=json" in seen["url"]
    assert out["result"]["data"] == {"accession": "P53"}

    # second identical call serves from cache — no second HTTP hit
    calls = {"n": 0}
    def counting(request):
        calls["n"] += 1
        return httpx.Response(200, json={})
    _patch_http(monkeypatch, counting)
    out2 = dispatch(ctx, "bio_fetch", {
        "action": "call", "provider": "kegg",
        "endpoint": "/get/{id}",
        "params": {"id": "hsa00010", "format": "json"}})
    assert out2["result"]["cached"] is True and calls["n"] == 0


def test_bio_fetch_call_requires_params(ctx):
    out = dispatch(ctx, "bio_fetch", {
        "action": "call", "provider": "kegg",
        "endpoint": "/get/{id}", "params": {}})
    assert out["ok"] is False and "needs param 'id'" in out["error"]["message"]


def test_bio_fetch_route(ctx):
    out = dispatch(ctx, "bio_fetch",
                   {"action": "route", "query": "protein sequence"})
    assert out["ok"]
    provs = [s["provider"] for s in out["result"]["suggestions"]]
    assert provs  # some provider matched


def test_bio_fetch_flag_disabled(ctx):
    ctx.store.set_setting("agent.flags", {"bio_enabled": False})
    out = dispatch(ctx, "bio_fetch", {"action": "providers"})
    assert out["ok"] is False and "disabled" in out["error"]["message"]


# -- cron ---------------------------------------------------------------------


def test_cron_lifecycle(ctx):
    row = cron.create(ctx.store, "u1", "check runs every hour", 3600,
                      name="hourly")
    assert row["id"] in [r["id"] for r in cron.list_entries(ctx.store)]
    assert cron.set_enabled(ctx.store, row["id"], False)
    assert cron.list_entries(ctx.store)[0]["enabled"] is False
    assert cron.set_enabled(ctx.store, row["id"], True)
    assert cron.delete(ctx.store, row["id"])
    assert cron.list_entries(ctx.store) == []


def test_cron_tick_fires_due(ctx):
    fired = []
    row = cron.create(ctx.store, "u1", "do the thing", 5)
    # not due yet — created just now, interval 5s
    cron.tick(ctx, lambda c, t, n: fired.append(t))
    assert fired == []
    # backdate -> due
    def age(current):
        rows = list(current or [])
        rows[0]["created_at"] = time.time() - 100
        return rows
    ctx.store.update_setting_json("agent.cron", age)
    cron.tick(ctx, lambda c, t, n: fired.append(t))
    assert fired == ["do the thing"]
    entry = cron.list_entries(ctx.store)[0]
    assert entry["fire_count"] == 1 and entry["last_fired_at"]


def test_cron_tick_skips_disabled(ctx):
    row = cron.create(ctx.store, "u1", "x", 5)
    cron.set_enabled(ctx.store, row["id"], False)
    fired = []
    cron.tick(ctx, lambda c, t, n: fired.append(t))
    assert fired == []


def test_cron_scheduler_loop_fires(ctx):
    """The async scheduler ticks cached ctxs and fires due entries —
    the wiring AgentRunner uses in production."""
    import asyncio
    from app.agent.cron import CronScheduler

    fired = []
    cron.create(ctx.store, "u1", "scheduled job", 5)
    ctx.store.update_setting_json(
        "agent.cron",
        lambda cur: [dict(r, created_at=0) for r in (cur or [])])

    sched = CronScheduler(
        ctxs=lambda: [ctx],
        spawn_turn=lambda c, t, n: fired.append(t),
        interval=0.05)

    async def drive():
        sched.start()
        await asyncio.sleep(0.15)
        sched.stop()

    asyncio.run(drive())
    assert fired == ["scheduled job"]


def test_agent_op_cron_and_tools(ctx):
    out = dispatch(ctx, "agent_op", {"action": "tools"})
    assert out["ok"]
    names = [t["tool"] for t in out["result"]["tools"]]
    assert "web_op" in names and "db_query" in names
    assert "skills" in out["result"]["catalog"]

    out = dispatch(ctx, "agent_op", {
        "action": "cron",
        "payload": {"action": "create", "task": "nightly",
                    "interval_seconds": 60}})
    assert out["ok"] and out["result"]["id"].startswith("cron-")
    lst = dispatch(ctx, "agent_op",
                   {"action": "cron", "payload": {"action": "list"}})
    assert len(lst["result"]) == 1
    cid = lst["result"][0]["id"]
    out = dispatch(ctx, "agent_op", {
        "action": "cron", "payload": {"action": "delete", "id": cid}})
    assert out["ok"]


# -- capabilities block + recall ----------------------------------------------


def test_capabilities_block_lists_everything(ctx):
    text = compose_system(flags={}, model="m", ctx=ctx)
    assert "## Capabilities" in text
    for name in ("web_op", "bio_fetch", "db_query", "file_op"):
        assert name in text
    assert "skills(get" in text or "skills(" in text
    # disabled tools leave the roster AND the schemas
    text2 = compose_system(
        flags={"disabled_tools": ["web_op"], "bio_enabled": False},
        model="m", ctx=ctx)
    assert "web_op" not in text2.split("## Capabilities")[1]
    assert "bio_fetch" not in text2.split("## Capabilities")[1]


def test_recall_injects_memory_and_knowledge(ctx, store):
    from app.agent import knowledge, memory
    memory.remember(store, "the hic pipeline uses MAPQ 30 threshold",
                    mtype="semantic")
    knowledge.add(store, "Juicer is the reference Hi-C toolchain",
                  category="domain", title="juicer")
    text = compose_system(flags={}, model="m", ctx=ctx,
                          recall="what threshold does the hic pipeline use")
    assert "Recalled context" in text
    assert "MAPQ 30" in text or "Juicer" in text


def test_recall_absent_when_disabled(ctx, store):
    from app.agent import memory
    memory.remember(store, "secret sauce detail")
    text = compose_system(flags={"memory_enabled": False}, model="m",
                          ctx=ctx, recall="secret sauce")
    assert "secret sauce" not in text
