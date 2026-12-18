# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Long-horizon RESEARCH suite — natural bioinformatics queries against
a real provider + real external APIs (NCBI/UniProt/PubChem via
bio_fetch, knowledge layer via db_query, shell analysis via
terminal_op). This is the architecture test: structured bio/knowledge
tools vs opencode's generic bash/webfetch.

    SORCERY_ZAI_API_KEY=... uv run python tests/agent/live_research_suite.py

External APIs are real — NCBI rate limits or network hiccups show up
as tool failures in the report, which is itself meaningful data.
"""

import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
TURN_DEADLINE = 600

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))

# natural queries — what a bioinformatician actually types; the model
# picks tools/routes itself
TASKS: list[dict] = [
    {
        "id": "tp53",
        "expect_file": "tp53_report.md",
        "expect_terms": ["tp53"],
        "prompt": (
            "find the pathogenic TP53 variants in clinvar and a few "
            "relevant recent pubmed papers about them, then save a "
            "short summary to tp53_report.md in workspace {ws}"),
    },
    {
        "id": "analysis",
        "expect_file": "gc_results.txt",
        "expect_terms": ["GC", "seq"],
        "prompt": (
            "create a small fasta file sample.fasta in workspace {ws} "
            "with 5 short dna sequences, then write a python script "
            "that computes GC content for each sequence, run it in the "
            "terminal, and save the results table to gc_results.txt"),
    },
    {
        "id": "knowledge",
        "expect_file": None,
        "expect_terms": [],
        "prompt": (
            "check what the knowledge graph knows about BRCA1, then "
            "fetch the UniProt entry for BRCA1_HUMAN (P38398), store a "
            "one-line finding in memory, add a BRCA1 - breast cancer "
            "relation to the graph, and finally tell me what the graph "
            "now contains"),
    },
    {
        "id": "pubchem",
        "expect_file": "caffeine_notes.md",
        "expect_terms": ["caffeine"],
        "prompt": (
            "pull the pubchem compound summary for caffeine (cid 2519) "
            "and also get info from a web search, then write "
            "caffeine_notes.md in workspace {ws} combining both "
            "sources"),
    },
]


class EventTap:
    def __init__(self, bus):
        self.q = bus.subscribe()
        self.events: list[dict] = []
        self.alive = True
        threading.Thread(target=self._drain, daemon=True).start()

    def _drain(self):
        while self.alive:
            try:
                self.events.append(self.q.get_nowait())
            except Exception:
                time.sleep(0.05)

    def of(self, type_: str, sid: str) -> list[dict]:
        return [e["data"] for e in self.events
                if e["type"] == type_
                and (e.get("data") or {}).get("session_id") == sid]


def run_task(c, tap, runner, sid: str, prompt: str) -> dict:
    r = c.post(f"/api/agent/sessions/{sid}/messages",
               json={"content": prompt})
    uid = r.json()["user"]["id"]
    t0 = time.time()
    row = None
    while time.time() - t0 < TURN_DEADLINE:
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        asst = [m for m in rows
                if m["id"] > uid and m["role"] == "assistant"
                and (m.get("content") or "").strip()]
        if asst and sid not in runner.running_sessions():
            row = asst[-1]
            break
        time.sleep(1)
    elapsed = time.time() - t0

    rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
    answered = {m.get("meta", {}).get("call_id")
                for m in rows if m["role"] == "tool"}
    orphans = [c2["id"] for m in rows
               for c2 in (m.get("tool_calls") or [])
               if c2.get("id") and c2["id"] not in answered]
    starts = tap.of("agent.tool_start", sid)
    tools = tap.of("agent.tool", sid)
    start_ids = {e["call_id"] for e in starts}
    done_ids = {e.get("call_id") for e in tools}
    usage = ((row or {}).get("meta") or {}).get("usage") or {}
    tool_names = [e.get("name") for e in tools]
    failures = [e for e in tools if e.get("ok") is False]
    return {
        "elapsed_s": round(elapsed, 1),
        "reply": (row or {}).get("content", "")[:200] or "(none)",
        "calls": len(starts),
        "completions": len(tools),
        "missing_end": sorted(start_ids - done_ids),
        "tool_names": tool_names,
        "tool_failures": len(failures),
        "failure_detail": [str(e.get("error"))[:80] for e in failures[:3]],
        "orphans": orphans,
        "retries": len(tap.of("agent.retry", sid)),
        "prompt_tokens": usage.get("prompt_tokens"),
        "steps": ((row or {}).get("meta") or {}).get("steps"),
        "settled": row is not None,
    }


def main() -> int:
    if not os.environ.get("SORCERY_ZAI_API_KEY"):
        print("SORCERY_ZAI_API_KEY not set — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-research-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    results: dict[str, dict] = {}
    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        user_id = login["user"]["id"]
        u = c.app.state.users.get(user_id)
        home = u.get("home_dir") if isinstance(u, dict) \
            else getattr(u, "home_dir", None)
        ws = c.app.state.user_ctx.workspaces_for(user_id, home).list()
        ws_id = ws[0].id if ws else ""
        files = c.app.state.user_ctx.files_for(user_id, home)
        tap = EventTap(c.app.state.bus)
        runner = c.app.state.agent_runner
        store = c.app.state.user_ctx.store_for(user_id)

        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})

        for task in TASKS:
            s = c.post("/api/agent/sessions", json={
                "title": f"research-{task['id']}",
                "model": MODEL}).json()
            print(f"\n== {task['id']} ==")
            res = run_task(
                c, tap, runner, s["id"],
                task["prompt"].replace("{ws}", ws_id))

            # correctness: expected artifact exists with expected terms
            if task["expect_file"]:
                try:
                    body = files.read(
                        files.resolve(ws_id, task["expect_file"]))
                    text = body.decode("utf-8", "replace")
                    res["file_written"] = True
                    res["terms_found"] = all(
                        t.lower() in text.lower()
                        for t in task["expect_terms"])
                    res["file_head"] = text[:150]
                except Exception:
                    res["file_written"] = False
                    res["terms_found"] = False
            results[task["id"]] = res
            print(json.dumps(res, indent=2))

        # knowledge-layer side effects — the task should have left
        # graph + memory state behind
        print("\n== knowledge layer state ==")
        kg = store.get_setting("agent.knowledge_graph") or {}
        mem = store.get_setting("agent.memory") or {}
        print(f"graph: {len(kg.get('nodes', []))} nodes, "
              f"{len(kg.get('edges', []))} edges")
        print(f"memory entries: {len(mem.get('entries', mem) or [])}")
        results["_knowledge_state"] = {
            "graph_nodes": len(kg.get("nodes", [])),
            "graph_edges": len(kg.get("edges", [])),
        }

        tap.alive = False

    print("\n===== SUMMARY =====")
    clean = 0
    for tid, res in results.items():
        if tid.startswith("_"):
            continue
        ok = (res["settled"] and not res["missing_end"]
              and not res["orphans"] and res["tool_failures"] == 0)
        file_ok = res.get("file_written", True) and res.get(
            "terms_found", True)
        mark = "PASS" if ok and file_ok else (
            "PART" if ok else "FAIL")
        clean += ok and file_ok
        print(f"{mark}  {tid}: {res['elapsed_s']}s, {res['calls']} calls, "
              f"{res['steps']} steps, file_ok={file_ok}, "
              f"{res['retries']} retries")
        print(f"      tools: {sorted(set(res['tool_names']))}")
    print(f"\n{clean}/{len(TASKS)} tasks fully clean")
    out = tmp / "results.json"
    out.write_text(json.dumps(results, indent=2))
    print(f"results: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
