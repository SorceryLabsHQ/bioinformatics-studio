# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Python analysis — pure AST, never execs user code.

Two node styles:

1. @node function — the decorated function's signature IS the contract:
   params → input sockets (defaults → widget values, missing default →
   required), return names/annotation → output sockets. Helper functions
   and classes in the same code are fine — only the @node one is public.

2. Plain script — no @node anywhere: inputs = UPPERCASE top-level
   assignments (config convention) + names used-but-never-assigned;
   outputs = return names (nested funcs) or the last assignment.

Decorator override: @node(inputs=[...], outputs=[...]) replaces the
derived lists entirely — explicit contract wins over inference.
"""

from __future__ import annotations

import ast
import io
import tokenize
from typing import Any

from .base import AnalysisResult
from ..models import PortDecl
from ..infer import resolve_dtype, resolve_dtype_src

_PY_BUILTINS = frozenset({
    "print", "len", "range", "str", "int", "float", "list", "dict", "set",
    "tuple", "bool", "open", "enumerate", "zip", "map", "filter", "sorted",
    "reversed", "sum", "min", "max", "abs", "round", "type", "isinstance",
    "issubclass", "getattr", "setattr", "hasattr", "repr", "iter", "next",
    "any", "all", "Exception", "ValueError", "TypeError", "KeyError",
    "IndexError", "RuntimeError", "True", "False", "None",
})


def _is_node_decorator(dec: ast.expr) -> bool:
    """@node or @node(...)"""
    if isinstance(dec, ast.Name):
        return dec.id == "node"
    return (
        isinstance(dec, ast.Call)
        and isinstance(dec.func, ast.Name)
        and dec.func.id == "node"
    )


def _decorator_overrides(fn: ast.FunctionDef) -> tuple[list[str], list[str]]:
    """@node(inputs=[...], outputs=[...]) → literal string lists."""
    ins: list[str] = []
    outs: list[str] = []
    for dec in fn.decorator_list:
        if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Name) and dec.func.id == "node":
            for kw in dec.keywords:
                target = ins if kw.arg == "inputs" else outs if kw.arg == "outputs" else None
                if target is not None and isinstance(kw.value, (ast.List, ast.Tuple)):
                    for elt in kw.value.elts:
                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                            target.append(elt.value)
    return ins, outs


def _ann_text(ann: ast.expr | None) -> str | None:
    if ann is None:
        return None
    try:
        return ast.unparse(ann)
    except Exception:
        return None


def _literal(node: ast.expr | None) -> Any:
    """Default expr → python literal when possible (widgets get values)."""
    if node is None:
        return None
    try:
        return ast.literal_eval(node)
    except Exception:
        try:
            return ast.unparse(node)
        except Exception:
            return None


def _docstring_params(doc: str) -> dict[str, str]:
    """Pull `:param x:` / `Args:`-style one-line param docs → socket descs."""
    out: dict[str, str] = {}
    for line in doc.splitlines():
        s = line.strip()
        if s.startswith(":param "):
            rest = s[len(":param "):]
            name, _, desc = rest.partition(":")
            if name.strip():
                out[name.strip().split()[-1]] = desc.strip()
    return out


def _return_names(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[str]:
    """Return-statement names, first-seen order, deduped. Tuple returns
    unpack positionally; dict-literal keys are the socket names —
    including the `result = {...}; return result` convention the
    extension-hub corpus uses everywhere."""
    out: list[str] = []
    seen: set[str] = set()

    def push(n: str) -> None:
        if n not in seen:
            seen.add(n)
            out.append(n)

    def keys_of(v: ast.expr) -> list[str] | None:
        """Dict literal → its string keys; anything else → None."""
        if isinstance(v, ast.Dict):
            keys: list[str] = []
            for k in v.keys:
                if isinstance(k, ast.Constant) and isinstance(k.value, str):
                    keys.append(k.value)
                else:
                    keys.append("result")
            return keys
        return None

    # name → assigned literal's key names (result = {...} / (a, b))
    assigned: dict[str, ast.expr] = {}
    for node in ast.walk(fn):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name):
            assigned[node.targets[0].id] = node.value

    def emit(v: ast.expr) -> None:
        if isinstance(v, ast.Name):
            lit = assigned.get(v.id)
            ks = keys_of(lit) if lit is not None else None
            if ks is not None:
                for k in ks:
                    push(k)
                # a dict var can also BE the output — the executor binds
                # the whole dict to the first unbound declared out
                # (`return ngl_spec` → output "ngl_spec")
                push(v.id)
                return
            if isinstance(lit, ast.Tuple):
                for elt in lit.elts:
                    push(elt.id if isinstance(elt, ast.Name) else "result")
                return
            push(v.id)
            return
        if isinstance(v, ast.Tuple):
            for elt in v.elts:
                push(elt.id if isinstance(elt, ast.Name) else "result")
            return
        ks = keys_of(v)
        if ks is not None:
            for k in ks:
                push(k)
            return
        if isinstance(v, ast.Subscript):
            # return result["name"] — the constant key IS the output's
            # name (the executor binds it to declared outs by position,
            # but the key names the produced value)
            sl = v.slice
            if isinstance(sl, ast.Constant) and isinstance(sl.value, str):
                push(sl.value)
                return
        push("result")

    def is_globals_subscript(t: ast.expr) -> bool:
        return (
            isinstance(t, ast.Subscript)
            and isinstance(t.value, ast.Call)
            and isinstance(t.value.func, ast.Name)
            and t.value.func.id == "globals"
        )

    for node in ast.walk(fn):
        if isinstance(node, ast.Return) and node.value is not None:
            emit(node.value)

    # executor contract: declared outs also resolve from globals() writes
    # (scripts.py globals fallback) — the corpus convention is
    #   for _k, _v in result.items(): globals()[_k] = _v
    # which produces EVERY key of the dict literal.
    for node in ast.walk(fn):
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Subscript) and is_globals_subscript(t) \
                        and isinstance(t.slice, ast.Constant) \
                        and isinstance(t.slice.value, str):
                    push(t.slice.value)
        elif isinstance(node, ast.For) \
                and isinstance(node.iter, ast.Call) \
                and isinstance(node.iter.func, ast.Attribute) \
                and node.iter.func.attr == "items" \
                and isinstance(node.iter.func.value, ast.Name) \
                and any(is_globals_subscript(t) for sub in ast.walk(node)
                        if isinstance(sub, ast.Assign)
                        for t in sub.targets):
            ks = keys_of(assigned.get(node.iter.func.value.id))
            if ks:
                for k in ks:
                    push(k)
    return out


def _analyze_node_function(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> AnalysisResult:
    res = AnalysisResult(language="python", has_node_decorator=True, has_defs=True)
    res.function_name = fn.name
    doc = ast.get_docstring(fn) or ""
    res.description = doc.splitlines()[0].strip() if doc else ""
    param_docs = _docstring_params(doc)
    ret_ann = _ann_text(fn.returns)

    dec_ins, dec_outs = _decorator_overrides(fn)

    if dec_ins:
        inputs = [PortDecl(id=n, name=n, dtype=resolve_dtype(n), description=param_docs.get(n, ""))
                  for n in dec_ins]
    else:
        inputs = []
        args = fn.args
        pos = list(args.posonlyargs) + list(args.args)
        kw = list(args.kwonlyargs)
        defaults: list[Any] = [None] * (len(pos) - len(args.defaults)) + list(args.defaults)
        all_params = list(zip(pos, defaults)) + [(a, d) for a, d in zip(kw, args.kw_defaults)]
        seen_names: set[str] = set()          # (direction,name) dedup — D1
        for a, dflt in all_params:
            if a.arg in ("self", "cls") or a.arg in seen_names:
                continue
            seen_names.add(a.arg)
            default_val = _literal(dflt)
            dt, dt_src = resolve_dtype_src(
                a.arg, annotation=_ann_text(a.annotation), default=default_val,
            )
            inputs.append(PortDecl(
                id=a.arg, name=a.arg,
                dtype=dt,
                description=param_docs.get(a.arg, ""),
                required=dflt is None,
                default=default_val,
                hinted=dt_src == "hint",
            ))

    if dec_outs:
        outs = [PortDecl(id=n, name=n, dtype=resolve_dtype(n)) for n in dec_outs]
    else:
        names = _return_names(fn) or ["result"]
        outs = [
            PortDecl(
                id=n, name=n,
                dtype=resolve_dtype(n, annotation=ret_ann) if len(names) == 1
                else resolve_dtype(n),
            )
            for n in names
        ]

    res.inputs, res.outputs = inputs, outs
    return res


def _strip_input_assignments(code: str, input_names: set[str]) -> list[int]:
    """Lines of top-level `NAME = ...` for NAME in input_names — the
    executor removes them so injected edge values aren't clobbered by
    script defaults (Bio injects BEFORE user code and gets overwritten).
    Only top-level Assign/AnnAssign stripped; `if x: NAME = …` is user
    logic and stays."""
    strip: list[int] = []
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return strip
    for node in tree.body:
        targets: list[str] = []
        if isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            targets = [node.target.id]
        if targets and all(t in input_names for t in targets) and node.end_lineno:
            strip.extend(range(node.lineno, node.end_lineno + 1))
    return strip


def analyze_script(code: str) -> AnalysisResult:
    """Plain script (no @node). Inputs: UPPERCASE top-level assignments
    (config convention, first occurrence wins — dedup fixes D1) + names
    used-but-never-assigned. Outputs: last non-input assignment."""
    res = AnalysisResult(language="python", has_defs=True)
    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        res.error = f"Syntax error in Python code: {e}"
        return res

    assigned: set[str] = set()
    assigned_order: list[str] = []
    upper: list[str] = []
    upper_seen: set[str] = set()
    rhs_text: dict[str, str] = {}

    for node in tree.body:
        targets: list[tuple[str, ast.expr | None, ast.expr]] = []
        if isinstance(node, ast.Assign):
            targets = [(t.id, None, node.value) for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            targets = [(node.target.id, node.annotation, node.value)] if node.value else []
        for name, ann, val in targets:
            if name not in assigned:
                assigned_order.append(name)
            assigned.add(name)
            if name.isupper() and len(name) > 1 and name not in upper_seen:
                upper_seen.add(name)
                upper.append(name)
                try:
                    rhs_text[name] = ast.unparse(val)
                except Exception:
                    rhs_text[name] = ""
            _ = ann

    used: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            used.add(node.id)

    inputs: list[PortDecl] = []
    in_names: set[str] = set()

    def push_input(name: str, default: Any = None) -> None:
        if name in in_names:
            return
        in_names.add(name)
        dt, dt_src = resolve_dtype_src(
            name, default=default, source_hint=rhs_text.get(name, ""),
        )
        inputs.append(PortDecl(
            id=name, name=name,
            dtype=dt,
            required=default is None,
            default=default,
            hinted=dt_src == "hint",
        ))

    for name in upper:
        push_input(name, default=_literal_from_name(tree, name))
    for name in sorted(used):
        if name not in assigned and name not in _PY_BUILTINS and not name.startswith("_"):
            push_input(name)

    # outputs: last assigned non-input, else 'result'
    non_input = [n for n in assigned_order if n not in in_names]
    out_name = non_input[-1] if non_input else (assigned_order[-1] if assigned_order else "result")
    res.outputs = [PortDecl(id=out_name, name=out_name, dtype=resolve_dtype(out_name))]
    res.inputs = inputs
    return res


def _literal_from_name(tree: ast.Module, name: str) -> Any:
    """First top-level literal assignment value for `name`."""
    for node in tree.body:
        val: ast.expr | None = None
        hit = False
        if isinstance(node, ast.Assign):
            hit = any(isinstance(t, ast.Name) and t.id == name for t in node.targets)
            val = node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            hit = node.target.id == name
            val = node.value
        if hit and val is not None:
            return _literal(val)
    return None


def public_functions(code: str) -> list[str]:
    """Top-level `def` names without a leading underscore — the entry
    points a pasted file offers ([] on syntax error)."""
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return []
    return [n.name for n in tree.body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            and not n.name.startswith("_")]


def analyze_python(code: str, entry_fn: str | None = None) -> AnalysisResult:
    """Entry point — `entry_fn` names the public function (extension-hub
    nodes declare function_name instead of decorating); @node decorates;
    else script analysis."""
    if not code.strip():
        return AnalysisResult(language="python", error="Code is empty")

    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        return AnalysisResult(
            language="python",
            error=f"Syntax error in Python code: {e}",
            has_defs=True,
        )

    has_defs = any(
        isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        for n in tree.body
    )

    # explicit entry point (hub `function_name`) wins over inference
    if entry_fn:
        for item in tree.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                    and item.name == entry_fn:
                res = _analyze_node_function(item)
                res.has_node_decorator = any(
                    _is_node_decorator(d) for d in item.decorator_list)
                return res
        res = AnalysisResult(
            language="python", has_defs=has_defs,
            error=f"function_name '{entry_fn}' not found in code",
        )
        return res

    for item in tree.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if any(_is_node_decorator(d) for d in item.decorator_list):
                return _analyze_node_function(item)

    res = analyze_script(code)
    res.has_defs = has_defs
    return res


def strip_input_lines(code: str, input_names: set[str]) -> str:
    """Executor helper — remove top-level assignments to injected input
    names so connected edge values survive the script's defaults.
    Comment lines/blanks are preserved to keep line numbers stable for
    sourcemap remapping."""
    if not input_names:
        return code
    strip = set(_strip_input_assignments(code, input_names))
    if not strip:
        return code
    lines = code.splitlines()
    return "\n".join(
        f"# [sorcery] input '{_name_at(lines, i)}' bound by edge"
        if i + 1 in strip else line
        for i, line in enumerate(lines)
    )


def _name_at(lines: list[str], idx0: int) -> str:
    toks = lines[idx0].split("=", 1)
    return toks[0].strip() if toks else "?"


def comment_prefixes(code: str) -> str:
    """Leading comment block → description (script-style nodes)."""
    try:
        toks = tokenize.generate_tokens(io.StringIO(code).readline)
        comments = [
            t.string.lstrip("# ").strip()
            for t in toks
            if t.type == tokenize.COMMENT and t.start[1] == 0
        ][:3]
        return " ".join(c for c in comments if c)
    except Exception:
        return ""
