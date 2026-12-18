# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wrapper codegen - every node runs as preamble + inputs + user code +
epilogue inside one subprocess (the node boundary). The preamble is the
injected stdlib - the ONLY privileged channel (CANVAS_AND_ORCHESTRATOR
§node runtime contract):

    artifact_write(name, value)  -> file artifact + output registration
    artifact_read(ref)           -> read an upstream artifact path/value
    progress(pct, msg)           -> progress event -> node badge
    display(value)               -> MIME bundle -> output panel

Wire protocol on stdout: lines prefixed __SORCERY_EVENT__ carry JSON
events the executor demuxes; everything else is a log line. outputs.json
in the workdir is the return channel - {name: {kind:inline|artifact}}.

Inputs: workdir/inputs.json {name: value|{"__artifact__": path}} -
the executor resolves edges to artifact paths and params to literals.
"""

from __future__ import annotations

import ast
import json
import re
import shutil
import sys
from typing import Any

from ..analysis.python_ast import strip_input_lines
from ..analysis.r_lang import function_names
from ..plan import PlanNode

EVENT_PREFIX = "__SORCERY_EVENT__ "

# ---------------------------------------------------------------- python

_PY_PREAMBLE = '''
import json as _sj, os as _so, sys as _ss, pickle as _sp, traceback as _stb

_SORCERY_INPUTS = _so.environ["SORCERY_INPUTS"]
_SORCERY_OUTPUTS = _so.environ["SORCERY_OUTPUTS"]
_SORCERY_ARTIFACTS = _so.environ["SORCERY_ARTIFACTS"]
_so.makedirs(_SORCERY_ARTIFACTS, exist_ok=True)

def _emit(kind, **kw):
    _ss.stdout.write("__SORCERY_EVENT__ " + _sj.dumps({"kind": kind, **kw}) + "\\n")
    _ss.stdout.flush()

def node(*_a, **_k):
    # @node / @node(...) passthrough - user code may decorate handlers
    if len(_a) == 1 and callable(_a[0]) and not _k:
        return _a[0]
    return lambda _fn: _fn

def progress(pct, msg=""):
    _emit("progress", pct=pct, msg=msg)

def display(value, **meta):
    from sorcery_mime import bundle as _bundle  # injected module below
    _emit("display", bundle=_bundle(value), meta=meta)

def artifact_write(port, value):
    """Persist a port value: JSON-inline if small, else pickle artifact.
    Matplotlib figures become PNG files - pickling a Figure drags every
    plotted array along (hundreds of MB) and nothing could render it."""
    if hasattr(value, "savefig"):
        try:
            _pn = _so.path.basename(str(port)).replace("\\\\", "_").lstrip(".") or "out"
            _pp = _so.path.join(_SORCERY_ARTIFACTS, f"{_pn}.png")
            value.savefig(_pp, format="png", dpi=110, bbox_inches="tight")
            return {"kind": "artifact", "path": _pp, "format": "file",
                    "mime": "image/png"}
        except Exception:
            pass
    # a returned value that IS a real file becomes a file artifact -
    # the card shows the path, image/* mimes pop out, downstream gets
    # the committed path (format:"file" passthrough). Only paths under
    # a sorcery-owned root promote - any other readable path stays an
    # inline string. Sources outside the stage dir are staged in first:
    # commit() MOVES the file and only accepts stage-dir paths.
    try:
        _vp = _so.path.expanduser(_so.fsdecode(value)) \
            if isinstance(value, str) or hasattr(value, "__fspath__") \
            else None
    except Exception:
        _vp = None
    if _vp and _so.path.isfile(_vp):
        _ap = _so.path.realpath(_vp)
        _roots = [_so.path.realpath(_r) for _r in
                  (_SORCERY_ARTIFACTS, _so.environ.get("SORCERY_WORK_DIR"),
                   _so.environ.get("SORCERY_RUNBOOK_DIR"),
                   _so.environ.get("SORCERY_WS_ROOT")) if _r]
        if any(_ap == _r or _ap.startswith(_r + _so.sep) for _r in _roots):
            _art_root = _so.path.realpath(_SORCERY_ARTIFACTS)
            if not _ap.startswith(_art_root + _so.sep):
                import shutil as _shl
                _pn = _so.path.basename(str(port)).replace("\\\\", "_") \\
                    .lstrip(".") or "out"
                _dst = _so.path.join(_SORCERY_ARTIFACTS,
                                     _pn + "__" + _so.path.basename(_ap))
                _shl.copy2(_ap, _dst)
                _ap = _dst
            return {"kind": "artifact", "path": _ap, "format": "file",
                    "mime": _sm_detect_mime(_ap)}
    try:
        enc = _sj.dumps(value)
        if len(enc) <= {max_inline}:
            return {"kind": "inline", "value": value}
    except (TypeError, ValueError):
        pass
    # port is a filename - flatten separators and strip leading dots so
    # a port like '../x' can never write outside the stage dir
    _pname = _so.path.basename(str(port)).replace("\\\\", "_").lstrip(".") or "out"
    path = _so.path.join(_SORCERY_ARTIFACTS, f"{_pname}.pkl")
    with open(path, "wb") as _f:
        _sp.dump(value, _f)
    _spec = {"kind": "artifact", "path": path, "format": "pickle"}
    # DataFrames stay pickles (downstream nodes want the real object) but
    # ride a small head preview so the node card can render a table
    if hasattr(value, "columns") and hasattr(value, "head") and hasattr(value, "shape"):
        try:
            _h = value.iloc[:50, :20]
            _rows = _sj.loads(_h.to_json(orient="values", date_format="iso", default_handler=str))
            _spec["mime"] = "application/x-sorcery-table"
            _spec["preview"] = {"cols": [str(c) for c in _h.columns], "rows": _rows,
                                "shape": [int(value.shape[0]), int(value.shape[1])]}
        except Exception:
            pass
    return _spec

def artifact_read(ref):
    """ref: a path or {"kind","path","format"} spec -> value. 'format'
    (json|pickle|file) wins; extension sniffing is the fallback for
    bare paths."""
    if isinstance(ref, dict):
        if ref.get("kind") == "inline":
            return ref.get("value")
        if ref.get("kind") == "artifact":
            fmt, ref = ref.get("format", ""), ref.get("path")
            if fmt == "pickle":
                with open(str(ref), "rb") as _f:
                    return _sp.load(_f)
            if fmt == "json":
                with open(str(ref)) as _f:
                    return _sj.load(_f)
            return str(ref)      # format:"file" -> path passthrough
    ref = str(ref)
    if ref.endswith(".pkl"):
        with open(ref, "rb") as _f:
            return _sp.load(_f)
    if ref.endswith(".json"):
        with open(ref) as _f:
            return _sj.load(_f)
    return ref  # file artifacts pass as paths - the node's job to open

with open(_SORCERY_INPUTS) as _f:
    _INPUTS = _sj.load(_f)
def _resolve(v):
    if isinstance(v, dict):
        if v.get("kind") == "inline":
            return v.get("value")
        if v.get("kind") == "artifact":
            return artifact_read(v)
        if "__artifact__" in v:
            return artifact_read(v["__artifact__"])
    return v
'''

_PY_MIME = '''
# --- sorcery_mime: the injected bundle() helper -------------------------
import types as _smt, base64 as _smb, io as _smi, json as _smj, sys as _sms
_sorcery_mime = _smt.ModuleType("sorcery_mime")
def _sm_detect_mime(path):
    # mirrors orchestrator/mime.py::detect_mime - keep the maps in sync
    import mimetypes as _smm
    _ext = "." + path.rsplit(".", 1)[-1].lower() if "." in path else ""
    _custom = {
        ".h5ad": "application/x-anndata",
        ".cool": "application/x-cooler", ".mcool": "application/x-cooler",
        ".pdb": "chemical/x-pdb", ".sdf": "chemical/x-mdl-sdfile",
        ".bam": "application/x-bam", ".sam": "text/x-sam",
        ".vcf": "text/x-vcf", ".bed": "text/x-bed", ".bedpe": "text/x-bedpe",
        ".gtf": "text/x-gtf", ".gff": "text/x-gff",
        ".fasta": "text/x-fasta", ".fa": "text/x-fasta", ".fna": "text/x-fasta",
        ".fastq": "text/x-fastq", ".fq": "text/x-fastq",
        ".bw": "application/x-bigwig", ".bigwig": "application/x-bigwig",
        ".parquet": "application/x-parquet",
        ".runbook": "application/x-sorcery-runbook",
        ".blueprint": "application/x-sorcery-blueprint",
    }
    if _ext in _custom:
        return _custom[_ext]
    return _smm.guess_type(path)[0] or "application/octet-stream"
def _sm_bundle(value):
    out = {}
    if value is None:
        return {"text/plain": "null"}
    if hasattr(value, "savefig"):
        try:
            b = _smi.BytesIO(); value.savefig(b, format="png", bbox_inches="tight")
            out["image/png"] = _smb.b64encode(b.getvalue()).decode()
        except Exception:
            pass
    if hasattr(value, "_repr_html_"):
        try:
            h = value._repr_html_()
            if h: out["text/html"] = h
        except Exception:
            pass
    # a value that IS a real file -> the path as text (+ the image inline
    # when it fits) - same promotion artifact_write gives a returned path
    try:
        _fp = _so.path.expanduser(_so.fsdecode(value)) \
            if isinstance(value, str) or hasattr(value, "__fspath__") \
            else None
    except Exception:
        _fp = None
    if _fp and _so.path.isfile(_fp):
        out["text/plain"] = _fp
        _m = _sm_detect_mime(_fp)
        if _m.startswith("image/"):
            try:
                if _so.path.getsize(_fp) <= 65536:
                    with open(_fp, "rb") as _fh:
                        out[_m] = _smb.b64encode(_fh.read()).decode()
            except Exception:
                pass
        return out
    try:
        out["application/json"] = _smj.dumps(value, default=str)
    except Exception:
        pass
    out.setdefault("text/plain", value if isinstance(value, str) else repr(value)[:8192])
    return out
_sorcery_mime.bundle = _sm_bundle
_sorcery_mime.detect_mime = _sm_detect_mime
_sms.modules["sorcery_mime"] = _sorcery_mime
'''

_PY_EPILOGUE_CALL = '''
# auto-call the entry function - only injected names as kwargs so
# unconnected inputs keep their function defaults (Bio's None-override bug)
if __name__ == "__main__" or True:
    try:
        _fn = globals().get({fn!r})
        if not callable(_fn):
            raise RuntimeError(f"node function {fn!r} not defined")
        _kwargs = {k: _resolve(v) for k, v in _INPUTS.items() if v is not None}
        # declared-input type check - a wrongly-typed edge/param WARNS
        # here, naming the port + both types, and the call proceeds:
        # dtype mismatches are advisory end-to-end (compile warns, the
        # edge wires, the function decides what it can handle - a parse
        # fn wired string->int on purpose must not be refused). If the
        # function can't handle the type its own traceback still lands.
        _DECL_IN = {in_dtypes!r}
        _DT_CHECK = {
            "string": (str,), "file": (str,),
            "int": (int,), "float": (int, float), "bool": (bool,),
            "list": (list, tuple), "dict": (dict,),
        }
        for _k, _v in _kwargs.items():
            _want = _DECL_IN.get(_k)
            if not _want or _want == "any" or _want.startswith("file:"):
                continue
            _types = _DT_CHECK.get(_want.split(":")[0])
            if _types and not isinstance(_v, _types) \
                    or (_want == "int" and isinstance(_v, bool)):
                print(
                    f"[sorcery] warning: input '{_k}' expected {_want}, got "
                    f"{type(_v).__name__}: {_v!r}", file=_ss.stderr)
            if _want == "float" and isinstance(_v, bool):
                print(
                    f"[sorcery] warning: input '{_k}' expected float, "
                    f"got bool: {_v!r}", file=_ss.stderr)
        _result = _fn(**_kwargs)
        _outs = {}
        _decl = {outputs!r}
        if _result is not None:
            if isinstance(_result, dict):
                for _o in _decl:
                    if _o in _result:
                        _outs[_o] = _result[_o]
                if _decl and _decl[0] not in _outs:
                    _outs[_decl[0]] = _result
            elif isinstance(_result, tuple) and len(_decl) > 1:
                for _o, _v in zip(_decl, _result):
                    _outs[_o] = _v
            elif _decl:
                _outs[_decl[0]] = _result
        # also honor explicit artifact_write-style globals for undeclared outs
        for _o in _decl:
            if _o not in _outs and _o in globals():
                _outs[_o] = globals()[_o]
        _payload = {_k: artifact_write(_k, _v) for _k, _v in _outs.items()}
        with open(_SORCERY_OUTPUTS, "w") as _f:
            _sj.dump(_payload, _f)
        _emit("outputs_written", ports=list(_payload))
        # every port echoes to the console - the node's output surface:
        # file artifacts print their path, inline values print as JSON
        # (the smart log line renders record-lists as tables)
        for _k, _spec in _payload.items():
            try:
                if isinstance(_spec, dict) and _spec.get("kind") == "artifact":
                    print(f"[output] {_k}: {_spec.get('path')}")
                else:
                    _v = _spec.get("value") \\
                        if isinstance(_spec, dict) else _spec
                    _s = _v if isinstance(_v, str) \\
                        else _sj.dumps(_v, default=str)
                    print(f"[output] {_k}: {_s[:2000]}")
            except Exception:
                pass
    except SystemExit:
        raise
    except Exception:
        _stb.print_exc()
        with open(_SORCERY_OUTPUTS + ".err", "w") as _f:
            _f.write(_stb.format_exc())
        _ss.exit(3)
'''

_PY_EPILOGUE_SCRIPT = '''
# script node - collect declared output names from globals
try:
    _decl = {outputs!r}
    _outs = {}
    for _o in _decl:
        if _o in globals():
            _outs[_o] = globals()[_o]
    _payload = {_k: artifact_write(_k, _v) for _k, _v in _outs.items()}
    with open(_SORCERY_OUTPUTS, "w") as _f:
        _sj.dump(_payload, _f)
    _emit("outputs_written", ports=list(_payload))
    for _k, _spec in _payload.items():
        try:
            if isinstance(_spec, dict) and _spec.get("kind") == "artifact":
                print(f"[output] {_k}: {_spec.get('path')}")
            else:
                _v = _spec.get("value") if isinstance(_spec, dict) else _spec
                _s = _v if isinstance(_v, str) else _sj.dumps(_v, default=str)
                print(f"[output] {_k}: {_s[:2000]}")
        except Exception:
            pass
except SystemExit:
    raise
except Exception:
    _stb.print_exc()
    with open(_SORCERY_OUTPUTS + ".err", "w") as _f:
        _f.write(_stb.format_exc())
    _ss.exit(3)
'''


# Extension-hub pack sources embed Bio's module-level call trailer:
#   _kw = {k: globals()[k] for k in ('a', 'b') if k in globals()}
#   _res = fn(**_kw)
#   globals().update(_res if isinstance(_res, dict) else {'result': _res})
# It executes at import time - BEFORE the epilogue injects input kwargs -
# so the node crashes on its own defaults ("x is required"), and would
# double-run if globals were injected early. The epilogue owns the call;
# the trailer is cut here, keeping the pack file itself untouched.
_PACK_CALL_TRAILER = re.compile(
    r"\n+_kw = \{k: globals\(\)\[k\] for k in \([^)]*\) if k in globals\(\)\}\s*\n"
    r"_res = [A-Za-z_]\w*\(\*\*_kw\)\s*\n"
    r"globals\(\)\.update\([^\n]*\)\s*$")


def _suppress_main_guards(code: str) -> str:
    """`if __name__ == "__main__":` inside node code is ALWAYS true here
    - the wrapper execs under __main__ - so a pasted script's argparse
    block fires at import (defaults), then the epilogue calls the entry
    function AGAIN with the wired inputs: one run, two executions
    ("hello world" x5 then xn). Entry-fn mode owns the call; the guard
    must not. The test is rewritten in place (`==` -> False, `!=` ->
    True) via AST spans so the wrapper.py->user line map survives.
    Compound tests (`__main__` or'd with something else) stay - they
    depend on the other clause and are the user's problem."""
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return code
    lines = code.splitlines(keepends=True)
    edits: list[tuple[int, int, int, str]] = []

    def _isname(v: ast.expr) -> bool:
        return isinstance(v, ast.Name) and v.id == "__name__"

    def _ismain(v: ast.expr) -> bool:
        return isinstance(v, ast.Constant) and v.value == "__main__"

    for node in ast.walk(tree):
        t = node.test if isinstance(node, ast.If) else None
        if (t is None or t.lineno != t.end_lineno
                or not isinstance(t, ast.Compare) or len(t.ops) != 1
                or not isinstance(t.ops[0], (ast.Eq, ast.NotEq))
                or len(t.comparators) != 1):
            continue
        l, r = t.left, t.comparators[0]
        if not ((_isname(l) and _ismain(r)) or (_ismain(l) and _isname(r))):
            continue
        repl = "False" if isinstance(t.ops[0], ast.Eq) else "True"
        edits.append((t.lineno - 1, t.col_offset, t.end_col_offset, repl))
    if not edits:
        return code
    # splice bottom-up so earlier offsets stay valid
    for ln, sc, ec, repl in sorted(edits, reverse=True):
        lines[ln] = lines[ln][:sc] + repl + lines[ln][ec:]
    return "".join(lines)


def build_python(node: PlanNode, provided_inputs: set[str],
                 max_inline: int = 8192) -> str:
    """Full wrapper for a python node. Entry function (@node or hub
    function_name) -> auto-call; script -> strip top-level assignments to
    injected names (so edge values beat script defaults) then collect
    declared outputs."""
    preamble = _PY_PREAMBLE.replace("{max_inline}", str(int(max_inline))) + _PY_MIME
    code = node.code
    decl = [p.name for p in node.out_ports]
    in_dtypes = {p.name: p.dtype for p in node.in_ports}

    fn = node.entry_fn or _analysis_fn_name(node)
    if node.language == "python" and fn:
        code = _suppress_main_guards(_PACK_CALL_TRAILER.sub("", code))
        epilogue = _PY_EPILOGUE_CALL.replace("{fn!r}", repr(fn)).replace(
            "{in_dtypes!r}", repr(in_dtypes)).replace(
            "{outputs!r}", repr(decl)).replace("{outputs}", repr(decl))
    else:
        code = strip_input_lines(code, provided_inputs)
        epilogue = _PY_EPILOGUE_SCRIPT.replace("{outputs!r}", repr(decl)).replace(
            "{outputs}", repr(decl))
    return preamble + "\n# ---- user code ----\n" + code + "\n" + epilogue


def _analysis_fn_name(node: PlanNode) -> str | None:
    """@node-decorated name, or None for plain scripts (script analysis
    never sets function_name)."""
    from ..analysis import analyze_code
    return analyze_code(node.code, "python").function_name


# ----------------------------------------------------------------- bash

def build_bash(node: PlanNode, provided_inputs: set[str]) -> str:
    """Header assignments become defaults: `VAR=x` ->
    `VAR="${SORCERY_IN_VAR-x}"` - an injected edge value wins, otherwise
    the script's own default applies unchanged. __BASH_OUTPUT__ markers
    pass straight through to stdout where the executor reads them."""
    lines = node.code.splitlines()
    out: list[str] = ["#!/usr/bin/env bash", "set -o pipefail"]
    assign_re = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$")
    in_header, in_cont = True, False
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            out.append(raw)
            continue
        if in_cont:
            out.append(raw)
            in_cont = line.endswith("\\")
            continue
        if line.endswith("\\"):
            out.append(raw)
            in_cont = True
            continue
        if in_header:
            m = assign_re.match(line)
            if m and len(m.group(1)) > 1 and m.group(1).upper() == m.group(1):
                name = m.group(1)
                out.append(f'{name}="${{SORCERY_IN_{name}:-{_sh_default(m.group(2))}}}"')
                continue
            if line.startswith("set ") or "=" in line:
                out.append(raw)
                continue
            in_header = False
        out.append(raw)
    # epilogue: emit declared outputs that are set as vars - a user
    # marker already emitting the same name must not be overwritten
    # with an empty expansion.
    decl = [p.name for p in node.out_ports]
    for name in decl:
        if name != "done":
            out.append(
                f'if [ "${{{name}+x}}" = x ]; then '
                f'echo "__BASH_OUTPUT__ {name}=${{{name}}}"; fi')
    return "\n".join(out) + "\n"


def _sh_default(expr: str) -> str:
    """Default expr for ${VAR:-expr}. We wrap in double quotes already -
    strip a redundant outer pair ('"hi"' -> hi) and escape the rest.

    `$`/`` ` `` stay live on purpose: the author's default is itself
    often an expansion (`VAR="${VAR:-x}"` -> nested `${SORCERY_IN_VAR:-
    ${VAR:-x}}` is legal - escaping the inner `$` leaves a stray `}`
    literal tacked onto injected values). Only `"` must be escaped or
    it would close the surrounding quotes."""
    expr = expr.strip()
    if len(expr) >= 2 and expr[0] == '"' and expr[-1] == '"':
        expr = expr[1:-1]
    elif len(expr) >= 2 and expr[0] == "'" and expr[-1] == "'":
        expr = expr[1:-1]
    return expr.replace('"', '\\"')


# --------------------------------------------------------------------- r

def build_r(node: PlanNode, provided_inputs: set[str]) -> str:
    """R wrapper: .sorcery_in reads SORCERY_IN_<NAME> env (JSON via
    jsonlite, else deparse'd literal); header `NAME <- x` assignments
    rewrite to lazy-default form. Epilogue serializes declared outputs
    with jsonlite."""
    preamble = r'''
.sorcery_in <- function(name, default) {
    # supervisor exports SORCERY_IN_<NAME> uppercased, non-alnum -> '_'
    key <- paste0("SORCERY_IN_", gsub("[^A-Z0-9_]", "_", toupper(name)))
    v <- Sys.getenv(key, unset = "")
    if (v == "") return(force(default))
    if (requireNamespace("jsonlite", quietly = TRUE)) {
        tryCatch(jsonlite::fromJSON(v), error = function(e) v)
    } else {
        tryCatch(eval(parse(text = v)), error = function(e) v)
    }
}
.sorcery_emit <- function(kind, ...) {
    cat("__SORCERY_EVENT__ ", jsonlite::toJSON(list(kind = kind, ...), auto_unbox = TRUE), "\n", sep = "")
}
progress <- function(pct, msg = "") .sorcery_emit("progress", pct = pct, msg = msg)
node <- function(f, ...) { if (is.function(f)) f else function(x) x }
'''
    lines = node.code.splitlines()
    assign_re = re.compile(r"^([A-Za-z_][A-Za-z0-9_.]*)\s*(<-|=)\s*(.+)$")
    out: list[str] = [preamble]
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            out.append(raw)
            continue
        m = assign_re.match(line)
        if m and m.group(1).upper() == m.group(1) and len(m.group(1)) > 1 \
                and m.group(1) in provided_inputs:
            name = m.group(1)
            out.append(f'{name} <- .sorcery_in("{name}", ({m.group(3).strip()}))')
        else:
            out.append(raw)

    decl = [p.name for p in node.out_ports]
    # function-style node (hub function_name / canvas @node) -> the
    # epilogue owns the call, like the python path; script-style runs
    # top-level and serializes whatever globals the code leaves behind
    fn = node.entry_fn
    if fn and fn in function_names(node.code):
        args = "".join(
            f'if (Sys.getenv("SORCERY_IN_'
            f'{re.sub(r"[^A-Z0-9_]", "_", p.name.upper())}"'
            f', unset = "") != "") '
            f'.sorcery_args[["{p.name}"]] <- .sorcery_in("{p.name}", NULL)\n'
            for p in node.in_ports)
        epilogue = f'''
# ---- sorcery epilogue: auto-call the entry function ----
# injected inputs only - unconnected params keep their signature defaults
.sorcery_args <- list()
{args}if (!(exists("{fn}") && is.function(get("{fn}"))))
    stop("node function '{fn}' is not defined")
.sorcery_ret <- do.call("{fn}", .sorcery_args)
.sorcery_outputs <- list()
.decl <- c({", ".join(f'"{d}"' for d in decl)})
if (!is.null(.sorcery_ret)) {{
    .rn <- if (is.list(.sorcery_ret)) names(.sorcery_ret) else NULL
    if (!is.null(.rn)) {{
        for (.nm in .decl) if (.nm %in% .rn)
            .sorcery_outputs[[.nm]] <- .sorcery_ret[[.nm]]
    }}
    if (length(.decl) > 0 && !(.decl[1] %in% names(.sorcery_outputs)))
        .sorcery_outputs[[.decl[1]]] <- .sorcery_ret
}}
# globals fallback - a function may still publish outputs via <<-
for (.nm in .decl)
    if (!(.nm %in% names(.sorcery_outputs)) && exists(.nm))
        .sorcery_outputs[[.nm]] <- get(.nm)
writeLines(jsonlite::toJSON(.sorcery_outputs, auto_unbox = TRUE, null = "null"),
           Sys.getenv("SORCERY_OUTPUTS"))
'''
    else:
        epilogue = f'''
# ---- sorcery epilogue: serialize declared outputs ----
.sorcery_outputs <- list()
for (.nm in c({", ".join(f'"{d}"' for d in decl) or ""})) {{
    if (exists(.nm)) .sorcery_outputs[[.nm]] <- get(.nm)
}}
writeLines(jsonlite::toJSON(.sorcery_outputs, auto_unbox = TRUE, null = "null"),
           Sys.getenv("SORCERY_OUTPUTS"))
'''
    return "\n".join(out) + "\n" + epilogue


def _is_packaged() -> bool:
    """True when running inside a compiled app bundle. Nuitka injects
    `__compiled__` into every compiled module (it does NOT set
    sys.frozen — that's PyInstaller); PyInstaller sets sys.frozen and
    sys._MEIPASS. sys.executable in both is the app binary, never a
    python interpreter."""
    return ("__compiled__" in globals()
            or bool(getattr(sys, "frozen", False))
            or bool(getattr(sys, "_MEIPASS", None)))


def _python_fallback() -> str:
    """Interpreter for a python node with no env pin. sys.executable is
    right in dev (the venv carries the deps) but WRONG in packaged
    builds: sys.executable is the sorcery-worker binary, which has no
    script mode — `worker -u wrapper.py` boots a second server, and on
    server deployments the pot user can't even exec it (/srv is o-rwx),
    surfacing as `env: '/srv/backend/sorcery-worker': Permission
    denied` (exit 126). Frozen builds fall back to a real interpreter
    on PATH."""
    if _is_packaged():
        py = shutil.which("python3") or shutil.which("python")
        if py:
            return py
        raise FileNotFoundError(
            "no python interpreter on PATH and the node pins none — "
            "install the workflow's packs or select an env")
    return str(sys.executable)


def build_script(node: PlanNode, provided_inputs: set[str],
                 *, max_inline: int | None = None) -> tuple[list[str], str]:
    """Dispatch -> (argv, script_text). The caller writes script_text to
    the node workdir and execs argv. node.env selects the interpreter -
    a hub package installs its own env (install.sh -> conda env) and the
    node's env.python points at it."""
    interp = node.env.get("interpreter") or node.env.get(node.language)
    if node.language == "python":
        # -u: stdout is a PIPE, not a tty - without it python block-
        # buffers print() and the node console shows every line in one
        # burst at process exit instead of streaming (argv[-1] must stay
        # the wrapper filename - the caller writes script to it).
        # Default to THIS process's interpreter (sys.executable), not a
        # bare "python3" - Windows desktops often have no python3 on PATH
        # while the packaged worker embeds a usable Python.
        return [str(interp or _python_fallback()), "-u", "wrapper.py"], \
            build_python(node, provided_inputs,
                         max_inline=max_inline if max_inline is not None else 8192)
    if node.language == "bash":
        return [str(interp or "bash"), "wrapper.sh"], \
            build_bash(node, provided_inputs)
    if node.language == "r":
        return [str(interp or "Rscript"), "wrapper.R"], \
            build_r(node, provided_inputs)
    raise ValueError(f"no executor for language {node.language!r}")


def inputs_json(bindings: dict[str, Any]) -> str:
    return json.dumps(bindings, default=str)
