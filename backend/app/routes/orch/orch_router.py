# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Orchestrator routes — node packs and run control.

    POST /api/orch/nodes/validate  → static health check of a pack JSON
                                    (analyzer-derived handles vs the
                                    declared metadata — nothing executes)
    POST /api/orch/nodes/install   → validate + persist healthy nodes
                                    into the caller's custom-node set
    GET  /api/orch/nodes           → installed custom nodes (palette feed)
    DELETE /api/orch/nodes/{id}    → remove one

    POST /api/orch/cast            → run the whole runbook (toolbar Run)
    POST /api/orch/cast_node       → run one node (per-node ▶)
    GET  /api/orch/runs/{id}       → aggregate status (the status pill)
    GET  /api/orch/runs/{id}/events → replayable event tail
    GET  /api/orch/runs/{id}/nodes/{n}/logs → lazy log paging
    POST /api/orch/runs/{id}/stop  → cancel (idempotent)
    DELETE /api/orch/runs/{id}     → hard reset — rows + on-disk run dir
"""

import asyncio
import json
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ...deps import CurrentUser, require_auth
from ..hub.hub_router import _call as _hub_call
from ...orchestrator.analysis import analyze_code, entry_candidates
from ...orchestrator.models import OrchestratorError
from ...orchestrator.nodepacks import CustomNodeStore, validate_pack
from ...orchestrator.service import OrchestratorService

router = APIRouter(prefix="/api/orch", tags=["orch"])

# Entries installed before `tags` was persisted get them backfilled from
# the hub spec the first time nodes are listed — one fetch per pack,
# TTL-gated so an unreachable hub stalls the palette at most once a
# minute rather than on every poll.
_backfill_attempts: dict[tuple[str, str], float] = {}
_BACKFILL_RETRY_S = 60.0


class PackBody(BaseModel):
    nodes: list[dict[str, Any]] = Field(min_length=1)
    pack: str = ""


class DeleteNodesBody(BaseModel):
    ids: list[str] = Field(min_length=1)


def _custom(request: Request, user: CurrentUser) -> CustomNodeStore:
    # user-scoped — the same store the per-user orchestrator's compiler
    # resolves custom:<id> refs against (install + run must share it)
    return CustomNodeStore(
        request.app.state.user_ctx.store_for(user.id))


@router.post("/nodes/validate")
def validate_nodes(
    body: PackBody, user: CurrentUser = Depends(require_auth)
):
    """Recompile-check on every upload — the dialog calls this before
    Install so the user sees per-node health first."""
    return validate_pack({"pack": body.pack, "nodes": body.nodes})


class AnalyzeBody(BaseModel):
    source_code: str = Field("", max_length=2_000_000)
    language: str = "python"
    function_name: str = Field("", max_length=128)


@router.post("/nodes/analyze")
def analyze_node_source(
    body: AnalyzeBody, user: CurrentUser = Depends(require_auth)
):
    """Source → entry-point candidates + the derived signature for the
    picked one — the hub node dialog's paste-to-node autofill. Same
    analyzers validation runs; nothing executes. `entry` is null when
    the entry point can't be resolved yet (0 or 2+ candidates — the
    dialog lists `functions` and the user picks)."""
    lang = body.language.lower()
    if lang not in ("python", "r", "bash"):
        raise HTTPException(400, f"unsupported language '{lang}'")
    cands = entry_candidates(body.source_code, lang)
    entry = body.function_name.strip() or (cands[0] if len(cands) == 1 else "")
    if lang == "python" and not entry:
        # script-mode analysis would misreport the contract of a file
        # that is all defs — resolve the entry point first. A syntax
        # error still surfaces (it beats a bare "pick a function").
        a = analyze_code(body.source_code, lang)
        return {"language": lang, "functions": cands,
                "entry": None if a.ok else {**a.to_dict(), "picked": ""}}
    a = analyze_code(body.source_code, lang, entry_fn=entry or None)
    return {"language": lang, "functions": cands,
            "entry": {**a.to_dict(), "picked": entry}}


def _entry_as_spec(e: dict[str, Any]) -> dict[str, Any]:
    """Stored palette entry → a validate-able spec. The source is
    params.code (hub_to_node embeds it there — the runtime executes
    that field, so recompiling it checks the code that actually runs).
    Stored in/out are the merged handles; treating them as the declared
    side re-verifies the stored code still produces the stored handles."""
    def decl(ports: Any) -> list[dict[str, Any]]:
        return [
            {
                "name": str(p.get("name") or p.get("id") or ""),
                "type": str(p.get("dtype") or "any"),
                "description": str(p.get("description") or ""),
            }
            for p in (ports or [])
            if isinstance(p, dict)
        ]

    return {
        "node_id": e.get("node_id"),
        "title": e.get("title"),
        "function_name": e.get("function_name"),
        "language": e.get("language") or "python",
        "description": e.get("description") or "",
        "source_code": str((e.get("params") or {}).get("code") or ""),
        "inputs": decl(e.get("in")),
        "outputs": decl(e.get("out")),
    }


@router.post("/nodes/revalidate")
def revalidate_nodes(request: Request, user: CurrentUser = Depends(require_auth)):
    """Recompile check over the installed set — the Manage tab's
    Recompile. Re-runs the analyzer on every stored params.code and
    re-verifies the stored handles; entries whose source was edited
    outside the pack flow (or installed before code was persisted)
    surface as unhealthy rather than silently stale."""
    specs = [_entry_as_spec(e) for e in _custom(request, user).list()]
    return validate_pack({"pack": "installed", "nodes": specs})


@router.post("/nodes/install")
def install_nodes(
    body: PackBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    report = validate_pack({"pack": body.pack, "nodes": body.nodes})
    healthy = [n for n in report["nodes"] if n["ok"]]
    entries = []
    for n in healthy:
        node = n["node"]
        entries.append({
            "node_id": n["node_id"],
            "ref": f"custom:{n['node_id']}",
            "runtime_ref": node["ref"],
            "title": n["title"],
            "function_name": n["function_name"],
            "language": n["language"],
            "description": n["node"].get("description", ""),
            "kind": node["kind"],
            "params": node["params"],
            "env": node.get("env") or {},
            "in": node["in"],
            "out": node["out"],
            "pack": report.get("pack", ""),
            "tags": node.get("tags") or [],
        })
    _custom(request, user).put_many(entries)
    return {
        "installed": len(entries),
        "skipped": [n["node_id"] for n in report["nodes"] if not n["ok"]],
        "report": report,
    }


async def _fetch_spec_tags(
    request: Request, user: CurrentUser, pack: str
) -> dict[str, list[str]]:
    """node_id|function_name → tags for a hub pack; {} when unreachable
    or absent. Bare pack names (manual uploads predate the owner/name
    id) resolve through the hub's search — a same-named published pack
    is the spec source."""
    try:
        if "/" not in pack:
            d = await _hub_call(request, user, "GET", "/v1/packages",
                                params={"q": pack, "limit": 20})
            cands = [str(p["id"]) for p in (d or {}).get("packages") or []
                     if p.get("name") == pack and p.get("id")]
            merged: dict[str, list[str]] = {}
            for cid in cands:
                merged |= await _fetch_spec_tags(request, user, cid)
            return merged
        d = await _hub_call(
            request, user, "GET", f"/v1/packages/{pack}/nodes")
    except Exception:
        return {}
    specs = (d or {}).get("nodes") or []
    out: dict[str, list[str]] = {}
    for s in specs:
        tags = s.get("tags")
        if not isinstance(tags, list):
            continue
        clean = [t for t in tags if isinstance(t, str)]
        if not clean:
            continue
        for key in (s.get("function_name"), s.get("node_id")):
            if key:
                out[str(key)] = clean
    return out


async def _backfill_tags(
    request: Request, user: CurrentUser, store: CustomNodeStore
) -> None:
    """One-time self-heal: patch `tags` onto entries installed before
    the field was persisted, fetched from the hub pack spec."""
    entries = store.list()
    now = time.time()
    packs = {
        str(e["pack"])
        for e in entries
        if not e.get("tags") and e.get("pack")
        and now - _backfill_attempts.get((user.id, str(e["pack"])), 0.0)
        > _BACKFILL_RETRY_S
    }
    if not packs:
        return

    spec_tags = dict(
        zip(
            packs,
            await asyncio.gather(
                *(_fetch_spec_tags(request, user, p) for p in packs)),
        )
    )
    for p in packs:
        _backfill_attempts[(user.id, p)] = now

    patched: list[dict[str, Any]] = []
    for e in entries:
        if e.get("tags"):
            continue
        tags = spec_tags.get(str(e.get("pack")), {}).get(
            str(e.get("function_name") or e.get("node_id") or ""))
        if tags:
            e["tags"] = tags
            patched.append(e)
    if patched:
        store.patch_many(patched)


@router.get("/nodes")
async def list_nodes(
    request: Request,
    q: str | None = None,
    user: CurrentUser = Depends(require_auth),
):
    store = _custom(request, user)
    await _backfill_tags(request, user, store)
    return {"nodes": store.search(q) if q else store.list()}


@router.delete("/nodes")
def delete_nodes(
    body: DeleteNodesBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Batch delete — the Manage tab's multi-select. One settings write;
    ids that aren't installed come back in `missing` (they're skipped,
    not an error — a node deleted in another window shouldn't block
    the batch)."""
    missing = _custom(request, user).delete_many(body.ids)
    return {"deleted": len(body.ids) - len(missing), "missing": missing}


@router.delete("/nodes/{node_id}")
def delete_node(
    node_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    if not _custom(request, user).delete(node_id):
        raise HTTPException(404, f"no custom node '{node_id}'")
    return {"ok": True}


# -- run control ---------------------------------------------------------------
#
# The canvas sends the LIVE serialized document (unsaved edits run as seen);
# ws/path resolve to the on-disk path only for identity — resume semantics
# key on (runbook_path, plan_hash), so buffer text is what matters.


class CastBody(BaseModel):
    ws: str
    path: str
    doc: dict[str, Any] | None = None
    pins: dict[str, Any] | None = None


class CastNodeBody(CastBody):
    node_id: str


class CastFromBody(CastBody):
    node_id: str
    resume_from: str | list[str] | None = None


class PromoteBody(BaseModel):
    ws: str
    path: str
    overrides: dict[str, Any] = Field(min_length=1)


class RenameBody(BaseModel):
    name: str = Field(default="", max_length=120)


def _orch(request: Request, user: CurrentUser) -> OrchestratorService:
    """Per-user orchestrator — resolved lazily per request, built by the
    shared factory (config flags + lock) in orchestrator.service."""
    uctx = request.app.state.user_ctx
    runner = getattr(request.app.state, "agent_runner", None)
    decider = None
    if runner is not None:
        from ...agent.router_bridge import RouterDecider
        decider = RouterDecider(
            uctx.store_for(user.id), runner.registry)
    from ...orchestrator.service import get_orchestrator
    return get_orchestrator(request.app.state, user.id, decider=decider)


def _runbook_path(request: Request, user: CurrentUser, ws: str, path: str) -> str:
    files = request.app.state.user_ctx.files_for(user.id, user.home_dir)
    return str(files.resolve(ws, path))


def _ws_root(request: Request, user: CurrentUser, ws: str) -> str:
    """The confinement boundary for file builtins in this run — the
    folder the workspace id names, per the user's own registry."""
    uctx = request.app.state.user_ctx
    folder = uctx.workspaces_for(user.id, user.home_dir).get(ws)
    return str(folder.path)


def _status_err(e: Exception) -> HTTPException:
    if isinstance(e, OrchestratorError):
        return HTTPException(e.status_code, e.detail)
    if isinstance(e, (KeyError, ValueError)):
        return HTTPException(404, str(e))
    return HTTPException(500, str(e))


@router.post("/cast")
def cast(
    body: CastBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    svc = _orch(request, user)
    rb = _runbook_path(request, user, body.ws, body.path)
    root = _ws_root(request, user, body.ws)
    try:
        if body.doc is not None:
            return svc.cast_doc(body.doc, rb, pins=body.pins, ws_root=root)
        return svc.cast_file(rb, pins=body.pins, ws_root=root)
    except FileNotFoundError:
        raise HTTPException(404, f"runbook not found: {body.path}")
    except Exception as e:
        raise _status_err(e)


@router.post("/cast_node")
def cast_node(
    body: CastNodeBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    svc = _orch(request, user)
    rb = _runbook_path(request, user, body.ws, body.path)
    root = _ws_root(request, user, body.ws)
    try:
        if body.doc is not None:
            return svc.cast_node_doc(body.doc, body.node_id, rb,
                                     pins=body.pins, ws_root=root)
        return svc.cast_node(rb, body.node_id, pins=body.pins,
                             ws_root=root)
    except FileNotFoundError:
        raise HTTPException(404, f"runbook not found: {body.path}")
    except Exception as e:
        raise _status_err(e)


@router.post("/cast_from")
def cast_from(
    body: CastFromBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """'Branch from here' on a finished node — re-run it and its whole
    downstream cone, resuming the rest from the named ancestor run."""
    svc = _orch(request, user)
    rb = _runbook_path(request, user, body.ws, body.path)
    root = _ws_root(request, user, body.ws)
    try:
        if body.doc is not None:
            return svc.cast_from_doc(
                body.doc, body.node_id, rb, pins=body.pins,
                resume_from=body.resume_from, ws_root=root)
        return svc.cast_from(rb, body.node_id, pins=body.pins,
                             resume_from=body.resume_from, ws_root=root)
    except FileNotFoundError:
        raise HTTPException(404, f"runbook not found: {body.path}")
    except Exception as e:
        raise _status_err(e)


@router.get("/campaigns")
def list_campaigns(
    request: Request, user: CurrentUser = Depends(require_auth),
):
    """Every campaign the caller owns — the Experiments panel's list."""
    svc = _orch(request, user)
    return {"campaigns": svc.list_campaigns()}


def _ws_rel(
    request: Request, user: CurrentUser, runbook_path: str | None,
) -> tuple[str | None, str | None]:
    """Absolute runbook path → (ws, ws-relative path) for the frontend's
    promote/branch calls, which speak ws+path like every other route."""
    if not runbook_path:
        return None, None
    p = Path(runbook_path)
    uctx = request.app.state.user_ctx
    for folder in uctx.workspaces_for(user.id, user.home_dir).list():
        root = Path(folder.path)
        if p == root or root in p.parents:
            return str(folder.id), str(p.relative_to(root))
    return None, None


@router.get("/campaigns/{campaign_id}")
def campaign_detail(
    campaign_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """The tree payload — runs joined with status + metrics; the
    knowledge-graph tab draws nodes/edges straight from this."""
    svc = _orch(request, user)
    try:
        tree = svc.campaign_tree(campaign_id)
    except Exception as e:
        raise _status_err(e)
    ws, rel = _ws_rel(request, user, tree["campaign"].get("runbook_path"))
    tree["ws"], tree["path"] = ws, rel
    return tree


@router.patch("/campaigns/{campaign_id}")
def rename_campaign(
    campaign_id: str, body: RenameBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Rename a campaign — sidebar label only, nothing else keys on it."""
    try:
        return _orch(request, user).rename_campaign(campaign_id,
                                                    body.name)
    except Exception as e:
        raise _status_err(e)


@router.delete("/campaigns/{campaign_id}")
def delete_campaign(
    campaign_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Delete a campaign and every run in its tree (409 while live)."""
    try:
        return _orch(request, user).delete_campaign(campaign_id)
    except Exception as e:
        raise _status_err(e)


@router.get("/campaigns/{campaign_id}/plots")
def campaign_plots(
    campaign_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """The campaign's persisted dashboard spec — NULL means the
    frontend auto-derives plots from the campaign shape."""
    try:
        return {"spec": _orch(request, user)
                .campaign_plot_spec(campaign_id)}
    except Exception as e:
        raise _status_err(e)


@router.post("/campaigns/{campaign_id}/plots")
def suggest_campaign_plots(
    campaign_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """One bounded model call → AI-designed plot spec, persisted on
    the campaign. The frontend binds it to live data thereafter —
    the AI is consulted once, not per render."""
    try:
        return {"spec": _orch(request, user)
                .suggest_campaign_plots(campaign_id)}
    except Exception as e:
        raise _status_err(e)


@router.post("/campaigns/promote")
def promote_leaf(
    body: PromoteBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """'Promote leaf' — bake the winner's overrides into the runbook
    as params in ONE user-confirmed write (EXPERIMENT_TREE §8). The
    file changes only when a human clicks the button."""
    files = request.app.state.user_ctx.files_for(user.id, user.home_dir)
    p = Path(_runbook_path(request, user, body.ws, body.path))
    try:
        doc = json.loads(p.read_text())
    except (OSError, json.JSONDecodeError) as e:
        raise HTTPException(404, f"runbook unreadable: {e}")
    nodes = {str(n.get("id")): n for n in doc.get("nodes") or []
             if isinstance(n, dict)}
    for key, value in body.overrides.items():
        nn, _, pp = str(key).partition(".")
        node = nodes.get(nn)
        if node is None or not pp:
            raise HTTPException(
                404, f"override target {key!r}: no such node/port")
        node.setdefault("params", {})[pp] = value
    try:
        files.write(p, (json.dumps(doc, indent=2) + "\n").encode())
    except Exception as e:
        raise _status_err(e)
    return {"ok": True, "applied": len(body.overrides)}


@router.get("/runs")
def list_runs(
    request: Request, ws: str | None = None, path: str | None = None,
    limit: int = 20, user: CurrentUser = Depends(require_auth),
):
    """A runbook's runs, latest first — the canvas adopts the newest one
    when a page reload dropped its ephemeral run view. Without ws/path:
    every run across runbooks — the Experiments panel's provenance tab."""
    svc = _orch(request, user)
    if not ws or not path:
        return {"runs": svc.runs_all(limit)}
    rb = _runbook_path(request, user, ws, path)
    return {"runs": svc.runs_for(rb)[:limit]}


@router.delete("/runs")
def delete_runs(
    ws: str, path: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Reset at the source — the canvas Reset button: every run this
    runbook has produced (rows + on-disk dirs), not just the one the
    tab happens to show. A partial wipe leaves older runs for the
    console to re-adopt. 409 while any is live — stop first."""
    svc = _orch(request, user)
    rb = _runbook_path(request, user, ws, path)
    try:
        return svc.delete_runs_for_path(rb)
    except Exception as e:
        raise _status_err(e)


@router.get("/runs/{run_id}")
def run_status(
    run_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    try:
        return _orch(request, user).status(run_id)
    except Exception as e:
        raise _status_err(e)


@router.post("/tunable-candidates")
def tunable_candidates(
    body: CastBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    """The Router Optimize tab's target picker — every UNWIRED input
    port in the compiled plan. Blueprints flatten first, so inner
    ports surface as 'bp_1/inner.port' targets; each candidate carries
    the node's declared tunable spec when it has one."""
    svc = _orch(request, user)
    root = _ws_root(request, user, body.ws)
    if not isinstance(body.doc, dict):
        return {"candidates": [], "errors": [{"code": "no_doc",
                "message": "post the canvas doc so unsaved edits count"}]}
    try:
        plan = svc.compile_doc(body.doc, body.path,
                               resolve_runbook=svc._rr(root))
    except Exception as e:
        raise _status_err(e)
    if plan.errors:
        return {"candidates": [], "errors": list(plan.errors)}
    feeds = {to for _, to in plan.edges}
    candidates = []
    for pn in plan.nodes:
        decls = {str(t.get("port")): dict(t) for t in pn.tunables
                 if hasattr(t, "get")}
        # value-carriers have no in-ports — the PARAM is the tunable
        # surface ('molecule.value' pins the literal the node re-emits
        # when the child reruns from it)
        if pn.ref.startswith("sys:data:"):
            for k in pn.params:
                if f"{pn.id}.{k}" in feeds:
                    continue      # a wired in-port (structure.file_path)
                spec = decls.get(k)
                dtype = next((o.dtype for o in pn.out_ports
                              if o.id == k), "string")
                candidates.append({
                    "target": f"{pn.id}.{k}", "node": pn.id, "port": k,
                    "dtype": dtype, "required": False,
                    "declared": spec is not None, "constraints": spec,
                })
            continue
        for p in pn.in_ports:
            target = f"{pn.id}.{p.id}"
            if target in feeds:
                continue          # an edge beats a pin — wired can't tune
            spec = decls.get(p.id)
            candidates.append({
                "target": target, "node": pn.id, "port": p.id,
                "dtype": p.dtype, "required": p.required,
                "declared": spec is not None, "constraints": spec,
            })
    return {"candidates": candidates}


@router.get("/inspect")
def inspect_runbook(
    ws: str, path: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """The Blueprint node's Inspect button — the runbook's interface
    (unwired required inputs, all out-ports) + a content hash."""
    svc = _orch(request, user)
    root = _ws_root(request, user, ws)
    try:
        return svc.inspect_runbook(root, path)
    except Exception as e:
        raise _status_err(e)


@router.get("/runs/{run_id}/scopes")
def run_scopes(
    run_id: str, request: Request, node: str | None = None,
    status: str | None = None, offset: int = 0, limit: int = 500,
    user: CurrentUser = Depends(require_auth),
):
    """Paginated scoped node_runs — the loop inspector's per-item
    view (aggregate stays root-scope only)."""
    try:
        return _orch(request, user).scoped_runs(
            run_id, node_id=node, status=status,
            offset=offset, limit=min(limit, 1000))
    except Exception as e:
        raise _status_err(e)


class GateBody(BaseModel):
    decision: str
    comment: str = ""


@router.post("/runs/{run_id}/gates/{node_id}")
def resolve_gate(
    run_id: str, node_id: str, body: GateBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Approve/reject a waiting gate. Approver check: the gate's
    approver list (or the run owner when unset) — non-approvers 403.
    The requester may be an approver whose own service doesn't own the
    run, so the lookup scans live services after the caller's own."""
    svc = _orch(request, user)
    row = None
    target = None
    for candidate in _gate_services(request, svc):
        try:
            gates = candidate.rt.gates_for_run(run_id)
        except Exception:
            continue
        hit = next((x for x in gates if x["node_id"] == node_id
                    and x["status"] == "pending"), None)
        if hit:
            target, row = candidate, hit
            break
    if row is None or target is None:
        raise HTTPException(404, "no pending gate for this run/node")
    if not _gate_allowed(row, user):
        raise HTTPException(403, "not an approver for this gate")
    try:
        return target.resolve_gate(
            run_id, node_id, row["id"], decision=body.decision,
            by=str(user.id), comment=body.comment)
    except Exception as e:
        raise _status_err(e)


def _gate_services(request: Request, svc: OrchestratorService):
    yield svc
    for other in (request.app.state.orchs or {}).values():
        if other is not svc:
            yield other


def _gate_allowed(gate: dict, user: CurrentUser) -> bool:
    approvers = gate.get("approvers") or []
    if not approvers:
        return True   # unset → whoever can reach the run's service
    return str(user.id) in approvers or "admin" in approvers


@router.get("/runs/{run_id}/events")
def run_events(
    run_id: str, request: Request, after_seq: int = 0, limit: int = 5000,
    user: CurrentUser = Depends(require_auth),
):
    return {
        "events": _orch(request, user).events(run_id, after_seq, limit),
    }


@router.get("/runs/{run_id}/nodes/{node_id}/logs")
def node_logs(
    run_id: str, node_id: str, request: Request,
    offset: int = 0, limit: int = 500, tail: bool = False,
    user: CurrentUser = Depends(require_auth),
):
    try:
        return _orch(request, user).node_logs(
            run_id, node_id, offset=offset, limit=limit, tail=tail)
    except Exception as e:
        raise _status_err(e)


@router.get("/runs/{run_id}/nodes/{node_id}/outputs")
def node_outputs(
    run_id: str, node_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """The node card's output values — small artifacts parsed, big ones
    referenced by path for the viewer tier."""
    try:
        return _orch(request, user).node_outputs(run_id, node_id)
    except KeyError:
        raise HTTPException(404, f"no run {run_id}")


@router.get("/artifacts/{art_id}/raw")
def artifact_raw(
    art_id: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Bytes of a mime-tagged artifact (figures) for the node card. The
    artifact table is per-user and the file must sit under the store root."""
    from fastapi.responses import FileResponse
    svc = _orch(request, user)
    art = svc.artifacts.get(art_id)
    try:
        mime = (json.loads(art["meta"] or "{}") or {}).get("mime") if art else None
    except (TypeError, ValueError):
        mime = None
    p = Path(art["path"]) if art else None
    root = Path(svc.artifacts.root).resolve()
    if (not art or not str(mime or "").startswith("image/") or not p.is_file()
            or not p.resolve().is_relative_to(root)):
        raise HTTPException(404, "no such artifact")
    return FileResponse(p, media_type=mime)


@router.post("/runs/{run_id}/stop")
def stop_run(
    run_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    try:
        return _orch(request, user).stop(run_id)
    except Exception as e:
        raise _status_err(e)


@router.delete("/runs/{run_id}")
def delete_run(
    run_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    """Reset at the source — the canvas Reset button: every DB row and
    the on-disk run dir (logs, stage, artifacts) gone. A live run
    refuses with 409 — stop it first."""
    try:
        return _orch(request, user).delete_run(run_id)
    except Exception as e:
        raise _status_err(e)
