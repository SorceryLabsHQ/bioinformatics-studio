# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""canvas_apply / canvas_read — the runbook graph surface (backend-owned).

Per CONTROL_STUDIO §6 + ATOMIC_SYNC: the FILE is the authority. The
agent's graph ops mutate the parsed .runbook document, write it back
through FileService (atomic + etag), and emit ONE canvas_sync event —
every open canvas applies a patch, dirty editors hit the normal
external-change flow. No second write path, no per-op syncs.

The raw JSON document is mutated directly (nodes[]/edges[] lists) and
re-parsed through parse_runbook before writing — the same tolerant
parser the compiler uses, so a malformed result can't persist.
"""

from __future__ import annotations

import difflib
import json
import re
import uuid
from typing import Any

from ...files.errors import NotFoundError
from ...orchestrator.infer import port_role
from ...orchestrator.runbook import empty_runbook_doc, parse_runbook
from . import node_author
from .base import ToolContext, ToolError, err, ok, open_file, register, require, ws_id
from .graph_layout import place_new_nodes

# a shared data node feeding more consumers than this reads as a hub of
# crossing wires — prefer per-consumer literal inputs
FANOUT_MAX = 1

VALID_OPS = {
    "add_node", "remove_node", "move_node", "resize_node",
    "set_param", "del_param", "update_params", "set_label", "set_desc",
    "add_edge", "remove_edge", "rename", "set_env", "set_hints",
}


# -- document helpers --------------------------------------------------------


def _load(ctx: ToolContext, args: dict[str, Any], init: bool = False):
    """Read through FileService (size cap + etag) — the etag is what
    canvas_apply uses to refuse blind overwrites (invariant 3).

    init=True turns 'missing' into a seeded canonical doc instead of an
    error, so a new .runbook is born in the right format; a file that
    exists but is unreadable is still a hard error, never overwritten."""
    ws, path = args.get("ws"), args.get("path")
    if not ws or not path:
        raise ToolError("bad_args", "needs {ws, path} of a .runbook")
    # models echo the error text's "<ws>:<path>" form back as the path
    if str(path).startswith(f"{ws}:"):
        path = str(path)[len(str(ws)) + 1:]
        args = {**args, "path": path}
    if str(path).endswith((".nbk", ".nbook")):
        # nbk parses as JSON — without this guard canvas_apply would
        # happily inject nodes[]/edges[] into a notebook doc
        raise ToolError(
            "bad_doc",
            f"{path} is a notebook, not a runbook — use notebook_op")
    files = require(ctx, "files", "file service")
    ws = ws_id(ctx, ws)
    try:
        abs_path = files.resolve(str(ws), str(path))
    except Exception as e:
        raise ToolError("bad_path", f"can't resolve {ws}:{path} — {e}")
    try:
        doc = files.read(abs_path)
    except NotFoundError:
        if not init:
            raise ToolError("not_found", f"can't read {ws}:{path} — not found")
        if not str(path).endswith(".runbook"):
            raise ToolError(
                "bad_path",
                f"init only births .runbook files — {path} "
                "(use notebook_op create for .nbk)")
        stem = str(path).rsplit("/", 1)[-1][:-len(".runbook")]
        return files, abs_path, empty_runbook_doc(name=stem), ""
    except Exception as e:
        raise ToolError("not_found", f"can't read {ws}:{path} — {e}")
    try:
        raw = json.loads(doc["content"])
    except json.JSONDecodeError as e:
        raise ToolError("bad_doc", f"{path} is not valid JSON: {e}")
    if not isinstance(raw, dict):
        raise ToolError("bad_doc", f"{path} is not a runbook document")
    return files, abs_path, raw, doc["etag"]


def _node_of(endpoint: Any) -> str:
    """Edge endpoints are 'node' or 'node.port' — compare node ids
    exactly ('qc' must never match 'qc_2')."""
    return str(endpoint or "").split(".")[0]


def _nodes(raw: dict[str, Any]) -> list[dict[str, Any]]:
    nodes = raw.setdefault("nodes", [])
    if not isinstance(nodes, list):
        raise ToolError("bad_doc", "runbook 'nodes' is not a list")
    return nodes


def _edges(raw: dict[str, Any]) -> list[dict[str, Any]]:
    edges = raw.setdefault("edges", [])
    if not isinstance(edges, list):
        raise ToolError("bad_doc", "runbook 'edges' is not a list")
    return edges


def _as_dict(v: Any, field: str) -> dict[str, Any]:
    """params/env arrive in every shape a model can invent — dict is
    correct, a list of single-key dicts or 'k=v' strings gets folded,
    anything else errors NAMING the field (a raw TypeError left the
    model bisecting its apply for four retries)."""
    if isinstance(v, dict):
        return dict(v)
    if isinstance(v, (list, tuple)):
        out: dict[str, Any] = {}
        for i, item in enumerate(v):
            if isinstance(item, dict):
                out.update(item)
            elif isinstance(item, str) and "=" in item:
                k, _, val = item.partition("=")
                out[k.strip()] = val.strip()
            else:
                raise ToolError(
                    "bad_args",
                    f"{field}: expected an object {{key: value}} — got "
                    f"a list with a non-pair entry {item!r} at [{i}]")
        return out
    raise ToolError(
        "bad_args",
        f"{field}: expected an object {{key: value}}, got "
        f"{type(v).__name__} {str(v)[:80]!r}")


def _slug(text: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(text or "").lower()).strip("_")


def _new_id(nodes: list[dict[str, Any]], title: Any) -> str:
    """Readable id from the node's title ('calculate_descriptors', then
    '_2'…) — wiring by name works, and the doc is legible to a human."""
    base = _slug(title) or "node"
    taken = {str(n.get("id")) for n in nodes}
    if base not in taken:
        return base
    i = 2
    while f"{base}_{i}" in taken:
        i += 1
    return f"{base}_{i}"


def _try_node(nodes: list[dict[str, Any]], key: str, loose: bool = False
              ) -> dict[str, Any] | None:
    """Resolve a node by what the model actually calls it: exact id,
    then a unique title/label (case-insensitive), then a unique ref —
    so nodes added earlier in the SAME batch (whose ids were generated)
    can still be wired by name. Ambiguity raises with the candidates."""
    key = str(key or "")
    for n in nodes:
        if n.get("id") == key:
            return n
    low = key.strip().lower()
    if not low:
        return None
    for label_of in (
        lambda n: str(n.get("title") or n.get("label") or "").lower(),
        lambda n: str(n.get("ref") or "").lower(),
    ):
        hits = [n for n in nodes if label_of(n) == low]
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            ids = ", ".join(str(n.get("id")) for n in hits[:8])
            raise ToolError(
                "ambiguous",
                f"'{key}' matches {len(hits)} nodes — use an id: {ids}")
    # wiring only: a UNIQUE loose match ('descriptors' for 'Calculate
    # Descriptors') — models name nodes informally. Never for ops that
    # change or delete a node; several candidates fall through to a
    # not_found that lists them
    k = _slug(key)
    if loose and len(k) >= 3:
        loose = [n for n in nodes
                 if k in _slug(n.get("id")) or k in _slug(n.get("title"))]
        if len(loose) == 1:
            return loose[0]
    return None


def _find_node(nodes: list[dict[str, Any]], node_id: str) -> dict[str, Any]:
    hit = _try_node(nodes, node_id)
    if hit is not None:
        return hit
    have = ", ".join(
        f"{n.get('id')}" + (f" ({n.get('title')})" if n.get("title") else "")
        for n in nodes[:10]) or "none yet"
    raise ToolError("not_found",
                    f"no node '{node_id}' — nodes in this doc: {have}")


def _edge_id(e: dict[str, Any]) -> str:
    return str(e.get("id") or f"{e.get('from')}->{e.get('to')}")


# -- ops ---------------------------------------------------------------------


def _node_ref(op: dict[str, Any]) -> str:
    """Node-targeting ops take {id} — node_id/target/node/ref tolerated
    (models pattern-transfer `target` from canvas_read, pass
    {node:"id"} or {node:{id:...}} meaning the id, or `ref` for the
    node they mean). A dotted id ('n5.result') is an ENDPOINT — the
    node is the segment before the first dot; the suffix is the
    port/param the model meant."""
    raw = op.get("id") or op.get("node_id") or op.get("target")
    if raw is None:
        node = op.get("node")
        if isinstance(node, str):
            raw = node
        elif isinstance(node, dict):
            raw = node.get("id") or node.get("node_id")
    if raw is None:
        raw = op.get("ref")
    raw = str(raw or "")
    return raw.split(".", 1)[0] if "." in raw else raw


def _inline_key(op: dict[str, Any]) -> str:
    """The dotted suffix of a node ref, if any — 'post_filter.args'
    means id=post_filter, key=args."""
    raw = str(op.get("id") or op.get("node_id") or op.get("target")
              or op.get("ref") or "")
    return raw.split(".", 1)[1] if "." in raw else ""


def _param_key(op: dict[str, Any]) -> str:
    """{key} is the field — `param` tolerated for the same reason, and
    a `node.param` id supplies it when no key was given."""
    return str(op.get("key") or op.get("param") or _inline_key(op) or "")


def _set_param(params: dict[str, Any], dotted: str, value: Any) -> None:
    """Dotted keys write nested — 'value.representation' means
    params['value']['representation'], not a literal dotted key."""
    parts = [p for p in dotted.split(".") if p]
    if not parts:
        raise ToolError("bad_args", "set_param needs {key, value}")
    node = params
    for p in parts[:-1]:
        nxt = node.get(p)
        if not isinstance(nxt, dict):
            nxt = {}
            node[p] = nxt
        node = nxt
    node[parts[-1]] = value


def _del_param(params: dict[str, Any], dotted: str) -> None:
    parts = [p for p in dotted.split(".") if p]
    node = params
    for p in parts[:-1]:
        node = node.get(p)
        if not isinstance(node, dict):
            return
    if parts:
        node.pop(parts[-1], None)


def _split_endpoint(nodes: list[dict[str, Any]], text: Any
                    ) -> tuple[dict[str, Any] | None, str]:
    """'node', 'node.port' or 'Title.port' → (node, port). Whole string
    first (a title may contain dots), then id.port, then title.port."""
    t = str(text or "")
    if not t:
        return None, ""
    hit = _try_node(nodes, t)
    if hit is not None:
        return hit, ""
    if "." in t:
        for head, port in (t.split(".", 1), t.rsplit(".", 1)):
            hit = _try_node(nodes, head)
            if hit is not None:
                return hit, port
    # strict forms failed — only now allow a unique loose name match
    hit = _try_node(nodes, t, loose=True)
    if hit is not None:
        return hit, ""
    if "." in t:
        for head, port in (t.split(".", 1), t.rsplit(".", 1)):
            hit = _try_node(nodes, head, loose=True)
            if hit is not None:
                return hit, port
    return None, ""


def _ports(node: dict[str, Any], key: str) -> list[dict[str, Any]]:
    return [p for p in (node.get(key) or [])
            if isinstance(p, dict) and p.get("id")]


def _dtype_ok(a: Any, b: Any) -> bool:
    a, b = str(a or "any"), str(b or "any")
    return (a == b or "any" in (a, b) or {a, b} == {"string", "file"}
            or {a, b} == {"int", "float"})


def _fmt_ports(ports: list[dict[str, Any]]) -> str:
    return ", ".join(f"{p['id']}:{p.get('dtype') or 'any'}" for p in ports)


def _role_of(node: dict[str, Any], p: dict[str, Any]) -> str:
    """Port role the compiler will assign — a declared role wins, else
    the name/dtype/default sniff (infer.port_role). Lets the tool
    surface a sink BEFORE the doc write instead of as a compile error
    after it."""
    declared = str(p.get("role") or "")
    if declared:
        return declared
    out_ids = {q["id"] for q in _ports(node, "out")}
    return port_role(str(p["id"]), dtype=str(p.get("dtype") or "any"),
                     out_ids=out_ids, default=p.get("default"))


def _pick_port(node: dict[str, Any], key: str, other: dict[str, Any],
               other_port: dict[str, Any] | None, taken: set[str],
               role: str) -> str:
    """Choose the unspecified end of an edge: the only port; else a
    port named like the other end's; else the only dtype-compatible
    free one; else one whose id appears in the other node's name
    ('smiles' for a 'smiles_input' node). Still ambiguous → a typed
    error listing id:dtype so the next call is right."""
    ports = _ports(node, key)
    if key == "in":
        # sink ports reject edges at compile — never auto-pick one;
        # keep the full list only when every in-port is a sink so the
        # explicit check below still names the real port
        data = [p for p in ports if _role_of(node, p) != "sink"]
        if data:
            ports = data
    nid = node.get("id")
    if not ports:
        raise ToolError("bad_args", f"{nid} has no {role} to wire")
    if len(ports) == 1:
        return str(ports[0]["id"])
    if other_port and any(p["id"] == other_port.get("id") for p in ports):
        return str(other_port["id"])
    pool = [p for p in ports if f"{nid}.{p['id']}" not in taken] or ports
    if other_port:
        compat = [p for p in pool
                  if _dtype_ok(other_port.get("dtype"), p.get("dtype"))]
        if len(compat) == 1:
            return str(compat[0]["id"])
        pool = compat or pool
    name = f"{other.get('id')} {other.get('title') or ''}".lower()
    named = [p for p in pool if str(p["id"]).lower() in name]
    if len(named) == 1:
        return str(named[0]["id"])
    flag = "src_handle" if role == "out-ports" else "dst_handle"
    raise ToolError(
        "bad_args",
        f"{nid} needs a {flag} — pick one: {_fmt_ports(pool)}")


def _norm_edge(edge: dict[str, Any], nodes: list[dict[str, Any]],
               edges: list[dict[str, Any]] | None = None
               ) -> dict[str, Any]:
    """Edge dict → the doc shape {from: 'node.port', to: 'node.port'}.

    Endpoints accept a node id, a unique title/ref, or 'node.port', in
    any of the aliases the model sends (from/to, src/dst, source/target)
    with ports as src_handle/dst_handle/sourceHandle/targetHandle. A
    missing port is inferred (_pick_port) when the node declares ports;
    nodes without declared ports keep a bare endpoint."""
    frm = str(edge.get("from") or edge.get("src") or edge.get("source") or "")
    to = str(edge.get("to") or edge.get("dst") or edge.get("target") or "")
    sh = str(edge.get("src_handle") or edge.get("sourceHandle")
             or edge.get("src_port") or "")
    th = str(edge.get("dst_handle") or edge.get("targetHandle")
             or edge.get("dst_port") or "")
    if not frm:
        raise ToolError("bad_args", "edge needs a source node")
    if not to:
        raise ToolError("bad_args", "edge needs a target node")
    sn, sport = _split_endpoint(nodes, frm)
    dn, dport = _split_endpoint(nodes, to)
    if sn is None:
        _find_node(nodes, frm)          # raises not_found with the node list
    if dn is None:
        _find_node(nodes, to)
    sport, dport = sh or sport, th or dport
    sp = next((p for p in _ports(sn, "out") if p["id"] == sport), None)
    dp = next((p for p in _ports(dn, "in") if p["id"] == dport), None)
    taken = {str(e.get("to")) for e in (edges or [])}
    if sport and _ports(sn, "out") and sp is None:
        outs = _ports(sn, "out")
        if len(outs) == 1:
            # only one out-port — a wrong port NAME still names the
            # one possible source ('result' vs the guessed 'output')
            sport, sp = str(outs[0]["id"]), outs[0]
        else:
            raise ToolError(
                "bad_args", f"{sn['id']} has no out-port '{sport}' — "
                f"out-ports: {_fmt_ports(outs)}")
    if dport and _ports(dn, "in") and dp is None:
        ins = _ports(dn, "in")
        if len(ins) == 1:
            # same for the target: 'smiles' on a script node whose
            # only in-port is 'args' — one port, one meaning
            dport, dp = str(ins[0]["id"]), ins[0]
        else:
            raise ToolError(
                "bad_args", f"{dn['id']} has no in-port '{dport}' — "
                f"in-ports: {_fmt_ports(ins)}")
    if not sport and _ports(sn, "out"):
        sport = _pick_port(sn, "out", dn, dp, set(), "out-ports")
        sp = next(p for p in _ports(sn, "out") if p["id"] == sport)
    if not dport and _ports(dn, "in"):
        dport = _pick_port(dn, "in", sn, sp, taken, "in-ports")
        dp = next(p for p in _ports(dn, "in") if p["id"] == dport)
    if dp is not None and _role_of(dn, dp) == "sink" \
            and not str(sn.get("ref") or "").startswith(
                ("sys:data:", "sys:chem:")):
        # a literal-carrier edge (sys:data:/sys:chem:) IS the allowed
        # way to give a destination a path — it resolves to the
        # literal, same as a param. Produced artifacts stay banned:
        # they'd hand the node the upstream file's path to overwrite.
        raise ToolError(
            "sink_port",
            f"{dn['id']}.{dp['id']} is a write destination — set it via "
            "set_param or feed it a literal (sys:data:*); wiring a "
            "produced artifact in would clobber it")
    out = {"from": f"{sn['id']}.{sport}" if sport else str(sn["id"]),
           "to": f"{dn['id']}.{dport}" if dport else str(dn["id"])}
    if edge.get("id"):
        out["id"] = edge["id"]
    return out


def _rule_warnings(node: dict[str, Any],
                   edges: list[dict[str, Any]]) -> list[str]:
    """Advisory checks on a gate's `rules` after a param write —
    problems that compile but silently break auto-decisions. A rule
    without `node` reads the gate's wired `in` source; a rule without
    `path` can't evaluate at all."""
    rules = (node.get("params") or {}).get("rules")
    if not isinstance(rules, list) or not rules:
        return []
    warns = []
    wired = any(_node_of(e.get("to")) == node.get("id")
                and str(e.get("to") or "").split(".")[-1] == "in"
                for e in edges)
    for i, r in enumerate(rules):
        if not isinstance(r, dict):
            continue
        if not r.get("path"):
            warns.append(
                f"rules[{i}] has no path — run the source node "
                "(runbook_op cast_node) then read its outputs "
                "(runbook_op artifacts) and pick a real key")
        if not r.get("node") and not wired:
            warns.append(
                f"rules[{i}] has no node and the gate's `in` is "
                "unwired — name a source node or wire one into `in`")
    return warns


def _check_param_key(node: dict[str, Any], key: str) -> None:
    """A pack node's settings are its in-ports (and its few params) — a
    typo'd key would silently write a dead param nothing reads. Other
    node kinds (blueprint family, scripts) take open-ended params."""
    ref = str(node.get("ref") or "")
    if not (ref.startswith("custom:") or node_author.is_authored(node)):
        return
    root = str(key).split(".", 1)[0]
    ports = {str(p["id"]) for p in _ports(node, "in")}
    ports |= {str(p.get("name")) for p in _ports(node, "in") if p.get("name")}
    valid = set((node.get("params") or {})) | ports
    if root in valid:
        return
    near = difflib.get_close_matches(root, sorted(valid), n=3)
    settable = sorted(valid - {"code", "function_name"})
    raise ToolError(
        "bad_param",
        f"{node.get('id')} ({ref}) has no input or param '{root}'"
        + (f" — did you mean {near}?" if near else "")
        + f" — settable: {settable}")


def _unknown_ref(ref: str, ctx: ToolContext | None) -> ToolError:
    from ..catalog import nodes as _cat
    near = _cat.nearest(ctx, ref) if ctx is not None else []
    return ToolError(
        "unknown_ref",
        f"no node '{ref}' in the catalog"
        + (f" — nearest: {near}" if near else "")
        + " (db_query nodes search_many finds real refs)")


def _fanout_warnings(raw: dict[str, Any], touched: set[str]) -> list[str]:
    """Lint: one data node wired to many consumers makes a hub of
    crossing edges. Per-node settings belong on the node itself
    (set_param on the port). Inspect edge-only edits too."""
    nodes, edges = _nodes(raw), _edges(raw)
    touched = touched | {_node_of(e.get("from")) for e in edges
                         if _edge_id(e) in touched}
    out: list[str] = []
    for n in nodes:
        ref = str(n.get("ref") or "")
        if n.get("id") not in touched or not ref.startswith(
                ("sys:data:", "sys:chem:")):
            continue
        consumers = {_node_of(e.get("to")) for e in edges
                     if _node_of(e.get("from")) == n.get("id")}
        if len(consumers) > FANOUT_MAX:
            out.append(
                f"'{n.get('title') or n.get('id')}' feeds {len(consumers)} "
                f"nodes — a hub of crossing wires. Per-node settings "
                "(threads, seeds, thresholds) go on each node via "
                "set_param; prefer a separate literal input per consumer "
                "unless a shared control is intentional. Preserve real "
                "producer dependencies.")
    return out


def _bp_warnings(raw: dict[str, Any], touched: set[str]) -> list[str]:
    """Blueprint ai/repeat config that can't take effect — ai.enabled
    while the loop decider stays non-agent, or decider 'agent' with
    the routine off — compiles clean but the campaign ignores it (or
    errors at run time). Say so at apply time, not run time."""
    out: list[str] = []
    for n in _nodes(raw):
        ref = str(n.get("ref") or "")
        if n.get("id") not in touched or ref != "sys:blueprint:runbook":
            continue
        p = n.get("params")
        if not isinstance(p, dict):
            continue
        ai = p.get("ai")
        opt = p.get("optimizer")
        ai_on = bool(isinstance(ai, dict) and ai.get("enabled")) or \
            bool(isinstance(opt, dict) and opt.get("ai_assist"))
        loop = p.get("loop")
        loop = loop if isinstance(loop, dict) else {}
        source = str(loop.get("source") or "items")
        decider = str(loop.get("decider") or "agent")
        label = n.get("title") or n.get("id")
        if ai_on and not (source == "plan"
                          or (source == "step" and decider == "agent")):
            out.append(
                f"'{label}': ai.enabled is on but the loop never "
                "consults it — set params.loop.source to 'step' with "
                "decider 'agent' (or source 'plan'), else the run "
                "fails with 'ai participation needs …'")
        if ai_on and source in ("step", "plan") \
                and not loop.get("binds"):
            out.append(
                f"'{label}': ai is on but loop.binds is empty — the "
                "routine has no slots to bind each iteration and the "
                "blueprint runs once like a plain node; add "
                "loop.binds [{'{'}slot:'inner_node.port'{'}'}]")
        if not ai_on and (source == "plan"
                          or (source == "step" and decider == "agent")):
            out.append(
                f"'{label}': decider asks an agent that is off — "
                "enable params.ai.enabled (agent + prompt), or switch "
                "decider to 'search' (needs optimizer.policy)")
        gen = p.get("generator")
        gen = gen if isinstance(gen, dict) else {}
        if gen.get("enabled"):
            gmode = str(gen.get("mode") or "materialize")
            gfeed = str(gen.get("feed") or "proposer")
            gouts = gen.get("out") or []
            bind_slots = {str(b.get("slot") or "")
                          for b in loop.get("binds") or []
                          if isinstance(b, dict)}
            if not gen.get("path"):
                out.append(
                    f"'{label}': generator enabled but "
                    "params.generator.path is empty — the runbook "
                    "that builds candidates")
            if decider == "generator" and ai_on:
                out.append(
                    f"'{label}': decider 'generator' and ai.enabled "
                    "are both on — the ai is ignored; disable "
                    "params.ai.enabled or pick decider 'agent'")
            if gmode == "once" and gfeed != "none":
                out.append(
                    f"'{label}': generator mode 'once' runs before "
                    "the loop — feed has no iteration history to "
                    "give; use feed 'none'")
            if gmode == "materialize" and gfeed == "proposer" \
                    and not ai_on \
                    and not (isinstance(p.get("optimizer"), dict)
                             and p["optimizer"].get("policy")):
                out.append(
                    f"'{label}': feed 'proposer' has no proposer — "
                    "enable ai or an optimizer.policy, else the "
                    "generator sees an empty payload")
            if not gouts:
                out.append(
                    f"'{label}': generator.out is empty — its "
                    "output never reaches a bind")
            bad = [str(m.get("to") or "") for m in gouts
                   if isinstance(m, dict)
                   and str(m.get("to") or "")
                   and str(m.get("to") or "") not in bind_slots]
            if bad:
                out.append(
                    f"'{label}': generator.out maps to {bad} which "
                    "no loop.binds row declares — add the bind or "
                    "retarget the out")
    return out


def _op_kind(op: dict[str, Any]) -> str:
    """The op's verb — `op` is canonical; `action`/`kind`/`type` and
    bare node/edge dicts are tolerated (the live-eval failure shapes:
    models drop the key entirely and dump the payload)."""
    kind = str(op.get("op") or op.get("action") or op.get("kind") or "")
    if not kind:
        cand = str(op.get("type") or "")
        if cand in VALID_OPS:
            kind = cand
    if not kind:
        nested = op.get("node")
        if isinstance(op.get("edge"), dict):
            kind = "add_edge"
        elif not any(k in op for k in ("src", "dst", "from", "to",
                                       "key", "param", "value",
                                       "edge_id")) and (
                (op.get("ref") or op.get("node_id"))
                or (isinstance(nested, dict)
                    and (nested.get("ref") or nested.get("id")))):
            kind = "add_node"
    return kind


def _apply_op(raw: dict[str, Any], op: dict[str, Any],
              ctx: ToolContext | None = None) -> dict[str, Any]:
    """Apply one graph op to the raw doc; returns {touched: [...]}."""
    kind = _op_kind(op)
    if kind not in VALID_OPS:
        raise ToolError("unknown_op",
                        f"graph op '{kind}' — each op dict needs an "
                        f"'op' key, one of {sorted(VALID_OPS)}")
    nodes, edges = _nodes(raw), _edges(raw)

    if kind == "add_node":
        node = op.get("node")
        if not isinstance(node, dict):
            # flat form — {op, ref, id, title, params} with no wrapper
            flat = {k: v for k, v in op.items() if k not in ("op", "node")}
            if not (flat.get("ref") or flat.get("node_id")
                    or str(flat.get("type") or "").startswith(
                        ("sys:", "custom:"))):
                raise ToolError("bad_args", "add_node needs {node:{...}}")
            node = flat
        node = _as_dict(node, "add_node.node")
        # every other op takes `id` at the op level, so models write
        # {"op":"add_node","id":"x","node":{...}} — honor it, or the
        # node silently gets a different id than the one they wire to
        if op.get("id") and not node.get("id"):
            node["id"] = op["id"]
        # a node the model WROTE (source code on a script/ref-less node)
        # goes through the pack validation gate — derived ports,
        # function_name, hub/pack shape — never the generic args/result
        authored = node_author.wants_authoring(node)
        if authored:
            # authored specs read `description` — let `desc` spell it too
            if not node.get("description") and node.get("desc"):
                node["description"] = node["desc"]
            node = node_author.author_node(node)
        elif not node.get("desc") and node.get("description"):
            # plain node — `description` is the def-level key; the
            # per-instance card caption is `desc`
            node["desc"] = node.pop("description")
        # the params the model actually wrote — kept apart from the
        # catalog-default merge below so an idempotent re-declare only
        # updates what was sent, never resets existing values
        supplied_params = _as_dict(node.get("params") or {},
                                   "add_node.node.params")
        # a known catalog ref gets its real shape — the model only
        # needs to name it; ports/kind/title/params fill in so the
        # node is wireable and compiles. Accepts ref OR node_id and
        # rewrites bare custom ids to the custom:<id> ref the
        # compiler resolves.
        ref = str(node.get("ref") or node.get("node_id") or "")
        if not ref and not authored:
            # models mimic the saved-doc shape and send the kind under
            # `type` — a namespaced type IS the ref; anything else
            # ref-less stores a port-less ghost that only surfaces
            # later as a cryptic bad_socket on the first edge
            t = str(node.get("type") or "")
            if t.startswith(("sys:", "custom:")):
                ref = t
                node["ref"] = t
                node.pop("type", None)
            else:
                raise ToolError(
                    "bad_args",
                    "add_node needs node.ref — e.g. {node:{id:'x', "
                    "ref:'sys:data:string'}} or a catalog/custom node "
                    "id (the saved doc's `type` field is not the ref)")
        from ...orchestrator import sysnodes
        from ...orchestrator.nodepacks import CustomNodeStore
        sysdef = sysnodes.get(ref)
        if sysdef is None and ref.startswith("custom:"):
            # misnamespaced sys ref — 'custom:script:python' means
            # 'sys:script:python' unless a custom node claims the id
            store0 = CustomNodeStore(ctx.store) if ctx else None
            claimed = store0 and (store0.get(ref)
                                  or store0.get(ref.split(":", 1)[-1]))
            alt = "sys:" + ref[len("custom:"):]
            if not claimed and sysnodes.get(alt):
                ref = alt
                node["ref"] = alt
                sysdef = sysnodes.get(alt)
        if authored:
            pass    # validated node — ports/kind/params already derived
        elif sysdef:
            node.setdefault("kind", sysdef.get("kind") or "tool")
            node.setdefault("title", sysdef.get("title"))
            # the canvas renders label first — keep it in sync with
            # whatever title the node ended up with
            node.setdefault("label", node.get("title"))
            node.setdefault("language", sysdef.get("language") or "")
            if not node.get("in"):
                node["in"] = json.loads(json.dumps(sysdef["in"]))
            if not node.get("out"):
                node["out"] = json.loads(json.dumps(sysdef["out"]))
            merged = dict(sysdef.get("params") or {})
            merged.update(
                _as_dict(node.get("params") or {},
                         "add_node.node.params"))
            node["params"] = merged
        else:
            store = CustomNodeStore(ctx.store) if ctx else None
            entry = (store and (store.get(ref)
                                or store.get(ref.split(":", 1)[-1])))
            if entry:
                node["ref"] = f"custom:{entry['node_id']}"
                node.setdefault("kind", entry.get("kind") or "script")
                node.setdefault("title", entry.get("title"))
                # canvas title reads label first; origin lets it resolve
                # the pack def for icon/ports even when label is absent
                node.setdefault("label", node.get("title"))
                node.setdefault("origin", node["ref"])
                node.setdefault("language",
                                entry.get("language") or "")
                if not node.get("in"):
                    node["in"] = json.loads(
                        json.dumps(entry.get("in") or []))
                if not node.get("out"):
                    node["out"] = json.loads(
                        json.dumps(entry.get("out") or []))
                # supplied keys are checked against the CATALOG entry's
                # ports/params — after the merge every key would look valid
                declared = {"id": node.get("id") or entry["node_id"],
                            "ref": node["ref"], "in": entry.get("in") or [],
                            "params": entry.get("params") or {}}
                for k in _as_dict(node.get("params") or {},
                                  "add_node.node.params"):
                    _check_param_key(declared, k)
                merged = dict(entry.get("params") or {})
                merged.update(
                    _as_dict(node.get("params") or {},
                             "add_node.node.params"))
                node["params"] = merged
            elif ref and not ref.startswith("sys:") \
                    and not (node.get("in") or node.get("out")):
                raise _unknown_ref(ref, ctx)
            elif ref:
                node.setdefault("ref", ref)
        if not node.get("id"):
            node["id"] = _new_id(nodes, node.get("title") or node.get("ref"))
        elif (sysdef and ref.startswith(("sys:data:", "sys:chem:"))
              and node.get("title") == sysdef.get("title")):
            # a value-carrier the model NAMED reads as that name on the
            # canvas ("input_smiles"), not as the generic "String"
            node["title"] = str(node["id"])
            node["label"] = str(node["id"])
        existing = next((n for n in nodes if n.get("id") == node["id"]),
                        None)
        if existing is not None:
            # re-declaring a node that already exists: the model names
            # nodes in later stage batches. Same ref → satisfied — the
            # supplied params merge in (they're the declared intent);
            # a DIFFERENT ref is a real collision and still an error
            if str(existing.get("ref") or "") == str(node.get("ref") or ""):
                same = True
            elif not str(existing.get("ref") or "") and ref:
                # healing a ghost — an earlier `type:`-shaped add left
                # the node ref-less; re-declaring with a real ref
                # should FIX it, not collide
                existing["ref"] = str(node.get("ref") or ref)
                for k in ("kind", "title", "language"):
                    if node.get(k) and not existing.get(k):
                        existing[k] = node[k]
                for k in ("in", "out"):
                    if node.get(k) and not existing.get(k):
                        existing[k] = node[k]
                same = True
            else:
                same = False
            if same:
                if authored and node_author.apply_code_edit(
                        existing, edges, supplied_params):
                    supplied_params = {
                        k: v for k, v in supplied_params.items()
                        if k not in ("code", "function_name")}
                for k in supplied_params:
                    _check_param_key(existing, k)
                existing.setdefault("params", {}).update(supplied_params)
                if node.get("title") and not existing.get("title"):
                    existing["title"] = node["title"]
                return {"touched": [existing["id"]],
                        "warnings": [
                            f"node '{existing['id']}' already exists — "
                            "kept it and merged the supplied params; "
                            "don't re-add it next batch"]}
            raise ToolError(
                "duplicate_id",
                f"node id '{node['id']}' already exists as "
                f"'{existing.get('ref')}' — pick another id "
                "or omit it")
        node.setdefault("type", node.get("kind") or "script")
        # generated nodes stream their work: the Output console always
        # lands open (graph.md tells the model the same — never send
        # output_open:false). The user's later close persists through
        # patchNodeUi's own file write; a re-declare merges params
        # without touching ui, so this never fights the user.
        ui = dict(node.get("ui") or {})
        ui["output_open"] = True
        node["ui"] = ui
        nodes.append(node)
        extra: dict[str, Any] = {}
        warns: list[str] = []
        if ref.startswith("sys:") and not sysdef and not node.get("in"):
            warns.append(
                f"ref '{ref}' is not in the backend catalog — "
                "check it with db_query nodes search")
        # only the script refs ship the generic "runs as its own
        # process" line — catalog nodes have real descriptions already.
        # authored nodes: `description` becomes the def caption, so
        # missing it leaves the card bare in the same way
        if (authored and not node.get("description")) or \
                (not authored and ref.startswith("sys:script:")
                 and not node.get("desc")):
            warns.append(
                f"'{node['id']}' has no desc — its card shows the ref's "
                "generic line. Call set_desc with one short line: what "
                "this node does in THIS pipeline (~10 words)")
        if warns:
            extra["warnings"] = warns
        made = {"id": node["id"], "title": node.get("title") or "",
                "ref": node.get("ref") or ""}
        if authored:
            # the real, derived ports — what add_edge must name
            made["in"] = [p["id"] for p in _ports(node, "in")]
            made["out"] = [p["id"] for p in _ports(node, "out")]
        return {"touched": [node["id"]], "created": [made], **extra}

    if kind == "remove_node":
        nid = str(_find_node(nodes, _node_ref(op))["id"])
        nodes[:] = [n for n in nodes if n.get("id") != nid]
        edges[:] = [e for e in edges
                    if _node_of(e.get("from")) != nid
                    and _node_of(e.get("to")) != nid]
        return {"touched": [nid]}

    if kind in ("move_node", "resize_node"):
        node = _find_node(nodes, _node_ref(op))
        nid = str(node["id"])
        # the canvas reads positions/sizes from node.ui — writing any
        # other key is silently ignored by every open editor
        ui = dict(node.get("ui") or {})
        if kind == "move_node":
            ui["x"] = op.get("x", ui.get("x", 0))
            ui["y"] = op.get("y", ui.get("y", 0))
        else:
            for dst, keys in (("w", ("w", "width")), ("h", ("h", "height"))):
                for k in keys:
                    if op.get(k) is not None:
                        ui[dst] = op[k]
                        break
        node["ui"] = ui
        node.pop("position", None)   # legacy key from earlier agent writes
        return {"touched": [nid]}

    if kind in ("set_param", "del_param", "update_params"):
        node = _find_node(nodes, _node_ref(op))
        nid = str(node["id"])
        params = node.setdefault("params", {})
        if kind == "set_param":
            key = _param_key(op)
            _check_param_key(node, key)
            # new code on a script node re-runs the validation gate and
            # re-derives its ports instead of landing as a raw string
            if not (key in ("code", "function_name")
                    and node_author.apply_code_edit(
                        node, edges, {key: op.get("value")})):
                _set_param(params, key, op.get("value"))
        elif kind == "del_param":
            _del_param(params, _param_key(op))
        else:
            upd = _as_dict(op.get("params"), "update_params.params")
            for k in upd:
                _check_param_key(node, k)
            if node_author.apply_code_edit(node, edges, upd):
                upd = {k: v for k, v in upd.items()
                       if k not in ("code", "function_name")}
            params.update(upd)
        warnings = _rule_warnings(node, edges) \
            if str(node.get("ref") or "") == "sys:blueprint:gate" else []
        return {"touched": [nid], **({"warnings": warnings}
                                     if warnings else {})}

    if kind == "set_label":
        node = _find_node(nodes, _node_ref(op))
        label = op.get("label")
        if not isinstance(label, str):
            raise ToolError("bad_args", "set_label needs a string label")
        node["label"] = node["title"] = label
        return {"touched": [str(node["id"])]}

    if kind == "set_desc":
        # per-instance caption — overrides the ref's catalog
        # description on the canvas card ("python script — runs as its
        # own process" → what THIS node actually does). Empty clears.
        node = _find_node(nodes, _node_ref(op))
        desc = op.get("desc", op.get("description"))
        if desc is not None and not isinstance(desc, str):
            raise ToolError("bad_args", "set_desc needs a string desc")
        if desc:
            node["desc"] = desc
        else:
            node.pop("desc", None)
        return {"touched": [str(node["id"])]}

    if kind == "add_edge":
        edge = op.get("edge")
        if not isinstance(edge, dict):
            # tolerate flat op-level fields — models send
            # {src, dst, src_handle, dst_handle} as often as the
            # nested {edge:{...}} shape
            edge = {k: op.get(k) for k in
                    ("src", "dst", "from", "to", "source", "target",
                     "src_handle", "dst_handle", "id")
                    if op.get(k) is not None}
            if not edge:
                raise ToolError("bad_args", "add_edge needs {edge:{...}}")
        edge = _norm_edge(dict(edge), nodes, edges)
        edges.append(edge)
        return {"touched": [_edge_id(edge)]}

    if kind == "remove_edge":
        eid = str(op.get("id") or "")
        if eid:
            before = len(edges)
            edges[:] = [e for e in edges if _edge_id(e) != eid]
            if len(edges) == before:
                raise ToolError("not_found", f"no edge '{eid}'")
        else:
            src, dst = str(op.get("src") or ""), str(op.get("dst") or "")
            sn, dn = _try_node(nodes, src), _try_node(nodes, dst)
            src = str(sn["id"]) if sn else src
            dst = str(dn["id"]) if dn else dst
            edges[:] = [e for e in edges
                        if not (_node_of(e.get("from")) == src
                                and _node_of(e.get("to")) == dst)]
        return {"touched": [eid or f"{src}->{dst}"]}

    if kind == "rename":
        name = str(op.get("name") or "")
        if not name:
            raise ToolError("bad_args", "rename needs {name}")
        raw["name"] = name
        return {"touched": ["doc"]}

    if kind == "set_env":
        # {env:"conda:base"} on the doc = default interpreter for every
        # script node; {env:..., id:"n1"} = per-node override (merged
        # over doc + pack env at compile time). "default"/"system"/null
        # clears. Ids come from db_query state envs — never guessed.
        from .pkg_env import resolve_env
        spec = op.get("env")
        if spec is None and "value" in op:
            spec = op.get("value")
        block = resolve_env(ctx, spec)
        ref = _node_ref(op)
        if ref:
            node = _find_node(nodes, ref)
            env = _as_dict(node.get("env") or {}, "set_env node.env")
            if block is None:
                env.pop("python_env", None)
                env.pop("python", None)
            else:
                env.update(block)
            if env:
                node["env"] = env
            else:
                node.pop("env", None)
            return {"touched": [str(node["id"])],
                    "env": block or {"python_env": None}}
        env = _as_dict(raw.get("env") or {}, "set_env env")
        if block is None:
            env.pop("python_env", None)
            env.pop("python", None)
        else:
            env.update(block)
        if env:
            raw["env"] = env
        else:
            raw.pop("env", None)
        return {"touched": ["doc"],
                "env": block or {"python_env": None}}

    if kind == "set_hints":
        # doc-level schema_hints — {experimental: true} opts the file
        # into experimental surfaces (Blueprint repeat CONFIG); known
        # keys also include minimap + execution_mode. A null value
        # deletes the key; extra keys pass through untouched.
        hints = op.get("hints")
        if hints is None:
            hints = {k: v for k, v in op.items()
                     if k not in ("op", "id", "node")}
        hints = _as_dict(hints, "set_hints hints")
        cur = _as_dict(raw.get("schema_hints") or {},
                       "set_hints existing")
        for k, v in hints.items():
            if v is None:
                cur.pop(str(k), None)
            else:
                cur[str(k)] = v
        if cur:
            raw["schema_hints"] = cur
        else:
            raw.pop("schema_hints", None)
        return {"touched": ["doc"]}

    raise ToolError("unknown_op", kind)  # unreachable — VALID_OPS checked


# -- tools ---------------------------------------------------------------------


def _compile_report(ctx: ToolContext, abs_path: Any) -> dict[str, Any]:
    """Compile the just-written doc with the real compiler so the model
    learns about type/socket/cycle errors in THIS call — not after a
    separate canvas_read(errors) round trip."""
    orch = getattr(ctx, "orch", None)
    if orch is None:
        return {"ok": None, "note": "no orchestrator bound — parse-only"}
    try:
        plan = orch.compile_file(str(abs_path))
        return {"ok": bool(plan.ok), "errors": list(plan.errors)[:12],
                "warnings": list(plan.warnings)[:12]}
    except Exception as e:  # a compiler bug must not fail the write
        return {"ok": None, "error": f"{type(e).__name__}: {e}"}


def canvas_apply(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    ops = args.get("ops")
    init = bool(args.get("init"))
    if ops is None and init:
        ops = []
    if not isinstance(ops, list) or (not ops and not init):
        raise ToolError("bad_args", "canvas_apply needs an ops list (empty only with init)")
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            raise ToolError("bad_args", f"ops[{i}] is not an object; batch NOT applied")

    files, abs_path, raw, file_etag = _load(ctx, args, init=init)
    applied, touched, created = [], [], []

    working = json.loads(json.dumps(raw))  # deep copy — all-or-nothing
    warnings: list[str] = []
    # edges wired to a node declared LATER in the same batch fail
    # 'no node' — apply every add_edge after the rest (order within
    # each class preserved; the batch is atomic either way)
    ordered = ([(i, o) for i, o in enumerate(ops) if _op_kind(o) != "add_edge"]
               + [(i, o) for i, o in enumerate(ops) if _op_kind(o) == "add_edge"])
    for i, op in ordered:
        try:
            r = _apply_op(working, op, ctx)
        except ToolError as e:
            raise ToolError(
                e.code, f"ops[{i}] {e.message} — batch NOT applied "
                "(atomic): nothing was written; fix and resend all ops")
        applied.append(op.get("op"))
        touched.extend(r["touched"])
        created.extend(r.get("created") or [])
        warnings.extend(r.get("warnings") or [])
    warnings.extend(_fanout_warnings(working, set(touched)))
    warnings.extend(_bp_warnings(working, set(touched)))
    place_new_nodes(_nodes(working), _edges(working),
                    {c["id"] for c in created})

    # validate the result through the real parser before it hits disk —
    # the gate for 'can this doc still compile' is parse, not hope
    parse_runbook(working, path=str(abs_path))

    # the canvas file goes on the review queue before the write — a
    # reject restores the pre-agent runbook, same as file_op writes.
    # ws_id: the snapshot row + files.open need the folder id — the
    # name/id-prefix forms models send resolve only through ws_id.
    from .. import review as _review
    resolved_ws = ws_id(ctx, args.get("ws"))
    if _review.snapshot_before_write(
            ctx.store, ctx.session_id, resolved_ws,
            str(args.get("path") or ""), ctx.files):
        _review.notify_review(ctx.bus, ctx.session_id, ctx.user_id)

    # etag: the agent's explicit one wins; otherwise the tag of the doc
    # we just read — a user save between read and write surfaces as a
    # typed conflict instead of a silent clobber (invariant 3)
    files.write(abs_path, json.dumps(working, indent=2).encode(),
                etag=args.get("etag") or file_etag)
    ctx.bus.publish("canvas_sync", {
        "path": str(abs_path), "origin": "agent",
        "ops": len(applied), "touched": sorted(set(touched)),
    }, owner=ctx.user_id)
    if file_etag == "":
        # init just birthed the file — surface it as a canvas tab
        open_file(ctx, resolved_ws, str(args.get("path") or ""))
    return ok({"applied": applied, "touched": sorted(set(touched)),
               "created": file_etag == "",
               **({"nodes_added": created} if created else {}),
               "compile": _compile_report(ctx, abs_path),
               **({"warnings": warnings} if warnings else {})},
              state_after={"path": args.get("path"), "nodes": len(working.get("nodes") or [])})


def canvas_read(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    scope = str(args.get("scope") or "")
    _, abs_path, raw, _ = _load(ctx, args)
    doc = parse_runbook(raw, path=str(args.get("path") or ""))
    nodes = _nodes(raw)
    edges = _edges(raw)

    if scope == "summary":
        return ok({
            "name": doc.name, "nodes": len(nodes), "edges": len(edges),
            "node_list": [
                {"id": n.get("id"), "title": n.get("title") or n.get("name"),
                 "kind": n.get("kind") or n.get("type")}
                for n in nodes
            ],
        })

    target = str(args.get("target") or "")
    if "#" in target:  # "path#node_id" instance mention — id is canonical
        target = target.rsplit("#", 1)[-1]

    if scope == "node":
        hit = next((n for n in nodes if n.get("id") == target), None)
        if hit is None:
            # a bare ref (sys:blueprint:gate, custom:x) — match nodes
            # that ARE that type; unambiguous one resolves, many list ids
            hits = [n for n in nodes if n.get("ref") == target]
            if len(hits) == 1:
                hit = hits[0]
            elif hits:
                ids = ", ".join(str(n.get("id")) for n in hits[:8])
                raise ToolError(
                    "ambiguous",
                    f"'{target}' matches {len(hits)} nodes — target one "
                    f"by id: {ids}")
        if hit is None:
            extra = (" — that looks like a catalog ref, not a node id; "
                     "read it with db_query nodes get, or scope=summary "
                     "lists this doc's node ids"
                     if ":" in target else "")
            raise ToolError("not_found", f"no node '{target}'{extra}")
        return ok(hit)

    if scope == "subgraph":
        _find_node(nodes, target)
        related = {target}
        touching = []
        for e in edges:
            f, t = _node_of(e.get("from")), _node_of(e.get("to"))
            if f == target or t == target:
                related.update({f, t})
                touching.append(e)
        return ok({
            "nodes": [n for n in nodes if n.get("id") in related],
            "edges": touching,
        })

    if scope == "code":
        node = _find_node(nodes, target)
        code = (node.get("code") or node.get("source")
                or (node.get("params") or {}).get("code"))
        return ok({"node_id": target, "code": code or "",
                   "language": node.get("language") or "python"})

    if scope == "errors":
        # compile through the real compiler — it produces the
        # errors/warnings list the canvas banner shows; without an
        # orchestrator the tolerant parse above is the floor
        orch = getattr(ctx, "orch", None)
        if orch is None:
            return ok({"compilable": True, "errors": [], "warnings": [],
                       "note": "parse-only check — no orchestrator bound"})
        plan = orch.compile_file(str(abs_path))
        return ok({
            "compilable": plan.ok,
            "errors": list(plan.errors),
            "warnings": list(plan.warnings),
        })

    return err("unknown_scope",
               f"canvas_read scope '{scope}' — summary|node|subgraph|code|errors")


register("canvas_apply", canvas_apply, {"*": "mutate"})
register("canvas_read", canvas_read, {"*": "read"})
