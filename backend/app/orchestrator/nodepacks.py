# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Node packs — upload → validate → install as custom nodes.

The palette ⚙ dialog posts a hub-format JSON (a bare array or
{"nodes": [...]}). Nothing executes: each node's source_code is
analyzed statically with function_name as the entry point, and the
analyzer-derived handles are compared against the declared
inputs/outputs. Declared ports are metadata — the DERIVED signature is
the runtime contract (kwargs must match the function params, outputs
are the dict keys the function returns), so an installed node stores
derived handles enriched with declared dtype/description metadata.

Re-uploading a pack re-validates and replaces same-id entries — the
"recompile on every upload" rule.
"""

from __future__ import annotations

import re
import time
from typing import Any

from .analysis import analyze_code
from .hubnode import hub_dtype, hub_to_node, declared_inputs, declared_outputs
from .infer import dtypes_compatible, port_role

_LANGS = {"python", "r", "bash"}


def _decl_names(spec: dict[str, Any], key: str) -> list[str]:
    return declared_inputs(spec) if key == "inputs" else declared_outputs(spec)


def _merged_ports(spec: dict[str, Any], key: str, derived,
                  *, out_names: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    """Derived handles enriched with declared metadata — name/dtype from
    the analyzer (the contract), description + a stronger dtype from the
    declaration when the analyzer could only say 'any'. Input entries
    also carry `role` (data|param|sink) so the canvas and the agent see
    which sockets are destinations before a doc is ever compiled."""
    declared = {str(p.get("name") or p.get("id") or ""): p
                for p in spec.get(key) or []}
    out = []
    for p in derived:
        d = declared.get(p.name, {})
        decl_dt = hub_dtype(d.get("type"))
        # declared beats a name-sniffed guess; hard evidence (annotation/
        # literal default) beats declared only when 'any' is declared
        dtype = (
            (decl_dt if decl_dt != "any" else p.dtype)
            if p.hinted or p.dtype == "any"
            else p.dtype
        )
        entry: dict[str, Any] = {
            "id": p.name,
            "name": p.name,
            "dtype": dtype,
            "description": str(d.get("description") or ""),
        }
        if key == "inputs":
            entry["role"] = str(d.get("role") or "") or port_role(
                p.name, dtype=dtype, out_ids=out_names,
                default=p.default)
            # the literal signature default — the canvas's convert-
            # defaults feature externalizes exactly this value into a
            # literal node. None means either 'no default' or a literal
            # None, and neither is worth a socket, so it stays absent
            if p.default is not None:
                entry["default"] = p.default
        # `fields`: declared leaf keys of a dict-typed output — lets the
        # UI/agent hint pickable paths (gate rules, notebook captures)
        # before the node has ever run
        fields = d.get("fields")
        if isinstance(fields, list):
            entry["fields"] = [str(f) for f in fields]
        out.append(entry)
    return out


def validate_node_spec(spec: dict[str, Any]) -> dict[str, Any]:
    """Static health check for one hub node — mirrors the
    test_extension_hub parity rules: derived names must contain every
    declared name, and concrete dtypes must be compatible."""
    issues: list[dict[str, str]] = []
    fn = str(spec.get("function_name") or "")
    lang = str(spec.get("language") or "python").lower()
    code = str(spec.get("source_code") or "")
    report: dict[str, Any] = {
        "node_id": str(spec.get("node_id") or fn or "node"),
        "function_name": fn,
        "title": str(spec.get("title") or fn or "node"),
        "language": lang,
        "ok": True,
        "issues": issues,
    }
    if not fn:
        issues.append({"code": "no_function_name",
                       "message": "node has no function_name"})
        report["ok"] = False
    if lang not in _LANGS:
        issues.append({"code": "bad_language",
                       "message": f"unsupported language '{lang}'"})
        report["ok"] = False
    if not code.strip():
        issues.append({"code": "no_source", "message": "empty source_code"})
        report["ok"] = False
    if not report["ok"]:
        return report

    a = analyze_code(code, lang, entry_fn=fn)
    if not a.ok:
        issues.append({"code": "analysis_failed",
                       "message": a.error or "analysis failed"})
        report["ok"] = False
        return report

    # inputs: exact-name parity (every declared input must be a real
    # function param; extras beyond declared are allowed — params w/ defaults)
    derived_in = {p.name: p for p in a.inputs}
    for name in _decl_names(spec, "inputs"):
        if name not in derived_in:
            issues.append({"code": "declared_input_missing",
                           "message": f"declared input '{name}' is not a parameter"})
    derived_out = {p.name for p in a.outputs}
    for name in _decl_names(spec, "outputs"):
        if name not in derived_out:
            issues.append({"code": "declared_output_missing",
                           "message": f"declared output '{name}' is never produced"})

    # dtype cross-check — concrete EVIDENCE must not contradict. A
    # name-sniffed guess (port.hinted) is not evidence: the authored
    # declaration wins (`size=None` → list stays list, BOX_CONFIG="" →
    # file stays file).
    for p in spec.get("inputs") or []:
        name = str(p.get("name") or p.get("id") or "")
        port = derived_in.get(name)
        want, got = hub_dtype(p.get("type")), (port.dtype if port else "")
        if port is not None and port.hinted:
            continue
        # strict=False — an int literal default IS a valid float
        # (fig_width=8 declared float is correct, not drift)
        if want != "any" and got and got != "any" \
                and not (dtypes_compatible(got, want, strict=False)
                         or dtypes_compatible(want, got, strict=False)):
            issues.append({"code": "dtype_mismatch",
                           "message": f"input '{name}': declared {want}, derived {got}"})

    # tunables: each declared tunable must resolve to a real input
    # port (ports = what the analyzer derived) with a sane type/range.
    # A typo'd port fails campaigns at RUN time — the pack validator
    # catches it at publish time instead (ROUTER_AND_OPTIMIZER §4).
    _TTYPES = {"int", "float", "number", "choice", "str", "bool",
               "any", ""}
    for t in spec.get("tunables") or []:
        if not isinstance(t, dict) or not t.get("port"):
            issues.append({"code": "bad_tunable",
                           "message": "tunable entries need a 'port'"})
            continue
        tport, ty = str(t["port"]), str(t.get("type") or "")
        if tport not in derived_in:
            issues.append({"code": "tunable_port_missing",
                           "message": f"tunable '{tport}' is not an "
                                      f"input port"})
        if ty not in _TTYPES:
            issues.append({"code": "bad_tunable_type",
                           "message": f"tunable '{tport}': unknown "
                                      f"type {ty!r}"})
        if ty == "choice" and not isinstance(t.get("choices"), list):
            issues.append({"code": "bad_tunable_choices",
                           "message": f"tunable '{tport}': 'choice' "
                                      f"needs a choices list"})
        if (t.get("min") is not None and t.get("max") is not None
                and isinstance(t["min"], (int, float))
                and isinstance(t["max"], (int, float))
                and t["min"] > t["max"]):
            issues.append({"code": "bad_tunable_range",
                           "message": f"tunable '{tport}': min > max"})

    report["ok"] = not issues
    report["derived"] = {
        "in": [{"name": p.name, "dtype": p.dtype} for p in a.inputs],
        "out": [{"name": p.name, "dtype": p.dtype} for p in a.outputs],
    }
    report["declared"] = {
        "in": _decl_names(spec, "inputs"),
        "out": _decl_names(spec, "outputs"),
    }
    # the installable payload — runbook-node dict with DERIVED ports
    node = hub_to_node(spec)
    node["in"] = _merged_ports(
        spec, "inputs", a.inputs,
        out_names=tuple(_decl_names(spec, "outputs")))
    node["out"] = _merged_ports(spec, "outputs", a.outputs)
    node["description"] = str(spec.get("description") or a.description or "")
    report["node"] = node
    return report


def validate_pack(payload: Any) -> dict[str, Any]:
    """Payload: bare node array or {"nodes": [...]} (pack name preserved).
    Every spec is validated independently — one bad node never blocks
    the healthy ones."""
    specs = payload.get("nodes") if isinstance(payload, dict) else payload
    if not isinstance(specs, list):
        return {"ok": False, "total": 0, "healthy": 0,
                "error": "payload must be a list of node specs or {'nodes': [...]}",
                "nodes": []}
    nodes = [validate_node_spec(s if isinstance(s, dict) else {})
             for s in specs]
    healthy = sum(1 for n in nodes if n["ok"])
    return {
        "ok": healthy == len(nodes) and bool(nodes),
        "pack": str(payload.get("pack") or payload.get("name") or "")
                if isinstance(payload, dict) else "",
        "total": len(nodes),
        "healthy": healthy,
        "nodes": nodes,
    }


# -- persistence -------------------------------------------------------------

class CustomNodeStore:
    """Installed custom nodes — per-user settings scope (the same
    boundary as every other user asset; hub.db never learns what a
    user installed)."""

    KEY = "custom_nodes"

    def __init__(self, store) -> None:
        self.store = store

    def _all(self) -> dict[str, Any]:
        v = self.store.get_setting(self.KEY)
        return v if isinstance(v, dict) else {}

    def list(self) -> list[dict[str, Any]]:
        return sorted(self._all().values(), key=lambda e: e.get("title", ""))

    def get(self, node_id: str) -> dict[str, Any] | None:
        return self._all().get(node_id)

    def search(self, query: str) -> list[dict[str, Any]]:
        """Multi-term AND match over the fields a user would search by —
        title, description, pack tag, function_name, language, and any
        freeform `tags` list on the entry. Every whitespace-separated
        term must appear somewhere ("python chem" narrows), and hits
        are ranked title-match-first so the obvious node surfaces on
        top."""
        q = query.strip().lower()
        if not q:
            return self.list()
        terms = q.split()

        def hay(e: dict[str, Any]) -> str:
            tags = e.get("tags")
            tag_str = " ".join(map(str, tags)) if isinstance(tags, list) else str(tags or "")
            return " ".join(
                str(e.get(k) or "")
                for k in ("title", "description", "pack", "node_id",
                          "function_name", "language")
            ) + " " + tag_str

        hits = [e for e in self.list()
                if all(t in hay(e).lower() for t in terms)]

        def rank(e: dict[str, Any]) -> tuple[int, str]:
            title = str(e.get("title") or "").lower()
            return (0 if any(t in title for t in terms) else 1, title)

        return sorted(hits, key=rank)

    def put_many(self, entries: list[dict[str, Any]]) -> None:
        cur = self._all()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        for e in entries:
            e["installed_at"] = now
            cur[e["node_id"]] = e
        self.store.set_setting(self.KEY, cur)

    def patch_many(self, entries: list[dict[str, Any]]) -> None:
        """Merge changed fields into existing entries — metadata
        backfills (tags added to the schema later) that must NOT
        refresh installed_at or rewrite untouched fields."""
        cur = self._all()
        for e in entries:
            if e.get("node_id") in cur:
                cur[e["node_id"]].update(e)
        self.store.set_setting(self.KEY, cur)

    def delete(self, node_id: str) -> bool:
        cur = self._all()
        if node_id not in cur:
            return False
        del cur[node_id]
        self.store.set_setting(self.KEY, cur)
        return True

    def delete_many(self, ids: list[str]) -> list[str]:
        """One settings write for a batch — the Manage tab's delete.
        Returns the ids that weren't installed; everything else is
        removed atomically (a missing id never blocks the rest)."""
        cur = self._all()
        missing = [i for i in ids if i not in cur]
        for i in ids:
            cur.pop(i, None)
        self.store.set_setting(self.KEY, cur)
        return missing


# -- local draft packages ------------------------------------------------------

_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
_META_FIELDS = ("display_name", "description", "author", "license",
                "tags", "visibility", "environment")


def valid_pack_name(name: str) -> bool:
    """Same slug rule the registry enforces — a local draft must be
    publishable as-is, so reject names the hub would refuse."""
    return bool(_NAME_RE.match(name))


class LocalPackageStore:
    """Local draft packages — authoring works without a hub sign-in;
    publishing pushes a copy to the registry (the draft stays, marked
    with its published id + latest version). Same per-user settings
    boundary as CustomNodeStore — the drafts are the user's own."""

    KEY = "local_packages"

    def __init__(self, store) -> None:
        self.store = store

    def _all(self) -> dict[str, Any]:
        v = self.store.get_setting(self.KEY)
        return v if isinstance(v, dict) else {}

    @staticmethod
    def _summary(p: dict[str, Any]) -> dict[str, Any]:
        nodes = p.get("nodes") or {}
        return {
            "id": p["name"],
            "name": p["name"],
            "display_name": p.get("display_name") or p["name"],
            "description": p.get("description") or "",
            "author": p.get("author") or "",
            "license": p.get("license") or "",
            "tags": p.get("tags") or [],
            "visibility": p.get("visibility") or "public",
            "environment": p.get("environment"),
            "node_count": len(nodes),
            "published_id": p.get("published_id"),
            "latest_version": p.get("latest_version"),
            "has_icon": bool(p.get("icon_b64")),
            "created_at": p.get("created_at"),
            "updated_at": p.get("updated_at"),
        }

    def list(self) -> list[dict[str, Any]]:
        return [self._summary(p) for p in
                sorted(self._all().values(),
                       key=lambda e: str(e.get("name", "")))]

    def get(self, name: str) -> dict[str, Any] | None:
        return self._all().get(name)

    def detail(self, name: str) -> dict[str, Any] | None:
        p = self.get(name)
        if p is None:
            return None
        nodes = p.get("nodes") or {}
        return {
            **self._summary(p),
            "readme": p.get("readme") or "",
            "install_sh": p.get("install_sh") or "",
            "icon_b64": p.get("icon_b64") or "",
            "icon_mime": p.get("icon_mime") or "",
            "nodes": [nodes[k] for k in sorted(nodes)],
        }

    def create(self, name: str, **meta) -> dict[str, Any] | None:
        """None when the name is taken — caller maps to 409."""
        cur = self._all()
        if name in cur:
            return None
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        p = {"name": name, "nodes": {}, "readme": "", "install_sh": "",
             "created_at": now, "updated_at": now}
        p.update({k: v for k, v in meta.items()
                  if k in _META_FIELDS and v is not None})
        cur[name] = p
        self.store.set_setting(self.KEY, cur)
        return self._summary(p)

    def update(self, name: str, fn) -> dict[str, Any] | None:
        """Read-modify-write under one set_setting — every mutation
        routes here so updated_at stays honest."""
        cur = self._all()
        p = cur.get(name)
        if p is None:
            return None
        fn(p)
        p["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.store.set_setting(self.KEY, cur)
        return p

    def patch_meta(self, name: str, fields: dict[str, Any]) -> dict | None:
        def apply(p: dict) -> None:
            for k in _META_FIELDS:
                if k in fields:
                    p[k] = fields[k]
        out = self.update(name, apply)
        return self._summary(out) if out else None

    def delete(self, name: str) -> bool:
        cur = self._all()
        if name not in cur:
            return False
        del cur[name]
        self.store.set_setting(self.KEY, cur)
        return True
