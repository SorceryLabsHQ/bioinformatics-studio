# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent node authoring — the same gate a hub pack goes through.

A model that writes a node used to get `sys:script:*`'s generic
`args:list → result:any` ports with its code parked in params.code: no
function_name (so the canvas drew `code` as an input bar and the
executor ran the file as a SCRIPT — the def was defined, never called),
no derived sockets, no validation. Here the model's source is treated
exactly like a pack node (NODE_AUTHORING_POLICY): the entry function's
signature IS the contract, nodepacks.validate_node_spec is the gate, and
only the validated, derived-port node reaches the canvas.

    add_node  {source_code|code|params.code, [function_name], [title,
               description, tags, inputs, outputs, tunables, env]}
    set_param/update_params on `code`/`function_name` of such a node
        re-validate and re-derive the ports (a wired port may not vanish)
"""

from __future__ import annotations

import ast
from typing import Any

from ...orchestrator.nodepacks import validate_node_spec
from ...orchestrator.analysis.r_lang import calls_outside_defs, function_names
from .base import ToolError

LANGS = ("python", "r", "bash")

CONTRACT = (
    "node contract: ONE self-contained function — its parameters are the "
    "input ports, the dict it returns is the output ports (keys), imports "
    "go inside the body, no call at module level (the runtime makes the "
    "call), print()/cat() what it produced before returning. Never pass "
    "in/out — ports derive from the signature. R: write it as "
    "`name <- function(...) { return(list(out = …)) }` — the named list "
    "is the dict."
)


def _code_of(node: dict[str, Any]) -> str:
    params = node.get("params") or {}
    for v in (node.get("source_code"), node.get("code"), params.get("code")):
        if isinstance(v, str) and v.strip():
            return v
    return ""


def _lang_of(node: dict[str, Any]) -> str:
    ref = str(node.get("ref") or "")
    if ref.startswith("sys:script:"):
        return ref.rsplit(":", 1)[-1].lower()
    return str(node.get("language") or "python").lower()


def wants_authoring(node: dict[str, Any]) -> bool:
    """An add_node payload that carries source code for a script node (or
    no ref at all) is an authored node; a catalog/custom ref is not."""
    ref = str(node.get("ref") or node.get("node_id") or "")
    return bool(_code_of(node)) and (not ref or ref.startswith("sys:script:"))


def is_authored(node: dict[str, Any]) -> bool:
    """A script node that already carries a function_name + code."""
    params = node.get("params") or {}
    return (str(node.get("ref") or "").startswith("sys:script:")
            and bool(params.get("function_name"))
            and isinstance(params.get("code"), str))


def is_fresh_script(node: dict[str, Any]) -> bool:
    """A script node with no code yet — the first code write authors it.
    A script that already has (user-written) code keeps legacy behaviour."""
    params = node.get("params") or {}
    return (str(node.get("ref") or "").startswith("sys:script:")
            and not params.get("function_name")
            and not str(params.get("code") or "").strip())


def _fail(label: str, issues: list[dict[str, str]]) -> ToolError:
    body = "; ".join(f"[{i['code']}] {i['message']}" for i in issues)
    return ToolError(
        "bad_node",
        f"node '{label}' failed validation: {body} — fix the code and "
        f"resend. {CONTRACT}")


def _infer_python_fn(code: str, label: str) -> str:
    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        raise _fail(label, [{"code": "analysis_failed",
                             "message": f"Syntax error in Python code: {e}"}])
    defs = [n.name for n in tree.body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            and not n.name.startswith("_")]
    if len(defs) == 1:
        return defs[0]
    if not defs:
        raise _fail(label, [{
            "code": "no_function",
            "message": "code has no function — wrap the logic in one "
                       "function (a bare script has no input/output "
                       "contract)"}])
    raise _fail(label, [{
        "code": "ambiguous_entry",
        "message": f"several public functions {defs} — pass function_name "
                   "to pick the entry point (prefix helpers with _)"}])


def _infer_r_fn(code: str, label: str) -> str:
    fns = function_names(code)
    if len(fns) == 1:
        return fns[0]
    if not fns:
        raise _fail(label, [{
            "code": "no_function",
            "message": "code has no function — wrap the logic in one "
                       "`name <- function(...) { return(list(...)) }` "
                       "(a bare script has no input/output contract; "
                       "for a top-level script pass function_name "
                       "explicitly, e.g. 'r_script')"}])
    raise _fail(label, [{
        "code": "ambiguous_entry",
        "message": f"several functions {fns} — pass function_name "
                   "to pick the entry point"}])


def _module_level_calls(code: str, fn: str) -> list[str]:
    """Statements that would execute at import time — before inputs are
    injected — and either crash on the function's own required args or
    double-run it. `if __name__ == "__main__":` counts (the wrapper
    execs under __main__)."""
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return []
    names = {n.name for n in tree.body
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    bad: list[str] = []
    for n in tree.body:
        if (isinstance(n, ast.Expr) and isinstance(n.value, ast.Call)
                and isinstance(n.value.func, ast.Name)
                and n.value.func.id in names):
            bad.append(f"line {n.lineno}: {n.value.func.id}(...)")
        elif (isinstance(n, ast.If) and any(
                isinstance(x, ast.Name) and x.id == "__name__"
                for x in ast.walk(n.test))):
            bad.append(f"line {n.lineno}: if __name__ == ...")
    return bad


def _validated(label: str, spec: dict[str, Any]) -> dict[str, Any]:
    """validate_node_spec + the agent-only module-level-call rule →
    the report (ok guaranteed) or a bad_node ToolError."""
    report = validate_node_spec(spec)
    issues = list(report.get("issues") or [])
    if report.get("ok") and spec["language"] == "python":
        calls = _module_level_calls(spec["source_code"],
                                    spec["function_name"])
        if calls:
            issues.append({
                "code": "module_level_call",
                "message": "runs at module level (" + ", ".join(calls)
                           + ") — remove it; the node's call is made "
                             "for you with the wired inputs"})
    if report.get("ok") and spec["language"] == "r":
        fn = spec["function_name"]
        if fn in function_names(spec["source_code"]) \
                and calls_outside_defs(spec["source_code"], fn):
            issues.append({
                "code": "module_level_call",
                "message": f"{fn}() runs at top level — remove it; the "
                           "node's call is made for you with the wired "
                           "inputs"})
    if issues:
        raise _fail(label, issues)
    return report


def _declared(node: dict[str, Any], key: str) -> list[dict[str, Any]]:
    """Hub-style declared ports only (`inputs`/`outputs`) — metadata the
    validator cross-checks. Runbook-shape in/out are ignored: models copy
    the generic `args`/`result` off the palette entry, and the derived
    signature always wins anyway."""
    v = node.get(key)
    return [dict(p) for p in v if isinstance(p, dict)] \
        if isinstance(v, list) else []


def author_node(node: dict[str, Any]) -> dict[str, Any]:
    """add_node payload → a validated runbook node (derived ports,
    function_name set, hub/pack shape). Raises bad_node otherwise."""
    params = dict(node.get("params") or {})
    code = _code_of(node)
    lang = _lang_of(node)
    label = str(node.get("id") or node.get("title") or "node")
    if lang not in LANGS:
        raise _fail(label, [{"code": "bad_language",
                             "message": f"unsupported language '{lang}' — "
                                        f"python | r | bash"}])
    fn = str(node.get("function_name") or params.get("function_name") or "")
    if not fn:
        if lang == "python":
            fn = _infer_python_fn(code, label)
        elif lang == "r":
            fn = _infer_r_fn(code, label)
    title = str(node.get("title") or node.get("label") or "") or (
        fn.replace("_", " ").title() if fn else "Script")
    spec = {
        "node_id": str(node.get("id") or fn or "node"),
        "title": title,
        "description": str(node.get("description") or ""),
        "function_name": fn,
        "language": lang,
        "source_code": code,
        "inputs": _declared(node, "inputs"),
        "outputs": _declared(node, "outputs"),
        "tags": [str(t) for t in (node.get("tags") or [])],
        "tunables": [t for t in (node.get("tunables") or [])
                     if isinstance(t, dict)],
        "env": dict(node.get("env") or {}),
    }
    out = dict(_validated(label, spec)["node"])
    out.pop("ui", None)                # unplaced → auto-layout positions it
    if isinstance(node.get("ui"), dict):
        out["ui"] = node["ui"]
    if node.get("id"):
        out["id"] = node["id"]
    else:
        out.pop("id", None)
    out["title"] = out["label"]
    out["language"] = lang
    out["type"] = "script"
    # the model's own params (knob values) ride along; code/function_name
    # are the validated ones
    out["params"] = {**{k: v for k, v in params.items()
                        if k not in ("code", "function_name")},
                     **out["params"]}
    return out


def apply_code_edit(node: dict[str, Any], edges: list[dict[str, Any]],
                    upd: dict[str, Any]) -> bool:
    """Route a code/function_name write through the gate. False = not
    applicable (not a script node we author, or no code to validate yet)
    and the caller writes the param normally."""
    if not (set(upd) & {"code", "function_name"}):
        return False
    if not (is_authored(node) or is_fresh_script(node)):
        return False
    params = node.get("params") or {}
    if not str(upd.get("code", params.get("code")) or "").strip():
        return False
    reauthor(node, edges, upd)
    return True


def reauthor(node: dict[str, Any], edges: list[dict[str, Any]],
             upd: dict[str, Any]) -> None:
    """A code/function_name edit on a script node: re-validate, re-derive
    the ports in place. A port an edge still uses may not disappear —
    refused, nothing written (the batch is atomic)."""
    params = node.setdefault("params", {})
    nid = str(node.get("id") or "node")
    code = str(upd.get("code", params.get("code")) or "")
    fn = str(upd.get("function_name", params.get("function_name")) or "")
    lang = _lang_of(node)
    if not code.strip():
        raise _fail(nid, [{"code": "no_source", "message": "empty code"}])
    if not fn:
        if lang == "python":
            fn = _infer_python_fn(code, nid)
        elif lang == "r":
            fn = _infer_r_fn(code, nid)
    spec = {
        "node_id": nid, "title": str(node.get("title") or fn or nid),
        "description": str(node.get("description") or ""),
        "function_name": fn, "language": lang, "source_code": code,
        "inputs": [], "outputs": [],
        "tags": [str(t) for t in (node.get("tags") or [])],
        "tunables": [t for t in (node.get("tunables") or [])
                     if isinstance(t, dict)],
    }
    new = _validated(nid, spec)["node"]
    for side, key in (("in", "to"), ("out", "from")):
        keep = {p["id"] for p in new[side]}
        gone = {p["id"] for p in node.get(side) or [] if p.get("id")} - keep
        used = sorted({
            str(e.get(key) or "").split(".", 1)[1] for e in edges
            if str(e.get(key) or "").split(".")[0] == nid
            and "." in str(e.get(key) or "")
            and str(e[key]).split(".", 1)[1] in gone})
        if used:
            raise ToolError(
                "port_removed",
                f"the new code drops {side}-port(s) {used} that are wired "
                f"on '{nid}' — keep those names in the signature/return "
                "dict, or remove_edge first")
    old = {side: {p.get("id"): p for p in node.get(side) or []}
           for side in ("in", "out")}
    for side in ("in", "out"):
        ports = []
        for p in new[side]:
            was = old[side].get(p["id"]) or {}
            if not p.get("description") and was.get("description"):
                p = {**p, "description": was["description"]}
            ports.append(p)
        node[side] = ports
    params["code"], params["function_name"] = code, fn
