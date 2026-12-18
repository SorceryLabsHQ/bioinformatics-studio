# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Consolidated tool surface — the ~10 dispatch tools from
fundamentals/tools.md, built on the real services:

    file_op       -> FileService   (workspace-confined, etag'd, atomic)
    terminal_op   -> TerminalService
    runbook_op    -> OrchestratorService
    canvas_apply  -> .runbook doc -> FileService -> canvas_sync event
    canvas_read   -> scoped parse views
    db_query      -> catalog (nodes|runs|state)
    studio_control-> bus bridge to the frontend studio registry
    agent_op      -> todo/notify (self-ops)
    ask_user      -> suspends the turn for a human answer

Importing this package registers every op in DISPATCH — registration
is side-effect-by-import so the table and its op classes can never
drift from the modules that implement them.
"""

from . import agent_ops, bio_ops, db_ops, file_ops, graph_ops, notebook_ops, review_ops, runbook_ops, studio_ops, task_ops, terminal_ops, trace_ops, web_ops  # noqa: F401
from .base import (  # noqa: F401
    DISPATCH, OP_CLASS, Pending, ToolContext, ToolError,
    dispatch, err, ok, op_class,
)
from ..prompts import PromptError, prompt, prompt_json

# tool name -> the suite doc file carrying its description. Both canvas
# tools share graph.md — one doc covers the pair.
_DOC_FILES = {
    "file_op": "file_op", "terminal_op": "terminal_op",
    "runbook_op": "runbook_op", "canvas_apply": "graph",
    "canvas_read": "graph", "db_query": "db_query",
    "studio_control": "studio_control", "agent_op": "agent_op",
    "task_op": "task_op", "review_op": "review_op",
    "notebook_op": "notebook_board",
    "web_op": "web_op", "bio_fetch": "bio_fetch",
    "trace_op": "trace_op",
    "ask_user": "ask_user",
}


# tools whose full doc is already carried by a sibling tool — sending it
# twice cost ~2k tokens on every model step
_SHORT_DOCS = {
    "canvas_read": (
        "Inspect the workflow canvas without mutating it (full guide: the "
        "canvas_apply description). scope: summary (counts, node titles/"
        "kinds) | node (one node's full spec) | subgraph (node + wired "
        "neighbours) | code (one node's script) | errors; `target` = node "
        "id for node/subgraph/code. Read before you edit; never raw-write "
        ".runbook files with file_op."),
}


def _doc(name: str) -> str | None:
    """The tool's description from its suite doc — the file is the
    contract ('injected as that tool's docstring', per the suite
    README). Strips the '# Tool:' header."""
    file = _DOC_FILES.get(name)
    if not file:
        return None
    try:
        text = prompt(f"suite/tools/{file}").strip()
    except PromptError:
        return None
    lines = text.split("\n", 1)
    return (lines[1] if lines[0].startswith("# Tool") else text).strip()


def tool_schemas(flags: dict | None = None) -> list[dict]:
    """Schemas sent to the model — parameters from prompts/tools.json,
    descriptions from prompts/suite/tools/*.md (falls back to the
    json description if a doc is missing). Tools disabled via
    flags.disabled_tools don't reach the model at all — the gate
    still denies them as defense in depth."""
    disabled = set((flags or {}).get("disabled_tools") or [])
    if (flags or {}).get("db_queries_enabled") is False:
        disabled.add("db_query")
    if (flags or {}).get("web_enabled") is False:
        disabled.add("web_op")
    if (flags or {}).get("bio_enabled") is False:
        disabled.add("bio_fetch")
    # autonomy means no one is watching asks — don't offer ask_user at
    # all (the gate also denies it, but not sending the schema stops
    # the model burning a call to learn that)
    if (flags or {}).get("permission_mode") == "archmage":
        disabled.add("ask_user")
    out = []
    for t in prompt_json("tools")["tools"]:
        fn = dict(t["function"])
        if fn["name"] in disabled:
            continue
        if fn["name"] in _SHORT_DOCS:
            fn["description"] = _SHORT_DOCS[fn["name"]]
        elif doc := _doc(fn["name"]):
            fn["description"] = doc
        if fn["name"] == "db_query":
            from copy import deepcopy
            from ..catalog import REGISTRY
            fn["parameters"] = deepcopy(fn["parameters"])
            fn["parameters"]["properties"]["db"]["enum"] = sorted(REGISTRY)
        out.append({**t, "function": fn})
    return out


def tool_names() -> list[str]:
    return sorted(DISPATCH)
