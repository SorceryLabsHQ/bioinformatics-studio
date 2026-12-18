# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Prompt composition — the L0–L4 layer stack from AGENT_CONTROL_PLANE §3b.

    L0  system.md            — ours, immutable
    L1  deployment policy    — (lands with the policy engine; slot kept)
    L2  persona              — agent.md in a workspace / user personas
    L3  skills               — SKILL.md bodies, lazy: listed not inlined
    L4  session              — flags, model, workspaces, @mentions

Every word comes through prompts/ — layers render into the same
system message in precedence order; lower layers can add capability,
never privilege. Mode text is rendered from flags AT TURN TIME so the
prompt can't lie about the gate.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .prompts import prompt, render


def _mode_paragraph(flags: dict[str, Any]) -> str:
    mode = str(flags.get("permission_mode") or "adept")
    try:
        return prompt(f"suite/modes/{mode}").strip()
    except Exception:
        return prompt("suite/modes/adept").strip()


def _mentions_text(meta: dict[str, Any] | None) -> str:
    if not meta:
        return "none"
    mentions = meta.get("mentions") or []
    if not mentions:
        return "none"
    listed = ", ".join(
        f"{m.get('type')}:{m.get('id')}" for m in mentions[:20])
    # the composer also writes @type("id") tokens INTO the message
    # text where the user placed them — same arming, positioned.
    # Spell out how to act on each so a bare "tool:db_query" reads
    # as an instruction, not a filename
    return (
        listed
        + ' — @type("id") tokens in the user text are the same mentions '
        "placed inline; act on them: file/notebook/workflow=read via "
        "tools, database=db_query db, chat=db_query db=state op=history "
        "session_id, tool/ skill/run/env=the id is the real name to "
        "call or reference. "
        'node: id is "path.runbook#node_id" for a live canvas node — '
        "canvas_read(scope=node, path=<file>, target=<id>) reads its "
        "config; a bare ref (sys:*, custom:*) is the node TYPE — "
        "db_query(db=nodes, op=get, node_id=<ref>) returns its params, "
        "ports and option values"
    )


def _skills_text(skills: list[str] | None) -> str:
    """L3 is lazy — the model sees skill NAMES + ids only; bodies load
    when invoked (the char budget belongs to the task, not catalog)."""
    if not skills:
        return "none"
    return ", ".join(str(s) for s in skills[:20])


def _workspaces_text(workspaces: Any) -> str:
    try:
        folders = workspaces.list()
    except Exception:
        return "unavailable"
    if not folders:
        return "none registered — ask the user or db_query(state).workspaces"
    # unnamed folders show their basename — it's the handle the model
    # can actually send as ws (ws_id resolves it back)
    return ", ".join(
        f"{f.id}={f.name or Path(str(f.path)).name} ({f.path})"
        for f in folders[:10])


def _capabilities_text(flags: dict[str, Any]) -> str:
    """The tool roster + catalog dbs, regenerated from the live tables
    every turn. Compaction can collapse history but can never make the
    model forget what it can call — this block always rides the system
    message, and it filters exactly what the schema filter filters."""
    from .catalog import op_names
    from .tools import DISPATCH

    disabled = set(flags.get("disabled_tools") or [])
    if flags.get("db_queries_enabled") is False:
        disabled.add("db_query")
    if flags.get("web_enabled") is False:
        disabled.add("web_op")
    if flags.get("bio_enabled") is False:
        disabled.add("bio_fetch")
    tools = ", ".join(sorted(n for n in DISPATCH if n not in disabled))
    dbs_map = op_names()
    if flags.get("memory_enabled") is False:
        dbs_map.pop("memory", None)
    dbs = "; ".join(f"{d}({', '.join(ops)})"
                    for d, ops in sorted(dbs_map.items()))
    return (f"tools: {tools}\n"
            f"db_query databases: {dbs}\n"
            "tool details are in your function list — unknown ops are "
            "rejected with the valid list")


def _graph_lines(ctx: Any, q: str, qtok: set[str]) -> list[str]:
    """Knowledge-graph entities the ask already names — the graph's
    in-context reader. A match means prior fetches/ingests have
    structure worth querying (db=graph neighbors/path/find) instead
    of re-fetching."""
    import re as _re
    from .catalog.graph import INDEX_KEY, KEY
    try:
        idx = ctx.store.get_setting(INDEX_KEY)
        scopes = [("main", ctx.store.get_setting(KEY))] + [
            (gid, ctx.store.get_setting(f"{KEY}.{gid}"))
            for gid, meta in (idx.items() if isinstance(idx, dict) else [])
            # system graphs (user patterns…) are backend-owned — their
            # rule/habit nodes must not leak into entity recall
            if not (isinstance(meta, dict) and meta.get("system"))]
    except Exception:
        return []
    qlow = q.lower()
    hits: list[tuple[int, str, dict]] = []
    for gid, kg in scopes:
        if not isinstance(kg, dict):
            continue
        nodes = kg.get("nodes")
        if not isinstance(nodes, list) or not nodes:
            continue
        degree: dict[str, int] = {}
        for e in kg.get("edges") or []:
            if isinstance(e, dict):
                degree[e.get("source")] = degree.get(e.get("source"), 0) + 1
                degree[e.get("target")] = degree.get(e.get("target"), 0) + 1
        for n in nodes:
            if not isinstance(n, dict) or not n.get("id"):
                continue
            nid = str(n["id"])
            label = str(n.get("label") or "")
            # distinctive id part (after the provider prefix) in query
            # tokens, or the label as a substring of the ask — a bare
            # 'gene:'/'uniprot:' prefix token is not a match
            idpart = nid.split(":", 1)[-1].lower()
            toks = set(_re.findall(r"[a-z0-9_]+", idpart))
            if (toks & qtok) or (len(label) >= 4 and label.lower() in qlow):
                hits.append((degree.get(nid, 0), gid, n))
    hits.sort(key=lambda kv: -kv[0])
    return [
        f"- (graph{'' if gid == 'main' else ' ' + gid}) {n['id']} "
        f"\"{n.get('label', '')}\" "
        f"[{n.get('node_type', '?')}] — {d} edges known; "
        "db_query(db=graph"
        f"{'' if gid == 'main' else ', graph_id=' + gid}) before re-fetching"
        for d, gid, n in hits[:3]]


def _recall_text(ctx: Any, flags: dict[str, Any],
                 query: str) -> str | None:
    """Top memory + knowledge + graph hits for the current ask — the
    old module's generate_memory_context, rebuilt on the store.
    Bounded; memory honors the memory_enabled flag."""
    q = (query or "").strip()
    if len(q) < 4:
        return None
    import re as _re
    from . import knowledge as _knowledge
    from . import memory as _memory

    qtok = set(_re.findall(r"[a-z0-9_]+", q.lower()))
    lines: list[str] = []
    if flags.get("memory_enabled") is not False:
        try:
            for m in _memory.recall(ctx.store, q, limit=3):
                lines.append(
                    f"- [{m['type']}] {m['content'][:220]}")
        except Exception:
            pass
        lines.extend(_graph_lines(ctx, q, qtok))
    try:
        for e in _knowledge.search(ctx.store, q, limit=3):
            lines.append(
                f"- (knowledge:{e['category']}) {e['title']} — "
                f"{e['content'][:220]}")
    except Exception:
        pass
    if not lines:
        return None
    text = "\n".join(lines)
    return text[:1600]


def _compose_parts(
    *,
    flags: dict[str, Any],
    model: str,
    ctx: Any,
    meta: dict[str, Any] | None = None,
    persona: str = "",
    skills: list[str] | None = None,
    recall: str = "",
    tools: bool = True,
) -> list[tuple[str, bool]]:
    """System-prompt chunks as (text, is_volatile) pairs in layer
    order. Volatile = anything recall/ask-dependent — the rank order
    of the skills index, recalled memories, the recall-scored profile,
    and the session frame (mentions + the same ranked names). A per-ask
    change inside the system prompt invalidates byte-exact prompt
    caches from that point on, so volatile chunks ride at the wire
    tail instead (loop appends them after history)."""
    from . import knowledge as _knowledge
    from . import skills as _skills_mod

    workspaces = getattr(ctx, "workspaces", None)
    parts: list[tuple[str, bool]] = [
        (prompt("suite/system/base").strip(), False),
        ("", False),
        (_mode_paragraph(flags), False),
    ]

    # L1 — deployment policy lands with the policy engine; the slot
    # stays so the order never silently reorders

    # repo-authored rules — AGENTS.md & friends inline (bounded chars)
    for f in _knowledge.instruction_files(ctx):
        parts += [("", False),
                  (f"## Workspace instructions — {f['ws']}:{f['path']}",
                   False),
                  (f["content"], False)]

    if persona:
        parts += [("", False),
                  ("## Persona (user/agent-authored)", False),
                  (persona.strip(), False)]

    # Bounded index with descriptions; bodies still load on demand.
    # A big catalog lists the skills closest to the user's ask, not the
    # first N alphabetically — the rest stay reachable through search.
    available = [s for s in _skills_mod.discover(ctx, flags) if s.enabled]
    discovered = [s.name for s in available]
    matched = [s.name for s in _skills_mod.rank(available, recall)]
    names = skills or matched or discovered or (meta or {}).get("skills")
    if names:
        descriptions = {s.name: " ".join(s.description.split())[:160]
                        for s in available}
        shown = names[:20]
        index = "\n".join(f"- {name}: {descriptions.get(name, '')}"
                          for name in shown)
        parts += [("", True), ("## Available skills", True),
                  ('Before planning or running an analysis or pipeline, '
                   'find skills: db_query(db="skills", '
                   'operation="search", params={"query":'
                   '"assay + task"}); then load the best with db_query('
                   'db="skills", operation="invoke", '
                   'params={"name":"skill-name"}) and follow it.', True),
                  (index, True)]
        if len(discovered) > len(shown):
            parts.append((f"({len(discovered)} skills installed; the "
                          "list is the closest to this ask — search "
                          "for others.)", True))

    # capabilities — the tool/db roster regenerated from the live
    # tables every turn, so context compaction can never make the
    # model forget what it can call (roster is data, not memory).
    # On a no-tools turn the roster is actively harmful: the model
    # reads 'db_query(db=graph, …)' syntax and mimics it as TEXT,
    # which users see as calls that never ran.
    parts += [("", False), ("## Capabilities", False),
              (_capabilities_text(flags) if tools else
               "no tool calls this turn — answer the user directly "
               "from your own knowledge; do NOT write db_query or "
               "other tool-call syntax, it cannot execute", False)]

    # recall — relevant memories/knowledge for the current ask,
    # the old module's memory-context injection, bounded
    recalled = _recall_text(ctx, flags, recall)
    if recalled:
        parts += [("", True),
                  ("## Recalled context (may be stale — verify)", True),
                  (recalled, True)]

    if flags.get("profile_enabled") is not False:
        from . import profile as _profile
        ws_text = _workspaces_text(workspaces)
        prof = _profile.render_for_prompt(
            ctx.store, text=recall, workspace=ws_text)
        if prof:
            parts += [("", True), (prof, True)]

    parts += [("", True), (render(
        "session",
        mode=str(flags.get("permission_mode") or "adept"),
        model=model or "default",
        workspaces=_workspaces_text(workspaces),
        mentions=_mentions_text(meta),
        skills=_skills_text(names),
    ), True)]
    return parts


def compose_system(
    *,
    flags: dict[str, Any],
    model: str,
    ctx: Any,
    meta: dict[str, Any] | None = None,
    persona: str = "",
    skills: list[str] | None = None,
    recall: str = "",
    tools: bool = True,
) -> str:
    """The full system message for one turn — layers in precedence
    order, mode text fresh from flags."""
    return "\n".join(t for t, _ in _compose_parts(
        flags=flags, model=model, ctx=ctx, meta=meta, persona=persona,
        skills=skills, recall=recall, tools=tools))


def compose_system_parts(
    *,
    flags: dict[str, Any],
    model: str,
    ctx: Any,
    meta: dict[str, Any] | None = None,
    persona: str = "",
    skills: list[str] | None = None,
    recall: str = "",
    tools: bool = True,
) -> tuple[str, str]:
    """(stable, volatile) halves of the system prompt — the caller puts
    `stable` in the system message and `volatile` at the wire tail so
    the cacheable prefix stays byte-identical across turns."""
    parts = _compose_parts(
        flags=flags, model=model, ctx=ctx, meta=meta, persona=persona,
        skills=skills, recall=recall, tools=tools)
    stable = "\n".join(t for t, v in parts if not v)
    volatile = "\n".join(t for t, v in parts if v)
    return stable, volatile


def _pair_tool_calls(msgs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Make every assistant tool_call answered by a tool message that
    directly follows it — the shape OpenAI-wire providers demand.

    A stop mid-dispatch (or a prompt sent right after it) can leave a
    call with no tool row, or a tool row that landed after a newer user
    message. Misplaced results are moved back beside their assistant;
    missing ones get a synthetic 'skipped' result. Id-less tool rows
    that answer a call positionally are re-emitted with the call id
    stamped — a bare role:"tool" with no tool_call_id is a hard 400 on
    strict OpenAI-wire providers (OpenRouter z-ai upstreams)."""
    results: dict[str, dict[str, Any]] = {}
    for m in msgs:
        cid = m.get("tool_call_id")
        if m["role"] == "tool" and cid:
            results.setdefault(cid, m)
    called = {c.get("id") for m in msgs for c in (m.get("tool_calls") or [])}

    out: list[dict[str, Any]] = []
    consumed: set[int] = set()
    for i, m in enumerate(msgs):
        if m["role"] == "tool" and (
                i in consumed or m.get("tool_call_id") in called):
            continue   # re-emitted under its assistant below
        out.append(m)
        # legacy rows without call ids answer positionally — the
        # id-less tool rows right behind the assistant count as its
        # answers; each consumed one is stamped with the call id so the
        # wire stays valid
        legacy = 0
        while (i + 1 + legacy < len(msgs)
               and msgs[i + 1 + legacy]["role"] == "tool"
               and not msgs[i + 1 + legacy].get("tool_call_id")):
            legacy += 1
        used = 0
        for c in m.get("tool_calls") or []:
            cid = c.get("id")
            if cid in results:
                out.append(results[cid])
            elif used < legacy:
                idx = i + 1 + used
                used += 1
                consumed.add(idx)
                r = msgs[idx]
                out.append({
                    "role": "tool", "tool_call_id": cid,
                    "name": r.get("name")
                    or (c.get("function") or {}).get("name") or "tool",
                    "content": r.get("content") or "",
                    **({"_imgs": r["_imgs"]} if r.get("_imgs") else {}),
                })
            else:
                out.append({
                    "role": "tool", "tool_call_id": cid,
                    "name": (c.get("function") or {}).get("name") or "tool",
                    "content": json.dumps({"ok": False, "error": {
                        "code": "skipped",
                        "message": "turn stopped before this call "
                                   "finished"}}),
                })
    return out


def history_to_messages(
    rows: list[dict[str, Any]], *, max_chars: int = 120_000,
    vision: bool = False,
) -> list[dict[str, Any]]:
    """Persisted agent_messages rows → provider wire messages.

    Trims oldest context when the transcript outgrows the window —
    compaction refines further downstream. Trimming drops whole TURN
    UNITS (user message + everything until the next user) so a
    tool_calls assistant and its tool results can never be split —
    an orphaned tool row is an invalid transcript for the provider."""
    msgs: list[dict[str, Any]] = []
    for r in rows:
        m: dict[str, Any] = {"role": r["role"], "content": r.get("content") or ""}
        if r.get("tool_calls"):
            m["tool_calls"] = r["tool_calls"]
        meta = r.get("meta") or {}
        if r["role"] == "tool":
            if meta.get("name"):
                m["name"] = meta["name"]
            if meta.get("call_id"):
                # OpenAI-wire providers pair tool rows to the
                # assistant's call by id, not name
                m["tool_call_id"] = meta["call_id"]
            if vision and meta.get("images"):
                # studio snapshot artifacts — _pin_images turns the
                # marker into a synthetic image message for vision
                # models; stripped either way before the wire goes out
                m["_imgs"] = meta["images"]
        msgs.append(m)

    msgs = _pair_tool_calls(msgs)

    # id-less tool rows that survived pairing are steer notes (loop /
    # poll guards), not call answers — role:"tool" without a
    # tool_call_id is a hard 400 on strict providers, so they ride as
    # user notes; the guard text still reaches the model
    msgs = [
        ({"role": "user", "content": m.get("content") or ""}
         if m["role"] == "tool" and not m.get("tool_call_id") else m)
        for m in msgs
    ]

    units: list[list[dict[str, Any]]] = []
    for m in msgs:
        if m["role"] == "user" or not units:
            units.append([m])
        else:
            units[-1].append(m)

    def unit_chars(u: list[dict[str, Any]]) -> int:
        return sum(len(m.get("content") or "") for m in u)

    total = sum(unit_chars(u) for u in units)
    while len(units) > 1 and total > max_chars:
        total -= unit_chars(units.pop(0))
    return [m for u in units for m in u]
