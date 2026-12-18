# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=hub — the Extension Hub registry, from the agent's side.

`db=nodes` answers "what can I wire right now" (the local palette).
This db answers the questions before that: what packs exist, what does
this one contain, what does its README say it needs, and is the thing
installed and complete.

Three deliberate choices:

  • Reads and writes go through `HubClient` — the same token attach,
    base-URL resolution and refresh-retry the `/api/hub/*` proxy uses.
    An agent install and a UI install are the same install, by
    construction (`app/hub/installer.py` holds the pipeline).
  • The agent NEVER runs install.sh or pip itself. `install` calls the
    registry's install path, which resolves the pack's declared
    environment (or runs its script as a tracked pkg job) — that's the
    contract in extension_hub/PLAN.md.
  • Installs wait for the terminal state by default (provisioning a
    conda env takes minutes; that's expected). `wait:false` returns
    the detached handle, and `install_status` / `wait_install` read
    the live log (including the provisioning job's output) either way.

The README is the pack's skill: it carries the ports, env and quirks
the node digests can't, so read it before wiring a pack's nodes.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import HTTPException

from ...hub import installer
from ...hub.client import HubClient
from . import CatalogError

READ_CAP = 20_000   # chars of a raw file returned in-band
NODE_CAP = 100      # node rows per `nodes` call

_STATUS_CODES = {400: "bad_args", 401: "unauthorized", 403: "forbidden",
                 404: "not_found", 422: "bad_pack", 502: "unavailable"}


def _hub(ctx: Any) -> HubClient:
    h = getattr(ctx, "hub", None)
    if h is None:
        raise CatalogError(
            "unavailable",
            "the hub is not bound for this turn — registry ops need the "
            "app's hub client")
    return h


def _state(ctx: Any) -> Any:
    return _hub(ctx).state


def _user(ctx: Any) -> Any:
    return installer.user_lite(
        ctx.user_id, getattr(ctx, "home_dir", None),
        getattr(ctx, "os_username", None))


def _call(fn: Any, *args: Any, **kw: Any) -> Any:
    """Await one hub round-trip from a sync catalog op (dispatch runs in
    a worker thread, so a private loop is safe and cheap)."""
    try:
        return asyncio.run(fn(*args, **kw))
    except HTTPException as e:
        raise CatalogError(_STATUS_CODES.get(e.status_code, "http_error"),
                           str(e.detail))


def _resolve(hub: HubClient, pack: str) -> str:
    """'owner/name' verbatim; a bare name resolves through the registry
    search (pre-owner/name packs and hand-typed names are common)."""
    p = str(pack or "").strip().strip("/")
    if not p:
        raise CatalogError(
            "bad_args", "pack is required — 'owner/name' from hub.search")
    if "/" in p:
        return p
    data = _call(hub.packages, q=p, limit=20)
    for row in (data or {}).get("packages") or []:
        if str(row.get("name")) == p and row.get("id"):
            return str(row["id"])
    raise CatalogError(
        "not_found",
        f"no published pack named '{p}' — search the registry first "
        f"(hub.search) or install it from the Hub window")


def _slim(row: dict[str, Any]) -> dict[str, Any]:
    return {k: row[k] for k in
            ("id", "owner", "name", "display_name", "description",
             "tags", "visibility", "latest_version")
            if row.get(k) not in (None, "", [])}


def _port(p: Any) -> str:
    if not isinstance(p, dict):
        return str(p)
    pid = p.get("id") or p.get("name") or "?"
    dt = p.get("dtype") or p.get("type") or "any"
    return f"{pid}:{dt}"


def _node_digest(spec: dict[str, Any]) -> dict[str, Any]:
    """What the agent needs to decide whether the pack fits — never the
    source (that lands in the palette after install, read with
    db_query db=nodes get)."""
    out: dict[str, Any] = {
        "function_name": spec.get("function_name"),
        "node_id": spec.get("node_id") or spec.get("function_name"),
        "title": spec.get("title") or spec.get("function_name"),
        "lang": spec.get("language"),
        "desc": str(spec.get("description") or "").strip()[:200],
        "in": [_port(p) for p in (spec.get("inputs") or spec.get("in")
                                  or [])],
        "out": [_port(p) for p in (spec.get("outputs") or spec.get("out")
                                   or [])],
    }
    if spec.get("tags"):
        out["tags"] = spec["tags"]
    if spec.get("kind"):
        out["kind"] = spec["kind"]
    return out


# -- reads ---------------------------------------------------------------------


_SHOW_ALL = frozenset({
    "*", "**", "all", "everything", "any", "*.*", "%",
})
_CATALOG_LIMIT = 200


def _show_all(query: str) -> bool:
    raw = str(query or "").strip().lower()
    if not raw:
        return False
    if raw in _SHOW_ALL:
        return True
    terms = raw.split()
    return bool(terms) and all(t in _SHOW_ALL for t in terms)


def search(ctx: Any, query: str = "", tag: str = "", owner: str = "",
           limit: int = 10) -> dict[str, Any]:
    """Ranked registry search — what packs exist for a capability. Rows
    carry id ('owner/name'), description, tags and latest_version;
    `get` opens one, `nodes` lists what it provides.

    `*`, `all`, and `everything` list the catalog instead of searching
    for that word."""
    hub = _hub(ctx)
    show_all = _show_all(query)
    try:
        n = max(1, min(int(limit), _CATALOG_LIMIT if show_all else 50))
    except (TypeError, ValueError):
        n = _CATALOG_LIMIT if show_all else 10
    if show_all:
        n = _CATALOG_LIMIT
        query = ""
    data = _call(hub.packages, q=str(query or ""), tag=str(tag or ""),
                 owner=str(owner or ""), limit=n)
    rows = [_slim(p) for p in (data or {}).get("packages") or []]
    return {"packages": rows, "count": len(rows),
            "note": ("read a pack's README before installing — it is the "
                     "pack's usage guide") if rows else
                    ("no matches — try fewer/simpler words, or drop the tag")}


def get(ctx: Any, pack: str = "") -> dict[str, Any]:
    """One pack's manifest: display name, description, tags, license,
    latest_version, declared `environment` (what install will build)."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    detail = _call(hub.get, f"/v1/packages/{pid}") or {}
    return {"pack": pid, "package": detail}


def nodes(ctx: Any, pack: str = "", limit: int = NODE_CAP) -> dict[str, Any]:
    """The nodes a pack provides — digests (ports, language, one-line
    description). Install first if you intend to wire them: palette
    refs only exist after install."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    data = _call(hub.get, f"/v1/packages/{pid}/nodes",
                 params={"full": "1"}) or {}
    specs = list(data.get("nodes") or [])
    try:
        n = max(1, min(int(limit), NODE_CAP))
    except (TypeError, ValueError):
        n = NODE_CAP
    return {"pack": pid, "node_count": len(specs),
            "latest_version": data.get("latest_version"),
            "nodes": [_node_digest(s) for s in specs[:n]],
            "truncated": len(specs) > n}


def readme(ctx: Any, pack: str = "", remember: bool = False) -> dict[str, Any]:
    """The pack's README — treat it as that pack's skill: ports, env,
    parameter quirks, worked examples. `remember:true` files it in
    db=knowledge (category procedural, tag hub:<pack>) so later turns
    recall it without another hub call."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    text = _call(installer.readme, _state(ctx), ctx.user_id, pid)
    out: dict[str, Any] = {"pack": pid, "readme": text,
                           "chars": len(text or "")}
    if not text:
        out["note"] = "this pack ships no README — read its nodes instead"
    if remember and text:
        from .. import knowledge as _k
        entry = _k.add(ctx.store, text, category="procedural",
                       title=f"hub:{pid}", tags=["hub", pid])
        out["remembered"] = entry["id"]
    return out


def tree(ctx: Any, pack: str = "", ref: str = "HEAD") -> dict[str, Any]:
    """The pack repo's file tree — manifests, install.sh, data files."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    return {"pack": pid,
            "tree": _call(hub.get, f"/v1/packages/{pid}/tree",
                          params={"ref": ref or "HEAD"})}


def _file_one(hub: HubClient, pid: str, path: str, ref: str,
              cap: int) -> dict[str, Any]:
    data = _call(hub.get, f"/v1/packages/{pid}/file",
                 params={"path": path, "ref": ref or "HEAD"}) or {}
    content = str(data.get("content") or "")
    out: dict[str, Any] = {"path": path, "content": content[:cap],
                           "bytes": len(content)}
    if len(content) > cap:
        out["truncated"] = True
    return out


def file(ctx: Any, pack: str = "", path: str = "", paths: Any = None,
         ref: str = "HEAD") -> dict[str, Any]:
    """Raw file(s) from the pack (install.sh, manifest.json, node
    JSONs…). `paths` takes up to 8 in ONE call — never one call per
    file. Large files come back truncated with `truncated:true`."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    if isinstance(paths, str):
        paths = [paths]
    want = [str(x).strip() for x in (paths or [path]) if str(x).strip()][:8]
    if not want:
        raise CatalogError("bad_args",
                           "path or paths[] is required — see hub.tree "
                           "for names")
    # whole-call dedupe can't see the same file inside a different
    # batch — remember per turn what was already handed over
    try:
        seen = ctx.__dict__.setdefault("_hub_files_seen", set())
    except AttributeError:
        seen = set()
    again = [w for w in want if (pid, w, ref) in seen]
    fresh = [w for w in want if (pid, w, ref) not in seen]
    cap = READ_CAP if len(fresh) == 1 else \
        max(1500, (READ_CAP - 2000) // max(1, len(fresh)))
    files, missing = [], []
    for w in fresh:   # the batch shares one transcript budget
        try:
            files.append(_file_one(hub, pid, w, ref, cap))
            seen.add((pid, w, ref))
        except CatalogError as e:
            missing.append(f"{w}: {e}")
    out: dict[str, Any] = {"pack": pid}
    if len(want) == 1 and files:
        out.update(files[0])
    elif len(want) == 1 and missing:
        raise CatalogError("not_found", missing[0])
    else:
        out.update(files=files, missing=missing)
    if again:
        out["already_returned"] = again
        out["note"] = ("already_returned files are in this turn's "
                       "transcript, unchanged — use that copy")
    return out


def versions(ctx: Any, pack: str = "") -> dict[str, Any]:
    """Published versions + tags for one pack — pin `install {version}`."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    return {"pack": pid,
            "versions": _call(hub.get, f"/v1/packages/{pid}/versions")}


def installed(ctx: Any) -> dict[str, Any]:
    """Packs installed in THIS user's palette with node counts and any
    missing nodes (record says N nodes, store has fewer)."""
    rows = installer.installed_packs(_state(ctx), ctx.user_id)
    return {"packs": rows, "count": len(rows),
            "unhealthy": [p["id"] for p in rows if p.get("missing")
                          or p.get("orphaned")]}


def verify(ctx: Any, pack: str = "") -> dict[str, Any]:
    """Is every node the pack promised actually in the local palette?
    Run after an install (and before wiring nodes) — `ok:false` lists
    the missing node ids."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    return installer.verify_pack(_state(ctx), ctx.user_id, pid)


# -- writes --------------------------------------------------------------------


def install(ctx: Any, pack: str = "", version: str = "",
            wait: bool = True, timeout_s: int = 0,
            nodes_only: bool = False) -> dict[str, Any]:
    """Install a published pack through the registry's own install path:
    fetch nodes → validate → provision the declared environment (or run
    its install.sh as a tracked job) → land them in the palette. NEVER
    run install.sh or pip yourself — this is that pipeline.

    Waits for the terminal state (done/failed) by default — a conda env
    takes minutes and that is fine. `wait:false` returns the detached
    handle (`install_id`, status "running") for `install_status`
    polling; `timeout_s` > 0 bounds the wait. `nodes_only:true` skips
    provisioning entirely (no env build, no install.sh) — nodes land
    with their declared env only. If an install of the same pack is
    already in flight you get that install's handle — never a
    duplicate env build."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    entry = installer.INSTALLS.start(
        _state(ctx), _user(ctx), pid, str(version or "") or None,
        nodes_only=nodes_only)
    if wait:
        entry = installer.INSTALLS.wait(
            entry["install_id"], _timeout(timeout_s), ctx.user_id) or entry
    out = dict(entry)
    out["log"] = installer.install_log_tail(_state(ctx), ctx.user_id, entry)
    if out.get("status") == "done":
        out["verify"] = installer.verify_pack(_state(ctx), ctx.user_id, pid)
        out["next"] = ("search db=nodes (pack=<id>) for the refs you can "
                       "wire now")
    return out


def install_status(ctx: Any, install_id: str = "",
                   pack: str = "") -> dict[str, Any]:
    """Progress + live log for an install (yours). Omit `install_id` and
    pass `pack` to read the newest install of that pack."""
    state = _state(ctx)
    entry = None
    if install_id:
        entry = installer.INSTALLS.get(str(install_id), ctx.user_id)
    elif pack:
        pid = _resolve(_hub(ctx), pack)
        entry = installer.INSTALLS.for_pack(pid, ctx.user_id)
    else:
        raise CatalogError(
            "bad_args", "pass install_id (from install) or pack")
    if entry is None:
        return {"installs": installer.INSTALLS.list(ctx.user_id),
                "note": "no such install for you — recent ones listed"}
    out = dict(installer.Installs.public(entry))
    out["log"] = installer.install_log_tail(state, ctx.user_id, entry)
    if out.get("status") == "done":
        out["verify"] = installer.verify_pack(
            state, ctx.user_id, str(entry["pack"]))
    return out


def wait_install(ctx: Any, install_id: str = "",
                 timeout_s: int = 180) -> dict[str, Any]:
    """Block until an install settles (or the timeout; 0 waits as long
    as it takes). Prefer polling `install_status` when you have other
    work to do."""
    if not install_id:
        raise CatalogError("bad_args", "install_id is required")
    entry = installer.INSTALLS.wait(
        str(install_id), _timeout(timeout_s), ctx.user_id)
    if entry is None:
        raise CatalogError("not_found", f"no install '{install_id}' for you")
    out = dict(entry)
    out["log"] = installer.install_log_tail(_state(ctx), ctx.user_id, entry)
    return out


def remove(ctx: Any, pack: str = "") -> dict[str, Any]:
    """Uninstall a pack — drops its nodes from the palette and its
    install record. The registry copy is untouched."""
    hub = _hub(ctx)
    pid = _resolve(hub, pack)
    out = installer.uninstall_pack(_state(ctx), ctx.user_id, pid)
    out["remaining"] = [p["id"] for p in
                        installer.installed_packs(_state(ctx), ctx.user_id)]
    return out


def _timeout(v: Any) -> float | None:
    """<=0 or unparsable → unbounded: an install waits as long as the
    provisioning jobs take."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return None if f <= 0 else max(5.0, min(f, 3600.0))


OPS = {
    "search": search,
    "get": get,
    "nodes": nodes,
    "readme": readme,
    "tree": tree,
    "file": file,
    "versions": versions,
    "installed": installed,
    "verify": verify,
    "install": install,
    "install_status": install_status,
    "wait_install": wait_install,
    "remove": remove,
}
