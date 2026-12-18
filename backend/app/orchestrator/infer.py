# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Dtype inference — resolution order per CANVAS_AND_ORCHESTRATOR:

    annotation (File["cooler"], Table, int)  >  default value type  >  name-sniff

Bio's infer_handle_type was ~130 lines of keyword soup that mislabels
('MAX_LOCI_SEP' → figure). Ours is deliberately smaller: names only
decide dtypes when nothing better exists, and file-ish hints beat
generic buckets.
"""

from __future__ import annotations

import re
from typing import Any

# python annotation name → dtype. String annotations evaluated loosely:
# we match the annotation's own text, never import it.
_ANNOTATION_MAP = {
    "str": "string", "int": "int", "float": "float", "bool": "bool",
    "list": "list", "dict": "dict", "tuple": "list", "set": "list",
    "DataFrame": "table", "Table": "table", "Series": "table",
    "AnnData": "table", "ndarray": "list", "Path": "file", "str Path": "file",
}

_PY_LITERAL_DTYPES = {
    str: "string", bool: "bool", int: "int", float: "float",
    list: "list", dict: "dict",
}

# conservative name hints — applied LAST. Multi-word/prefixed patterns
# only; a bare 'size' says int but 'plot' does not say figure (Bio's
# bug: over-eager figure/file labels).
_NAME_HINTS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(^|_)(file|path|dir|filepath|outdir|output_dir|filename)(_|$)", re.I), "file"),
    (re.compile(r"\.(csv|tsv|txt|pdf|rds|json|bed|gtf|gff|bam|sam|fastq|fq|vcf|h5ad|cool|mcool|fa|fasta|fna|bw|bigwig|pdb|sdf)$", re.I), "file"),
    (re.compile(r"(fastq|fasta|bam|sam|vcf|bedpe|gtf|gff|cooler|mcool|h5ad|bigwig|pdb)$", re.I), "file"),
    (re.compile(r"(adata|anndata|counts_df|dataframe|_df$|^df$|_table$)", re.I), "table"),
    (re.compile(r"(^is_|^has_|^should_|^use_|^do_|_flag$|^flag$|verbose|debug|force$|skip_)", re.I), "bool"),
    (re.compile(r"(rate|ratio|frac|pct|percent|score|threshold|pvalue|p_val|logfc|lambda_|alpha$|beta$)", re.I), "float"),
    (re.compile(r"(^n_|_count$|^count$|num_|_num$|size$|len$|binsize|threads|cores|width|height|depth|seed|epoch|batch_size|resolution|window|max_loci|min_|max_|^k$|_k$|index$|idx$)", re.I), "int"),
    (re.compile(r"(list$|items$|samples$|genes$|markers$|features$|names$|cols$|columns$|indices$|_ids$)", re.I), "list"),
    (re.compile(r"(dict$|_map$|config$|params$|settings$|metadata$|_kwargs$)", re.I), "dict"),
    (re.compile(r"(name$|label$|title$|desc$|_id$|sample$|group$|condition$|key$|url$|prefix$|suffix$|pattern$|delim|sep$|genome|assembly|reference|strand)", re.I), "string"),
]


def dtype_from_annotation(ann: Any) -> str | None:
    """Annotation expression → dtype. Accepts ast node text like
    File["cooler"], List[int], pandas.DataFrame — matched by name."""
    if ann is None:
        return None
    text = ann if isinstance(ann, str) else str(ann)
    text = text.strip().strip("'\"")
    m = re.match(r"File\s*\[\s*[\"']([\w.]+)[\"']\s*\]", text)
    if m:
        return f"file:{m.group(1)}"
    if text in ("File", "pathlib.Path", "Path"):
        return "file"
    # strip module qualifier + generic params: pd.DataFrame → DataFrame,
    # List[int] → List
    base = re.sub(r"\[.*\]$", "", text).split(".")[-1]
    return _ANNOTATION_MAP.get(base) or _ANNOTATION_MAP.get(text)


_STR_FILE_EXT = re.compile(
    r"\.(csv|tsv|txt|bed|gtf|gff|bam|sam|fastq|fq|vcf|h5ad|cool|mcool|fa|"
    r"fasta|fna|bw|bigwig|pdb|sdf|rds|json|yaml|yml|pdf|"
    r"png|jpe?g|svg|gif|tiff?|webp)$", re.I)


def dtype_from_value(value: Any) -> str | None:
    """Literal default value → dtype. bool before int (bool subclasses
    int); a string that spells a data-file path is a file, not a string."""
    if value is None:
        return None
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, str) and _STR_FILE_EXT.search(value):
        return "file"
    dt = _PY_LITERAL_DTYPES.get(type(value))
    return dt


def dtype_from_hint(source_hint: str) -> str | None:
    """Literal evidence inside an assignment/expression — `x = "a.csv"` →
    file, `= 5` → int. This IS evidence; a bare name match is not."""
    if not source_hint:
        return None
    if re.search(r"[\'\"][^\'\"]*\.(csv|tsv|txt|bed|gtf|gff|bam|sam|fastq|fq|vcf|h5ad|cool|mcool|fa|fasta|bw|pdb|sdf|json|rds)[\'\"]", source_hint, re.I):
        return "file"
    if re.search(r"=\s*\[|c\(|list\(", source_hint):
        return "list"
    if re.search(r"=\s*\{", source_hint):
        return "dict"
    if re.search(r"=\s*[\"']?(True|False|TRUE|FALSE)\b", source_hint):
        return "bool"
    m = re.search(r"=\s*[\"']?(-?\d+\.\d+)", source_hint)
    if m:
        return "float"
    m = re.search(r"=\s*[\"']?(-?\d+)\b", source_hint)
    if m:
        return "int"
    return None


# -- port roles -----------------------------------------------------------------
#
# Every input socket is one of three things, and the type system used to
# treat them identically:
#   data — pipeline data the node consumes (h5ad, markers_csv, gene_list)
#   param — a scalar tunable (fmt, resolution, min_genes)
#   sink — a DESTINATION the node writes (out_file, png_path, out_dir)
# A sink is dtype `file` like a data input, so `umap.h5ad → plot.png_path`
# used to pass every check while meaning "write the PNG over the h5ad".
# Edges into sinks are compile errors; data inputs with a "" sentinel
# default count as required.

# destination-looking names: `out_file`, `output_dir`, `png_path`,
# `csv_path`, `report_dir`, `figure_file`, `save_path`, `write_dir`,
# `export`, `dest`… A name like `markers_csv` (an INPUT csv) does not
# match — the sink prefix leads the identifier.
_SINK_PREFIX = re.compile(
    r"^(out|output|save|write|dest|destination|png|pdf|svg|html|csv|tsv|"
    r"json|report|fig|figure|plot|export|dump)_", re.I)
_SINK_EXACT = re.compile(
    r"^(out|output|save_as|dest|destination|export)$", re.I)
# a name shared in+out that ends in a file-ish suffix AND isn't a generic
# pass-through (h5ad, path, data…): `csv_path`/`png_path` are destinations
# the function writes and then returns; `h5ad` is data flowing through.
_FILEISH_SUFFIX = re.compile(
    r"(_(path|file|dir|folder|png|csv|tsv|json|pdf|svg|html|zip|image))$",
    re.I)
_GENERIC_IO = frozenset({
    "path", "file", "dir", "folder", "filename", "filepath", "file_path",
    "in", "input", "input_file", "input_path", "input_dir", "data", "df",
    "table", "matrix", "h5ad", "adata", "anndata", "csv", "tsv", "json",
    "x", "items", "body", "value", "values", "list", "seq", "sequence",
    "query", "key", "id", "name",
})
# dtypes that can only ever be pipeline data — a literal default on one
# of these is still data (a `""` sentinel means "must be wired")
_DATA_DTYPES = frozenset({
    "file", "table", "list", "dict", "any", "blueprint", "structure",
    "track", "molecule", "score", "view", "report",
})


def port_role(name: str, *, dtype: str = "any", out_ids=(),
              default: Any = None) -> str:
    """'data' | 'param' | 'sink' — the socket's job, from its name +
    position. Sinks: destination-looking names (out_*/png_*/report_*)
    and file-ish names that appear on BOTH sides (csv_path in+out is
    write-then-return; h5ad in+out is a real input flowing through).
    Params: scalar-dtype knobs with a literal default. Data: the rest."""
    n = str(name).lower()
    if _SINK_PREFIX.match(n) or _SINK_EXACT.match(n):
        return "sink"
    if (n in {str(o).lower() for o in out_ids}
            and _FILEISH_SUFFIX.search(n) and n not in _GENERIC_IO):
        return "sink"
    if (default is not None
            and str(dtype).split(":")[0] not in _DATA_DTYPES):
        return "param"
    return "data"


def dtype_from_name(name: str, source_hint: str = "") -> str:
    """Last resort — name-sniffing. `source_hint` lets a caller pass the
    assignment RHS text for literal detection (x = "a.csv" → file)."""
    dt = dtype_from_hint(source_hint)
    if dt:
        return dt
    for pat, dt in _NAME_HINTS:
        if pat.search(name):
            return dt
    return "any"


def resolve_dtype_src(
    name: str,
    *,
    annotation: Any = None,
    default: Any = None,
    source_hint: str = "",
) -> tuple[str, str]:
    """resolve_dtype + provenance: 'annotation' | 'literal' | 'hint' |
    'any'. 'hint' marks a name-sniffed guess — it never outranks an
    authored declaration (validate_node_spec's dtype cross-check)."""
    dt = dtype_from_annotation(annotation)
    if dt:
        return dt, "annotation"
    if isinstance(default, str) and default == "":
        # an empty-string default is a sentinel — everything from here
        # down is a guess about the wire type
        hinted = dtype_from_hint(source_hint) or dtype_from_name(name)
        return (hinted, "hint") if hinted != "any" else ("string", "hint")
    dt = dtype_from_value(default)
    if dt:
        return dt, "literal"
    dt = dtype_from_hint(source_hint)
    if dt:
        return dt, "literal"
    dt = dtype_from_name(name)
    if dt != "any":
        return dt, "hint"
    return "any", "any"


def resolve_dtype(
    name: str,
    *,
    annotation: Any = None,
    default: Any = None,
    source_hint: str = "",
) -> str:
    """The ordered rule: annotation > default literal > name-sniff.
    An EMPTY-string default is a sentinel ('unset'), not type evidence —
    name-sniff decides, falling back to string."""
    return resolve_dtype_src(
        name, annotation=annotation, default=default, source_hint=source_hint,
    )[0]


def dtypes_compatible(src: str, dst: str, *, strict: bool = True) -> bool:
    """Edge validity: same dtype, either side 'any', or file:x → file
    widens. strict=False additionally allows int→float widening."""
    if src == dst or src == "any" or dst == "any":
        return True
    if dst == "file" and src.startswith("file:"):
        return True
    # file ↔ string: a file port carries a path string — same wire type,
    # different UI affordance (file picker vs text field)
    if {src.split(":")[0], dst.split(":")[0]} == {"file", "string"}:
        return True
    # molecule ↔ string: a ketcher export is a serialized structure
    # string (SMILES/molfile/InChI), and a string may carry one back
    if {src.split(":")[0], dst.split(":")[0]} == {"molecule", "string"}:
        return True
    # score ↔ dict: a scorer's envelope IS a typed dict — a dict port
    # can consume it, and a raw dict may feed a score-typed input
    if {src.split(":")[0], dst.split(":")[0]} == {"score", "dict"}:
        return True
    if not strict and src == "int" and dst == "float":
        return True
    return False
