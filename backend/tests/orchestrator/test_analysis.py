# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Analysis — signature IS the contract. Covers the dup-handle
regressions (BUG_duplicate_handles D1/D2/D3) and the Bio pitfalls."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator import analyze_code, validate_node  # noqa: E402
from app.orchestrator.infer import dtypes_compatible  # noqa: E402


# ── python @node ──────────────────────────────────────────────────────────

def test_py_node_signature_to_ports():
    r = analyze_code('''
@node
def call_dots(mcool: File["cooler"], binsize: int = 4096, assembly: str = "hg38"):
    """Call chromatin dots."""
    return {"bedpe": out_df}
''', "python")
    assert r.ok and r.has_node_decorator and r.function_name == "call_dots"
    ins = {p.name: p for p in r.inputs}
    assert ins["mcool"].dtype == "file:cooler" and ins["mcool"].required
    assert ins["binsize"].dtype == "int" and ins["binsize"].default == 4096
    assert not ins["binsize"].required
    assert ins["assembly"].default == "hg38"
    assert [p.name for p in r.outputs] == ["bedpe"]
    assert r.description == "Call chromatin dots."


def test_py_node_picks_decorated_fn_among_many():
    r = analyze_code('''
class Helper: pass
def util(x): return x
@node
def main(counts):
    return counts
def other(a, b): return a
''', "python")
    assert r.function_name == "main"
    assert [p.name for p in r.inputs] == ["counts"]


def test_py_node_decorator_args_override_signature():
    r = analyze_code('''
@node(inputs=["forced_in"], outputs=["forced_out"])
def f(a, b):
    return a
''', "python")
    assert [p.name for p in r.inputs] == ["forced_in"]
    assert [p.name for p in r.outputs] == ["forced_out"]


def test_py_node_bare_decorator():
    r = analyze_code('@node\ndef f(x): return x\n', "python")
    assert r.ok and r.function_name == "f"


def test_py_return_tuple_unpacks():
    r = analyze_code('@node\ndef f(x):\n    return a, b\n', "python")
    assert [p.name for p in r.outputs] == ["a", "b"]


def test_py_script_uppercase_inputs():
    r = analyze_code('''
INPUT_FILE = "reads.fq"
BINSIZE = 4096
df = load(INPUT_FILE)
print(df.head(BINSIZE))
''', "python")
    names = [p.name for p in r.inputs]
    assert "INPUT_FILE" in names and "BINSIZE" in names
    assert {p.name: p for p in r.inputs}["INPUT_FILE"].dtype == "file"
    assert {p.name: p for p in r.inputs}["BINSIZE"].dtype == "int"
    assert [p.name for p in r.outputs] == ["df"]


def test_py_script_used_but_unassigned_is_input():
    r = analyze_code("result = upstream_value * 2\n", "python")
    assert "upstream_value" in [p.name for p in r.inputs]


def test_py_d1_duplicate_assignment_no_dup_handle():
    """BUG_duplicate_handles D1 — DATA assigned twice must give ONE socket."""
    r = analyze_code('DATA = "a"\nDATA = "b"\nx = DATA\n', "python")
    assert [p.name for p in r.inputs].count("DATA") == 1


def test_py_syntax_error():
    r = analyze_code("def broken(:\n", "python")
    assert not r.ok and "Syntax error" in r.error


# ── bash ─────────────────────────────────────────────────────────────────

def test_bash_header_block_inputs():
    r = analyze_code('''
#!/bin/bash
REF="genome.fa"
THREADS=8
set -e
minimap2 -t $THREADS $REF reads.fq > out.bam
echo "__BASH_OUTPUT__ BAM=out.bam"
''', "bash")
    names = [p.name for p in r.inputs]
    assert names == ["REF", "THREADS"]
    assert [p.name for p in r.outputs] == ["BAM"]


def test_bash_header_stops_at_control_flow():
    r = analyze_code('''
INPUT="x"
if [ -f x ]; then
  LATE=1
fi
''', "bash")
    assert [p.name for p in r.inputs] == ["INPUT"]


def test_bash_single_letter_and_lower_ignored():
    r = analyze_code('R="ref"\ntmp="x"\nVAL="v"\n', "bash")
    assert [p.name for p in r.inputs] == ["VAL"]


def test_bash_d3_same_name_in_and_out_legal():
    """D3 — VAR as header input AND __BASH_OUTPUT__ output is legal."""
    r = analyze_code('VAR=1\necho "__BASH_OUTPUT__ VAR=$VAR"\n', "bash")
    assert [p.name for p in r.inputs] == ["VAR"]
    assert [p.name for p in r.outputs] == ["VAR"]


def test_bash_default_output_done():
    r = analyze_code('ls -la\n', "bash")
    assert [p.name for p in r.outputs] == ["done"]


# ── r ────────────────────────────────────────────────────────────────────

def test_r_uppercase_inputs():
    r = analyze_code('''
COUNTS <- read.csv("counts.csv")
ALPHA <- 0.05
fit <- COUNTS * ALPHA
''', "r")
    assert [p.name for p in r.inputs] == ["COUNTS", "ALPHA"]
    assert {p.name: p for p in r.inputs}["ALPHA"].dtype in ("float", "int")
    assert [p.name for p in r.outputs] == ["fit"]


def test_r_d2_duplicate_assignment_no_dup():
    r = analyze_code('DATA <- 1\nDATA <- 2\nx <- DATA\n', "r")
    assert [p.name for p in r.inputs].count("DATA") == 1


def test_r_return_names():
    r = analyze_code('fit <- function(x) {\n  return(x)\n}\nres <- fit(1)\nreturn(res)\n', "r")
    assert "res" in [p.name for p in r.outputs]


def test_r_entry_fn_signature_to_ports():
    """hub `function_name` picks `name <- function(...)` — parameters
    are inputs, the named list it returns are the outputs."""
    r = analyze_code('''
hello <- function(n, who = "R") {
  for (i in 1:n) cat(who)
  return(list(result = n, note = "done"))
}
''', "r", entry_fn="hello")
    assert r.function_name == "hello"
    assert [p.name for p in r.inputs] == ["n", "who"]
    assert {p.name: p for p in r.inputs}["who"].default == "R"
    assert {p.name: p for p in r.inputs}["n"].required
    assert [p.name for p in r.outputs] == ["result", "note"]


def test_r_entry_fn_label_falls_back_to_script():
    """`r_script`-style labels aren't symbols in the code — script
    conventions still apply (the corpus's dominant R shape)."""
    r = analyze_code('XX <- 6\ny <- XX * 7\n', "r", entry_fn="r_script")
    assert r.function_name == "r_script"
    assert [p.name for p in r.inputs] == ["XX"]
    assert [p.name for p in r.outputs] == ["y"]


def test_r_entry_fn_among_several():
    r = analyze_code('prep <- function(a) {\n  return(a)\n}\n'
                     'main <- function(b) {\n  return(list(out = b))\n}\n',
                     "r", entry_fn="main")
    assert [p.name for p in r.inputs] == ["b"]
    assert [p.name for p in r.outputs] == ["out"]


def test_r_return_var_names():
    r = analyze_code('f <- function(x) {\n  return(x * 2)\n}\n',
                     "r", entry_fn="f")
    assert [p.name for p in r.outputs] == ["result"]


def test_r_returns_in_branches_collect():
    r = analyze_code('f <- function(x) {\n'
                     '  if (x) return(ok) else return(fail)\n}\n',
                     "r", entry_fn="f")
    assert [p.name for p in r.outputs] == ["ok", "fail"]


def test_r_entry_fn_params_with_nested_defaults():
    r = analyze_code('f <- function(a = c(1,2), b) {\n  return(b)\n}\n',
                     "r", entry_fn="f")
    assert [p.name for p in r.inputs] == ["a", "b"]


# ── dtype rules ──────────────────────────────────────────────────────────

def test_dtype_annotation_beats_default():
    from app.orchestrator.infer import resolve_dtype
    # annotation wins over default literal type
    assert resolve_dtype("p", annotation='File["vcf"]', default="x") == "file:vcf"
    assert resolve_dtype("p", default=5) == "int"
    assert resolve_dtype("p", default=True) == "bool"
    assert resolve_dtype("unknown_xyz") == "any"


def test_type_compat():
    assert dtypes_compatible("file:cooler", "file:cooler")
    assert dtypes_compatible("any", "int")
    assert dtypes_compatible("file:cooler", "file")
    assert not dtypes_compatible("file:cooler", "int")
    assert dtypes_compatible("int", "float", strict=False)


# ── the common validator ─────────────────────────────────────────────────

def test_validate_requires_node_for_defs():
    v = validate_node("def f(x): return x\n", "python")
    assert not v.valid
    assert "@node" in v.errors[0]


def test_validate_plain_script_ok():
    v = validate_node("X = 1\nprint(X)\n", "python")
    assert v.valid


def test_validate_bash_always_ok():
    v = validate_node("echo hi\n", "bash")
    assert v.valid


def test_validate_empty_and_lang():
    assert not validate_node("", "python").valid
    assert not validate_node("x", "julia").valid


def test_validate_r_function_without_marker():
    v = validate_node("my_fn <- function(x) { x }\n", "r")
    assert not v.valid
    assert "@node" in v.errors[0]


def test_validate_decorator_flag_relaxes():
    from app.orchestrator import OrchestratorFlags
    flags = OrchestratorFlags(require_node_decorator=False)
    v = validate_node("def f(x): return x\n", "python", flags=flags)
    assert v.valid
