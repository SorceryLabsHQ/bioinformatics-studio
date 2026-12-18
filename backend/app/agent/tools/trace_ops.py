# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""trace_op — campaign journal reader (.tracebook / .minitrace).

The agent sees STRUCTURE, not the JSONL stream: the index file plus the
per-iteration detail files in its sibling dir parse into spans /
sections / items / scores / closes, then project to a compact report —
runs, per-iteration ledger, score stats, node-call aggregates, errors.
Detail stays one call away (iter/spans/errors) instead of flooding
context with the whole file: a 200-span campaign summarizes to a few
dozen lines.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

from .base import ToolContext, ToolError, ok, register, require, ws_id

_TRACE_MAX_BYTES = 8_000_000     # per file — journals are append-only
_ITER_CAP = 60                   # ledger rows in a summary
_NODE_CAP = 15                   # node_call aggregates in a summary
_ERR_CAP = 12                    # error rows per run
_SPAN_CAP = 400                  # hard cap for `spans`
_SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__",
              ".sorcery", "dist", "build"}


# -- parsing ------------------------------------------------------------

def _new_doc() -> dict[str, Any]:
    return {"sections": [], "spans": [], "items": [], "scores": [],
            "closes": [], "dropped": 0, "minitraces": 0,
            "_seen_span": set(), "_seen_item": set(),
            "_seen_section": set(), "_seen_close": set()}


def _parse_lines(text: str, doc: dict[str, Any]) -> None:
    """Same projection as the frontend model — first copy of each id
    wins (index and detail files journal the same records), a truncated
    tail line counts as dropped, unknown `t` values are skipped."""
    for ln in text.split("\n"):
        s = ln.strip()
        if not s:
            continue
        try:
            r = json.loads(s)
        except (ValueError, TypeError):
            doc["dropped"] += 1
            continue
        if not isinstance(r, dict):
            doc["dropped"] += 1
            continue
        t = r.get("t")
        if t == "section":
            rid = str(r.get("run_id") or "")
            if rid not in doc["_seen_section"]:
                doc["_seen_section"].add(rid)
                doc["sections"].append(r)
        elif t == "span":
            key = (f"{r.get('run_id') or ''}|"
                   f"{r.get('span') or len(doc['spans'])}")
            if key not in doc["_seen_span"]:
                doc["_seen_span"].add(key)
                doc["spans"].append(r)
        elif t == "item":
            ikey = f"{r.get('run_id') or ''}|{r.get('i')}"
            if ikey not in doc["_seen_item"]:
                doc["_seen_item"].add(ikey)
                doc["items"].append(r)
        elif t == "score":
            doc["scores"].append(r)
        elif t == "close":
            rid = str(r.get("run_id") or f"close_{len(doc['closes'])}")
            if rid not in doc["_seen_close"]:
                doc["_seen_close"].add(rid)
                doc["closes"].append(r)
        # header/event/unknown — skipped


def _resolve(ctx: ToolContext, args: dict[str, Any]):
    path = str(args.get("path") or "")
    if not path:
        raise ToolError(
            "bad_args",
            "this op needs {path} of a .tracebook/.minitrace — ws is "
            "optional (the file is searched across all workspaces)")
    files = require(ctx, "files", "file service")
    ws = str(ws_id(ctx, args.get("ws")) or "")
    if ws:
        try:
            p = files.resolve(ws, path)
        except Exception as e:
            raise ToolError("bad_path", f"can't resolve {ws}:{path} — {e}")
    else:
        p = _resolve_across(ctx, files, path)
    low = p.name.lower()
    if not (low.endswith(".tracebook") or low.endswith(".minitrace")):
        raise ToolError(
            "bad_path", "expected a .tracebook or .minitrace file")
    return p


def _resolve_across(ctx: ToolContext, files, path: str) -> Path:
    """ws omitted — locate the file among every registered workspace.
    A relative path must exist under exactly one root; an absolute path
    must sit inside one. Ambiguity asks for `ws`, absence errors with
    the workspace names so the next call can pick."""
    mgr = getattr(ctx, "workspaces", None)
    folders = [(str(f.id), str(getattr(f, "name", "") or f.id),
                Path(str(f.path)))
               for f in mgr.list()] if mgr else []
    hits: list[tuple[str, str, Path]] = []
    if Path(path).is_absolute():
        rp = Path(path)
        for wid, name, root in folders:
            try:
                rel = rp.relative_to(root)
            except ValueError:
                continue
            hits.append((wid, name, root / rel))
        if not hits and rp.exists():
            raise ToolError(
                "bad_path",
                f"{path} is outside the registered workspaces "
                f"({', '.join(n for _, n, _ in folders) or 'none'}) — "
                "open its folder as a workspace first")
    elif ".." not in Path(path).parts:
        for wid, name, root in folders:
            if (root / path).exists():
                hits.append((wid, name, root / path))
    if not hits:
        raise ToolError(
            "not_found",
            f"no '{path}' under any workspace "
            f"({', '.join(n for _, n, _ in folders) or 'none'}) — "
            "find lists the traces that do exist")
    if len(hits) > 1:
        raise ToolError(
            "bad_args",
            f"'{path}' exists in {len(hits)} workspaces — pass "
            "ws=" + " | ".join(n for _, n, _ in hits))
    wid, _, p = hits[0]
    root = next(r for w, _, r in folders if w == wid)
    rel = str(p.relative_to(root))
    # still goes through the file service's confinement check — never
    # return a resolved path it would refuse
    return files.resolve(wid, rel)


def _load(ctx: ToolContext, args: dict[str, Any]) -> tuple[dict, Path]:
    """Parse the file — a .tracebook also merges every .minitrace in
    the sibling dir named after its stem (the per-iteration detail)."""
    p = _resolve(ctx, args)
    doc = _new_doc()
    files = [p]
    if p.name.lower().endswith(".tracebook"):
        det_dir = p.parent / p.stem
        if det_dir.is_dir():
            files += sorted(det_dir.glob("*.minitrace"))
            doc["minitraces"] = len(files) - 1
    for f in files:
        try:
            _parse_lines(
                f.read_bytes()[:_TRACE_MAX_BYTES]
                .decode("utf-8", "replace"), doc)
        except OSError as e:
            raise ToolError("not_found", f"{f.name}: {e}")
    return doc, p


# -- projections --------------------------------------------------------

def _run_ids(doc: dict) -> list[str]:
    ids = [str(s.get("run_id") or "") for s in doc["sections"]]
    return ids or sorted({str(s.get("run_id") or "")
                          for s in doc["spans"] if s.get("run_id")})


def _spans(doc: dict, run: str | None, kind: str | None = None) -> list[dict]:
    return [s for s in doc["spans"]
            if (run is None or str(s.get("run_id") or "") == run)
            and (kind is None or s.get("kind") == kind)]


def _ledger(doc: dict, run: str) -> list[dict]:
    """One row per iteration — status/latency/verdict/bindings merged
    from the iteration span and its proposal child."""
    props = {s.get("parent"): s for s in _spans(doc, run, "proposal")}
    out = []
    for s in _spans(doc, run, "iteration"):
        at = s.get("attrs") or {}
        pat = (props.get(s.get("span")) or {}).get("attrs") or {}
        out.append({
            "i": s.get("seq"), "status": s.get("status"),
            "ms": s.get("latency_ms"),
            "outcome": at.get("outcome"),
            "energy": at.get("energy"),
            "scores": at.get("scores"),
            "binds": s.get("input") or pat.get("bindings"),
            "proposed_by": at.get("proposed_by") or pat.get("proposed_by"),
            "rejected_by": at.get("rejected_by"),
        })
    out.sort(key=lambda r: (r["i"] is None, r["i"]))
    return out


def _node_stats(doc: dict, run: str) -> list[dict]:
    """node_call spans collapsed to per-node aggregates — count,
    failures, total/max latency. Never the per-call dump."""
    agg: dict[str, dict] = {}
    for s in _spans(doc, run, "node_call"):
        a = agg.setdefault(str(s.get("name") or s.get("span")),
                           {"calls": 0, "failed": 0,
                            "total_ms": 0, "max_ms": 0})
        a["calls"] += 1
        if str(s.get("status") or "") not in ("completed", "ok", "done"):
            a["failed"] += 1
        ms = s.get("latency_ms") or 0
        a["total_ms"] += ms
        a["max_ms"] = max(a["max_ms"], ms)
    rows = [{"node": k, **v} for k, v in agg.items()]
    rows.sort(key=lambda r: (-r["total_ms"], r["node"]))
    return rows


def _errors(doc: dict, run: str) -> list[dict]:
    out = []
    for s in _spans(doc, run):
        st = str(s.get("status") or "")
        msg = s.get("status_message")
        if st in ("failed", "cancelled", "error") or msg:
            out.append({"kind": s.get("kind"), "name": s.get("name"),
                        "scope": s.get("scope"), "status": st,
                        "message": (str(msg) if msg else "")[:300]})
    for it in doc["items"]:
        if str(it.get("run_id") or "") == run and it.get("error"):
            out.append({"kind": "item", "name": f"item {it.get('i')}",
                        "scope": it.get("scope"),
                        "message": str(it.get("error"))[:300]})
    return out


def _score_stats(doc: dict, run: str) -> dict[str, dict]:
    # score records don't always carry run_id — attribute via the span
    # they score (span ids are unique per run)
    span_run = {str(s.get("span")): str(s.get("run_id") or "")
                for s in doc["spans"]}
    by: dict[str, list[float]] = {}
    for sc in doc["scores"]:
        sc_run = str(sc.get("run_id") or "") \
            or span_run.get(str(sc.get("span") or ""), "")
        if sc_run != run:
            continue
        try:
            v = float(sc.get("value"))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(v):
            continue
        by.setdefault(str(sc.get("name") or "?"), []).append(v)
    return {name: {"n": len(vs), "min": round(min(vs), 4),
                   "mean": round(sum(vs) / len(vs), 4),
                   "max": round(max(vs), 4)}
            for name, vs in by.items()}


def _summary(doc: dict, run: str | None) -> list[dict]:
    runs = [run] if run else _run_ids(doc)
    out = []
    for rid in runs:
        sec = next((s for s in doc["sections"]
                    if str(s.get("run_id") or "") == rid), {})
        close = next((c for c in doc["closes"]
                      if str(c.get("run_id") or "") == rid), {})
        ledger = _ledger(doc, rid)
        counts: dict[str, int] = {}
        for r in ledger:
            k = str(r["status"] or "?")
            counts[k] = counts.get(k, 0) + 1
        iters = ledger[:_ITER_CAP]
        row: dict[str, Any] = {
            "run_id": rid,
            "node": sec.get("node_id"),
            "runbook": sec.get("runbook"),
            "body_sha": sec.get("body_sha"),
            "seed": sec.get("seed"),
            "agent": sec.get("agent"),
            "opened": sec.get("opened"),
            "status": close.get("status"),
            "closed": close.get("closed"),
            "iters": {"total": len(ledger), **counts},
            "scores": _score_stats(doc, rid),
            "iterations": iters,
            "top_nodes": _node_stats(doc, rid)[:_NODE_CAP],
            "errors": _errors(doc, rid)[:_ERR_CAP],
        }
        if len(ledger) > len(iters):
            row["iters"]["truncated"] = len(ledger) - len(iters)
        out.append(row)
    return out


def _report(doc: dict, p: Path, run: str | None) -> str:
    """A bounded markdown digest — what 'give me a report' should get
    back without the model re-synthesizing a wall of JSON."""
    lines = [f"# trace report — {p.name}"]
    for r in _summary(doc, run):
        it = r["iters"]
        counts = " · ".join(f"{v} {k}" for k, v in it.items()
                            if k != "total") or "none"
        lines.append(
            f"\n## run {r['run_id']} — {r['status'] or '?'}"
            + (f" · closed {r['closed']}" if r.get("closed") else ""))
        meta = [f"node `{r['node']}`" if r.get("node") else "",
                f"runbook `{r['runbook']}`" if r.get("runbook") else "",
                f"seed {r['seed']}" if r.get("seed") is not None else "",
                f"agent {r['agent']}" if r.get("agent") else ""]
        if any(meta):
            lines.append(" · ".join(m for m in meta if m))
        lines.append(f"iters: {it['total']} total · {counts}")
        for name, st in r["scores"].items():
            lines.append(
                f"score {name}: n={st['n']} min={st['min']} "
                f"mean={st['mean']} max={st['max']}")
        if r["iterations"]:
            lines.append(
                "\n| it | status | ms | outcome | scores | binds |")
            lines.append("|---|---|---|---|---|---|")
            for it2 in r["iterations"]:
                binds = json.dumps(it2.get("binds") or {},
                                   default=str)[:80]
                scores = json.dumps(it2.get("scores") or {},
                                    default=str)[:60]
                lines.append(
                    f"| {it2.get('i')} | {it2.get('status')} | "
                    f"{it2.get('ms')} | {it2.get('outcome') or ''} | "
                    f"{scores} | {binds} |")
        if r["top_nodes"]:
            lines.append("\nnode calls by total latency:")
            for n in r["top_nodes"]:
                fail = f" · {n['failed']} failed" if n["failed"] else ""
                lines.append(
                    f"- {n['node']}: ×{n['calls']} "
                    f"{n['total_ms']}ms total (max {n['max_ms']}ms){fail}")
        if r["errors"]:
            lines.append("\nerrors:")
            for e in r["errors"]:
                lines.append(
                    f"- [{e.get('kind')}] {e.get('name')}"
                    + (f" ({e.get('scope')})" if e.get("scope") else "")
                    + (f" — {e['message']}" if e.get("message") else ""))
    if doc["dropped"]:
        lines.append(f"\n_{doc['dropped']} journal lines skipped "
                     "(partial or unknown)_")
    return "\n".join(lines)


def _iter_detail(doc: dict, i: Any, run: str | None) -> dict:
    iters = [s for s in _spans(doc, run, "iteration")
             if s.get("seq") == i]
    if not iters:
        raise ToolError(
            "not_found",
            f"no iteration with seq={i} — have seqs "
            f"{sorted(s.get('seq') for s in _spans(doc, run, 'iteration') if s.get('seq') is not None)[:20]}")
    it = iters[0]
    calls = [s for s in doc["spans"]
             if s.get("parent") == it.get("span")
             or (it.get("scope") and s.get("scope") == it.get("scope")
                 and s.get("kind") == "node_call")]
    calls.sort(key=lambda s: str(s.get("started") or ""))
    at = it.get("attrs") or {}
    return {
        "iteration": {
            "i": it.get("seq"), "status": it.get("status"),
            "ms": it.get("latency_ms"), "started": it.get("started"),
            "scope": it.get("scope"),
            "outcome": at.get("outcome"), "energy": at.get("energy"),
            "scores": at.get("scores"),
            "proposed_by": at.get("proposed_by"),
            "rejected_by": at.get("rejected_by"),
            "binds": it.get("input"),
        },
        "spans": [{
            "kind": s.get("kind"), "name": s.get("name"),
            "status": s.get("status"), "ms": s.get("latency_ms"),
            "started": s.get("started"),
            "ref": (s.get("attrs") or {}).get("ref"),
            "lang": (s.get("attrs") or {}).get("lang"),
            "message": s.get("status_message"),
            "inputs": sorted((s.get("input") or {}).keys())
                      if isinstance(s.get("input"), dict) else None,
            "outputs": sorted((s.get("output") or {}).keys())
                       if isinstance(s.get("output"), dict) else None,
        } for s in calls],
    }


def _span_rows(doc: dict, run: str | None, args: dict) -> list[dict]:
    """Chronological flat log — parent's started floors a child's
    truncated stamp, same rule as the log view."""
    pts = {f"{s.get('run_id') or ''}|{s.get('span')}":
           str(s.get("started") or "") for s in doc["spans"]}
    kind_f = str(args.get("kind") or "") or None
    status_f = str(args.get("status") or "") or None
    rows = []
    for s in _spans(doc, run):
        if kind_f and s.get("kind") != kind_f:
            continue
        if status_f and str(s.get("status") or "") != status_f:
            continue
        own = str(s.get("started") or "")
        parent_ts = pts.get(f"{s.get('run_id') or ''}|{s.get('parent')}",
                            "")
        rows.append({
            "ts": max(own, parent_ts), "kind": s.get("kind"),
            "name": s.get("name"), "status": s.get("status"),
            "ms": s.get("latency_ms"), "seq": s.get("seq"),
            "scope": s.get("scope"),
        })
    rows.sort(key=lambda r: r["ts"])
    return rows


def _find(ctx: ToolContext, args: dict[str, Any]) -> dict:
    mgr = getattr(ctx, "workspaces", None)
    if mgr is None:
        raise ToolError("unavailable", "workspace manager is not available")
    ws = str(ws_id(ctx, args.get("ws")) or "")
    folders = [(str(f.id), Path(str(f.path)))
               for f in mgr.list()
               if not ws or str(f.id) == ws]
    if ws and not folders:
        raise ToolError("bad_path", f"workspace '{ws}' has no folder")
    hits = []
    for wid, root in folders:
        if not root.is_dir():
            continue
        for p in root.rglob("*.tracebook"):
            if any(part in _SKIP_DIRS for part in p.parts):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            det = p.parent / p.stem
            hits.append({
                "ws": wid,
                "path": str(p.relative_to(root)),
                "mtime": st.st_mtime,
                "bytes": st.st_size,
                "minitraces": (len(list(det.glob("*.minitrace")))
                               if det.is_dir() else 0),
            })
    hits.sort(key=lambda h: -h["mtime"])
    for h in hits:
        h["mtime"] = int(h["mtime"])
    return {"traces": hits[:50], "truncated": max(0, len(hits) - 50)}


# -- dispatch -----------------------------------------------------------

def _merged(args: dict[str, Any]) -> dict[str, Any]:
    """Models split params between top level and `payload` — merge."""
    p = args.get("payload")
    return {**(p if isinstance(p, dict) else {}), **args}


def trace_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    a = _merged(args)
    action = str(a.get("action") or "summary").lower()
    if action == "find":
        return ok(_find(ctx, a))
    doc, p = _load(ctx, a)
    run = str(a.get("run") or a.get("run_id") or "") or None
    if run is not None and run not in _run_ids(doc):
        # models rebuild run ids from filenames ({run_id}-{node}-itNN)
        # — say which ids are actually in the file
        raise ToolError(
            "not_found",
            f"no run '{run}' — runs in this file: "
            f"{_run_ids(doc)[:20]}")
    if action in ("summary", "report"):
        if action == "report":
            return ok({"report": _report(doc, p, run)})
        return ok({"file": p.name,
                   "minitraces": doc["minitraces"],
                   "dropped": doc["dropped"],
                   "runs": _summary(doc, run)})
    if action == "iter":
        i = a.get("i", a.get("iter"))
        if i is None:
            raise ToolError("bad_args", "iter needs {i} — the seq number")
        return ok(_iter_detail(doc, i, run))
    if action == "errors":
        runs = [run] if run else _run_ids(doc)
        return ok({rid: _errors(doc, rid)[:_ERR_CAP] for rid in runs})
    if action == "spans":
        rows = _span_rows(doc, run, a)
        off = int(a.get("offset") or 0)
        lim = min(int(a.get("limit") or 150), _SPAN_CAP)
        return ok({"spans": rows[off:off + lim],
                   "total": len(rows)})
    raise ToolError(
        "bad_args",
        f"unknown action '{action}' — find | summary | report | "
        "iter | errors | spans")


register("trace_op", trace_op, {"*": "read"})
