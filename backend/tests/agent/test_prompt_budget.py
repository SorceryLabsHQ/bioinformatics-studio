# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""First-call prompt size guard. Every model step re-sends the system
prompt + tool schemas, so growth here taxes every turn. The ceiling is
deliberate: raise it consciously (and say why), don't let it creep."""

import json

from app.agent.context import compose_system, compose_system_parts
from app.agent.tools import tool_schemas

FLAGS: dict = {}
# rough tokens ≈ chars / 4 (matches provider counts within ~15%)
# 12k: +500 for write-shape/endpoint cheatsheets — each avoided
# arg-guess retry re-sends this entire prompt, so it pays for itself
# 13k: +~700 for the runbook_op wait / terminal_op run / port-role /
# staged-runbook contracts — new tool capabilities must be documented
# where the model reads them (rnaseq_agent_review follow-up)
# 13.1k: +~30 for the skills block's "search before planning any
# pipeline" directive — without it the agent never consulted skills
# while planning (it only ever saw the first 20 names)
# 13.4k: +~70 for the hub spell ops in capabilities + db_query's pointer
# (hub_search/hub_get/hub_runbook must be visible or they're never
# called); the rest absorbs ~190 of committed drift measured at HEAD
# 13.9k: the tree arrived at 13.76k (in-flight graph/provider prompt
# work, ~360 over the old ceiling) and db=hub adds ~120 — a one-line
# registry pointer in db_query.md plus the "install IS the pipeline"
# rule in base.md, with the full op guide served on demand from
# db_help/hub.md. Trim prose elsewhere before raising this again.
# 16k: the tree had already drifted to ~15.3k (committed prompt/
# schema growth nobody reconciled) and trace_op adds ~630 — the
# agent reads .tracebook/.minitrace campaigns as projections instead
# of raw JSONL, so the doc is what keeps traces OUT of context.
CEILING_TOKENS = 16_000


def _sizes(ctx):
    system = compose_system(flags=FLAGS, model="zai:glm-5.3-flash", ctx=ctx,
                            recall="count the nodes in all runbooks")
    tools = json.dumps(tool_schemas(FLAGS))
    secs, cur = {}, "head"
    for line in system.split("\n"):
        if line.startswith("## "):
            cur = line[:48]
        secs[cur] = secs.get(cur, 0) + len(line) + 1
    return len(system) // 4, len(tools) // 4, secs


def test_first_call_prompt_stays_under_the_ceiling(ctx):
    system, tools, secs = _sizes(ctx)
    print(f"\nsystem~{system} tools~{tools} total~{system + tools}")
    for k, v in sorted(secs.items(), key=lambda kv: -kv[1])[:8]:
        print(f"  {v // 4:6d}  {k}")
    assert system + tools <= CEILING_TOKENS


def test_stable_prefix_is_byte_identical_across_asks(ctx):
    """Prompt caching is a byte-exact prefix match: anything that
    differs between asks must live in the volatile tail, never in the
    system prompt. The stable half must not move when the ask (and
    its recall-ranked skills/memories) does."""
    s1, v1 = compose_system_parts(
        flags=FLAGS, model="m", ctx=ctx, recall="count the nodes")
    s2, v2 = compose_system_parts(
        flags=FLAGS, model="m", ctx=ctx, recall="align RNA-seq reads")
    assert s1 == s2
    assert "## Capabilities" in s1
    # ask-dependent sections exist but stay out of the stable prefix
    for sec in ("## Available skills", "## Session"):
        assert sec in v1 and sec not in s1


def test_full_prompt_still_carries_every_section(ctx):
    """The joined form (tests, size guards, non-splitting callers)
    keeps every layer — splitting changes placement, not content."""
    joined = compose_system(flags=FLAGS, model="m", ctx=ctx,
                            recall="count the nodes")
    stable, volatile = compose_system_parts(
        flags=FLAGS, model="m", ctx=ctx, recall="count the nodes")
    for sec in (stable, volatile):
        for line in sec.split("\n"):
            if line.strip():
                assert line in joined


def test_canvas_read_does_not_repeat_canvas_apply_doc(ctx):
    d = {t["function"]["name"]: t["function"]["description"]
         for t in tool_schemas(FLAGS)}
    assert len(d["canvas_read"]) < 700 < len(d["canvas_apply"])
    assert "canvas_apply" in d["canvas_read"]


def test_db_query_description_is_compact_and_points_to_help(ctx):
    d = {t["function"]["name"]: t["function"]["description"]
         for t in tool_schemas(FLAGS)}["db_query"]
    assert len(d) // 4 < 1_300 and '"help"' in d
    assert "add_rule" in d                    # the one thing it must teach


def test_db_schema_matches_live_registry():
    from app.agent.catalog import REGISTRY
    fn = next(t["function"] for t in tool_schemas(FLAGS)
              if t["function"]["name"] == "db_query")
    assert set(fn["parameters"]["properties"]["db"]["enum"]) == set(REGISTRY)


def test_zz_per_tool_breakdown(ctx):
    rows = sorted(((len(json.dumps(t)) // 4, t["function"]["name"])
                   for t in tool_schemas(FLAGS)), reverse=True)
    print("\n" + "\n".join(f"  {n:6d}  {name}" for n, name in rows))
