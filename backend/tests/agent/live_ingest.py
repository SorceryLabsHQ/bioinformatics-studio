# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live ingest_mode check — real app + real glm-4.5-flash.

    python tests/agent/live_ingest.py

Verifies the flag end-to-end on a real model turn:
  ask (default):  fetch -> digest + ingest_hint, graph untouched
  auto:           fetch -> same call writes the chat's auto-<session>
                  graph; a PubMed fetch lands as paper nodes via the
                  new extractor; explicit ingest=false opts one call out
"""

import os
import sys
import tempfile
import time
from pathlib import Path

MODEL = "zai:glm-4.5-flash"
TURN_DEADLINE = 150
os.environ.setdefault("SORCERY_STUDIO_TIMEOUT", "30")

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))

from live_zai import check, _inject_key, _wait_final  # noqa: E402
from _auth_util import login_as as _login  # noqa: E402


def _tool_rows(c, sid, after):
    rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
    return [m for m in rows[after:] if m["role"] == "tool"]


def _graphs(c, store):
    from app.agent.catalog import graph as g
    return {r["id"]: r for r in g.list_graphs(store)}


def main() -> int:
    passed: list[bool] = []
    if not _inject_key():
        print("\nno zai key in the database — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-ingest-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        store = c.app.state.user_ctx.store_for(login["user"]["id"])

        flags = c.get("/api/agent/flags").json()
        passed.append(check("ingest_mode defaults to ask",
                            flags.get("ingest_mode") == "ask",
                            str(flags.get("ingest_mode"))))

        s = c.post("/api/agent/sessions",
                   json={"title": "ingest-live", "model": MODEL}).json()
        sid = s["id"]

        # -- ask mode: hint only, no write ---------------------------------
        print("\n== ask mode (default) ==")
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Use bio_fetch to call uniprot "
                        "/uniprotkb/{accession} with accession P04637 "
                        "and tell me the protein's recommended name."),
            "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        passed.append(check("ask-mode turn completed", row is not None,
                            (row or {}).get("content", "")[:80]))
        tools = _tool_rows(c, sid, n0)
        hinted = any("ingest_hint" in (m.get("content") or "")
                     for m in tools)
        passed.append(check("fetch carried ingest_hint",
                            hinted or not tools,
                            f"{len(tools)} tool rows"))
        passed.append(check("ask mode wrote no graph",
                            _graphs(c, store) == {},
                            str(list(_graphs(c, store)))))

        # -- auto mode: the same fetch writes the chat's graph -------------
        print("\n== auto mode ==")
        c.patch("/api/agent/flags", json={"ingest_mode": "auto"})
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Now use bio_fetch pubmed "
                        "/esummary.fcgi?db=pubmed&id={ids}&retmode=json "
                        "with ids 33218197 and tell me that paper's "
                        "title."),
            "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        passed.append(check("auto-mode turn completed", row is not None,
                            (row or {}).get("content", "")[:80]))
        # the ingest lands either in the call itself (auto path) or in a
        # follow-up ingest=true call — what matters is WHERE it landed
        deadline = time.time() + 30
        graphs = {}
        while time.time() < deadline:
            graphs = _graphs(c, store)
            if any(k.startswith("auto-") for k in graphs):
                break
            if any(r.get("nodes") for r in graphs.values()):
                break   # model used ingest=true + explicit graph/main
            time.sleep(1)
        auto_graphs = {k: v for k, v in graphs.items()
                       if k.startswith("auto-")}
        passed.append(check("auto-<session> graph created",
                            bool(auto_graphs),
                            str(auto_graphs)[:200]))
        if auto_graphs:
            gid = next(iter(auto_graphs))
            from app.agent.catalog import graph as g
            gr = g.load_graph(store, gid)
            ntypes = {n.node_type.value for n in gr.nodes}
            passed.append(check("pubmed paper node landed via extractor",
                                "paper" in ntypes,
                                f"{gr.node_count} nodes, types {ntypes}"))
            passed.append(check("main graph untouched",
                                "main" not in graphs
                                or not graphs["main"].get("nodes"),
                                str(graphs.get("main"))))
        tools = _tool_rows(c, sid, n0)
        bio = [m for m in tools
               if "pubmed" in (m.get("content") or "")[:200]]
        passed.append(check("pubmed fetch ran",
                            bool(bio), f"{len(tools)} tool rows"))

    print(f"\n{'ALL PASS' if all(passed) else 'FAILURES'} "
          f"({sum(passed)}/{len(passed)})")
    return 0 if all(passed) else 1


if __name__ == "__main__":
    sys.exit(main())
