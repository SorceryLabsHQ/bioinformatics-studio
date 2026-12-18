# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent chat surface — multi-session lifecycle, per-session isolation,
per-message context (mode/model/skills/mentions) roundtrip, cascade
delete, flags persistence, models endpoint shape."""

import json
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    # turns must fail fast whether or not a model daemon happens to be
    # up on the dev host — point the provider at a dead port
    monkeypatch.setenv("SORCERY_OLLAMA_URL", "http://127.0.0.1:9")
    from app.main import app

    with TestClient(app) as c:
        # agent routes are authed now — mint the admin operator-side
        # (same path as `app.cli create-admin`), log in, attach the
        # bearer to every request
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def new_session(client, **body):
    r = client.post("/api/agent/sessions", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def post(client, sid, content, meta=None):
    r = client.post(
        f"/api/agent/sessions/{sid}/messages",
        json={"content": content, "meta": meta},
    )
    assert r.status_code == 201, r.text
    return r.json()


class TestSessions:
    def test_create_list_detail(self, client):
        s = new_session(client, title="qc run", model="qwen3.5:0.8b")
        assert s["title"] == "qc run"
        assert s["model"] == "qwen3.5:0.8b"

        listed = client.get("/api/agent/sessions").json()["sessions"]
        assert [x["id"] for x in listed] == [s["id"]]
        assert listed[0]["message_count"] == 0

        detail = client.get(f"/api/agent/sessions/{s['id']}").json()
        assert detail["session"]["id"] == s["id"]
        assert detail["messages"] == []

    def test_patch_title_and_model(self, client):
        s = new_session(client)
        r = client.patch(
            f"/api/agent/sessions/{s['id']}",
            json={"title": "renamed", "model": "lfm2.5-thinking:latest"},
        )
        assert r.status_code == 200
        assert r.json()["title"] == "renamed"
        assert r.json()["model"] == "lfm2.5-thinking:latest"

        # unset fields untouched
        r = client.patch(f"/api/agent/sessions/{s['id']}", json={})
        assert r.json()["title"] == "renamed"

    def test_session_not_found(self, client):
        assert client.get("/api/agent/sessions/nope").status_code == 404
        assert client.patch("/api/agent/sessions/nope", json={}).status_code == 404
        assert client.delete("/api/agent/sessions/nope").status_code == 404
        assert (
            client.post(
                "/api/agent/sessions/nope/messages", json={"content": "x"}
            ).status_code
            == 404
        )

    def test_fork_clones_session_and_messages(self, client):
        s = new_session(client, title="origin", model="qwen3.5:0.8b")
        post(client, s["id"], "first", meta={"mode": "adept"})
        post(client, s["id"], "second")

        r = client.post(f"/api/agent/sessions/{s['id']}/fork")
        assert r.status_code == 201, r.text
        fork = r.json()
        assert fork["id"] != s["id"]
        assert fork["title"] == "origin"
        assert fork["model"] == "qwen3.5:0.8b"
        # the badge the history menu renders
        assert fork["forked_from"] == s["id"]
        listed = client.get("/api/agent/sessions").json()["sessions"]
        by_id = {x["id"]: x for x in listed}
        assert by_id[fork["id"]]["forked_from"] == s["id"]
        assert by_id[s["id"]]["forked_from"] is None

        # a turn can land an assistant row between the posts (dead
        # provider fails asynchronously) — compare the user rows, not
        # the whole transcript
        msgs = client.get(
            f"/api/agent/sessions/{fork['id']}").json()["messages"]
        fork_user = [m for m in msgs if m["role"] == "user"]
        assert [m["content"] for m in fork_user][:2] == ["first", "second"]
        assert fork_user[0]["meta"]["mode"] == "adept"

        # the fork is a real independent session — posts don't touch
        # the original's history
        post(client, fork["id"], "fork only")
        src = client.get(f"/api/agent/sessions/{s['id']}").json()["messages"]
        src_user = [m["content"] for m in src if m["role"] == "user"]
        assert src_user == ["first", "second"]

        assert client.post("/api/agent/sessions/nope/fork").status_code == 404

    def test_archived_sessions_keep_their_history(self, client):
        """Close-tab = archive: the session stays listed with its rows
        and detail still replays; delete remains the destructive op."""
        s = new_session(client, title="keep me")
        post(client, s["id"], "remember this")

        r = client.patch(
            f"/api/agent/sessions/{s['id']}", json={"archived": True}
        )
        assert r.status_code == 200
        assert r.json()["archived"] == 1

        listed = client.get("/api/agent/sessions").json()["sessions"]
        assert listed[0]["archived"] == 1
        msgs = client.get(
            f"/api/agent/sessions/{s['id']}").json()["messages"]
        assert msgs[0]["content"] == "remember this"

        # un-archive brings it back; an omitted field stays untouched
        r = client.patch(
            f"/api/agent/sessions/{s['id']}", json={"archived": False}
        )
        assert r.json()["archived"] == 0
        assert r.json()["title"] == "keep me"

    def test_delete_cascades_messages(self, client):
        s = new_session(client)
        post(client, s["id"], "hello")
        r = client.delete(f"/api/agent/sessions/{s['id']}")
        assert r.status_code == 200
        assert client.get(f"/api/agent/sessions/{s['id']}").status_code == 404
        assert client.get("/api/agent/sessions").json()["sessions"] == []

    def test_legacy_slash_session_id_is_addressable(self, client):
        """Router sessions minted before the id was hashed embed the raw
        runbook path — 'router:/abs/x.runbook:n_1' — and its '/' broke
        {session_id} segment matching: every PATCH/DELETE 404'd, so the
        chat tab could never be closed or deleted. The :path converter
        keeps those legacy ids reachable until they're cleaned up."""
        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        sid = "router:/Users/x/ws/exp.runbook:n_muzw4"
        store.write(
            "INSERT INTO agent_sessions (id, title) VALUES (?, ?)",
            (sid, "Router n_muzw4"),
        )

        detail = client.get(f"/api/agent/sessions/{sid}")
        assert detail.status_code == 200
        assert detail.json()["session"]["id"] == sid

        r = client.patch(f"/api/agent/sessions/{sid}",
                         json={"archived": True})
        assert r.status_code == 200
        assert r.json()["archived"] == 1

        assert client.delete(f"/api/agent/sessions/{sid}").status_code == 200
        assert client.get(f"/api/agent/sessions/{sid}").status_code == 404


def upload_att(r):
    """The upload stream is ndjson — {"stage":...} progress lines
    then one final {"attachment": {...}} line."""
    msgs = [json.loads(l) for l in r.text.splitlines() if l.strip()]
    att = [m["attachment"] for m in msgs if "attachment" in m]
    assert att, f"no attachment in stream: {r.text}"
    return att[-1]


class TestAttachments:
    def test_upload_stream_reports_extract_stages(self, client):
        """Extract stage events precede the attachment line so the UI
        can show live extraction progress on the chip."""
        r = client.post("/api/agent/uploads?name=notes.md",
                        content=b"# hi")
        assert r.status_code == 201
        msgs = [json.loads(l) for l in r.text.splitlines() if l.strip()]
        assert msgs[0] == {"stage": "extract", "pct": 0}
        assert msgs[-1]["attachment"]["kind"] == "text"

    def test_upload_extract_and_attach(self, client):
        r = client.post("/api/agent/uploads?name=notes.txt",
                        content=b"hello attachment world")
        assert r.status_code == 201, r.text
        att = upload_att(r)
        assert att["kind"] == "text"
        assert att["chars"] == len("hello attachment world")
        assert att["extract_path"].endswith("extract.txt")
        # uploads live under the user's agent data dir — file_op's
        # trusted root — never the repo/workspace
        assert "/agent/uploads/" in att["path"]
        assert Path(att["path"]).is_file()

        s = new_session(client)
        r = client.post(
            f"/api/agent/sessions/{s['id']}/messages",
            json={"content": "read this",
                  "meta": {"attachments": [att]}},
        )
        assert r.status_code == 201, r.text
        # the extract is composed into the stored body — history
        # replays content, not meta, so this is how the model sees it
        msgs = client.get(f"/api/agent/sessions/{s['id']}").json()["messages"]
        assert "<attachment" in msgs[0]["content"]
        assert "hello attachment world" in msgs[0]["content"]
        assert 'file="' in msgs[0]["content"] and 'text="' in \
            msgs[0]["content"]

    def test_attachment_extract_path_is_confined(self, client):
        """extract_path is client-supplied — only reads under the
        sender's agent dir may be inlined, so meta can't smuggle an
        arbitrary file into the model's context."""
        s = new_session(client)
        fake = {"name": "evil", "kind": "text", "path": "/etc/passwd",
                "extract_path": "/etc/passwd", "chars": 999, "size": 1,
                "meta": {}}
        r = client.post(
            f"/api/agent/sessions/{s['id']}/messages",
            json={"content": "x", "meta": {"attachments": [fake]}})
        assert r.status_code == 201, r.text
        msgs = client.get(f"/api/agent/sessions/{s['id']}").json()["messages"]
        assert "root:" not in msgs[0]["content"]
        assert "no text extraction" in msgs[0]["content"]

    def test_raw_upload_serves_with_token_and_confines(self, client):
        """<img> thumbnails hit the raw endpoint via ?token= — the
        path must stay inside the caller's uploads dir."""
        png = b"\x89PNG\r\n\x1a\nfake-png-bytes"
        r = client.post("/api/agent/uploads?name=gel.png", content=png)
        att = upload_att(r)
        token = client.headers["Authorization"].split()[1]

        r = client.get(
            f"/api/agent/uploads/raw?path={att['path']}&token={token}")
        assert r.status_code == 200
        assert r.content == png

        # no token → 401; a path outside uploads → 404, not contents
        assert client.get(
            f"/api/agent/uploads/raw?path={att['path']}"
        ).status_code == 401
        assert client.get(
            f"/api/agent/uploads/raw?path=/etc/passwd&token={token}"
        ).status_code == 404
        assert client.get(
            "/api/agent/uploads/raw"
            f"?path={att['path']}/../../x&token={token}"
        ).status_code == 404

    def test_binary_upload_degrades_to_file_only(self, client):
        r = client.post("/api/agent/uploads?name=archive.tar",
                        content=b"\x00\x01\x02binary-stuff")
        assert r.status_code == 201, r.text
        att = upload_att(r)
        assert att["kind"] == "binary"
        assert att["extract_path"] is None
        assert att["chars"] == 0


class TestMessages:
    def test_post_accepts_then_turn_streams(self, client):
        """New contract: POST commits the user row and returns
        {accepted}; the assistant's rows land via the turn loop (over
        the bus) and replay via the session detail. With no model
        daemon up, the turn ends in a 'model unreachable' assistant
        row — which still proves store→broadcast→replay end to end."""
        s = new_session(client)
        out = post(client, s["id"], "hello")
        assert out["session_id"] == s["id"]
        assert out["user"]["role"] == "user"
        assert out["user"]["content"] == "hello"
        assert out["accepted"]

        # the turn is async — poll the replay surface for the
        # assistant row the loop will append (error or reply)
        deadline = time.time() + 5
        while time.time() < deadline:
            msgs = client.get(
                f"/api/agent/sessions/{s['id']}").json()["messages"]
            if len(msgs) > 1:
                break
            time.sleep(0.05)
        assert [m["role"] for m in msgs] == ["user", "assistant"]
        assert msgs[1]["content"]

    def test_meta_roundtrip(self, client):
        """Mode, model, skills, and @-mentions persist verbatim on the
        user message — this is the contract the model loop replays."""
        meta = {
            "mode": "archmage",
            "model": "lfm2.5-thinking:latest",
            "skills": ["explain", "run"],
            "mentions": [
                {"type": "file", "id": "data/reads.fastq", "label": "reads.fastq"},
                {"type": "tool", "id": "sys:script:python", "label": "Python Script"},
            ],
        }
        s = new_session(client, model="lfm2.5-thinking:latest")
        out = post(client, s["id"], "check this file", meta=meta)

        assert out["user"]["meta"] == meta
        stored = client.get(f"/api/agent/sessions/{s['id']}").json()["messages"][0]
        assert stored["meta"] == meta

    def test_meta_optional(self, client):
        s = new_session(client)
        out = post(client, s["id"], "plain")
        assert out["user"]["meta"] is None

    def test_bad_mode_rejected(self, client):
        s = new_session(client)
        r = client.post(
            f"/api/agent/sessions/{s['id']}/messages",
            json={"content": "x", "meta": {"mode": "godmode"}},
        )
        assert r.status_code == 422

    def test_sessions_are_isolated(self, client):
        """Two chats never share history — the multi-tab invariant."""
        a = new_session(client, title="a")
        b = new_session(client, title="b")
        post(client, a["id"], "in a")
        post(client, a["id"], "also in a")
        post(client, b["id"], "in b")

        msgs_a = client.get(f"/api/agent/sessions/{a['id']}").json()["messages"]
        msgs_b = client.get(f"/api/agent/sessions/{b['id']}").json()["messages"]
        assert [m["content"] for m in msgs_a if m["role"] == "user"] == [
            "in a", "also in a"]
        assert [m["content"] for m in msgs_b if m["role"] == "user"] == ["in b"]
        assert all(m["session_id"] == a["id"] for m in msgs_a)
        assert all(m["session_id"] == b["id"] for m in msgs_b)

    def test_concurrent_posts_dont_interleave(self, client):
        s = new_session(client)

        def send(i):
            post(client, s["id"], f"msg-{i}")

        threads = [threading.Thread(target=send, args=(i,)) for i in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        msgs = client.get(f"/api/agent/sessions/{s['id']}").json()["messages"]
        contents = [m["content"] for m in msgs if m["role"] == "user"]
        assert sorted(contents) == [f"msg-{i}" for i in range(10)]
        # every user row is stored and ordered; assistant turns are
        # async and coalesce via the dirty flag — no interleave bug,
        # just fewer replies than the stub era produced


class TestMentionSources:
    def test_catalog_shape(self, client):
        """The @-picker catalog: every registered tool, the db_query
        databases, and a skills list (possibly empty). A disabled tool
        must not appear — it's not pickable if the model can't call it."""
        r = client.get("/api/agent/mentions")
        assert r.status_code == 200, r.text
        body = r.json()
        assert {"tools", "skills", "dbs"} <= body.keys()
        names = {t["name"] for t in body["tools"]}
        assert {"db_query", "ask_user", "file_op"} <= names
        db_names = {d["name"] for d in body["dbs"]}
        assert {"memory", "nodes", "runs"} <= db_names
        assert all(isinstance(d["ops"], list) for d in body["dbs"])
        assert isinstance(body["skills"], list)

    def test_disabled_tool_not_pickable(self, client):
        client.patch(
            "/api/agent/flags", json={"disabled_tools": ["db_query"]}
        )
        names = {t["name"] for t in client.get("/api/agent/mentions").json()["tools"]}
        assert "db_query" not in names


class TestFlags:
    def test_defaults_and_patch(self, client):
        flags = client.get("/api/agent/flags").json()
        assert flags["permission_mode"] == "adept"
        assert flags["db_queries_enabled"] is True

        r = client.patch(
            "/api/agent/flags", json={"permission_mode": "archmage"}
        )
        assert r.json()["permission_mode"] == "archmage"
        # persists + other fields untouched
        again = client.get("/api/agent/flags").json()
        assert again["permission_mode"] == "archmage"
        assert again["memory_enabled"] is True

    def test_mode_change_survives_new_session(self, client):
        client.patch("/api/agent/flags", json={"permission_mode": "scribe"})
        s = new_session(client)
        assert client.get("/api/agent/flags").json()["permission_mode"] == "scribe"
        assert s["id"]

    def test_bad_mode_rejected(self, client):
        r = client.patch("/api/agent/flags", json={"permission_mode": "nope"})
        assert r.status_code == 422


class TestModels:
    def test_models_shape(self, client):
        """Ollama may or may not be up in CI — either way the shape holds."""
        r = client.get("/api/agent/models")
        assert r.status_code == 200
        models = r.json()["models"]
        assert isinstance(models, list)
        assert all(isinstance(m, str) for m in models)


class TestLegacy:
    def test_legacy_session_and_message(self, client):
        s = client.get("/api/agent/session").json()
        r = client.post("/api/agent/messages", json={"content": "hi"})
        assert r.status_code == 200
        assert r.json()["session_id"] == s["session_id"]
        # the turn is async — the assistant row lands via the loop
        deadline = time.time() + 5
        while time.time() < deadline:
            msgs = client.get("/api/agent/session").json()["messages"]
            if len(msgs) >= 2:
                break
            time.sleep(0.05)
        assert len(msgs) == 2


class TestRunning:
    def test_running_endpoint_lists_live_turns(self, client):
        """the history spinner's seed — a closed-tab turn keeps its
        backend task, and a refreshed window re-marks it from here."""
        assert client.get("/api/agent/running").json() == {"running": []}

        class _Runner:
            def running_sessions(self):
                return ["sid-live"]

        orig = client.app.state.agent_runner
        client.app.state.agent_runner = _Runner()
        try:
            assert client.get("/api/agent/running").json() == {
                "running": ["sid-live"]
            }
        finally:
            client.app.state.agent_runner = orig

    def test_running_survives_a_missing_runner(self, client):
        orig = client.app.state.agent_runner
        client.app.state.agent_runner = None
        try:
            assert client.get("/api/agent/running").json() == {
                "running": []
            }
        finally:
            client.app.state.agent_runner = orig


class TestProfileFeed:
    def test_profile_list_and_ui_actions(self, client):
        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        from app.agent import profile as P

        rid = P.add_rule(store, "never delete files", quote="never delete")[
            "rule"]["id"]
        hid = P.observe(store, "likes terse answers")["habit"]["id"]
        items = client.get("/api/agent/profile").json()["items"]
        assert {i["id"] for i in items} == {rid, hid}
        assert client.post(f"/api/agent/profile/{rid}/disable").json()[
            "status"] == "disabled"
        r = client.post(f"/api/agent/profile/{hid}/promote").json()
        assert r["promoted"] and r["rule"]["quote"].startswith("confirmed")
        assert client.post(f"/api/agent/profile/{rid}/delete").status_code == 200
        assert client.post("/api/agent/profile/nope/delete").status_code == 404
        assert client.post(f"/api/agent/profile/{rid}/bogus").status_code in (400, 404)


class TestKnowledgeGraphDelete:
    def test_delete_named_graph_main_and_unknown(self, client):
        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        from app.agent.catalog import graph as G
        from app.agent.graph import KnowledgeGraph, Node

        g = KnowledgeGraph(name="Side")
        g.add_node(Node(id="a", label="A"))
        store.set_setting(G.key_for("side"), g.to_dict())
        G._register(store, "side", "Side")
        m = KnowledgeGraph(name="m")
        m.add_node(Node(id="b", label="B"))
        store.set_setting(G.KEY, m.to_dict())

        r = client.delete("/api/agent/knowledge-graphs/side")
        assert r.status_code == 200 and r.json()["nodes"] == 1
        ids = [x["id"] for x in client.get(
            "/api/agent/knowledge-graphs").json()["graphs"]]
        assert ids == ["main"]
        assert client.delete("/api/agent/knowledge-graphs/side").status_code == 404
        # main is emptied, not removed
        assert client.delete("/api/agent/knowledge-graphs/main").status_code == 200
        assert client.get("/api/agent/knowledge-graphs").json()["graphs"] == []


class TestKnowledgeGraphFeed:
    def test_knowledge_graph_route_returns_the_agent_entity_graph(self, client):
        """GET /api/agent/knowledge-graph — the Experiments panel's
        Knowledge tab: nodes + edges + per-type stats, straight from the
        agent.knowledge_graph setting."""
        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        from app.agent.graph import (
            DataSource, Edge, EdgeConfidence, EdgeType,
            KnowledgeGraph, Node, NodeType)

        g = KnowledgeGraph(name="session-graph")
        g.add_node(Node(id="hgnc:TP53", label="TP53",
                        node_type=NodeType.GENE, source=DataSource.HGNC))
        g.add_node(Node(id="reactome:R-HSA-1", label="Apoptosis",
                        node_type=NodeType.PATHWAY,
                        source=DataSource.REACTOME))
        g.add_edge(Edge(source="hgnc:TP53", target="reactome:R-HSA-1",
                        relation=EdgeType.PARTICIPATES_IN,
                        confidence=EdgeConfidence.EXTRACTED))
        store.set_setting("agent.knowledge_graph", g.to_dict())

        r = client.get("/api/agent/knowledge-graph")
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["stats"]["nodes"] == 2
        assert body["stats"]["edges"] == 1
        assert body["stats"]["by_type"] == {"gene": 1, "pathway": 1}
        assert {n["label"] for n in body["nodes"]} == {"TP53", "Apoptosis"}
        assert body["edges"][0]["relation"] == "participates_in"
        assert body["edges"][0]["confidence"] == "extracted"

    def test_knowledge_graph_empty_is_honest(self, client):
        r = client.get("/api/agent/knowledge-graph")
        assert r.status_code == 200, r.text
        assert r.json() == {
            "id": "main", "title": "Main knowledge graph",
            "nodes": [], "edges": [],
            "stats": {"nodes": 0, "edges": 0, "by_type": {}},
        }
        assert client.get("/api/agent/knowledge-graphs").json() == {
            "graphs": []}

    def test_named_graphs_are_isolated_listed_and_addressable(self, client):
        from types import SimpleNamespace
        from app.agent.catalog import dispatch

        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        ctx = SimpleNamespace(store=store)
        node = {"id": "hgnc:TP53", "label": "TP53", "node_type": "gene"}

        made = dispatch(ctx, "graph", "create",
                        {"title": "DNA repair: TP53"})["result"]
        gid = made["graph_id"]
        assert gid == "dna-repair-tp53"
        # same title again → a distinct id, never a silent overwrite
        again = dispatch(ctx, "graph", "create",
                         {"title": "DNA repair: TP53"})["result"]
        assert again["graph_id"] == "dna-repair-tp53-2"

        dispatch(ctx, "graph", "add_node",
                 {"node": node, "graph_id": gid})
        # default graph untouched by the named-graph write
        assert dispatch(ctx, "graph", "stats", {})["result"]["nodes"] == 0
        assert dispatch(ctx, "graph", "stats",
                        {"graph_id": gid})["result"]["nodes"] == 1

        listed = client.get("/api/agent/knowledge-graphs").json()["graphs"]
        by_id = {g["id"]: g for g in listed}
        assert by_id[gid]["title"] == "DNA repair: TP53"
        assert by_id[gid]["nodes"] == 1
        assert "main" not in by_id  # empty default isn't listed

        body = client.get(
            "/api/agent/knowledge-graph", params={"graph_id": gid}).json()
        assert body["id"] == gid and body["title"] == "DNA repair: TP53"
        assert [n["label"] for n in body["nodes"]] == ["TP53"]

        dispatch(ctx, "graph", "clear", {"graph_id": gid})
        ids = {g["id"] for g in
               client.get("/api/agent/knowledge-graphs").json()["graphs"]}
        assert gid not in ids

    def test_default_graph_lists_as_main_with_legacy_name(self, client):
        me = client.get("/api/auth/me").json()
        store = client.app.state.user_ctx.store_for(me["id"])
        from app.agent.graph import KnowledgeGraph, Node, NodeType

        g = KnowledgeGraph(name="session-graph")
        g.add_node(Node(id="a", label="A", node_type=NodeType.GENE))
        store.set_setting("agent.knowledge_graph", g.to_dict())
        graphs = client.get("/api/agent/knowledge-graphs").json()["graphs"]
        assert graphs == [{"id": "main", "title": "Main knowledge graph",
                           "nodes": 1, "edges": 0}]
