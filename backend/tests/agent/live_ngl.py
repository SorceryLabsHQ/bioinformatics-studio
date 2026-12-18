# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live Z.ai NGL-studio verification — real app + real model, fake
NGL surface on the studio_command bus.

    python tests/agent/live_ngl.py

Same plumbing as live_zai.py (key from the real hub via SecretService,
throwaway data dir) but the fake UI speaks the ngl:<id> surface
contract — select/highlight/describe — so we can watch what the model
actually sends after reading the sele cheat-sheet in studio_control's
tool doc:

  - does it probe with `select` before mutating (and does the read
    classification keep adept from asking),
  - does it send canonical NGL sele syntax (':A', '45-60') or fall
    back to PyMOL/VMD spellings the frontend would have to translate.
"""

import asyncio
import json
import os
import re
import sys
import tempfile
import threading
import time
from pathlib import Path

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))               # app pkg
sys.path.insert(0, str(_BACKEND / "tests"))     # agent.live_zai helpers

from agent.live_zai import (  # noqa: E402
from _auth_util import login_as as _login  # noqa: E402
    MODEL, _inject_key, _wait_ask, _wait_final, check,
)


def _translate_sele(sele: str) -> tuple[str, str | None]:
    """Mini mirror of the frontend translateSele — the fake surface
    applies the same PyMOL/VMD→NGL rewrites so the result echoes look
    real; assertions grade what the model SENT, not this."""
    out = sele
    out = re.sub(r"\b(?:chain|segi[ds]?)\s+([A-Za-z0-9']+)\b",
                 r":\1", out, flags=re.I)
    out = re.sub(r"\bresi(?:d|num|due|dues)?\s+(\d+\s*-\s*\d+|\d+)\b",
                 lambda m: m.group(1).replace(" ", ""), out, flags=re.I)
    out = re.sub(r"\bresn\s+([A-Za-z0-9]+)\b", r"\1", out, flags=re.I)
    out = re.sub(r"\bname\s+([A-Za-z0-9'" + '"' + r"*+-]+)\b",
                 r".\1", out, flags=re.I)
    out = re.sub(r"\belem(?:ent)?\s+([A-Za-z]{1,2})\b",
                 r"_\1", out, flags=re.I)
    out = re.sub(r"\bhetatm\b", "hetero", out, flags=re.I)
    out = re.sub(r"\s{2,}", " ", out).strip()
    return out, (sele if out != sele else None)


DIALECT_RE = re.compile(
    r"\b(?:resi|resid|resnum|resn|residue|chain|segid|segi|name|element|hetatm)\b",
    re.I)


def fake_studio(d: dict) -> dict:
    """The ngl:demo surface — answers the ops the model is told about
    in the tool doc, with results shaped like the real agent.ts."""
    action = d.get("action")
    payload = d.get("payload") or {}
    op = payload.get("op")
    if action == "list":
        return {"ok": True, "result": {"surfaces": [{
            "id": "ngl:demo", "label": "demo.pdb", "kind": "surface",
            "caps": ["call"],
            "ops": ["snapshot", "select", "highlight", "isolate",
                    "hide", "show_all", "contacts", "describe",
                    "zoom", "set_repr", "site"]}]}}
    if action == "state":
        return {"ok": True, "result": {
            "kind": "ngl", "viewer_id": "ngl:demo", "ready": True,
            "structures": [{"key": 1, "name": "demo.pdb",
                            "chains": ["A", "B"], "residues": 214,
                            "compounds": ["ATP", "MG"]}],
            "ops": ["select", "highlight", "isolate", "hide",
                    "show_all", "describe", "zoom"]}}
    if action != "call" or d.get("target") != "ngl:demo":
        return {"ok": True, "result": {"applied": action}}
    sele, tr = _translate_sele(str(payload.get("sele") or ""))
    # the frontend resolves within() to '@indices' — the fake pretends
    # it happened so the reply shape stays honest
    resolved = re.sub(r"\s*within\s*\(?\s*([\d.]+)[,\s]+(?:of\s+)?([^)\s]+)\s*\)?",
                      r"@1,2,3,4", sele, flags=re.I) if "within" in sele else sele
    if op in ("select", "count_atoms"):
        matched = bool(resolved) and not resolved.startswith(":Z")
        res = {"sele": resolved, "matched": matched,
               "atoms": 118 if matched else 0,
               "per_structure": [{
                   "structure": "demo.pdb", "key": 1,
                   "atoms": 118 if matched else 0,
                   "residues": 15 if matched else 0,
                   "chains": ["A"] if matched else [],
                   "sample": ["GLY45:A", "ALA46:A", "VAL47:A",
                              "LEU48:A"] if matched else []}]}
        if tr:
            res["translated_from"] = tr
        if not matched:
            res["hint"] = "no atoms matched (demo.pdb: chains A,B, " \
                          "compounds ATP, MG)"
        return {"ok": True, "target": "ngl:demo", "result": res}
    if op == "highlight":
        res = {"applied": True, "sele": resolved,
               "repr": payload.get("repr") or "spacefill",
               "atoms": 118, "residues": 15,
               "sample": ["GLY45:A", "ALA46:A", "VAL47:A"]}
        if tr:
            res["translated_from"] = tr
        return {"ok": True, "target": "ngl:demo", "result": res}
    if op in ("isolate", "filter"):
        res = {"isolated": resolved, "key": 1, "name": "demo.pdb",
               "atoms": 118, "residues": 15,
               "sample": ["GLY45:A", "ALA46:A", "VAL47:A"]}
        if tr:
            res["translated_from"] = tr
        return {"ok": True, "target": "ngl:demo", "result": res}
    if op == "hide":
        return {"ok": True, "target": "ngl:demo",
                "result": {"hidden": resolved, "key": 1}}
    if op == "show_all":
        return {"ok": True, "target": "ngl:demo",
                "result": {"shown": "all", "cleared": 1}}
    if op == "site":
        return {"ok": True, "target": "ngl:demo",
                "result": {"sites": True, "key": 1, "name": "demo.pdb",
                           "compound": "ligand", "changed": ["site"]}}
    return {"ok": True, "target": "ngl:demo",
            "result": {"op": op, "echo": payload}}


def main() -> int:
    passed: list[bool] = []
    if not _inject_key():
        print("\nno zai key in the database — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-ngl-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"

        # -- fake ngl surface on the bus --------------------------------
        stop_ui = threading.Event()
        answered: list[dict] = []

        def ui_thread() -> None:
            async def watch() -> None:
                q = c.app.state.bus.subscribe()
                try:
                    while not stop_ui.is_set():
                        try:
                            ev = await asyncio.wait_for(q.get(), 1.0)
                        except asyncio.TimeoutError:
                            continue
                        if ev.get("type") != "studio_command":
                            continue
                        d = ev.get("data") or {}
                        answered.append(d)
                        c.post(f"/api/agent/studio-result/{d['request_id']}",
                               json={"result": fake_studio(d)})
                finally:
                    c.app.state.bus.unsubscribe(q)
            asyncio.run(watch())

        threading.Thread(target=ui_thread, daemon=True).start()

        s = c.post("/api/agent/sessions",
                   json={"title": "ngl-live", "model": MODEL}).json()
        sid = s["id"]

        # -- turn A: select probe under adept — reads must not ask -------
        print(f"\n== turn A: select probe, adept ({MODEL}) ==")
        c.patch("/api/agent/flags", json={"permission_mode": "adept"})
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("There is an NGL viewer surface ngl:demo. Use "
                        "its `select` op to probe whether residues "
                        "45-60 on chain A match any atoms — just "
                        "report the count, do NOT highlight or change "
                        "anything. Reply done."),
            "meta": {"think": False}})
        ask = _wait_ask(c, seconds=20)
        if ask:  # rescue so the turn can finish — flag still fails
            c.post(f"/api/agent/asks/{ask['id']}", json={"approved": True})
        row = _wait_final(c, sid, n0)
        passed.append(check("turn A completed",
                            row is not None,
                            (row or {}).get("content", "")[:80]))
        calls_a = [d for d in answered if d.get("action") == "call"
                   and (d.get("payload") or {}).get("op")
                   in ("select", "count_atoms")]
        passed.append(check("model probed with the select op",
                            bool(calls_a),
                            f"{len(calls_a)} select calls"))
        passed.append(check("select is read-classified — no ask opened",
                            ask is None,
                            (ask or {}).get("tool", "")))

        # -- turn B: highlight under archmage — what syntax does it send -
        print("\n== turn B: highlight, archmage ==")
        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Emit a studio_control call now: action=call, "
                        "target ngl:demo, payload {op:'highlight', "
                        "sele:'45-60:A', repr:'spacefill'} — the "
                        "tool call itself, don't answer from the "
                        "earlier probe. Reply done after."),
            "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        passed.append(check("turn B completed",
                            row is not None,
                            (row or {}).get("content", "")[:80]))
        hl = [d for d in answered if d.get("action") == "call"
              and (d.get("payload") or {}).get("op") == "highlight"]
        passed.append(check("model called highlight", bool(hl)))
        if hl:
            seles = [str((d.get("payload") or {}).get("sele") or "")
                     for d in hl]
            canonical = all(
                ":" in s and not DIALECT_RE.search(s) for s in seles)
            passed.append(check(
                "highlight sele is canonical NGL (cheat-sheet took)",
                canonical, json.dumps(seles)))

        # -- turn C: the transcript's actual failure — 'show JUST the site'
        print("\n== turn C: 'show just the docking site' ==")
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        answered_before = len(answered)
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("In the ngl:demo viewer, show me JUST the "
                        "docking site — hide the bulk protein, keep "
                        "the ligand and its pocket visible. Reply "
                        "done."),
            "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        passed.append(check("turn C completed",
                            row is not None,
                            (row or {}).get("content", "")[:80]))
        site_ops = {"isolate", "filter", "hide", "site"}
        got = [d for d in answered[answered_before:]
               if d.get("action") == "call"
               and (d.get("payload") or {}).get("op") in site_ops]
        passed.append(check(
            "model reached for a show-only/site op, not a highlight",
            bool(got),
            json.dumps([(d.get("payload") or {}).get("op")
                        for d in got])))
        vmd = [str((d.get("payload") or {}).get("sele") or "")
               for d in got
               if re.search(r"within\s+\d+(\.\d+)?\s+of",
                            str((d.get("payload") or {}).get("sele") or ""))]
        passed.append(check(
            "no 'within N of' VMD spelling in what it sent",
            not vmd, json.dumps(vmd)))
        stop_ui.set()

        # -- transcript --------------------------------------------------
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        tool_rows = [m for m in rows if m["role"] == "tool"]
        ferry = any("translated_from" in (m.get("content") or "")
                    or '"sele"' in (m.get("content") or "")
                    for m in tool_rows)
        passed.append(check("surface results ferried into tool rows",
                            ferry, f"{len(tool_rows)} tool rows"))
        print("\ncommands the model sent:")
        for d in answered:
            p = d.get("payload") or {}
            print(f"  {d.get('action')} "
                  f"{d.get('target') or ''} {json.dumps(p)[:160]}")

    print(f"\n{sum(passed)}/{len(passed)} checks passed")
    os.environ.pop("SORCERY_ZAI_API_KEY", None)
    return 0 if all(passed) else 1


if __name__ == "__main__":
    sys.exit(main())
