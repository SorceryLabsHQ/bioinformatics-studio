# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Extension-hub node adapter — the extension-hub-repos format
(node_id/function_name/source_code/inputs/outputs/language) → runbook
node dicts the canvas and compiler already understand.

Hub nodes name their entry point instead of decorating it: `function_name`
lands in params.function_name → PlanNode.entry_fn → the call epilogue.
Declared port `type` maps onto our dtype vocabulary verbatim where it
overlaps; unknown types degrade to 'any' rather than inventing labels.
"""

from __future__ import annotations

from typing import Any

_HUB_LANG_REF = {
    "python": "sys:script:python",
    "r": "sys:script:r",
    "bash": "sys:script:bash",
}

_HUB_DTYPE = {
    "string": "string", "bool": "bool", "boolean": "bool",
    "int": "int", "integer": "int", "float": "float", "double": "float",
    "list": "list", "array": "list", "dict": "dict", "object": "dict",
    "file": "file", "path": "file", "any": "any", "table": "table",
}


def hub_dtype(t: Any) -> str:
    return _HUB_DTYPE.get(str(t or "").lower(), "any")


def hub_to_node(
    spec: dict[str, Any],
    *,
    node_id: str | None = None,
    interpreter: str | None = None,
) -> dict[str, Any]:
    """One hub node spec → a runbook `script` node. `interpreter` pins
    the executable (hub install.sh provisions e.g. a conda env — pass
    its python path)."""
    lang = str(spec.get("language") or "python").lower()
    nid = node_id or str(spec.get("node_id") or spec.get("function_name") or "hub_node")
    params: dict[str, Any] = {
        "code": str(spec.get("source_code") or ""),
    }
    if spec.get("function_name"):
        params["function_name"] = str(spec["function_name"])
    env: dict[str, Any] = dict(spec.get("env") or {})
    if interpreter:
        env.setdefault("python" if lang == "python" else "interpreter", interpreter)

    return {
        "id": nid,
        "kind": "script",
        "ref": _HUB_LANG_REF.get(lang, f"sys:script:{lang}"),
        "label": str(spec.get("title") or spec.get("function_name") or nid),
        "params": params,
        # pack metadata — the canvas badges these on the node card and
        # the store's search matches them; not part of the runtime contract
        "tags": [str(t) for t in (spec.get("tags") or []) if str(t).strip()],
        # declared tunables (ROUTER_AND_OPTIMIZER §4) — a pack that
        # wants a parameter optimisable exposes it as an input port
        # AND lists it here; the compiler lifts it onto the PlanNode
        "tunables": [dict(t) for t in (spec.get("tunables") or [])
                     if isinstance(t, dict) and t.get("port")],
        "env": env,
        "in": [
            {"id": str(p.get("name") or p.get("id") or f"in_{i}"),
             "name": str(p.get("name") or ""),
             "dtype": hub_dtype(p.get("type")),
             "description": str(p.get("description") or "")}
            for i, p in enumerate(spec.get("inputs") or [])
        ],
        "out": [
            {"id": str(p.get("name") or p.get("id") or f"out_{i}"),
             "name": str(p.get("name") or ""),
             "dtype": hub_dtype(p.get("type")),
             "description": str(p.get("description") or "")}
            for i, p in enumerate(spec.get("outputs") or [])
        ],
        "ui": {"x": 0, "y": 0},
    }


def declared_inputs(spec: dict[str, Any]) -> list[str]:
    return [str(p.get("name") or p.get("id") or "") for p in spec.get("inputs") or []]


def declared_outputs(spec: dict[str, Any]) -> list[str]:
    return [str(p.get("name") or p.get("id") or "") for p in spec.get("outputs") or []]
