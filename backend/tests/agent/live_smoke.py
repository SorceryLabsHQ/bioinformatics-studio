# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live end-to-end verification — real FastAPI app + real Ollama.

    SORCERY_OLLAMA_URL=http://127.0.0.1:11434 \
        python tests/agent/live_smoke.py

Covers what unit tests can't: the HTTP surface (auth → session →
message → streamed turn), the catalog dbs on a real Store, the mode
ladder, tool enable/disable — all in one pass. The 0.8B model is only
asked to prove connectivity/streaming, not reason.
"""

import os
import sys
import tempfile
import time
from pathlib import Path

os.environ.setdefault("SORCERY_OLLAMA_URL", "http://127.0.0.1:11434")

from fastapi.testclient import TestClient  # noqa: E402
from _auth_util import login_as as _login  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # agent pkg


def check(name: str, cond: bool, detail: str = "") -> bool:
    print(f"  {'PASS' if cond else 'FAIL'}  {name}"
          + (f" — {detail}" if detail else ""))
    return cond


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="sorcery-live-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")
    passed = []

    from app.main import app
    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        tok = login["token"]
        user_id = login["user"]["id"]
        c.headers["Authorization"] = f"Bearer {tok}"

        print("\n== models ==")
        models = c.get("/api/agent/models").json()["models"]
        names = [m["name"] if isinstance(m, dict) else m
                 for m in models]
        passed.append(check("ollama reachable, models listed",
                            any("qwen3.5" in n for n in names), str(names)))

        # -- catalog dbs on this app's real store --------------------------
        print("\n== catalog dbs ==")
        from app.agent.catalog import dispatch as cat, op_names
        from app.agent.tools.base import ToolContext
        from agent.fakes import CollectBus

        # the routes write to a PER-USER store — same one the runner uses
        store = c.app.state.user_ctx.store_for(user_id)
        ctx = ToolContext(store=store, workspaces=c.app.state.workspaces,
                          files=c.app.state.files, terminal=None,
                          orch=None, bus=CollectBus(),
                          user_id="root", session_id="live")

        # knowledge graph: build + traverse + persist
        cat(ctx, "graph", "add_node",
            {"node": {"id": "BRCA1", "label": "BRCA1",
                      "node_type": "gene"}})
        cat(ctx, "graph", "add_node",
            {"node": {"id": "TP53", "label": "TP53",
                      "node_type": "gene"}})
        cat(ctx, "graph", "add_edge",
            {"edge": {"source": "BRCA1", "target": "TP53",
                      "relation": "interacts_with",
                      "evidence": ["smoke:1"]}})
        nb = cat(ctx, "graph", "neighbors", {"node_id": "BRCA1"})
        pa = cat(ctx, "graph", "path",
                 {"source": "BRCA1", "target": "TP53"})
        st = cat(ctx, "graph", "stats")
        passed.append(check("graph: add/neighbors/path/stats",
                            nb["result"][0]["id"] == "TP53"
                            and pa["result"] == [["BRCA1", "TP53"]]
                            and st["result"]["edges"] == 1))

        # memory
        cat(ctx, "memory", "remember",
            {"content": "live smoke remembers hg38", "importance": "high"})
        rc = cat(ctx, "memory", "recall", {"query": "hg38"})
        passed.append(check("memory: remember+recall",
                            bool(rc["result"]), str(rc["result"])[:80]))

        # knowledge
        cat(ctx, "knowledge", "add",
            {"content": "sorcery uses .runbook format",
             "category": "project"})
        ks = cat(ctx, "knowledge", "search", {"query": "runbook"})
        passed.append(check("knowledge: add+search", bool(ks["result"])))

        # bio schema catalog
        bl = cat(ctx, "bio", "list")
        bk = cat(ctx, "bio", "get", {"db": "kegg"})
        passed.append(check("bio: 34 schemas + kegg detail",
                            len(bl["result"]) >= 30
                            and "rest.kegg" in bk["result"]["base_url"],
                            f"{len(bl['result'])} dbs"))

        # nodes db (empty catalog still answers)
        nd = cat(ctx, "nodes", "search", {"query": "bwa"})
        passed.append(check("nodes db answers", "result" in nd))

        # skills + tasks dbs (empty stores still answer cleanly)
        sk = cat(ctx, "skills", "list")
        tk = cat(ctx, "tasks", "list")
        passed.append(check("skills+tasks dbs answer",
                            "result" in sk and "result" in tk))

        passed.append(check("all dbs registered",
                            {"nodes", "runs", "state", "graph",
                             "memory", "knowledge", "bio", "skills",
                             "tasks"}
                            <= set(op_names())))

        # -- modes + tool flags --------------------------------------------
        print("\n== modes + tool gating ==")
        from app.agent.gate import decide
        from app.agent.tools import tool_schemas

        mode_results = {}
        for mode, expect in (
                ("scribe", "deny"), ("adept", "ask"),
                ("apprentice", "ask"), ("archmage", "allow")):
            r = decide({"permission_mode": mode}, "file_op",
                       {"action": "write", "ws": "w", "path": "x.txt"})
            mode_results[mode] = r.decision == expect
        passed.append(check("mode ladder enforced",
                            all(mode_results.values()), str(mode_results)))

        d = decide({"disabled_tools": ["terminal_op"]}, "terminal_op",
                   {"action": "spawn"})
        names = {t["function"]["name"]
                 for t in tool_schemas({"disabled_tools": ["terminal_op"]})}
        passed.append(check("disabled tool: gated + hidden from model",
                            d.decision == "deny"
                            and "terminal_op" not in names))

        r = decide({"deny": ["file_op:*secret*"]}, "file_op",
                   {"action": "read", "path": "secret.pem"})
        passed.append(check("deny glob blocks matching arg",
                            r.decision == "deny"))

        # -- live ollama turn ----------------------------------------------
        print("\n== live ollama turn ==")
        s = c.post("/api/agent/sessions",
                   json={"title": "smoke", "model": "qwen3.5:0.8b"}
                   ).json()
        c.post(f"/api/agent/sessions/{s['id']}/messages",
               json={"content": "Reply with exactly one word: ready",
                     "meta": {"think": False}})
        deadline = time.time() + 120
        reply = ""
        while time.time() < deadline:
            rows = c.get(f"/api/agent/sessions/{s['id']}"
                         ).json()["messages"]
            # the LAST assistant row with content — tool-call segments
            # persist content="" and mustn't satisfy the check
            asst = [m for m in rows
                    if m["role"] == "assistant"
                    and (m.get("content") or "").strip()]
            if asst:
                reply = asst[-1]["content"]
                break
            time.sleep(1)
        passed.append(check("live turn completed",
                            bool(reply.strip()),
                            f"reply={reply[:80]!r}"))

    print(f"\n{sum(passed)}/{len(passed)} checks passed")
    return 0 if all(passed) else 1


if __name__ == "__main__":
    sys.exit(main())
