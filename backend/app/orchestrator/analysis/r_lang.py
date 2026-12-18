# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""R analysis — line/regex based (no R parser in the backend).

Conventions (same as Bio, minus the noisy path they abandoned):
  - `NAME <- expr` / `NAME = expr` where NAME is UPPERCASE → input
    sockets (deduped — fixes D2).
  - `return(x)` / last assigned non-input var → output sockets.
  - `@node`-style marker: R has no decorators — a comment `# @node`
    immediately above the function, or assignment `fn <- node(function...)`,
    marks the main function. `node <- function(f) f` is injected at exec
    time, so `my_fn <- node(function(a, b) {...})` works.
"""

from __future__ import annotations

import re

from .base import AnalysisResult
from ..models import PortDecl
from ..infer import resolve_dtype, resolve_dtype_src, dtype_from_name

_ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.]*)\s*(<-|=)\s*(.+)$")
_RETURN_RE = re.compile(r"\breturn\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)")
_NODE_FN_RE = re.compile(
    r"(?:#\s*@node[^\n]*\n\s*)?"
    r"([A-Za-z_][A-Za-z0-9_.]*)\s*(?:<-|=)\s*"
    r"(?:node\s*\(\s*)?function\s*\(\s*((?:[^()]|\([^()]*\))*)\)"
)


def function_names(code: str) -> list[str]:
    """`name <- function(` assignment names — R's pickable entries
    ('node' itself excluded — that's the injected marker, not a node)."""
    return [m.group(1) for m in _NODE_FN_RE.finditer(code)
            if m.group(1) != "node"]


_RETURN_OPEN_RE = re.compile(r"\breturn\s*\(")
_LIST_WRAP_RE = re.compile(r"^list\s*\((.*)\)$", re.S)
_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")


def _return_args(body: str):
    """Inner text of each `return(...)` — paren-matched, so
    `return(list(a = f(1), b = 2))` captures the whole list call."""
    for m in _RETURN_OPEN_RE.finditer(body):
        depth, k = 1, m.end()
        while k < len(body) and depth:
            if body[k] == "(":
                depth += 1
            elif body[k] == ")":
                depth -= 1
            k += 1
        yield body[m.end():k - 1]


def _split_top(s: str) -> list[str]:
    """Comma split at paren depth 0 — `c(1,2)` / `list(a, b)` defaults
    stay whole."""
    parts, depth, cur = [], 0, []
    for ch in s:
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    parts.append("".join(cur))
    return parts


def _param_ports(params_str: str) -> list[PortDecl]:
    """`function(x, y = 20, ...)` param text → input ports (`...` is
    varargs, never a socket)."""
    inputs: list[PortDecl] = []
    seen: set[str] = set()
    for p in _split_top(params_str):
        p = p.strip()
        if not p:
            continue
        name, _, dflt = p.partition("=")
        name = name.strip()
        if not name or name in seen or name == "...":
            continue
        seen.add(name)
        default = dflt.strip() or None
        dt, dt_src = resolve_dtype_src(name, source_hint=default or "")
        inputs.append(PortDecl(
            id=name, name=name,
            dtype=dt,
            required=default is None,
            default=_r_literal(default) if default else None,
            hinted=dt_src == "hint",
        ))
    return inputs


def _fn_end(code: str, start: int) -> int:
    """End offset of the `fn <- function(...) <body>` at `start` —
    `{...}` brace-matched; single-expression bodies end at the newline
    or `;` (a separator can't be part of the expression)."""
    rest = code[start:]
    i = len(rest) - len(rest.lstrip())
    if i < len(rest) and rest[i] == "{":
        depth = 0
        for k in range(start + i, len(code)):
            if code[k] == "{":
                depth += 1
            elif code[k] == "}":
                depth -= 1
                if depth == 0:
                    return k + 1
        return len(code)
    stops = [x for x in (code.find("\n", start), code.find(";", start))
             if x != -1]
    return min(stops) if stops else len(code)


def _fn_body(code: str, start: int) -> str:
    """The function's body text — used to scope return() detection to
    this function, not trailing top-level code or sibling defs."""
    rest = code[start:]
    i = len(rest) - len(rest.lstrip())
    if i < len(rest) and rest[i] == "{":
        return code[start + i:_fn_end(code, start)]
    return rest[:_fn_end(code, start) - start]


def _body_out_names(body: str) -> list[str]:
    """`return(x)` / `return(list(a=…, b=…))` names, first-seen dedup —
    list() keys are the dict-convention outputs (python's
    `return {"a":…}`); an unnamed return collapses to 'result'."""
    out: list[str] = []
    seen: set[str] = set()

    def push(n: str) -> None:
        if n and n not in seen:
            seen.add(n)
            out.append(n)

    for inner in _return_args(body):
        inner = inner.strip()
        lm = _LIST_WRAP_RE.match(inner)
        if lm:
            named = False
            for part in _split_top(lm.group(1)):
                if "=" not in part:
                    continue
                nm = part.partition("=")[0].strip()
                if _IDENT_RE.match(nm):
                    push(nm)
                    named = True
            if not named:
                push("result")
        else:
            push(inner if _IDENT_RE.match(inner) else "result")
    return out


def _fn_result(code: str, name: str, m: re.Match, marked: bool) -> AnalysisResult:
    """Signature-derived result for one `name <- function(...)` match —
    `m` is the `name <- function(` match (group 2 = params)."""
    res = AnalysisResult(language="r", has_node_decorator=marked,
                         has_defs=True, function_name=name)
    res.inputs = _param_ports(m.group(2))
    body = _fn_body(code, m.end())
    names = _body_out_names(body) or ["result"]
    res.outputs = [
        PortDecl(id=n, name=n, dtype=dtype_from_name(n)) for n in names]
    # first comment line inside the body reads as the docstring
    for raw in body.splitlines()[1:6]:
        s = raw.strip()
        if s.startswith("#") and s.lstrip("# ").strip():
            res.description = s.lstrip("# ").strip()
            break
    return res


def analyze_r(code: str, entry_fn: str | None = None) -> AnalysisResult:
    res = AnalysisResult(language="r")
    if not code.strip():
        res.error = "Code is empty"
        return res

    res.has_defs = "function" in code

    # explicit entry point (hub `function_name`) — a matching
    # `fn <- function(` gets signature analysis. A plain label
    # ('r_script') falls through to script conventions: for R the name
    # is the node's identity, not necessarily a symbol in the code.
    if entry_fn:
        m_entry = re.search(
            rf"\b({re.escape(entry_fn)})\s*(?:<-|=)\s*"
            rf"(?:node\s*\(\s*)?function\s*\(\s*((?:[^()]|\([^()]*\))*)\)",
            code)
        if m_entry:
            return _fn_result(
                code, entry_fn, m_entry,
                marked=("node(" in code[:m_entry.end()]
                        or "# @node" in code))

    # @node-marked function → signature-based ports
    m_fn = _NODE_FN_RE.search(code)
    if m_fn and ("# @node" in code or "node(" in code[:m_fn.end()] or "@node" in code[:m_fn.end()]):
        return _fn_result(code, m_fn.group(1), m_fn, marked=True)

    # Script conventions
    inputs: list[PortDecl] = []
    seen_in: set[str] = set()
    assigned_order: list[str] = []
    assigned: set[str] = set()
    ret_names: list[str] = []
    desc_lines: list[str] = []

    for raw in code.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            if len(desc_lines) < 3 and not inputs:
                desc_lines.append(line.lstrip("# ").strip())
            continue
        m = _ASSIGN_RE.match(line)
        if m:
            name = m.group(1)
            if name not in assigned:
                assigned_order.append(name)
            assigned.add(name)
            if name.upper() == name and len(name) > 1 and name not in seen_in:
                seen_in.add(name)
                dt, dt_src = resolve_dtype_src(name, source_hint=m.group(3))
                inputs.append(PortDecl(
                    id=name, name=name,
                    dtype=dt,
                    default=_r_literal(m.group(3)),
                    required=False,
                    hinted=dt_src == "hint",
                ))
            continue
        m_ret = _RETURN_RE.search(line)
        if m_ret:
            ret_names.append(m_ret.group(1))

    res.function_name = "r_script"
    res.description = " ".join(d for d in desc_lines if d)
    res.inputs = inputs

    non_input = [n for n in assigned_order if n not in seen_in]
    if ret_names:
        out_names = list(dict.fromkeys(ret_names))  # first-seen dedup
    elif non_input:
        out_names = [non_input[-1]]
    elif assigned_order:
        out_names = [assigned_order[-1]]
    else:
        out_names = ["result"]
    res.outputs = [PortDecl(id=n, name=n, dtype=dtype_from_name(n)) for n in out_names]
    return res


def _r_literal(expr: str | None):
    if not expr:
        return None
    e = expr.strip()
    if e in ("TRUE", "T"):
        return True
    if e in ("FALSE", "F"):
        return False
    if e in ("NULL", "NA"):
        return None
    if e.startswith('"') and e.endswith('"') or e.startswith("'") and e.endswith("'"):
        return e[1:-1]
    try:
        return int(e)
    except ValueError:
        pass
    try:
        return float(e)
    except ValueError:
        pass
    return e


def defs_never_called(code: str) -> bool:
    """An R body that assigns functions yet never calls them — the
    executor runs R top-level, so an uncalled definition is dead code.
    A bare top-level `function(...) {...}` statement counts too: it
    evaluates to a function object that is immediately discarded."""
    if re.search(r"(?m)^function\s*\(", code):
        return True
    names = function_names(code)
    if not names:
        return False
    masked = list(code)
    for m in _NODE_FN_RE.finditer(code):
        for i in range(m.start(), _fn_end(code, m.end())):
            masked[i] = " "
    rest = "".join(masked)
    return not any(
        re.search(rf"\b{re.escape(n)}\s*\(", rest) for n in names)


def calls_outside_defs(code: str, fn: str) -> bool:
    """`fn(` invoked anywhere outside the `x <- function(...)` spans —
    for an entry-fn node that call double-runs what the epilogue
    already invokes with the wired inputs."""
    masked = list(code)
    for m in _NODE_FN_RE.finditer(code):
        for i in range(m.start(), _fn_end(code, m.end())):
            masked[i] = " "
    return bool(re.search(rf"\b{re.escape(fn)}\s*\(", "".join(masked)))
