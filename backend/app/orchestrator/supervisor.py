# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Orchestrator — the machine (MODULES.md §supervisor).

Owns one asyncio loop on a daemon thread: every run's dispatch loop is a
coroutine on it, so N parallel runbooks share one loop and one
`max_parallel_nodes` semaphore. The public API is sync — routes and
tests call it without thinking about asyncio.

Invariants:
  - only the supervisor transitions node status
  - one dispatch loop per run; stop() is idempotent
  - UI is a viewer, not a lifeline — runs live here, not in sockets
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import platform
import re
import signal
import socket
import threading
import time
from contextlib import suppress
from dataclasses import replace
from pathlib import Path
from typing import Any

from ..core import notifications as _ntf
from .flags import OrchestratorFlags
from .models import NODE_TERMINAL, NodeError, OrchestratorError
from .plan import (ExecutionPlan, PlanNode, downstream_cone, node_sig,
                   route_port_id, upstream_cone)
from .runtime.artifacts import ArtifactStore, _safe_seg
from ..hub.spawn import chown_tree, demote_exec
from .runtime.logs import LogBuffer
from .runtime.store import RuntimeStore
from .executor.base import ExecutorBackend, JobHandle
from .executor.local import LocalSubprocessBackend
from .executor import scripts as codegen
from . import node_lib
from . import mime as mime_mod
from .bp_exec import BlueprintExecMixin

PENDING = frozenset({"queued"})


def _spec_values(raw: Any, root: Path | None = None) -> list[Any]:
    """Viewer input bindings → plain spec values. Multi ports arrive as
    a list of {kind:artifact|inline} envelopes; a single edge (or a pin /
    param fallback) is one envelope. Artifact bindings read the artifact
    body — the spec IS the value — inline envelopes unwrap to theirs.

    `root` is the artifact store root: only paths under it are read
    here. A pin can smuggle a {"kind": "artifact"} envelope, so a path
    outside the store degrades to a file_path reference (which the
    client resolves through the confined file API) instead of a
    server-side read."""
    out: list[Any] = []

    def add(v: Any) -> None:
        if isinstance(v, dict) and v.get("kind") == "artifact":
            p = str(v.get("path") or "")
            confined = root is None or _under(Path(root), Path(p))
            if (v.get("format") == "json" or not v.get("format")) \
                    and confined:
                try:
                    add(json.loads(Path(p).read_text()))
                    return
                except Exception:
                    pass
            out.append({"file_path": p})
            return
        if isinstance(v, dict) and v.get("kind") == "inline":
            add(v.get("value"))
            return
        if isinstance(v, (list, tuple)):
            for e in v:
                add(e)
            return
        out.append(v)

    add(raw)
    return out


def _wired_file_path(bindings: dict[str, Any], n: PlanNode,
                     plan: ExecutionPlan,
                     port: str = "file_path") -> str | None:
    """Resolve a file-path input binding to a path the client can
    actually fetch. A `sys:file:*` edge contributes its SOURCE param —
    the workspace-relative path: the copied artifact lives under the
    store root, outside the confined files API, so the artifact path
    itself is useless to the viewer. A JSON artifact body (a wired
    String node) reads as the path text; anything else degrades to the
    artifact path, same as `_spec_values`."""
    raw = bindings.get(port)
    if raw is None:
        return None
    if isinstance(raw, str):
        return raw
    if not isinstance(raw, dict):
        return None
    if raw.get("kind") == "inline":
        v = raw.get("value")
        return None if v is None else str(v)
    if raw.get("kind") != "artifact":
        return None
    for frm, to in plan.edges:
        dn, dp = to.split(".", 1) if "." in to else (to, "")
        if dn != n.id or dp != port:
            continue
        src = plan.node(frm.split(".", 1)[0])
        if src is not None and src.ref.startswith("sys:file:"):
            p = str(src.params.get("path") or "")
            if p:
                return p
        break
    if raw.get("format") == "json":
        try:
            body = json.loads(Path(raw["path"]).read_text())
            if isinstance(body, str) and body.strip():
                return body
        except Exception:
            pass
    return str(raw.get("path"))


def _wired_scalar(raw: Any) -> Any:
    """Unwrap a socket binding to the plain value it carries — inline
    pins/params and JSON artifact bodies (a wired String node's text).
    Binary artifacts return None: a copied file is not a knob value."""
    if raw is None:
        return None
    if isinstance(raw, dict):
        if raw.get("kind") == "inline":
            return raw.get("value")
        if raw.get("kind") == "artifact" and raw.get("format") == "json":
            try:
                return json.loads(Path(raw["path"]).read_text())
            except Exception:
                return None
        return None
    return raw


_CONTAINER_DTYPES = {"list", "dict"}
_SCALAR_DTYPES = {"int", "float", "bool"}


def _coerce_data_value(node_id: str, val: Any, dtype: str) -> Any:
    """sys:data:* `value` can arrive as a JSON *string* — the canvas
    field's blur-parse is best-effort and a pin can carry text. Parse
    it when the declared dtype is structured.

    list/dict: a failed parse fails the node loudly — a string in a
    container artifact is wrong for every consumer ('loop: items must
    be a list, got str' came from this), so the fix is named here.
    int/float/bool: parse when it parses, pass through when it doesn't —
    runbooks legitimately park arbitrary literals on scalar dtypes."""
    if not isinstance(val, str):
        return val
    try:
        parsed = json.loads(val)
    except ValueError:
        parsed = None
    if dtype in _CONTAINER_DTYPES:
        ok = isinstance(parsed, list) if dtype == "list" \
            else isinstance(parsed, dict)
        if not ok and dtype == "list" and parsed is None:
            # pasted lists rarely arrive as JSON — split on
            # commas/newlines into strings instead of failing
            # (wrapping [ ] without quoted items is common too). A
            # bare token with no separator or brackets is NOT a list
            # typo — keep it failing loud (that's the guard this
            # check exists for)
            body = val.strip()
            bracketed = body.startswith("[") and body.endswith("]")
            if bracketed or "," in body or "\n" in body:
                if bracketed:
                    body = body[1:-1]
                items = [s.strip().strip('"').strip("'")
                         for s in re.split(r"[,\n]", body)]
                items = [s for s in items if s]
                if items:
                    return items
        if not ok:
            example = '["a", "b"]' if dtype == "list" else '{"k": 1}'
            raise TypeError(
                f"{node_id}: sys:data:{dtype} 'value' must be {dtype} "
                f"JSON (e.g. {example}) — got the string {val[:80]!r}")
        return parsed
    if dtype not in _SCALAR_DTYPES or parsed is None:
        return val
    ok = {"int": isinstance(parsed, int)
          and not isinstance(parsed, bool),
          "float": isinstance(parsed, (int, float))
          and not isinstance(parsed, bool),
          "bool": isinstance(parsed, bool)}[dtype]
    return parsed if ok else val


def _subplan_levels(
    plan: ExecutionPlan, included: set[str],
) -> tuple[dict[str, set[str]], list[tuple[str, ...]]]:
    """(preds, Kahn levels) over the nodes in `included` — edges AND
    PlanNode.deps both count, but only when the other end is also in
    the sub-plan; an outside upstream must not become a dep the
    dispatch loop waits on forever (its artifacts come via resume)."""
    preds: dict[str, set[str]] = {nid: set() for nid in included}
    for frm, to in plan.edges:
        dn = to.split(".", 1)[0]
        sn = frm.split(".", 1)[0]
        if dn in included and sn in included:
            preds[dn].add(sn)
    for n in plan.nodes:
        if n.id in included:
            for d in n.deps:
                if d in included:
                    preds[n.id].add(d)
    # copy the SETS, not just the dict — discard() during levelling
    # would otherwise drain the same set objects `preds` returns,
    # leaving every sub-plan node with empty deps (all run in
    # parallel: the exact bug this function exists to prevent)
    remaining = {nid: set(ps) for nid, ps in preds.items()}
    levels: list[tuple[str, ...]] = []
    while remaining:
        ready = tuple(sorted(n for n, ps in remaining.items() if not ps))
        if not ready:
            break                      # unreachable — compiler rejects cycles
        for nid in ready:
            del remaining[nid]
            for ps in remaining.values():
                ps.discard(nid)
        levels.append(ready)
    return preds, levels


def _value_hash(v: Any) -> str | None:
    """sha256 of canonical JSON — the content key for inline input
    values (pins/params/defaults/injected), so a changed literal is
    visible to dedup without storing the body twice. Unhashable
    payloads (non-JSON types) fall back to repr()."""
    try:
        body = json.dumps(v, sort_keys=True, default=str)
    except (TypeError, ValueError):
        body = repr(v)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _json_options(v: Any) -> dict[str, Any]:
    """Spec `options` may arrive as a JSON string (the node field form keeps
    it as text) — parse so the viewer gets a real dict to spread."""
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except Exception:
            return {}
    return v if isinstance(v, dict) else {}


def _spatial_view(items: list[Any], params: dict[str, Any]) -> dict[str, Any]:
    """File input(s) → one spatial viewer spec ({__spatial__, file,
    params}). v1 takes the first file-ish value; a dict can carry a
    workspace-relative path or an absolute one — the client resolves it
    through the files API / prepare endpoint."""
    fp = ""
    for item in items:
        if item is None:
            continue
        if isinstance(item, str):
            fp = item.strip()
        elif isinstance(item, dict):
            fp = str(item.get("file_path") or item.get("file_url")
                     or item.get("path") or "").strip()
        if fp:
            break
    spec: dict[str, Any] = {"__spatial__": True, "file": fp}
    for k in ("cluster_key", "feature", "color_by", "convert"):
        v = params.get(k)
        if v not in (None, ""):
            spec[k] = v
    return spec


def _ngl_scene(items: list[Any], params: dict[str, Any]) -> dict[str, Any]:
    """N structure/track-shaped inputs → one NGL scene spec — the shape
    the canvas NGLViewer renders ({__ngl__, structures:[...]})."""
    entries: list[dict[str, Any]] = []
    looks: list[str] = []

    def add(item: Any) -> None:
        if item is None:
            return
        if isinstance(item, str):
            s = item.strip()
            if not s:
                return
            if s[0] in "[{":
                try:
                    add(json.loads(s))
                    return
                except Exception:
                    pass
            add({"file_path": s})
            return
        if isinstance(item, dict):
            nested = item.get("structures")
            if isinstance(nested, list):
                for e in nested:
                    add(e)
                return
            e = dict(item)
            # a bare PDB accession in file_path (typed there, or wired
            # through a String node) is a protein id, not a workspace
            # path — "1crn" can never resolve through the files API
            fp = str(e.get("file_path") or "").strip()
            if fp and _PDB_ID_RE.fullmatch(fp):
                e["file_path"] = ""
                if not e.get("pdb_id"):
                    e["pdb_id"] = fp
            if not (e.get("file_url") or e.get("file_path") or e.get("pdb_id")):
                return
            # display config is the Structure node's job — the viewer only
            # fills the per-entry fallback when the spec omits one
            e.setdefault("representation", "cartoon")
            # resolve file_type:'auto' to the real format — same as Bio's
            # ngl_viewer node (ext from the path, else pdb)
            ft = e.get("file_type")
            if not ft or ft == "auto":
                ext = os.path.splitext(str(e.get("file_path") or e.get("file_url") or ""))[1].lower().lstrip(".")
                e["file_type"] = _NGL_EXTS.get(ext, "pdb")
            if not e.get("name"):
                e.pop("name", None)
            e["options"] = _json_options(e.get("options"))
            # viewer-state keys — normalize what the node's field form
            # emits (comma lists, "true"/"false" strings) before the
            # spec is frozen into the artifact
            st = e.get("site_types")
            if isinstance(st, str):
                st = [s.strip() for s in st.split(",") if s.strip()]
            if isinstance(st, list):
                st = [s for s in st if s in _NGL_SITE_TYPES]
            if st:
                e["site_types"] = st
            else:
                e.pop("site_types", None)
            if str(e.get("site_surface") or "") not in _NGL_SITE_SURFACES:
                e.pop("site_surface", None)
            if not str(e.get("assembly") or "").strip():
                e.pop("assembly", None)
            for k in ("sites_on", "auto_preset", "visible", "auto_extras"):
                v = e.get(k)
                if isinstance(v, str):
                    vl = v.strip().lower()
                    if vl in ("1", "true", "yes", "on"):
                        e[k] = True
                    elif vl in ("0", "false", "no", "off"):
                        e[k] = False
                    else:
                        e.pop(k, None)
            # look is scene-level; the card carries it per-entry, so the
            # first valid one wins after the viewer node's own param
            lk = str(e.pop("look", "") or "").strip()
            if lk in _NGL_LOOKS:
                looks.append(lk)
            entries.append(e)
            return
        if isinstance(item, (list, tuple)):
            for e in item:
                add(e)

    for it in items:
        add(it)

    spec: dict[str, Any] = {"__ngl__": True, "structures": entries}
    look = str(params.get("look") or "").strip()
    if look not in _NGL_LOOKS:
        look = looks[0] if looks else ""
    if look:
        spec["look"] = look
    title = str(params.get("title") or "").strip()
    if title:
        spec["title"] = title
    return spec


# RCSB accession — 4 chars, digit first (1crn, 8xyz); a workspace file
# named exactly this with no extension is the only false positive
_PDB_ID_RE = re.compile(r"[0-9][A-Za-z0-9]{3}")

# extension → NGL format — same map as Bio's ngl_viewer node (SUPPORTED)
_NGL_EXTS = {
    "pdb": "pdb", "ent": "pdb",
    "cif": "cif", "mmcif": "cif",
    "gro": "gro", "pqr": "pqr",
    "mol2": "mol2", "sdf": "sdf",
}

# mirrors frontend viewers/ngl/look.ts + interactions.ts — keep in sync
_NGL_LOOKS = {"flat", "studio", "publication"}
_NGL_SITE_SURFACES = {"hydrophobicity", "gold", "off"}
_NGL_SITE_TYPES = {
    "hydrogenBond", "weakHydrogenBond", "waterHydrogenBond",
    "backboneHydrogenBond", "hydrophobic", "halogenBond",
    "ionicInteraction", "metalCoordination", "cationPi", "piStacking",
}


# first valid hglib track type per file type — the same list the Track
# node's form offers when `track_type` is left on `auto`
_FILE_TYPE_DEFAULT_TRACK = {
    "cooler": "heatmap", "bigwig": "bar", "bed": "bedlike",
    "bed2d": "2d-rectangle-domains", "vcf": "bedlike",
    "gff": "gene-annotations", "chromsizes": "chromosome-labels",
    "hitile": "line", "multivec": "horizontal-multivec",
}


def _track_file_path(entry: dict, raw: str) -> Path | None:
    """Track `filepath` → absolute path. Workspace-relative paths confine
    to the run's ws_root; absolute ones need desktop mode (server tier
    stays workspace-confined). None only on confinement escapes — the
    caller decides how to fail."""
    if not raw:
        return None
    from ..core.desktop import desktop_mode
    p = Path(raw).expanduser()
    if p.is_absolute() and desktop_mode():
        return p.resolve()
    try:
        return _confined_ws_path(entry, raw)
    except PermissionError:
        return None


def _higlass_viewconf(items: list[Any], params: dict[str, Any],
                      entry: dict) -> dict[str, Any]:
    """N track inputs → one HiGlass viewconf ({__higlass__, viewconf}).
    'center' tracks overlay; edge positions stack along that edge. Local
    `filepath` tracks register with the tile server (routes/higlass.py)
    and come out as server+tilesetUid; remote server tracks pass through."""
    entries: list[dict[str, Any]] = []

    def add(item: Any) -> None:
        if item is None:
            return
        if isinstance(item, str):
            s = item.strip()
            if not s:
                return
            if s[0] in "[{":
                try:
                    add(json.loads(s))
                    return
                except Exception:
                    pass
            add({"filepath": s})
            return
        if isinstance(item, dict):
            nested = item.get("tracks")
            if isinstance(nested, list):
                for e in nested:
                    add(e)
                return
            e = dict(item)
            if not (e.get("filepath") or e.get("tilesetUid")
                    or e.get("fileUrl") or e.get("file_path")):
                return
            if "file_path" in e and "filepath" not in e:
                e["filepath"] = e.pop("file_path")
            entries.append(e)
            return
        if isinstance(item, (list, tuple)):
            for e in item:
                add(e)

    for it in items:
        add(it)

    positions = ("top", "left", "center", "right", "bottom", "gallery")
    # view_group → one synced view per group (same rule as Bio's
    # genome_browser: multiple samples become multiple views)
    by_group: dict[int, dict[str, list[dict[str, Any]]]] = {}
    for e in entries:
        pos = str(e.get("position") or "center").lower()
        if pos not in positions:
            pos = "center"
        try:
            vg = int(e.get("view_group") or 0)
        except (TypeError, ValueError):
            vg = 0
        t = {k: v for k, v in e.items()
             if k not in ("position", "view_group", "file_type", "track_type")
             and v is not None}
        # `track_type` (auto|…list per file type…) resolves to the hglib
        # `type`; 'auto' falls back to the file type's first track
        tt = e.get("track_type")
        if t.get("type") is None:
            t["type"] = (
                tt
                if tt and tt != "auto"
                else _FILE_TYPE_DEFAULT_TRACK.get(
                    str(e.get("file_type") or "cooler"), "heatmap")
            )
        # name/height/options land in the hglib `options` dict
        opts = _json_options(t.pop("options", None))
        if t.get("name"):
            opts["name"] = t.pop("name")
        else:
            t.pop("name", None)
        if t.get("height") is not None:
            opts["height"] = t.pop("height")
        else:
            t.pop("height", None)
        if opts:
            t["options"] = opts
        # local file → tile server registration (hglib needs
        # server+tilesetUid; a bare filepath emits a track that hangs on
        # "loading" forever — fail the node instead, loudly)
        fp = t.pop("filepath", None)
        if fp:
            p = _track_file_path(entry, str(fp))
            if p is None:
                raise PermissionError(
                    f"track path escapes the workspace root: {fp!r}")
            if not p.exists():
                raise FileNotFoundError(
                    f"track file not found: {fp!r} (resolved to {p})")
            from ..routes import higlass as hg_tiles
            t["server"] = hg_tiles.TILE_SERVER
            t["tilesetUid"] = hg_tiles.register_tileset(str(p))
        by_group.setdefault(vg, {}).setdefault(pos, []).append(t)

    import uuid
    views: list[dict[str, Any]] = [
        {
            "uid": f"view-{uuid.uuid4().hex[:8]}",
            "layout": {"w": 12, "h": 12, "x": 0, "y": i * 12},
            "tracks": tracks,
        }
        for i, (_, tracks) in enumerate(sorted(by_group.items()))
    ]
    if not views:
        views = [{
            "uid": f"view-{uuid.uuid4().hex[:8]}",
            "layout": {"w": 12, "h": 12, "x": 0, "y": 0},
            "tracks": {},
        }]
    view = views[0]

    def domain(raw: Any) -> list[float] | None:
        if isinstance(raw, (list, tuple)) and len(raw) == 2:
            return list(raw)
        if isinstance(raw, str) and raw.strip():
            try:
                parts = [float(x) for x in raw.split(",")]
                if len(parts) == 2:
                    return parts
            except Exception:
                pass
        return None

    xd = domain(params.get("initial_x_domain"))
    if xd:
        view["initialXDomain"] = xd
    yd = domain(params.get("initial_y_domain"))
    if yd:
        view["initialYDomain"] = yd

    spec: dict[str, Any] = {
        "__higlass__": True,
        "viewconf": {"editable": True, "zoomFixed": False, "views": views},
    }
    title = str(params.get("title") or "").strip()
    if title:
        spec["title"] = title
    return spec


# What a runbook subprocess may see of the backend's environment. These
# children run as the backend's uid, so the deployment's variables —
# SORCERY_* config, secrets, database credentials, API keys — must never
# reach them. Only runtime essentials and the SORCERY_* run bindings set
# explicitly at dispatch time are passed.
_CHILD_ENV_ALLOWLIST = frozenset({
    "PATH", "PATHEXT", "HOME", "USER", "LOGNAME", "SHELL",
    "TMPDIR", "TEMP", "TMP",
    "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
    # Windows needs these for any subprocess to run at all
    "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PROGRAMDATA",
    "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "NUMBER_OF_PROCESSORS",
    # interpreter/runtime discovery — paths, not secrets
    "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "CONDA_EXE",
    "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH",
    "LIBRARY_PATH",
    "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
})

_PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
               "http_proxy", "https_proxy", "all_proxy")


def _scrub_proxy(url: str) -> str:
    """Drop userinfo from a proxy URL — `http://user:pass@host` would
    hand the backend's proxy credentials to runbook code."""
    from urllib.parse import urlsplit, urlunsplit
    parts = urlsplit(url if "//" in url else "//" + url)
    host = parts.hostname or ""
    try:
        if parts.port:
            host += f":{parts.port}"
    except ValueError:
        return ""          # malformed — better dropped than leaked
    return urlunsplit((parts.scheme, host, parts.path, "", ""))


def _confined_ws_path(entry: dict, raw: str) -> Path:
    """Resolve a file-builtin path against the run's workspace root.
    Relative paths resolve under the root; the resolved real path (so
    symlinks can't launder `..`) must stay inside it. Runs without a
    workspace context — embedded/test casts — keep the old behavior."""
    root = entry.get("ws_root")
    p = Path(raw).expanduser()
    if not root:
        return p
    root_p = Path(root).resolve()
    p = p if p.is_absolute() else root_p / p
    p = p.resolve()
    if p != root_p and root_p not in p.parents:
        raise PermissionError(
            f"path escapes the workspace root: {raw!r}")
    return p


def _under(root: Path, path: Path) -> bool:
    rp, pp = root.resolve(), path.resolve()
    return pp == rp or rp in pp.parents


def _child_env() -> dict[str, str]:
    """The base environment for a node subprocess — allowlisted, with
    NO_PROXY passthrough and credential-free proxy URLs."""
    env = {k: v for k, v in os.environ.items()
           if k in _CHILD_ENV_ALLOWLIST}
    for k in ("NO_PROXY", "no_proxy"):
        v = os.environ.get(k)
        if v:
            env[k] = v
    for k in _PROXY_VARS:
        v = os.environ.get(k)
        if not v:
            continue
        scrubbed = _scrub_proxy(v)
        if scrubbed:
            env[k] = scrubbed
    # node stdout is a pipe - keep python (incl. any interpreter the
    # user's code spawns) line-by-line live instead of block-buffered
    env["PYTHONUNBUFFERED"] = "1"
    # Windows locale (cp1252) breaks print()/open() on non-ascii; force
    # UTF-8 for the child regardless of console code page
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


class Orchestrator(BlueprintExecMixin):
    def __init__(
        self,
        rt: RuntimeStore,
        artifacts: ArtifactStore,
        flags: OrchestratorFlags | None = None,
        backend: ExecutorBackend | None = None,
        bus=None,
        owner: str | None = None,
        runas: str | None = None,
        runas_required: bool = False,
    ) -> None:
        self.rt = rt
        self.events = rt.events
        self.artifacts = artifacts
        # events this supervisor emits are scoped to the owning user —
        # see OrchestratorService.owner
        self.owner = owner
        # tier-1 demotion: node subprocesses spawn as this OS account
        # (hub/spawn.demote_exec — never undemoted on a shared box).
        # runas_required = the owner has NO bound OS account on a
        # multi-user host and the admin hasn't opted in — casts refuse.
        self.runas = runas
        self.runas_required = runas_required
        self.flags = flags or OrchestratorFlags()
        self.backend = backend or LocalSubprocessBackend(
            stop_grace_s=self.flags.stop_grace_s)
        self.bus = bus
        # injected by OrchestratorService — the blueprint family needs
        # to compile body runbooks at dispatch; tests may stub
        self.compiler = None
        self.body_compiler = None
        # injected by OrchestratorService — the router's 'llm' strategy.
        # Callable(request: dict) -> dict; kept out of __init__ args so
        # the app layer wires it (the model client lives in app/agent
        # and must not be an orchestrator import).
        self.decide_fn = None
        # injected by OrchestratorService — the notebook's ai_parse
        # hooks. fire_agent(agent_ref, payload) dispatches the run;
        # agent_feed(run_id, after) reads the routine run's status +
        # new assistant replies so the node can wait on it and mirror
        # its output. Same injection pattern as decide_fn (routines
        # live in app/agent).
        self.fire_agent = None
        self.agent_feed = None

        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._sem: asyncio.Semaphore | None = None
        self._live: dict[str, dict[str, Any]] = {}   # run_id → {task, cancel, plan, buffers}
        self._reg_lock = threading.Lock()

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return

        def runner() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._sem = asyncio.Semaphore(self.flags.max_parallel_nodes)
            self._loop = loop
            loop.run_forever()

        self._thread = threading.Thread(
            target=runner, name="sorcery-orchestrator", daemon=True)
        self._thread.start()
        deadline = time.monotonic() + 5
        while self._loop is None:
            if time.monotonic() > deadline:
                raise RuntimeError("orchestrator loop failed to start")
            threading.Event().wait(0.005)

    def shutdown(self) -> None:
        if self._loop:
            for rid in list(self._live):
                self.stop(rid)
            # wait for the run loops to actually unwind — stopping the
            # loop first would strand the cancellations mid-flight and
            # orphan node subprocesses
            with self._reg_lock:
                futs = [e.get("task") for e in self._live.values()]
            deadline = time.monotonic() + self.flags.stop_grace_s + 10
            for f in futs:
                if f is None:
                    continue
                try:
                    f.result(timeout=max(0.05, deadline - time.monotonic()))
                except Exception:
                    pass
            self._loop.call_soon_threadsafe(self._loop.stop)
        if self._thread:
            self._thread.join(timeout=10)

    def _submit(self, coro) -> "asyncio.Future":
        if self._loop is None:
            raise RuntimeError("orchestrator not started")
        return asyncio.run_coroutine_threadsafe(coro, self._loop)

    # -- public API (sync) --------------------------------------------------

    def _require_bound(self) -> None:
        """Server-tier safety gate: node subprocesses run as the run
        owner's OS account, so an owner with NO bound account would
        execute as the backend uid — readable access to every user's
        data. Refuse the cast; an admin binds the account or opts in
        via config.json {"orchestrator": {"allow_unbound": true}}."""
        if self.runas_required:
            raise OrchestratorError(
                "runs require a bound OS account on this server — ask "
                "an admin to bind one (or set "
                "orchestrator.allow_unbound)")

    def cast(
        self,
        plan: ExecutionPlan,
        runbook_path: str,
        *,
        trigger_kind: str = "manual",
        trigger_detail: str = "full",
        pins: dict[str, Any] | None = None,
        resume_from: str | list[str] | None = None,
        ws_root: str | None = None,
        full_plan: "ExecutionPlan | None" = None,
        origin: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Whole-plan run — the canvas Run button. `resume_from` is an
        ordered ancestor chain ([parent, grandparent, …, root]); input
        resolution walks it nearest-first. A bare run id is a chain of
        length 1."""
        self._require_bound()
        if not plan.ok:
            raise ValueError(f"plan has errors: {[e['message'] for e in plan.errors]}")
        # sigs cover the FULL canvas (full_plan), not the sub-plan —
        # a later solo cast of any node can cone-match against them
        fp = full_plan or plan
        run = self.rt.open_run(
            runbook_path, plan.plan_hash,
            trigger_kind=trigger_kind, trigger_detail=trigger_detail,
            flags_snapshot=plan.flags_snapshot,
            node_ids=[{
                "id": n.id, "title": n.title, "kind": n.kind,
                "language": n.language, "origin_file": n.origin_file,
            } for n in plan.nodes],
            node_sigs={n.id: node_sig(n, fp.edges) for n in fp.nodes},
        )
        run_id = run["id"]
        if isinstance(resume_from, str):
            resume_chain = [resume_from] if resume_from else []
        else:
            resume_chain = [r for r in (resume_from or []) if r]
        # durable: a child run's chain = [this run] + this chain —
        # cast_from/the controller read it back, they don't rebuild it
        if resume_chain:
            self.rt.set_state(run_id, "resume_chain", resume_chain)
        with self._reg_lock:
            self._live[run_id] = {
                "cancel": threading.Event(),
                "pins": pins or {},
                "resume_from": resume_chain,
                # file builtins confine their paths under this root;
                # None (embedded/test) leaves them unconstrained
                "ws_root": ws_root,
                # nodes see this via SORCERY_RUNBOOK*/SORCERY_WS_ROOT —
                # deliverables must target the project, not __work__
                "runbook_path": runbook_path,
                "buffers": {},
                # blueprint family runtime state (§2)
                # node_id → chosen out-port (gate/router activations)
                "activations": {},
                # gate_id → asyncio.Event — same-process wake; the DB
                # poll in the gate coroutine is the durable backstop
                "gate_wakes": {},
                # node ids currently 'waiting' — the run shows 'paused'
                # only when every live node waits on a human
                "waiting_nodes": set(),
                # nested blueprint dispatch depth (loop/body recursion)
                # (abs_path, sha) → compiled body ExecutionPlan
                "body_cache": {},
                # resolved .nbk paths already initialized this run —
                # 'replace' truncates once, never per writer (D4)
                "nbk_init": set(),
                # sub-plans lose their sibling nodes — body-source
                # lookups (loop ← blueprint params) need the full plan
                "full_plan": full_plan or plan,
                # routine lineage — run.finished echoes it so hook
                # chains depth-cap and self-exclude
                "origin": origin,
            }
        fut = self._submit(self._run_loop(run_id, plan))
        with self._reg_lock:
            # a fast run can complete before this lands — only record
            # the task if the entry is still registered (a KeyError
            # here used to surface as a spurious 500 on cast)
            live = self._live.get(run_id)
            if live is not None:
                live["task"] = fut
        self._publish("run.cast", {"run_id": run_id, "runbook": runbook_path})
        # campaign hook — an optimize-mode router in the plan births a
        # campaign rooted at this run (controller validates internally;
        # a hook failure must not sink the cast)
        hook = getattr(self, "on_cast", None)
        if hook is not None:
            try:
                hook(plan, run, runbook_path, trigger_detail)
            except Exception:
                self.events.append(
                    run_id, "log",
                    payload={"stream": "stderr",
                             "text": "[campaign] on_cast hook failed"})
        node_part = (trigger_detail[5:] if trigger_detail.startswith("node:")
                     else "")
        node_title = (plan.node(node_part).title
                      if node_part and plan.node(node_part) else "")
        self._notify(run_id, create=True,
                     title=Path(runbook_path).name,
                     body=(f"Node run — {node_title}" if node_title
                           else "Run started"),
                     status="running", progress=0.0,
                     data={"run_id": run_id, "runbook": runbook_path,
                           "trigger": trigger_detail})
        return self.rt.get_run(run_id) or run

    def cast_node(
        self, plan: ExecutionPlan, node_id: str, runbook_path: str,
        *, pins: dict[str, Any] | None = None,
        resume_from: str | list[str] | None = None,
        ws_root: str | None = None,
        trigger_kind: str = "manual",
    ) -> dict[str, Any]:
        """Single-node run — the per-node ▶ button. Inputs resolve from
        pins, then same-plan-hash prior artifacts (reuse), else defaults.
        `resume_from` may be an explicit ancestor chain ([parent, …]) —
        the controller passes the campaign lineage; omitting it falls
        back to find_resumable's single best match."""
        self._require_bound()
        target = plan.node(node_id)
        if target is None:
            raise ValueError(f"no node {node_id!r} in plan")
        # sys:* nodes are inline builtins — "run" is instant and they
        # need no subprocess, so the transitive closure of sys:*
        # ancestors rides along with the target instead of needing a
        # prior run. Without this a solo cast of a viewer finds no
        # upstream artifact for its Structure/Track nodes; and bundling
        # only DIRECT sys:data feeders still drops a `file → structure.
        # file_path` edge one hop upstream (the structure re-emits its
        # typed, usually empty, path and the viewer gets nothing).
        bundle: dict[str, PlanNode] = {}
        queue = [target]
        while queue:
            cur = queue.pop()
            for frm, to in plan.edges:
                if to.split(".", 1)[0] != cur.id:
                    continue
                src = plan.node(frm.split(".", 1)[0])
                # inline builtins only — a sys:script:* ancestor is a
                # real subprocess; a solo cast must not re-execute it
                # (its artifacts come from a prior run via find_upstream)
                if (src is not None and src.id not in bundle
                        and src.id != node_id
                        and (src.ref.startswith(
                             ("sys:data:", "sys:file:", "sys:io:",
                              "sys:view:"))
                             # a Blueprint upstream is a definition —
                             # it rides along so its params survive
                             # into the sub-plan
                             or src.ref == "sys:blueprint:runbook")):
                    bundle[src.id] = src
                    queue.append(src)
        # deps inside the sub-plan only — an upstream that isn't bundled
        # (script nodes; artifacts of a prior run resolve via
        # find_upstream/resume) must not become a dep the dispatch loop
        # waits on forever
        included = {*bundle, node_id}
        # Kahn layers — a file→structure→viewer chain needs the file
        # node's artifact committed before the structure runs
        preds, levels = _subplan_levels(plan, included)
        sub = tuple(
            replace(bundle[nid] if nid != node_id else target,
                    deps=tuple(sorted(preds[nid])))
            for lvl in levels for nid in lvl
        )
        # resume keys on the target's upstream CONE, not the whole
        # plan_hash — editing the node itself (e.g. a gate's rules) or
        # a downstream sibling must not strand the upstream artifacts
        # this run reuses
        cone = upstream_cone(plan, node_id)
        chain = resume_from
        if chain is None:
            resume = self.rt.find_resumable(
                runbook_path, plan.plan_hash,
                cone_sigs={u: node_sig(src, plan.edges)
                           for u in cone
                           if (src := plan.node(u)) is not None})
            chain = resume["id"] if resume else None
        return self.cast(
            plan.__class__(
                **{**plan.__dict__, "nodes": sub,
                   "order": tuple(nid for lvl in levels for nid in lvl),
                   "levels": tuple(levels)}),
            runbook_path, trigger_kind=trigger_kind,
            trigger_detail=f"node:{node_id}",
            pins=pins, resume_from=chain,
            ws_root=ws_root, full_plan=plan,
        )

    def cast_from(
        self,
        plan: ExecutionPlan,
        node_id: str,
        runbook_path: str,
        *,
        pins: dict[str, Any] | None = None,
        resume_from: str | list[str] | None = None,
        ws_root: str | None = None,
        link_to_campaign: bool = True,
        trigger_kind: str = "manual",
    ) -> dict[str, Any]:
        """Re-run `from` a node — descendants(node_id) ∪ {node_id} as
        the sub-plan (ROUTER_AND_OPTIMIZER §8). The mirror image of
        cast_node: inputs crossing the cone boundary resolve through
        the ancestor chain, overrides arrive as `pins`, and
        `trigger_detail="from:<id>"` marks the child run.

        `link_to_campaign`: when the chain's head run is a campaign
        member, register this child in that campaign's tree — a manual
        'Branch from here' otherwise leaves a search-strategy router
        with no campaign row ("this run isn't in a campaign"). The
        controller passes False: it pre-reserves a pending_* row via
        campaign_reserve before casting, so the seat already exists."""
        self._require_bound()
        target = plan.node(node_id)
        if target is None:
            raise ValueError(f"no node {node_id!r} in plan")
        D = downstream_cone(plan, node_id) | {node_id}
        preds, levels = _subplan_levels(plan, D)
        by_id = {n.id: n for n in plan.nodes}
        sub = tuple(
            replace(by_id[nid], deps=tuple(sorted(preds[nid])))
            for lvl in levels for nid in lvl
        )
        # the controller knows the exact parent — pass the chain
        # explicitly; a bare caller (branch-from-here) falls back to
        # cone-sig matching on from_node's upstream
        chain = resume_from
        if chain is None:
            cone = upstream_cone(plan, node_id)
            resume = self.rt.find_resumable(
                runbook_path, plan.plan_hash,
                cone_sigs={u: node_sig(src, plan.edges)
                           for u in cone
                           if (src := plan.node(u)) is not None})
            chain = resume["id"] if resume else None
        run = self.cast(
            plan.__class__(
                **{**plan.__dict__, "nodes": sub,
                   "order": tuple(nid for lvl in levels for nid in lvl),
                   "levels": tuple(levels)}),
            runbook_path, trigger_kind=trigger_kind,
            trigger_detail=f"from:{node_id}",
            pins=pins, resume_from=chain,
            ws_root=ws_root, full_plan=plan,
        )
        # a manual 'Branch from here' (campaign view) resumes through an
        # ancestor chain — when the chain's head is a campaign member
        # the child belongs to the same tree. Register it WITHOUT going
        # through campaign_reserve (manual branches don't spend budget)
        # so an optimize/search router downstream finds its
        # campaign_run row instead of dying with "this run isn't in a
        # campaign". A converged campaign still won't spawn from its
        # rerun_request — the controller checks status first.
        heads = chain if isinstance(chain, list) else ([chain] if chain else [])
        parent = next(
            (str(h) for h in heads if not str(h).startswith("pending_")),
            None)
        crow = (self.rt.campaign_run_for(parent)
                if parent and link_to_campaign else None)
        if crow is not None:
            self.rt.campaign_run_add(
                crow["campaign_id"], run["id"],
                parent_run_id=parent,
                depth=int(crow["depth"]) + 1,
                iteration=int(crow["iteration"]) + 1,
                from_node=node_id,
                delta={"kind": "manual",
                       "changes": [
                           {"target": f"{nn}.{pp}", "to": vv}
                           for nn, ports in (pins or {}).items()
                           for pp, vv in (ports or {}).items()],
                       "reason": "branch from campaign view"},
                decided_by="user:branch")
        return run

    def is_live(self, run_id: str) -> bool:
        """In-flight on this supervisor — a live run must not be
        deleted: its dispatchers would keep writing events/transitions
        into rows that no longer exist."""
        with self._reg_lock:
            return run_id in self._live

    def stop(self, run_id: str) -> dict[str, Any]:
        """Idempotent — stopping a finished run returns its final state."""
        run = self.rt.get_run(run_id)
        if not run:
            raise KeyError(f"no run {run_id}")
        if run["status"] not in ("completed", "failed", "cancelled"):
            with self._reg_lock:
                entry = self._live.get(run_id)
            if entry:
                entry["cancel"].set()
            else:
                # not live (e.g. recovered row) — mark directly; 'waiting'
                # nodes are live too — a gate-waiting node on a dead run
                # must not sit pending forever
                for nr in self.rt.node_runs(run_id):
                    if nr["status"] in ("queued", "running", "waiting"):
                        self.rt.transition_node(run_id, nr["node_id"], "cancelled")
                self.rt.transition_run(run_id, "cancelled")
        self._publish("run.stop", {"run_id": run_id})
        return self.rt.get_run(run_id) or run

    def set_log_live(self, run_id: str, node_id: str, live: bool) -> None:
        """Canvas collapse toggle → stream chunks vs count ticks. The
        preference lands on the run entry first so it still applies when
        the node hasn't dispatched yet (buffer created later reads it)."""
        with self._reg_lock:
            entry = self._live.get(run_id)
        if entry is None:
            return
        entry.setdefault("live_nodes", {})[node_id] = live
        buf = entry.get("buffers", {}).get(node_id)
        if buf:
            buf.set_live(live)

    def _env_artifact_value(self, path: str) -> str:
        """Bash/R env bindings for an upstream artifact: small JSON
        passes its VALUE (the python wrapper's contract — `echo $VAR`
        prints the value, not a temp path); big or non-JSON stays a
        path so bytes never cross the control plane."""
        try:
            p = Path(path)
            if p.stat().st_size > self.flags.max_inline_bytes:
                return path
            v = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return path
        return v if isinstance(v, str) else json.dumps(v, default=str)

    def status(self, run_id: str) -> dict[str, Any]:
        return self.rt.run_aggregate(run_id)

    # -- the dispatch loop --------------------------------------------------

    async def _run_loop(self, run_id: str, plan: ExecutionPlan) -> None:
        with self._reg_lock:
            entry = self._live.get(run_id, {})
        cancel: threading.Event = entry.get("cancel") or threading.Event()

        try:
            self.rt.transition_run(run_id, "running")
        except Exception:
            pass

        state: dict[str, str] = {}
        for n in plan.nodes:
            state[n.id] = "queued"

        handles: dict[str, JobHandle] = {}
        tasks: dict[str, asyncio.Task] = {}
        attempts: dict[str, int] = {}
        failed = False
        abort = False
        sequential = plan.execution_mode == "sequential"
        by_id = {n.id: n for n in plan.nodes}

        def ready() -> list[PlanNode]:
            out = []
            # topo order — a sequential run goes strictly one-by-one in
            # dependency order; dag mode ignores position anyway. Ready =
            # every dep TERMINAL (any flavor) — the node's `when` decides
            # whether a failed dep means skip or run.
            for nid in plan.order:
                n = by_id[nid]
                if state[n.id] != "queued" or n.id in tasks:
                    continue
                if all(state.get(d) in NODE_TERMINAL for d in n.deps):
                    out.append(n)
            return out

        try:
            while True:
                if cancel.is_set():
                    break
                progressed = False
                # sequential: while a node is in flight nothing else may
                # dispatch — the wait timeout rescans ready() every 0.2s
                # and would sneak the next node in otherwise
                for n in (ready() if not (sequential and tasks) else []):
                    # `when` = trigger condition over dep outcomes:
                    #   on_success (default) — every dep completed
                    #   on_failure           — at least one dep failed
                    #   always / all_done    — deps settled either way
                    #   never / false        — permanently skipped
                    bad_deps = [
                        d for d in n.deps
                        if state.get(d) in ("failed", "cancelled", "skipped")
                    ]
                    when = str(
                        (n.policy or {}).get("when") or "on_success").lower()
                    skip = (
                        when in ("never", "none", "false")
                        or (when in ("on_failure", "on_failed")
                            and not bad_deps)
                        or (when not in ("always", "all_done",
                                         "on_failure", "on_failed")
                            and bool(bad_deps))
                    )
                    if skip:
                        state[n.id] = "skipped"
                        self.rt.transition_node(run_id, n.id, "skipped")
                        progressed = True
                        continue
                    tasks[n.id] = asyncio.create_task(
                        self._dispatch(run_id, n, plan, entry, attempts))
                    progressed = True
                    if sequential:
                        break
                if tasks:
                    done, _ = await asyncio.wait(
                        [t for t in tasks.values()],
                        return_when=asyncio.FIRST_COMPLETED,
                        timeout=0.2,
                    )
                    for t in done:
                        nid = next(k for k, v in tasks.items() if v is t)
                        del tasks[nid]
                        try:
                            state[nid] = t.result()
                        except Exception as e:
                            state[nid] = "failed"
                            self._fail_node(run_id, n=next(
                                x for x in plan.nodes if x.id == nid), exc=e)
                        if state[nid] == "queued":
                            continue       # retry re-queue — not a failure
                        if state[nid] == "failed":
                            pol = self._policy(plan, nid)
                            if pol != "optional":
                                failed = True
                            # the node's own on_fail decides whether the
                            # run aborts — the global default only fills
                            # in when the node doesn't say
                            if pol in ("fail_fast", ""):
                                abort = True
                elif not progressed:
                    # nothing running AND nothing dispatchable — done.
                    # (never break just because a wait batch emptied:
                    # dependents unlocked by that batch rescan ready()
                    # on the next pass — the diamond-tail bug)
                    break
                if abort:
                    # dependents of a failure are 'skipped' (upstream
                    # produced nothing); unrelated queued nodes are
                    # 'cancelled' (the run aborted before they could).
                    # In-flight tasks (state still 'queued' in the map
                    # but present in tasks) are NOT swept — killing a
                    # live node row under its running attempt was the
                    # queued-map aliasing bug.
                    for n in plan.nodes:
                        if state[n.id] == "queued" and n.id not in tasks:
                            # nodes whose `when` embraces failure
                            # (always/all_done/on_failure — recorders,
                            # error handlers) stay queued and dispatch
                            # on the next ready() pass under their own
                            # condition; sweeping them here would break
                            # the `when` contract the author declared
                            w = str((n.policy or {}).get("when")
                                    or "on_success").lower()
                            if w in ("always", "all_done",
                                     "on_failure", "on_failed"):
                                continue
                            dep_failed = any(
                                state.get(d) in ("failed", "cancelled",
                                                 "skipped")
                                for d in n.deps)
                            to = "skipped" if dep_failed else "cancelled"
                            state[n.id] = to
                            self.rt.transition_node(run_id, n.id, to)
        finally:
            if cancel.is_set():
                for t in tasks.values():
                    t.cancel()
                if tasks:
                    # let the cancellations land — the dispatch cleanup
                    # is what kills the process groups; gathering here
                    # is what makes Stop actually stop subprocesses
                    with suppress(Exception):
                        await asyncio.wait_for(
                            asyncio.gather(*tasks.values(),
                                           return_exceptions=True),
                            timeout=self.flags.stop_grace_s + 10)
                for n in plan.nodes:
                    if state.get(n.id) == "queued":
                        self.rt.transition_node(run_id, n.id, "cancelled")
                try:
                    self.rt.transition_run(run_id, "cancelled")
                except Exception:
                    pass
            else:
                # a node still 'queued' here was never dispatchable —
                # record 'skipped', not a dangling queued row
                for n in plan.nodes:
                    if state.get(n.id) == "queued":
                        state[n.id] = "skipped"
                        with suppress(Exception):
                            self.rt.transition_node(run_id, n.id, "skipped")
                final = "failed" if failed else "completed"
                # a failed run must SAY why — lift the first failed
                # node's headline onto the run row so the canvas's
                # problems popover (and any 'run.error' reader) can
                # show the cause without digging into per-node logs
                run_err = None
                if failed:
                    nr = next(
                        (r for r in self.rt.node_runs(run_id)
                         if r.get("status") == "failed"
                         and r.get("error")),
                        None)
                    if nr:
                        e = nr["error"]
                        head = (e.get("headline") if isinstance(e, dict)
                                else str(e)) or f"{nr['node_id']} failed"
                        run_err = {"node_id": nr["node_id"],
                                   "headline": head}
                try:
                    self.rt.transition_run(run_id, final, error=run_err)
                except Exception:
                    pass
            with self._reg_lock:
                done_entry = self._live.pop(run_id, None)
            if done_entry is not None:
                done_entry["done"] = True      # releases the cancel bridge
            _fin_run = self.rt.get_run(run_id) or {}
            self._publish("run.finished",
                          {"run_id": run_id,
                           "status": _fin_run.get("status"),
                           "plan_id": _fin_run.get("plan_hash"),
                           "name": _fin_run.get("name")
                           or _fin_run.get("runbook_path"),
                           "origin": (done_entry or {}).get("origin")})
            self._notify_finished(run_id)

    def _policy(self, plan: ExecutionPlan, node_id: str) -> str:
        n = plan.node(node_id)
        v = (n.policy or {}).get("on_fail") if n else None
        return str(v or self.flags.default_policy)

    # -- node execution ------------------------------------------------------

    # refs that schedule or observe other nodes — they hold no worker
    # slot, so they bypass _sem (a campaign blueprint holding a permit
    # while its iterations need one deadlocks at xargs ≥
    # max_parallel_nodes)
    _ORCH_REF_PREFIXES = ("sys:blueprint:", "sys:agent:")

    async def _dispatch(self, run_id: str, n: PlanNode, plan: ExecutionPlan,
                        entry: dict, attempts: dict[str, int],
                        *, scope_path: str = "",
                        injected: dict | None = None) -> str:
        if n.ref.startswith(self._ORCH_REF_PREFIXES):
            return await self._dispatch_inner(
                run_id, n, plan, entry, attempts,
                scope_path=scope_path, injected=injected)
        assert self._sem is not None
        async with self._sem:
            return await self._dispatch_inner(
                run_id, n, plan, entry, attempts,
                scope_path=scope_path, injected=injected)

    async def _dispatch_inner(self, run_id: str, n: PlanNode,
                              plan: ExecutionPlan,
                              entry: dict, attempts: dict[str, int],
                              *, scope_path: str = "",
                              injected: dict | None = None) -> str:
        # per-port activation — a gate/router's non-chosen branches
        # are dead edges; the node skips if a required port or its
        # entire feed is dead (join-over-branches stays alive while
        # ANY edge into a port survives)
        if self._activation_skip(n, plan, entry,
                                 scope_path=scope_path):
            self.rt.transition_node(run_id, n.id, "skipped",
                                    scope_path=scope_path)
            return "skipped"
        attempt = attempts.get(n.id, 1)
        if entry["cancel"].is_set():
            self.rt.transition_node(run_id, n.id, "cancelled",
                                    attempt=attempt, scope_path=scope_path)
            return "cancelled"
        try:
            self.rt.transition_node(run_id, n.id, "running",
                                    attempt=attempt, scope_path=scope_path)
        except Exception:
            return "skipped"
        self._record_node_env(run_id, n, entry, attempt,
                              scope_path=scope_path)
        self._publish("node.running", {"run_id": run_id, "node": n.id,
                                       "scope": scope_path})
        try:
            if n.ref.startswith(self._ORCH_REF_PREFIXES):
                result = await self._exec_orchestration(
                    run_id, n, plan, entry, scope_path, injected)
            elif n.ref.startswith(("sys:data:", "sys:file:", "sys:io:",
                                  "sys:view:", "sys:chem:")):
                result = await self._exec_builtin(
                    run_id, n, plan, entry, scope_path=scope_path,
                    injected=injected)
            else:
                result = await self._exec_subprocess(
                    run_id, n, plan, entry, attempt, scope_path=scope_path,
                    injected=injected)
        except asyncio.CancelledError:
            self.rt.transition_node(run_id, n.id, "cancelled",
                                    attempt=attempt, scope_path=scope_path)
            return "cancelled"
        except Exception as e:
            self._fail_node(run_id, n=n, exc=e, attempt=attempt,
                            scope_path=scope_path)
            result = "failed"
        # retry: failure re-queues on a FRESH attempt row — the
        # failed attempt keeps its row + error as history, and the
        # re-queue emits a queued event so the UI shows the retry
        if result == "failed" and not entry["cancel"].is_set():
            max_attempts = 1 + max(
                0, int((n.policy or {}).get("retry") or 0))
            if attempt < max_attempts:
                attempts[n.id] = attempt + 1
                self.rt.transition_node(run_id, n.id, "queued",
                                        attempt=attempt + 1,
                                        scope_path=scope_path)
                return "queued"
        self.rt.transition_node(run_id, n.id, result, attempt=attempt,
                                scope_path=scope_path)
        if not scope_path:
            self._notify_progress(run_id)
        return result

    def _record_node_env(self, run_id: str, n: PlanNode, entry: dict,
                         attempt: int, *, scope_path: str = "") -> None:
        """Per-attempt reproducibility facts (PROVENANCE_GRAPH §2).
        `deterministic` is declared on the node (policy or params);
        a declared `seed` upgrades unknown → seeded. Runtime strings
        stay coarse — 'python 3.12.x' / 'bash' / 'in-process' — until
        container digests exist."""
        pins = entry.get("pins", {}).get(n.id) or {}
        seed = pins.get("__seed", n.params.get("seed", n.env.get("seed")))
        det = (n.policy or {}).get("deterministic",
                                  n.params.get("deterministic"))
        if det not in ("yes", "seeded", "no", "unknown"):
            det = "seeded" if seed is not None else "unknown"
        if n.ref.startswith(self._ORCH_REF_PREFIXES) or n.ref.startswith(
                ("sys:data:", "sys:file:", "sys:io:", "sys:view:",
                 "sys:chem:")):
            runtime = "in-process"
        elif n.language == "python" or (not n.language
                                        and n.kind == "script"):
            runtime = f"python {platform.python_version()}"
        elif n.language:
            runtime = n.language
        else:
            runtime = "in-process"
        model = n.params.get("model", n.params.get("model_version"))
        self.rt.record_node_env(
            run_id, n.id, scope_path=scope_path, attempt=attempt,
            deterministic=det,
            seed=None if seed is None else str(seed),
            runtime=runtime,
            pack_digest=n.via_blueprint or None,
            model_version=None if model is None else str(model),
            host=socket.gethostname())

    def _activation_skip(self, n: PlanNode, plan: ExecutionPlan,
                         entry: dict, *, scope_path: str = "") -> bool:
        """Dead-edge evaluation (D3). An edge is dead when its source
        has a recorded activation choosing a DIFFERENT out-port. A port
        dies when all edges into it are dead. The node skips when a
        required port died, or when every edge feeding it is dead.
        Activations are keyed node:scope — parallel loop iterations
        deciding differently must not leak into each other."""
        acts = entry.get("activations") or {}
        if not acts:
            return False
        by_port: dict[str, list[tuple[str, str]]] = {}
        for frm, to in plan.edges:
            dn, dp = to.split(".", 1) if "." in to else (to, "")
            if dn != n.id:
                continue
            sn, sp = frm.split(".", 1) if "." in frm else (frm, "")
            by_port.setdefault(dp, []).append((sn, sp))
        if not by_port:
            return False
        ports = {p.id: p for p in n.in_ports}
        live_feed = False
        for pid, edges in by_port.items():
            dead = all(
                self._edge_dead(sn, sp, acts, scope_path, plan)
                for sn, sp in edges)
            if not dead:
                live_feed = True
            else:
                p = ports.get(pid)
                if p is not None and p.required:
                    return True
        return not live_feed

    @staticmethod
    def _selectable_ports(sn: PlanNode | None) -> set[str] | None:
        """Out-ports an activation verdict can actually select. Meta
        ports (gate `feedback`, router `decision`) are never verdict
        values, so edges from them must never die — otherwise a node
        wired to them would be skipped unconditionally."""
        if sn is None:
            return None
        if sn.ref == "sys:blueprint:gate":
            return {"approved", "rejected"}
        if sn.ref == "sys:agent:router":
            ids = {route_port_id(r["name"])
                   for r in (sn.params.get("routes") or [])
                   if isinstance(r, dict) and r.get("name")}
            return ids | {"rerun", "stop"}
        return None

    def _edge_dead(self, sn_id: str, sp: str, acts: dict,
                   scope_path: str, plan: ExecutionPlan) -> bool:
        key = f"{sn_id}:{scope_path}"
        if key not in acts or acts[key] == sp:
            return False
        selectable = self._selectable_ports(plan.node(sn_id))
        # unknown source or a non-selectable (meta) port → can't be
        # dead; a verdict never names it
        return selectable is not None and sp in selectable

    # -- scoped sub-runs (loop iterations, blueprint bodies) ------------

    async def _run_scope(self, run_id: str, plan: ExecutionPlan,
                         scope_path: str, entry: dict, *,
                         injected: dict | None = None,
                         early_abort=None) -> dict[str, str]:
        """Run a sub-plan's nodes under `scope_path` — same dispatch
        machinery and 'when' semantics as _run_loop, but statuses live
        in a per-scope map, rows carry scope_path, and nothing touches
        run-level transitions. Returns {node_id: terminal status}.

        `early_abort` — optional callable consulted after each node
        lands; a truthy return breaks the dispatch loop immediately
        (in-flight work is cancelled, queued nodes mark 'skipped').
        The Blueprint campaign passes the reject-rule gate here so a
        cheap veto skips the expensive scorers behind it."""
        cancel: threading.Event = entry["cancel"]
        state = {n.id: "queued" for n in plan.nodes}
        tasks: dict[str, asyncio.Task] = {}
        attempts: dict[str, int] = {}
        by_id = {n.id: n for n in plan.nodes}
        abort = False
        aborted: str | None = None
        sequential = plan.execution_mode == "sequential"

        def ready() -> list[PlanNode]:
            return [n for nid in plan.order if (n := by_id.get(nid))
                    and state[n.id] == "queued" and n.id not in tasks
                    and all(state.get(d) in NODE_TERMINAL
                            for d in n.deps)]

        try:
            while True:
                if cancel.is_set():
                    break
                progressed = False
                for n in (ready()
                          if not (sequential and tasks) else []):
                    bad_deps = [
                        d for d in n.deps
                        if state.get(d) in ("failed", "cancelled",
                                            "skipped")
                    ]
                    when = str(
                        (n.policy or {}).get("when") or "on_success"
                    ).lower()
                    skip = (
                        when in ("never", "none", "false")
                        or (when in ("on_failure", "on_failed")
                            and not bad_deps)
                        or (when not in ("always", "all_done",
                                         "on_failure", "on_failed")
                            and bool(bad_deps))
                    )
                    if skip:
                        state[n.id] = "skipped"
                        self.rt.transition_node(
                            run_id, n.id, "skipped",
                            scope_path=scope_path)
                        progressed = True
                        continue
                    tasks[n.id] = asyncio.create_task(
                        self._dispatch(run_id, n, plan, entry, attempts,
                                       scope_path=scope_path,
                                       injected=injected))
                    progressed = True
                    if sequential:
                        break
                if tasks:
                    done, _ = await asyncio.wait(
                        [t for t in tasks.values()],
                        return_when=asyncio.FIRST_COMPLETED,
                        timeout=0.2,
                    )
                    for t in done:
                        nid = next(k for k, v in tasks.items() if v is t)
                        del tasks[nid]
                        try:
                            state[nid] = t.result()
                        except asyncio.CancelledError:
                            state[nid] = "cancelled"
                            with suppress(Exception):
                                self.rt.transition_node(
                                    run_id, nid, "cancelled",
                                    scope_path=scope_path)
                        except Exception as e:
                            state[nid] = "failed"
                            self._fail_node(run_id, n=by_id[nid], exc=e,
                                            scope_path=scope_path)
                        if state[nid] == "queued":
                            continue  # retry re-queue — not a failure
                        if state[nid] == "failed" and \
                                self._policy(plan, nid) in ("fail_fast",
                                                            ""):
                            abort = True
                    if aborted is None and early_abort is not None:
                        aborted = early_abort()
                elif not progressed:
                    # nothing running AND nothing dispatchable — done.
                    # Never break just because a wait batch emptied: the
                    # dependents that batch unlocked rescan ready() on
                    # the next pass (the diamond-tail bug — _run_loop has
                    # the same rule). Quitting here swept the last node
                    # of a loop body to "skipped" while the loop item
                    # still reported ok.
                    break
                if aborted is not None:
                    break
                if abort:
                    # same contract as _run_loop's abort sweep — nodes
                    # whose `when` embraces failure stay queued and
                    # decide for themselves; everything else settles
                    for x in plan.nodes:
                        if state[x.id] == "queued" and x.id not in tasks:
                            w = str((x.policy or {}).get("when")
                                    or "on_success").lower()
                            if w in ("always", "all_done",
                                     "on_failure", "on_failed"):
                                continue
                            dep_failed = any(
                                state.get(d) in ("failed", "cancelled",
                                                 "skipped")
                                for d in x.deps)
                            to = ("skipped" if dep_failed
                                  else "cancelled")
                            state[x.id] = to
                            self.rt.transition_node(
                                run_id, x.id, to, scope_path=scope_path)
        finally:
            # unwind: in-flight work dies first, then un-run nodes get a
            # terminal row — 'cancelled' for a user stop / killed task,
            # 'skipped' for a scope aborting on a sibling's failure
            for t in tasks.values():
                t.cancel()
            if tasks:
                with suppress(Exception):
                    await asyncio.wait_for(
                        asyncio.gather(*tasks.values(),
                                       return_exceptions=True),
                        timeout=self.flags.stop_grace_s + 10)
            for nid, s in state.items():
                if s == "queued":
                    to = "cancelled" if cancel.is_set() else "skipped"
                    state[nid] = to
                    with suppress(Exception):
                        self.rt.transition_node(
                            run_id, nid, to, scope_path=scope_path)
        return state

    async def _exec_orchestration(self, run_id: str, n: PlanNode,
                                  plan: ExecutionPlan, entry: dict,
                                  scope_path: str,
                                  injected: dict | None = None) -> str:
        if n.ref == "sys:blueprint:runbook":
            return await self._exec_blueprint(run_id, n, plan, entry,
                                              scope_path)
        if n.ref == "sys:blueprint:gate":
            return await self._exec_gate(run_id, n, plan, entry,
                                         scope_path)
        if n.ref == "sys:blueprint:notebook":
            return await self._exec_notebook(run_id, n, plan, entry,
                                             scope_path, injected)
        if n.ref == "sys:agent:router":
            return await self._exec_router(run_id, n, plan, entry,
                                           scope_path)
        raise OrchestratorError(
            f"orchestration ref {n.ref!r} has no executor", 501)

    async def _exec_builtin(self, run_id: str, n: PlanNode,
                            plan: ExecutionPlan, entry: dict,
                            scope_path: str = "",
                            injected: dict | None = None) -> str:
        """sys:* nodes — data literals and file refs execute inline (no
        subprocess): the value IS the artifact."""
        bindings = self._resolve_inputs(run_id, n, plan, entry,
                                        scope_path=scope_path,
                                        injected=injected)

        def bound(port: str) -> Any:
            # bindings carry the {kind, value|path} envelope — unwrap
            v = bindings.get(port)
            if isinstance(v, dict) and v.get("kind") == "inline":
                return v.get("value")
            if isinstance(v, dict) and v.get("kind") == "artifact":
                return {"kind": "artifact", "path": v.get("path")}
            return v

        if n.ref.startswith("sys:data:"):
            # bound() hands an artifact binding back as a {kind:artifact}
            # envelope — a literal carrier re-emits the VALUE, so unwrap
            # inline + JSON artifact bodies to the scalar/dict first
            val = _wired_scalar(bindings.get("value"))
            if val is None:
                val = bound("value")
            if val is None:
                val = n.params.get("value")
            val = _coerce_data_value(n.id, val, n.ref.split(":")[-1])
            # a wired `file_path` socket (Structure/Track) overrides the
            # typed field — the canvas mutes it while linked
            fp = _wired_file_path(bindings, n, plan)
            if fp is not None and isinstance(val, dict):
                val = {**val, "file_path": fp}
            art = self.artifacts.commit_inline(
                run_id, n.id, "value", val, dtype=n.ref.split(":")[-1],
                scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "value", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        if n.ref == "sys:chem:ketcher":
            # value-carrier like sys:data — the exported structure
            # string IS the artifact. A wired `molecule` input wins
            # over the drawn value (the canvas socket-mutes-param
            # convention); _wired_scalar unwraps the binding envelope
            # (inline pin or JSON artifact body) to the string itself.
            val = _wired_scalar(bindings.get("molecule"))
            if val is None or val == "":
                # param pin — overrides landing on `value` bind in
                # _resolve_inputs' param-pin pass
                pv = bound("value")
                val = pv if pv is not None else n.params.get("value", "")
            art = self.artifacts.commit_inline(
                run_id, n.id, "value", val, dtype="molecule",
                scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "value", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        if n.ref.startswith("sys:file:"):
            pv = bound("path")
            path = str(pv if pv is not None else n.params.get("path", ""))
            fp = _confined_ws_path(entry, path)
            if not path or not fp.exists():
                raise FileNotFoundError(f"file node input path missing: {path!r}")
            dest = self.artifacts.path(run_id, n.id, "file", scope_path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            import shutil
            tmp = dest.with_suffix(".tmp")
            shutil.copy2(fp, tmp)
            art = self.artifacts.commit(run_id, n.id, "file", tmp,
                                        dtype=f"file:{path.rsplit('.', 1)[-1]}",
                                        scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "file", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        if n.ref == "sys:io:write":
            data = bound("data")
            out_path = _confined_ws_path(
                entry, str(n.params.get("path") or "output.txt"))
            out_path.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(data, dict) and data.get("kind") == "artifact":
                import shutil
                shutil.copy2(str(data["path"]), out_path)
            else:
                # unwrap the {kind: inline, value} envelope — the file
                # should carry the VALUE, not the binding dict's repr
                if isinstance(data, dict):
                    data = data.get("value")
                out_path.write_text(
                    data if isinstance(data, str)
                    else json.dumps(data, default=str),
                    encoding="utf-8")
            return "completed"
        if n.ref == "sys:view:ngl":
            # viewer knobs are sockets now — a wired String wins over
            # the (legacy) param
            eff = dict(n.params)
            v = _wired_scalar(bindings.get("title"))
            if v is not None:
                eff["title"] = v
            spec = _ngl_scene(
                _spec_values(bound("structures"), self.artifacts.root),
                eff)
            # auto-annotations — when the structures themselves carry a
            # ligand (own file, or a resname inside the protein) the
            # viewer runs the ProLIF fingerprint inline, in the node's
            # env, and folds the result into the scene spec
            ann, err = await self._prolif_annotations(
                run_id, n, spec["structures"], eff, scope_path, entry)
            if ann is not None:
                spec["annotations"] = ann
            elif err:
                # degrade, don't fail — the scene still renders, the
                # viewer surfaces the note on the diagram card
                spec["annotations_error"] = err
            art = self.artifacts.commit_inline(
                run_id, n.id, "scene", spec, dtype="view:ngl",
                scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "scene", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        if n.ref == "sys:view:spatial":
            spec = _spatial_view(
                _spec_values(bound("file"), self.artifacts.root),
                n.params)
            # a sys:file:* edge carries an artifact-store path the
            # workspace-confined /api/spatial/prepare can never read —
            # recover the source's workspace-relative path instead
            fp = _wired_file_path(bindings, n, plan, "file")
            if fp:
                spec["file"] = fp
            art = self.artifacts.commit_inline(
                run_id, n.id, "view", spec, dtype="view:spatial",
                scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "view", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        if n.ref == "sys:view:higlass":
            spec = _higlass_viewconf(
                _spec_values(bound("tracks"), self.artifacts.root),
                n.params, entry)
            art = self.artifacts.commit_inline(
                run_id, n.id, "viewconf", spec, dtype="view:higlass",
                scope_path=scope_path)
            self.events.append(run_id, "artifact", node_id=n.id,
                               scope_path=scope_path, payload={"port": "viewconf", "path": art["path"],
                                        "bytes": art["bytes"], "dtype": art["dtype"]})
            return "completed"
        return "completed"

    # file_types that are small-molecule poses, not macromolecules —
    # a Structure entry with one of these (or role:"ligand") is the
    # ligand for auto-annotations
    _LIGAND_FTS = {"sdf", "mol", "mol2", "pdbqt"}

    # HETATM resnames that are never the ligand of interest — solvent,
    # ions, crystallization buffers. Everything else (substrates,
    # cofactors, docked poses) is a candidate.
    _NON_LIGAND_HETATM = {
        # water / solvents
        "HOH", "DOD", "WAT", "TIP", "SOL",
        # monoatomic + small ions
        "NA", "K", "CL", "CA", "MG", "MN", "ZN", "FE", "FE2", "CU",
        "CU1", "CO", "NI", "CD", "HG", "BR", "IOD", "F", "CS", "LI",
        "RB", "SR", "BA", "AL", "GA", "AU", "AG", "PT", "PB", "SM",
        "YB", "EU", "TB", "LU", "CR", "MO", "W", "V", "SE", "TL",
        # crystallization agents / buffers
        "SO4", "PO4", "NO3", "NH4", "GOL", "EDO", "DMS", "MPD", "PEG",
        "PGE", "P33", "PG4", "PG5", "PG6", "1PE", "PE4", "PE5", "ACT",
        "ACY", "ACN", "CCS", "BME", "EPE", "MES", "TRS", "TAM", "NHE",
        "CXY", "BO4", "BEF", "FMT", "IMD", "MLI", "POL", "XYL", "BTB",
        "TBU", "TPO", "CIT", "FLC", "IPA", "IOH", "DIO", "BU3", "MRD",
        "B3P", "12P", "ETF", "GYP", "N8E", "OGA", "P6G", "PE8", "PG0",
        "R16", "SPO", "SRT", "UNX", "VO4",
    }

    @staticmethod
    def _detect_ligand_resname(pdb_text: str) -> str | None:
        """Pick the most ligand-like HETATM residue in a PDB — the
        instance with the most atoms that isn't solvent/ion/buffer.
        Pure text scan; no rdkit needed."""
        best: dict[str, int] = {}
        for l in pdb_text.splitlines():
            if not l.startswith("HETATM"):
                continue
            # canonical column 18-20; short/misaligned lines fall back
            # to whitespace fields (serial atom resname chain seq)
            rn = l[17:20].strip().upper()
            if not rn and len(l.split()) > 4:
                rn = l.split()[3].upper()
            if not rn or rn in Orchestrator._NON_LIGAND_HETATM:
                continue
            best[rn] = best.get(rn, 0) + 1
        return max(best, key=best.get) if best else None

    async def _fetch_pdb(self, pdb_id: str, workdir: Path) -> str | None:
        """A pdb_id entry has no file_path — fetch the coordinates into
        the node workdir so the fingerprint has a real file."""
        try:
            import httpx
            url = f"https://files.rcsb.org/download/{pdb_id.upper()}.pdb"
            async with httpx.AsyncClient(timeout=30, follow_redirects=True) as c:
                r = await c.get(url)
            if r.status_code != 200 or "HETATM" not in r.text:
                # .pdb works for X-ray entries; EM/other entries only ship
                # mmCIF — try it before giving up
                async with httpx.AsyncClient(timeout=30, follow_redirects=True) as c:
                    r = await c.get(
                        f"https://files.rcsb.org/download/{pdb_id.upper()}.cif")
            if r.status_code != 200:
                return None
            p = workdir / f"{pdb_id.upper()}.pdb"
            p.write_text(r.text, encoding="utf-8")
            return str(p)
        except Exception:
            return None

    async def _prolif_annotations(
            self, run_id: str, n: PlanNode, entries: list[dict],
            params: dict, scope_path: str, entry: dict
            ) -> tuple[dict | None, str | None]:
        """NGL viewer auto-annotations — find a protein+ligand pair among
        the scene's structures and run the ProLIF fingerprint in the
        node's env. Returns (payload, None) or (None, error note); a
        bare (None, None) means "nothing to annotate".

        Ligand sources, in order: a structure entry marked
        role:"ligand" or typed sdf/mol/mol2/pdbqt; else a
        `ligand_resname` (entry-level, then the viewer's own param); else
        the largest ligand-like HETATM in the protein file — a PDB with a
        docked ligand annotates itself."""
        if str(params.get("interactions") or "auto").strip().lower() \
                in ("off", "0", "false", "no"):
            return None, None
        rt = node_lib.prolif_runtime_src()
        if rt is None:
            return None, None

        protein = ligand = smiles = resname = None
        protein_pdb_id = None
        for e in entries:
            role = str(e.get("role") or "auto").strip().lower()
            ft = str(e.get("file_type") or "").lower()
            is_lig = role == "ligand" or (role != "protein"
                                        and ft in self._LIGAND_FTS)
            fp = str(e.get("file_path") or "").strip()
            pid = str(e.get("pdb_id") or "").strip()
            if is_lig:
                if ligand is None and fp:
                    ligand, smiles = fp, str(e.get("smiles") or "")
            elif protein is None:
                if fp:
                    protein = fp
                elif pid:
                    protein_pdb_id = pid  # fetched below
                if protein or protein_pdb_id:
                    er = str(e.get("ligand_resname") or "").strip()
                    if er:
                        resname = er
        resname = resname or str(params.get("ligand_resname") or ""
                                 ).strip()
        smiles = smiles or str(params.get("smiles") or "").strip()

        if protein is None and protein_pdb_id is None:
            return None, None

        import shutil
        import sys
        scope_seg = _safe_seg(
            scope_path.replace("[", "_").replace("]", ""))
        workdir = (Path(self.artifacts.root) / run_id / "__work__"
                   / scope_seg / n.id.replace("/", "__")) if scope_seg \
            else (Path(self.artifacts.root) / run_id / "__work__"
                  / n.id.replace("/", "__"))
        workdir.mkdir(parents=True, exist_ok=True)
        out_json = workdir / "annotations.json"
        shutil.copy2(rt, workdir / "prolif_runtime.py")

        # pdb_id-only protein → download it; the fingerprint needs a
        # real file on disk (the viewer's rcsb URL never lands locally)
        if protein is None:
            protein = await self._fetch_pdb(protein_pdb_id, workdir)
            if protein is None:
                return None, f"couldn't fetch PDB {protein_pdb_id}"

        # no separate ligand + no explicit resname → detect the largest
        # ligand-like HETATM in the protein file; a bare protein yields
        # None and annotates nothing
        if ligand is None and not resname:
            try:
                resname = self._detect_ligand_resname(
                    Path(protein).read_text())
            except OSError:
                resname = None
        if ligand is None and not resname:
            return None, None

        # the node's env picks the interpreter — the canvas env select
        # lands here via the doc-level pin; bare python degrades to an
        # error note rather than a failed node
        py = str(n.env.get("python") or n.env.get("interpreter")
                 or codegen._python_fallback())
        # _child_env(), NOT os.environ — the interpreter is runbook/
        # pack-controlled, and the backend's full env (API keys, cloud
        # creds) must never reach it
        env = _child_env()
        if entry.get("ws_root"):
            env["SORCERY_WS_ROOT"] = str(entry["ws_root"])
        try:
            argv = [py, str(workdir / "prolif_runtime.py"),
                    protein, ligand or "-", resname or "-",
                    smiles or "-", str(out_json)]
            if self.runas:
                # interpreter is runbook-controlled - it MUST demote
                # with the node; failure here (no OS account, no
                # runuser/sudo) degrades to an error note, never to an
                # undemoted spawn
                argv = demote_exec(argv, self.runas, cwd=workdir)
                geteuid = getattr(os, "geteuid", None)
                if geteuid is not None and geteuid() == 0:
                    import pwd
                    _pw = pwd.getpwnam(self.runas)
                    chown_tree(str(workdir), _pw.pw_uid, _pw.pw_gid)
            proc = await asyncio.create_subprocess_exec(
                *argv,
                cwd=str(workdir), env=env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE)
            _, stderr = await asyncio.wait_for(proc.communicate(), 180)
        except asyncio.TimeoutError:
            return None, "interactions timed out"
        except OSError as e:
            return None, f"interactions env failed: {e}"
        if proc.returncode != 0 or not out_json.exists():
            tail = stderr.decode("utf8", "replace").strip().splitlines()
            msg = tail[-1] if tail else f"exit {proc.returncode}"
            return None, f"interactions: {msg[:300]}"
        try:
            return json.loads(out_json.read_text(encoding="utf-8")), None
        except Exception as e:
            return None, f"interactions payload unreadable: {e}"

    def _cancel_async(self, entry: dict) -> "asyncio.Event":
        """entry['cancel'] (threading.Event) → asyncio.Event, bridged
        once per run by a daemon thread blocked on wait(). Replaces a
        100ms poll per running node — 64 inflight scopes used to wake
        ~640×/s just to check a flag."""
        ev = entry.get("cancel_async")
        if ev is None:
            ev = asyncio.Event()
            entry["cancel_async"] = ev
            loop = asyncio.get_running_loop()
            cancel = entry["cancel"]

            def _bridge() -> None:
                # wake once a second to notice the run ending — a bare
                # cancel.wait() would park this thread forever for every
                # run that is never stopped
                while not cancel.wait(1.0):
                    if entry.get("done"):
                        return
                with suppress(RuntimeError):   # loop already closed
                    loop.call_soon_threadsafe(ev.set)
            threading.Thread(target=_bridge, daemon=True,
                             name="sorcery-cancel-bridge").start()
        return ev

    async def _exec_subprocess(self, run_id: str, n: PlanNode,
                               plan: ExecutionPlan, entry: dict,
                               attempt: int = 1, scope_path: str = "",
                               injected: dict | None = None) -> str:
        # root scope keeps the flat layout (node_logs resolves it);
        # scopes nest under __work__/<scope>/ so iterations can't
        # collide with each other or the root nodes
        if scope_path:
            scope_seg = _safe_seg(
                scope_path.replace("[", "_").replace("]", ""))
            workdir = (Path(self.artifacts.root) / run_id / "__work__"
                       / scope_seg / n.id.replace("/", "__"))
        else:
            scope_seg = ""
            workdir = (Path(self.artifacts.root) / run_id / "__work__"
                       / n.id.replace("/", "__"))
        workdir.mkdir(parents=True, exist_ok=True)

        # the buffer must exist BEFORE dispatch — a codegen/input-resolution
        # failure used to leave stdout.log empty, so the node console showed
        # "no output yet" with the real error only buried in node_runs.error
        log_path = workdir / "stdout.log"
        live = self._node_live(run_id, n.id, entry)
        buf = LogBuffer(
            self.events, run_id, n.id, log_path,
            scope_path=scope_path,
            live=live,
            chunk_bytes=self.flags.log_chunk_bytes,
            max_events=self.flags.log_events_max_per_node,
            flush_ms=self.flags.log_flush_ms,
            tail_lines=self.flags.log_tail_lines,
            on_counters=lambda lines, tail: self.rt.set_log_counters(
                run_id, n.id, lines=lines, last_log=tail[-8192:],
                scope_path=scope_path),
        )
        entry.setdefault("buffers", {})[
            f"{scope_path}/{n.id}" if scope_path else n.id] = buf
        # compile advisories surface in the node's console — the canvas
        # already annotates the edge; the log is where the run shows it
        for w in plan.warnings:
            if not w.get("node_id") or w["node_id"] == n.id:
                buf.write(f"[orchestrator] warning: {w.get('message', '')}\n",
                          stream="stderr")
        try:
            bindings = self._resolve_inputs(run_id, n, plan, entry,
                                            scope_path=scope_path,
                                            injected=injected)
            inputs_path = workdir / "inputs.json"
            # utf-8 always — Windows locale (cp1252) cannot encode the
            # wrapper preamble/epilogue (contains → etc.) and would
            # UnicodeEncodeError as [dispatch failed] before the node runs
            inputs_path.write_text(
                codegen.inputs_json(bindings), encoding="utf-8")
            outputs_path = workdir / "outputs.json"
            stage_parts = ([run_id, "__stage__", scope_seg,
                            n.id.replace("/", "__")] if scope_seg
                           else [run_id, "__stage__",
                                 n.id.replace("/", "__")])
            artifacts_dir = Path(self.artifacts.root).joinpath(
                *stage_parts)
            artifacts_dir.mkdir(parents=True, exist_ok=True)
            # the demoted node writes stage outputs here — hand the
            # whole per-run artifact tree to its OS account when the
            # backend is privileged (bound-user homes are already
            # user-owned; this covers the data_dir layout)
            geteuid = getattr(os, "geteuid", None)
            if self.runas and geteuid is not None and geteuid() == 0:
                import pwd
                _pw = pwd.getpwnam(self.runas)
                chown_tree(
                    str(Path(self.artifacts.root) / run_id),
                    _pw.pw_uid, _pw.pw_gid)

            argv, script = codegen.build_script(
                n, set(bindings), max_inline=self.flags.max_inline_bytes)
            (workdir / argv[-1]).write_text(script, encoding="utf-8")
            # hub nodes may import backend helpers (`from app.routes…`)
            # — the subprocess only sees its workdir, so the vendored
            # node_runtime tree is dropped in next to the wrapper
            node_lib.materialize(workdir, n.code)
        except Exception as e:
            buf.write(f"[dispatch failed] {type(e).__name__}: {e}\n",
                      stream="stderr")
            buf.maybe_flush(force=True)
            buf.close()
            raise
        bash_outputs: dict[str, str] = {}

        def on_line(handle: JobHandle, stream: str, line: str) -> None:
            if stream == "stdout" and line.startswith(codegen.EVENT_PREFIX):
                self._handle_marker(run_id, n, line[len(codegen.EVENT_PREFIX):])
                return
            if stream == "stdout" and "__BASH_OUTPUT__" in line:
                _, _, kv = line.partition("__BASH_OUTPUT__")
                name, _, val = kv.strip().partition("=")
                if name:
                    bash_outputs[name.strip()] = val.strip()
                return
            buf.write(line, stream=stream)
            buf.maybe_flush()

        env = _child_env()
        # doc-casts name the runbook ws-relative ("x.runbook") — only a
        # real absolute path is meaningful to a subprocess
        _rb = Path(str(entry.get("runbook_path") or ""))
        env.update({
            "SORCERY_INPUTS": str(inputs_path),
            "SORCERY_OUTPUTS": str(outputs_path),
            "SORCERY_ARTIFACTS": str(artifacts_dir),
            "SORCERY_RUN_ID": run_id,
            "SORCERY_NODE_ID": n.id,
            # path context — a node's cwd is the ephemeral
            # __work__/<node>, so project-facing deliverables must
            # anchor on these absolute paths, never on cwd
            "SORCERY_WORK_DIR": str(workdir),
            "SORCERY_RUNBOOK": str(_rb) if _rb.is_absolute() else "",
            "SORCERY_RUNBOOK_DIR": str(_rb.parent)
            if _rb.is_absolute() else "",
            "SORCERY_WS_ROOT": str(entry.get("ws_root") or ""),
        })
        # SORCERY_IN_* mirrors inputs into env — python nodes don't need
        # it (inputs.json is the contract) and a big loop item batch
        # used to blow the kernel's per-env/total limits outright
        # (E2BIG). Others get the cap: oversize values stay readable
        # via SORCERY_INPUTS instead of failing the execvp.
        if n.language != "python":
            cap = self.flags.max_env_inline_bytes
            for name, val in bindings.items():
                env_key = "SORCERY_IN_" + "".join(
                    c if c.isalnum() or c == "_" else "_"
                    for c in name.upper())
                if isinstance(val, dict):
                    if val.get("kind") == "artifact":
                        env[env_key] = self._env_artifact_value(
                            str(val.get("path", "")))
                        continue
                    val = val.get("value")      # unwrap {kind:inline}
                s = (val if isinstance(val, str)
                     else json.dumps(val, default=str))
                if len(s) <= cap:
                    env[env_key] = s
                else:
                    buf.write(
                        f"[orchestrator] SORCERY_IN_{env_key[11:]} "
                        f"skipped — {len(s)} bytes > "
                        f"max_env_inline_bytes={cap} (read it from "
                        f"inputs.json)\n", stream="stderr")

        spec = {
            "argv": argv, "workdir": str(workdir), "env": env,
            "node_id": n.id, "on_line": on_line,
            "timeout_s": (n.policy or {}).get("timeout_s"),
            "runas": self.runas,
        }
        try:
            handle = await self.backend.submit(spec)
        except Exception as e:
            buf.write(f"[dispatch failed] {type(e).__name__}: {e}\n",
                      stream="stderr")
            buf.maybe_flush(force=True)
            buf.close()
            self._fail_node(run_id, n=n, exc=e, stage="dispatch",
                            scope_path=scope_path)
            return "failed"
        self.rt.transition_node(run_id, n.id, "running", pid=handle.pid,
                                attempt=attempt, scope_path=scope_path)

        # cancellation — the run-level cancel flag arrives through the
        # asyncio bridge, so wait() races it directly: a stopped run
        # kills the process group even while wait() blocks, with no
        # per-node poll loop
        wait_task = asyncio.ensure_future(
            self.backend.wait(handle, timeout=spec["timeout_s"]))
        cancel_task = asyncio.create_task(
            self._cancel_async(entry).wait())
        try:
            done, _ = await asyncio.wait(
                {wait_task, cancel_task},
                return_when=asyncio.FIRST_COMPLETED)
            if cancel_task in done:
                with suppress(Exception):
                    await self.backend.cancel(handle)
            status = await wait_task
        except asyncio.CancelledError:
            # the dispatch task itself was cancelled — the bridge may
            # never fire for us, so the kill can't be delegated: do it
            # inline before propagating
            wait_task.cancel()
            with suppress(Exception):
                await self.backend.cancel(handle)
            raise
        finally:
            cancel_task.cancel()
            with suppress(BaseException):
                await cancel_task
            if entry["cancel"].is_set():
                # belt and suspenders: a kill interrupted mid-flight
                # leaves the group alive — cancel() is idempotent
                with suppress(BaseException):
                    await self.backend.cancel(handle)
            self.backend.release(handle)
            # cancellation propagates past this point — the buffer must
            # flush + close in finally or the node's tail lines die with it
            buf.maybe_flush(force=True)
            buf.close()

        if entry["cancel"].is_set() or (
            status.signal == signal.SIGTERM
            and not handle.meta.get("timeout")   # timeout kill ≠ user stop
        ):
            return "cancelled"

        # bash marker outputs → outputs.json equivalent
        if n.language == "bash" and bash_outputs:
            outputs_path.write_text(json.dumps(
                {k: {"kind": "inline", "value": v}
                 for k, v in bash_outputs.items()}), encoding="utf-8")

        if not status.running and (status.exit_code or 0) != 0:
            err_file = outputs_path.with_suffix(".json.err")
            stderr_tail = ""
            try:
                stderr_tail = Path(handle.meta["stderr_path"]).read_text(
                    encoding="utf-8", errors="replace")[-4096:]
            except Exception:
                pass
            stage = "timeout" if handle.meta.get("timeout") else (
                "killed" if status.signal in (9,) else "runtime")
            ne = NodeError(
                stage=stage, node_id=n.id,
                headline=f"{n.title or n.id} exited {status.exit_code}",
                exit_code=status.exit_code,
                signal=str(status.signal) if status.signal else None,
                stderr_tail=(err_file.read_text()[-4096:]
                             if err_file.exists() else stderr_tail),
                hint="check node logs" if stage == "runtime"
                     else "increase resources or timeout",
                source=self._remap_source(workdir / argv[-1], err_file, n),
            )
            self.rt.transition_node(run_id, n.id, "failed", error=ne,
                                    exit_code=status.exit_code,
                                    attempt=attempt,
                                    scope_path=scope_path)
            return "failed"

        # collect outputs.json → artifacts + events
        if outputs_path.exists():
            try:
                outputs = json.loads(outputs_path.read_text() or "{}")
            except json.JSONDecodeError:
                outputs = {}
            # R writes a bare {name: value} map; normalize
            if outputs and all(not isinstance(v, dict) or "kind" not in v
                               for v in outputs.values()):
                outputs = {k: {"kind": "inline", "value": v}
                           for k, v in outputs.items()}
            for port, ospec in outputs.items():
                self._commit_output(run_id, n, port, ospec, artifacts_dir,
                                    scope_path=scope_path)
        return "completed"

    def _commit_output(self, run_id: str, n: PlanNode, port: str,
                       spec: Any, stage_dir: Path,
                       scope_path: str = "") -> None:
        dtype = next((p.dtype for p in n.out_ports if p.id == port or p.name == port),
                     "any")
        port_id = next((p.id for p in n.out_ports if p.id == port or p.name == port),
                       port)
        if isinstance(spec, dict) and spec.get("kind") == "artifact":
            src = Path(spec["path"])
            # a node may only claim files under its OWN stage dir —
            # commit() MOVES the file, so an arbitrary path would delete
            # a file the node never owned
            try:
                inside = src.resolve().is_relative_to(
                    stage_dir.resolve())
            except (OSError, RuntimeError):
                inside = False
            if not inside or not src.exists():
                self.events.append(
                    run_id, "log", node_id=n.id,
                    payload={"stream": "stderr",
                             "text": f"[orchestrator] rejected output "
                                     f"'{port_id}': {spec.get('path')!r} is "
                                     f"not inside the node's stage dir"})
                return
            fmt = str(spec.get("format") or "")
            meta = {"format": fmt} if fmt else {}
            if spec.get("mime"):
                meta["mime"] = str(spec["mime"])
            if isinstance(spec.get("preview"), dict):
                meta["preview"] = spec["preview"]
            art = self.artifacts.commit(
                run_id, n.id, port_id, src, dtype=dtype,
                meta=meta or None,
                scope_path=scope_path)
        else:
            val = spec.get("value") if isinstance(spec, dict) else spec
            art = self.artifacts.commit_inline(run_id, n.id, port_id, val,
                                               dtype=dtype,
                                               scope_path=scope_path)
            if dtype == "score":
                self._record_score(run_id, n, val, scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port_id, "path": art["path"],
                                    "bytes": art["bytes"], "dtype": art["dtype"],
                                    "mime": mime_mod.detect_mime(art["path"])})

    def _record_score(self, run_id: str, n: PlanNode, val: Any,
                      scope_path: str) -> None:
        """A `score`-dtype port emitted → one run_metrics row
        (ROUTER_AND_OPTIMIZER §6). The envelope needs name + numeric
        value; `predicted` is required by the lint convention — its
        absence earns a stderr warning, never a silent default."""
        valid = (isinstance(val, dict) and "name" in val
                 and isinstance(val.get("value"), (int, float))
                 and not isinstance(val.get("value"), bool))
        warn = None
        if not valid:
            warn = (f"[orchestrator] node {n.id!r} emitted on a "
                    f"'score' port without a {{name, value}} envelope "
                    f"— no run_metrics row written")
        elif "predicted" not in val:
            warn = (f"[orchestrator] score {val.get('name')!r} missing "
                    f"required 'predicted' flag — recorded as "
                    f"measurement (model outputs must declare "
                    f"predicted: true)")
        if warn:
            self.events.append(
                run_id, "log", node_id=n.id, scope_path=scope_path,
                payload={"stream": "stderr", "text": warn})
        if not valid:
            return
        try:
            self.rt.run_metric_add(
                run_id, n.id, scope_path=scope_path,
                name=str(val["name"]), value=float(val["value"]),
                higher_is_better=bool(val.get("higher_is_better", True)),
                weight=float(val.get("weight", 1.0)),
                predicted=bool(val.get("predicted", False)),
                model_version=(str(val["model_version"])
                               if val.get("model_version") else None))
        except Exception as exc:
            self.events.append(
                run_id, "log", node_id=n.id, scope_path=scope_path,
                payload={"stream": "stderr",
                         "text": f"[orchestrator] run_metrics write "
                                 f"failed for {val.get('name')!r}: {exc}"})

    def _resolve_inputs(self, run_id: str, n: PlanNode,
                        plan: ExecutionPlan, entry: dict,
                        *, scope_path: str = "",
                        injected: dict | None = None) -> dict[str, Any]:
        """Edge → upstream artifact path | injected binding | pin |
        param/default. Input resolution reads ARTIFACT PATHS, never
        bodies. At a scope, edges resolve artifacts at that scope; outer
        values arrive only as explicit `injected` envelopes — cross-scope
        reads stay deliberate."""
        out: dict[str, Any] = {}
        # input lineage — one (port_id, source, artifact_id, src_run_id,
        # value_hash) row per binding, recorded after resolution below
        prov: list[tuple[str, str, str | None, str | None, str | None]] = []
        resume_chain = entry.get("resume_from") or []
        inj_node = (injected or {}).get(n.id) or {}
        # multi ports fan in: every edge into them appends one binding to
        # a list (order = edge order) instead of last-edge-wins. Single
        # ports keep the old overwrite (the compiler already rejects a
        # second edge into them, so this is belt-and-suspenders).
        multi = {p.id for p in n.in_ports if getattr(p, "multi", False)}
        # sink sockets (out_file/png_path…) only ever accept literal-
        # carrier edges (sys:data:/sys:chem: — the compiler refuses
        # produced artifacts) — resolve to the literal VALUE ("use this
        # path"), never the carrier's artifact path (writing to that
        # path would clobber the upstream artifact)
        sink = {p.id for p in n.in_ports if getattr(p, "role", "") == "sink"}
        edge_idx: dict[str, int] = {}
        for frm, to in plan.edges:
            dn, dp = to.split(".", 1) if "." in to else (to, "")
            sn, sp = frm.split(".", 1) if "." in frm else (frm, "")
            if dn != n.id:
                continue
            art = self.artifacts.find_upstream(run_id, sn, sp,
                                               scope_path=scope_path)
            if art is None and resume_chain:
                art = self.artifacts.find_in_chain(
                    resume_chain, sn, sp, scope_path=scope_path)
            if art is not None:
                binding = self._art_binding(art)
                if dp in sink:
                    # literal destination — the wrapper uses this
                    # verbatim, it must NOT get the artifact's path
                    lit = _wired_scalar(binding)
                    if lit is not None:
                        binding = {"kind": "inline", "value": lit}
                # 'resume' = the bytes came from an ancestor run
                src = ("artifact" if art.get("run_id") == run_id
                       else "resume")
                idx = edge_idx.get(dp, 0)
                edge_idx[dp] = idx + 1
                prov.append((f"{dp}[{idx}]" if dp in multi else dp, src,
                             art.get("id"), art.get("run_id"), None))
                if dp in multi:
                    prev = out.get(dp)
                    if isinstance(prev, list):
                        prev.append(binding)
                    else:
                        out[dp] = [binding] if prev is None else [prev, binding]
                else:
                    out[dp] = binding
        for p in n.in_ports:
            if p.id in out or p.name in out:
                continue
            # injected scope bindings (loop items, input_map values)
            # win over pins/params — they ARE this port's value
            inj = inj_node.get(p.id)
            if inj is None and p.name != p.id:
                inj = inj_node.get(p.name)
            if inj is not None:
                out[p.id] = (inj if isinstance(inj, dict) and "kind" in inj
                             else {"kind": "inline", "value": inj})
                prov.append((p.id, "injected", None, None, _value_hash(inj)))
                continue
            pin = entry.get("pins", {}).get(n.id, {}).get(p.id)
            if pin is not None:
                out[p.id] = {"kind": "inline", "value": pin}
                prov.append((p.id, "pin", None, None, _value_hash(pin)))
            elif p.id in n.params or p.name in n.params:
                val = n.params.get(p.id, n.params.get(p.name))
                out[p.id] = {"kind": "inline", "value": val}
                prov.append((p.id, "param", None, None, _value_hash(val)))
            elif p.default is not None:
                out[p.id] = {"kind": "inline", "value": p.default}
                prov.append((p.id, "default", None, None,
                             _value_hash(p.default)))
        # param pins — an override may land on a value-carrier's PARAM
        # rather than a socket: sys:data:* has no in-ports, `value` IS
        # the param (check_tunable_overrides gates which nodes accept
        # these). Binding it here means bound("value") re-emits the pin
        # and provenance records the run's effective literal — the doc
        # itself never mutates. Injected bindings (blueprint input_map /
        # campaign binds) get the same param treatment — a plugged
        # literal is a feedable socket even without an in-port.
        if n.ref.startswith(("sys:data:", "sys:chem:")):
            inj = inj_node.get("value")
            if inj is not None and "value" not in out:
                out["value"] = (inj if isinstance(inj, dict)
                                and "kind" in inj
                                else {"kind": "inline", "value": inj})
                prov.append(("value", "injected", None, None,
                             _value_hash(inj)))
            in_ids = ({p.id for p in n.in_ports}
                      | {p.name for p in n.in_ports})
            for pk, pv in (entry.get("pins", {}).get(n.id) or {}).items():
                if pk in out or pk in in_ids or pk == "__seed":
                    continue
                if pk in n.params:
                    out[pk] = {"kind": "inline", "value": pv}
                    prov.append((pk, "pin", None, None, _value_hash(pv)))
        # script nodes: params.code stays out of inputs
        if prov:
            nr = self.rt.node_run(run_id, n.id, scope_path)
            attempt = int(nr["attempt"]) if nr else 1
            for port_id, src, art_id, src_run, vhash in prov:
                self.rt.record_node_input(
                    run_id, n.id, scope_path=scope_path, attempt=attempt,
                    port_id=port_id, source=src, artifact_id=art_id,
                    src_run_id=src_run, value_hash=vhash)
        return out

    def _art_binding(self, art: dict) -> dict[str, Any]:
        """Artifact row → wire binding. Format: what commit() recorded
        (pickle/json/file) wins; .pkl extension is the fallback for
        rows written before the meta field, then a content sniff for
        JSON. The wrapper uses this to decide value-vs-path."""
        fmt = ""
        if art.get("meta"):
            try:
                fmt = str((json.loads(art["meta"]) or {})
                          .get("format") or "")
            except (TypeError, ValueError):
                pass
        if not fmt:
            p = str(art["path"])
            if p.endswith((".pkl", ".pickle")):
                fmt = "pickle"
            elif int(art.get("bytes") or 0) > \
                    self.flags.max_sniff_bytes:
                # an un-stamped multi-GB blob is never worth a whole-
                # file read just to learn it isn't JSON
                fmt = "file"
            else:
                try:
                    json.loads(Path(p).read_text())
                    fmt = "json"
                except Exception:
                    fmt = "file"
        return {"kind": "artifact", "path": art["path"], "format": fmt,
                "sha": art.get("checksum")}

    def _handle_marker(self, run_id: str, n: PlanNode, raw: str) -> None:
        try:
            ev = json.loads(raw)
        except json.JSONDecodeError:
            return
        kind = ev.pop("kind", "")
        if kind == "progress":
            self.events.append(run_id, "progress", node_id=n.id, payload=ev)
        elif kind == "display":
            self.events.append(run_id, "display", node_id=n.id, payload=ev)

    def _remap_source(self, wrapper: Path, err_file: Path,
                      n: PlanNode) -> dict[str, int] | None:
        """Traceback line N in wrapper.py → user line N − preamble offset
        (sourcemap discipline: the user's code, not the shim's)."""
        try:
            txt = wrapper.read_text()
            offset = txt.count("\n", 0, txt.index("# ---- user code ----"))
        except (ValueError, OSError):
            return None
        if not err_file.exists():
            return None
        import re
        best = None
        for m in re.finditer(rf'File "{re.escape(str(wrapper))}", line (\d+)',
                             err_file.read_text()):
            best = int(m.group(1))
        if best is None:
            return None
        # user code occupies lines (offset+2 .. offset+1+n); a deeper
        # frame (epilogue type check, outputs write) is shim code — no
        # honest user-line to point at
        n_lines = (n.code or "").count("\n") + 1
        if not (offset + 2 <= best <= offset + 1 + n_lines):
            return None
        return {"line": max(1, best - offset - 1)}

    def _fail_node(self, run_id: str, *, n: PlanNode, exc: Exception,
                   stage: str = "runtime", attempt: int = 1,
                   scope_path: str = "") -> None:
        ne = NodeError(stage=stage, node_id=n.id,
                       headline=f"{n.title or n.id}: {exc}",
                       stderr_tail=str(exc)[:4096],
                       hint="see node logs")
        try:
            self.rt.transition_node(run_id, n.id, "failed", error=ne,
                                    attempt=attempt, scope_path=scope_path)
        except Exception:
            pass

    def _node_live(self, run_id: str, node_id: str, entry: dict) -> bool:
        return entry.get("live_nodes", {}).get(node_id, True)

    # -- notifications ------------------------------------------------------

    def _notify(self, run_id: str, create: bool = False, **fields) -> None:
        """Best-effort — a notice must never break a run. The run keeps
        one row ("run:<id>") whose status/progress update in place."""
        try:
            if create:
                _ntf.push(self.rt.store, self.bus, self.owner,
                          nid=f"run:{run_id}", kind="run", **fields)
            else:
                _ntf.update(self.rt.store, self.bus, self.owner,
                            f"run:{run_id}", **fields)
        except Exception:
            pass

    def _notify_progress(self, run_id: str) -> None:
        try:
            agg = self.rt.run_aggregate(run_id)
            done = sum(agg["counts"].get(s, 0)
                       for s in ("completed", "failed", "cancelled",
                                 "skipped"))
            total = agg["total_nodes"] or 1
            self._notify(run_id, body=f"{done}/{total} nodes",
                         progress=round(done / total, 3))
        except Exception:
            pass

    def _notify_finished(self, run_id: str) -> None:
        try:
            run = self.rt.get_run(run_id) or {}
            status = str(run.get("status") or "info")
            agg = self.rt.run_aggregate(run_id)
            counts, total = agg["counts"], agg["total_nodes"]
            parts = [f"{counts.get('completed', 0)}/{total} completed"]
            for s in ("failed", "cancelled", "skipped"):
                if counts.get(s):
                    parts.append(f"{counts[s]} {s}")
            if agg.get("elapsed_s") is not None:
                parts.append(f"{agg['elapsed_s']}s")
            err = run.get("error") or {}
            if isinstance(err, dict) and err.get("headline"):
                parts.append(str(err["headline"]))
            self._notify(run_id, status=status, progress=None,
                         body=" · ".join(parts))
        except Exception:
            pass

    def _publish(self, type_: str, data: dict[str, Any]) -> None:
        if self.bus:
            try:
                self.bus.publish(type_, data, owner=self.owner)
            except Exception:
                pass
