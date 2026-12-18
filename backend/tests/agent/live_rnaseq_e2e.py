# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Long-horizon live test — a real GLM turn builds + runs an end-to-end
single-cell analysis on E-ANND-7 (lung carcinoma, Expression Atlas SC).

Exercises the deliverables contract: scanpy catalog nodes, relative
out_files must not strand outputs in __work__, each stage lands a
readable file in the project, GO enrichment runs, produced markers get
compared against the published marker tables, README/manifest closes
the run, and the reply names the files.

    uv run python tests/agent/live_rnaseq_e2e.py

Needs SORCERY_ZAI_API_KEY (falls back to ~/.sorcery secrets, read-only).
Sessions/runs land in a tmp data dir; the project IS the user's trash
folder — this test writes real analysis into it by design.
"""

import getpass
import json
import os
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
PROJECT = Path(os.environ.get(
    "SORCERY_E2E_PROJECT",
    "/Users/dev/Desktop/experiments/ss_trash/"
    "new_world/new_trash/rna-seq-end-ti-end"))
TURN_DEADLINE = 1800         # 30 min — a genuinely long-horizon turn

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))

PASS = 0
FAIL = 0


def check(name: str, cond: bool, detail: str = "") -> bool:
    global PASS, FAIL
    ok = bool(cond)
    PASS += ok
    FAIL += (not ok)
    print(f"  {'PASS' if ok else 'FAIL'}  {name}"
          + (f" — {detail}" if detail else ""))
    return ok


def _resolve_key() -> None:
    if os.environ.get("SORCERY_ZAI_API_KEY"):
        return
    try:
        from app.hub.secrets import SecretService
        from app.hub.store import HubStore
        home = Path.home() / ".sorcery"
        svc = SecretService(HubStore(home), home)
        key = svc.resolve("zai:api_key")
        if key:
            os.environ["SORCERY_ZAI_API_KEY"] = key
            print("zai key resolved from ~/.sorcery secrets")
    except Exception as e:
        print(f"zai key resolve failed: {e}")


def _seed_nodes() -> dict:
    """custom_nodes for the throwaway user: the real user's installed
    catalog (bio_databases, hic, matplot_ib…) with the scanpy pack
    REPLACED by the freshly-built one in extension-hub-repos — the eval
    must exercise the new nodes, not the stale installed copy."""
    import glob
    import sqlite3
    from app.orchestrator.nodepacks import validate_node_spec
    best: dict = {}
    for d in glob.glob(os.path.expanduser("~/.sorcery/users/*/db.sqlite")):
        try:
            c = sqlite3.connect(f"file:{d}?mode=ro", uri=True)
            row = c.execute(
                "select value from settings where key='custom_nodes'"
            ).fetchone()
            obj = json.loads(row[0]) if row else {}
            if isinstance(obj, dict) and len(obj) > len(best):
                best = obj
        except Exception:
            continue
    pack_json = (Path(__file__).resolve().parents[4]
                 / "extension-hub-repos" / "scanpy" / "scanpy.json")
    if pack_json.is_file():
        best = {k: v for k, v in best.items()
                if str(v.get("pack") or "") != "scanpy"}
        for spec in json.loads(pack_json.read_text()):
            r = validate_node_spec(spec)
            if not r.get("ok"):
                print(f"  pack spec {spec.get('node_id')} failed "
                      f"validation — skipped")
                continue
            node = r["node"]          # same entry shape /nodes/install
            best[r["node_id"]] = {    # writes into custom_nodes
                "node_id": r["node_id"],
                "ref": f"custom:{r['node_id']}",
                "runtime_ref": node["ref"],
                "title": r.get("title") or spec.get("title"),
                "function_name": r.get("function_name")
                    or spec.get("function_name"),
                "language": r.get("language") or spec.get("language"),
                "description": node.get("description", ""),
                "kind": node["kind"],
                "params": node["params"],
                "env": node.get("env") or {},
                "in": node["in"],
                "out": node["out"],
                "pack": "scanpy",
                "tags": spec.get("tags") or [],
            }
        print(f"scanpy pack reseeded from {pack_json} "
              f"({sum(1 for v in best.values() if v.get('pack') == 'scanpy')} nodes)")
    return best


def _wait(runner, sid: str, timeout: int = TURN_DEADLINE) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if sid not in runner.running_sessions():
            return True
        time.sleep(2.0)
    return False


def main() -> int:
    _resolve_key()
    if not os.environ.get("SORCERY_ZAI_API_KEY"):
        print("no zai key — cannot run the live turn"); return 1
    mtx_zip = PROJECT / "result" / "E-ANND-7-normalised-files.zip"
    if not mtx_zip.is_file() or mtx_zip.stat().st_size < 100_000_000:
        print(f"matrix missing/incomplete: {mtx_zip}"); return 1

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-sc-e2e-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    before = set(PROJECT.rglob("*"))

    with TestClient(app) as c:
        state = c.app.state
        state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        user_id = login["user"]["id"]
        state.users.bind_os_account(user_id, getpass.getuser())
        u = state.users.get(user_id)
        home = getattr(u, "home_dir", None) or u.get("home_dir")
        os_user = getattr(u, "os_username", None) or u.get("os_username")

        wsm = state.user_ctx.workspaces_for(user_id, home)
        ws_is_project = bool(os.environ.get("SORCERY_E2E_WS_IS_PROJECT"))
        ws = wsm.add(PROJECT if ws_is_project else PROJECT.parent,
                     name=PROJECT.name if ws_is_project else "new_trash")
        print(f"workspace {ws.id} -> {ws.path}")

        nodes = _seed_nodes()
        state.user_ctx.store_for(user_id).set_setting(
            "custom_nodes", nodes)
        print(f"catalog seeded: {len(nodes)} installed nodes")

        c.headers["Authorization"] = f"Bearer {login['token']}"
        c.patch("/api/agent/flags",
                json={"permission_mode": "archmage"})
        sess = c.post("/api/agent/sessions",
                      json={"title": "eannd7-e2e", "model": MODEL}).json()
        sid = sess["id"]
        prompt = (
            f"In workspace {ws.id}, "
            + ("the workspace root" if ws_is_project
               else f"the folder '{PROJECT.name}/'")
            + " holds the "
            "single-cell RNA-seq experiment E-ANND-7 (human lung, "
            "non-small cell lung carcinoma) from Expression Atlas. "
            "Layout:\n"
            "- raw/matrix_10x/ — the expression matrix already staged "
            "in 10x convention (matrix.mtx + barcodes.tsv + "
            "features.tsv; ~18k genes x ~14k cells, normalized counts)\n"
            "- result/E-ANND-7.clusters.tsv — the PUBLISHED per-cell "
            "cluster assignments (wide format: row1 'sel.K,K,<barcodes>'; "
            "the row where sel.K is True, K=10, holds one cluster label "
            "per barcode column)\n"
            "- result/E-ANND-7-marker-genes-files.zip — the published "
            "marker tables (E-ANND-7.marker_genes_10.tsv is the "
            "REFERENCE: cluster/ref/rank/genes(ENSG)/scores/logfc/"
            "pvals/pvals_adj)\n"
            "- ExpDesign-E-ANND-7.tsv — per-cell metadata\n\n"
            "Do the whole end-to-end single-cell analysis yourself with "
            "the scanpy catalog nodes (db_query nodes search_many) — no "
            "R nodes exist. Use the 'scanpy-biostudio' conda env for "
            "python nodes (check db_query state envs). Build runbooks "
            "under runbook/ — SEPARATE files per stage is fine, or one "
            "runbook if each stage still writes its own files:\n"
            "  1. ingest the 10x dir → h5ad, QC metrics + filtering, "
            "write results/qc.md summarizing cells kept/dropped\n"
            "  2. normalize → HVG → PCA → neighbors → UMAP → Leiden → "
            "write results/clustering/ (umap.png colored by leiden + "
            "clustering.md with cluster sizes)\n"
            "  3. marker genes per Leiden cluster → "
            "results/differential_expression/ (markers.csv/tsv + a "
            "plot)\n"
            "  4. GO/term enrichment on the top markers → "
            "results/go_enrichment/ (Enrichr/QuickGO/STRING nodes exist "
            "in the catalog — Enrichr wants gene SYMBOLS; your genes are "
            "ENSG+symbol in features.tsv)\n"
            "  5. COMPARE: your Leiden clusters vs the published K=10 "
            "assignments (align by barcode — count cells in common, "
            "cluster-count, and a concordance measure like adjusted "
            "Rand index or per-cluster overlap) and your markers vs "
            "E-ANND-7.marker_genes_10.tsv (top-gene overlap per "
            "cluster) → results/comparison.md\n\n"
            "Contract:\n"
            "- deliverables must land INSIDE the project under "
            "results/, not in run workdirs — node outputs need "
            "absolute project paths (check the runbook/node docs for "
            "the SORCERY_* env vars)\n"
            "- finish by writing a README.md in the project root "
            "listing every file produced and where\n"
            "- when done, tell me exactly which files you produced")
        r = c.post(f"/api/agent/sessions/{sid}/messages",
                   json={"content": prompt})
        check("prompt accepted", r.status_code == 201)
        print(f"\n== LLM turn ({MODEL}) — long horizon, up to "
              f"{TURN_DEADLINE}s ==")
        t0 = time.time()
        done = _wait(state.agent_runner, sid)
        check("turn finished within deadline", done,
              f"{time.time()-t0:.0f}s")

        # == transcript inspection =====================================
        rows = state.user_ctx.store_for(user_id).list_agent_messages(sid)
        calls = []
        for m in rows:
            for tc in (m.get("tool_calls") or []):
                fn = tc.get("function") or {}
                inp = fn.get("arguments") or tc.get("input") or {}
                if isinstance(inp, str):
                    try:
                        inp = json.loads(inp)
                    except Exception:
                        inp = {}
                calls.append((fn.get("name") or tc.get("tool")
                              or tc.get("name"),
                              inp.get("action") or
                              (str(inp.get("db") or "") +
                               ("/" + str(inp["operation"])
                                if inp.get("operation") else "")) or
                              ""))
        print("\n  tool call counts:",
              dict(Counter(t for t, _ in calls)))
        check("agent used catalog", ("db_query", "nodes/search_many")
              in calls or ("db_query", "nodes/search") in calls)
        check("agent built a runbook", "canvas_apply" in
              {t for t, _ in calls})
        check("agent ran it", any(
            t == "runbook_op" and a in ("cast", "cast_node")
            for t, a in calls))
        check("agent watched status",
              ("runbook_op", "status") in calls
              or ("runbook_op", "wait") in calls)
        final = next((m for m in reversed(rows)
                      if m.get("role") == "assistant"), {})
        print("\n  final assistant msg:\n   ",
              str(final.get("content") or "")[:1000])
        check("turn ended with an assistant summary (not a tool row)",
              bool(str(final.get("content") or "").strip()))

        # == filesystem validation =====================================
        print("\n== new files in project ==")
        after = set(PROJECT.rglob("*"))
        new_files = sorted(p for p in after - before if p.is_file())
        for p in new_files:
            print(f"   {p.relative_to(PROJECT)}  ({p.stat().st_size}B)")

        runbooks = [p for p in new_files if p.suffix == ".runbook"]
        check("a runbook was created", bool(runbooks))
        pngs = [p for p in new_files
                if p.suffix.lower() in (".png", ".jpg", ".svg")]
        check("plots produced in project", len(pngs) >= 1,
              f"{len(pngs)} image file(s)")
        check("README exists/updated", any(
            p.name.lower().startswith("readme") and p.is_file()
            for p in PROJECT.iterdir()))
        results_dir = [p for p in new_files
                       if "results" in [x.lower() for x in p.parts]]
        check("deliverables under a results/ dir", bool(results_dir))
        de_files = [p for p in new_files if any(
            k in p.name.lower() for k in
            ("de_", "de.", "differential", "markers", "deg"))]
        check("DE/markers deliverable", bool(de_files),
              str([p.name for p in de_files]))
        go_files = [p for p in new_files if any(
            k in p.name.lower() for k in
            ("go_", "go.", "enrich", "enrichment"))]
        check("GO/enrichment deliverable", bool(go_files),
              str([p.name for p in go_files]))
        cmp_files = [p for p in new_files
                     if "compar" in p.name.lower()
                     or "benchmark" in p.name.lower()]
        check("published-vs-generated comparison", bool(cmp_files),
              str([p.name for p in cmp_files]))
        # the deliverable files must have real content
        nonempty = [p for p in (de_files + go_files)
                    if p.is_file() and p.stat().st_size > 100]
        check("deliverables non-empty", len(nonempty) ==
              len(de_files + go_files) and bool(de_files))

        # == run history ===============================================
        print("\n== run history ==")
        from app.agent.tools import dispatch
        from app.routes.agent import service
        ctx = service.turn_context(state, user_id, home, "e2e-check",
                                   os_user)
        any_completed = False
        any_agent_attr = False
        for rb in runbooks:
            rel = str(rb.relative_to(PROJECT.parent))
            r = dispatch(ctx, "runbook_op",
                         {"action": "runs", "ws": ws.id, "path": rel})
            runs = (r.get("result") or [])
            for run in runs:
                print(f"   {run['id']}  {str(run.get('status')):12} "
                      f"{run.get('trigger_kind')}/"
                      f"{run.get('trigger_detail')}")
            any_completed = any_completed or any(
                x.get("status") == "completed" for x in runs)
            any_agent_attr = any_agent_attr or any(
                x.get("trigger_kind") == "agent" for x in runs)
        if runbooks:
            check("at least one run completed", any_completed)
            check("runs attributed to the agent", any_agent_attr)

        print(f"\n{PASS} passed, {FAIL} failed")
        return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
