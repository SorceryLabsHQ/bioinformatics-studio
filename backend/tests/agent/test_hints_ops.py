# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""canvas_apply set_hints — doc-level schema_hints writes. The
experimental flag unlocks the Blueprint repeat/campaign CONFIG on a
per-file basis; hints merge, a null value deletes a key, and the
setting must never leak into a sibling .runbook."""

import json

from app.agent.tools import dispatch
from app.agent.loop import AgentRunner
from app.agent.providers import ModelRegistry
from app.agent.providers.base import ModelInfo

from agent.fakes import FakeProvider, run


def ws_of(ctx):
    return ctx.workspaces.list()[0].id


def apply(ctx, ops, path="e.runbook", **kw):
    return dispatch(ctx, "canvas_apply",
                    dict(ws=ws_of(ctx), path=path, ops=ops,
                         init=True, **kw))


def doc(ctx, path="e.runbook"):
    return json.loads(ctx.files.resolve(ws_of(ctx), path).read_text())


def mkflow(ctx, path="e.runbook"):
    apply(ctx, [{"op": "add_node",
                 "node": {"id": "one", "ref": "sys:data:int",
                          "params": {"value": 10}}}], path=path)


def test_set_hints_experimental(ctx):
    mkflow(ctx)
    r = apply(ctx, [{"op": "set_hints",
                     "hints": {"experimental": True}}])
    assert r["ok"], r
    assert "doc" in r["result"]["touched"]
    assert doc(ctx)["schema_hints"]["experimental"] is True


def test_set_hints_flat_form(ctx):
    """The op tolerates bare keys (models drop the `hints` wrapper) —
    anything that isn't an op-reserved key merges into the block."""
    mkflow(ctx)
    apply(ctx, [{"op": "set_hints", "experimental": True,
                 "minimap": False}])
    h = doc(ctx)["schema_hints"]
    assert h["experimental"] is True
    assert h["minimap"] is False


def test_set_hints_merge_preserves(ctx):
    mkflow(ctx)
    apply(ctx, [{"op": "set_hints", "hints": {"experimental": True}}])
    apply(ctx, [{"op": "set_hints", "hints": {"minimap": False}}])
    h = doc(ctx)["schema_hints"]
    # seeded `execution_mode` survives — the op merges, never replaces
    assert h["experimental"] is True
    assert h["minimap"] is False
    assert h.get("execution_mode") == "dag"


def test_set_hints_null_deletes_key(ctx):
    mkflow(ctx)
    apply(ctx, [{"op": "set_hints",
                 "hints": {"experimental": True, "minimap": False}}])
    apply(ctx, [{"op": "set_hints",
                 "hints": {"experimental": None}}])
    h = doc(ctx)["schema_hints"]
    assert "experimental" not in h
    assert h["minimap"] is False


def test_set_hints_last_null_drops_block(ctx):
    mkflow(ctx)
    apply(ctx, [{"op": "set_hints", "hints": {"experimental": True}}])
    # seeded execution_mode survives the experimental delete…
    apply(ctx, [{"op": "set_hints", "hints": {"experimental": None}}])
    assert doc(ctx)["schema_hints"] == {"execution_mode": "dag"}
    # …but removing every key drops the block entirely
    apply(ctx, [{"op": "set_hints", "hints": {"execution_mode": None}}])
    assert "schema_hints" not in doc(ctx)


def test_set_hints_scoped_to_file(ctx):
    """Enabling experimental on one .runbook must not leak into a
    sibling — the flag is per-file, not per-workspace."""
    mkflow(ctx, "a.runbook")
    mkflow(ctx, "b.runbook")
    apply(ctx, [{"op": "set_hints", "hints": {"experimental": True}}],
          path="a.runbook")
    assert doc(ctx, "a.runbook")["schema_hints"]["experimental"] is True
    # b keeps only its seeded defaults — the flag never crosses files
    assert "experimental" not in doc(ctx, "b.runbook").get(
        "schema_hints", {})


def test_set_hints_round_trips_through_parse(ctx):
    """parse_runbook must carry the hints — the write passes through
    the same parse gate as every other op."""
    from app.orchestrator.runbook import parse_runbook
    mkflow(ctx)
    apply(ctx, [{"op": "set_hints", "hints": {"experimental": True,
                                             "execution_mode":
                                             "sequential"}}])
    d = parse_runbook(doc(ctx))
    assert d.schema_hints["experimental"] is True
    assert d.schema_hints["execution_mode"] == "sequential"


def test_set_hints_bad_shape(ctx):
    mkflow(ctx)
    r = apply(ctx, [{"op": "set_hints", "hints": "yes"}])
    assert not r["ok"]
    # atomic — nothing written beyond the seeded defaults
    assert "experimental" not in doc(ctx).get("schema_hints", {})


# -- blueprint ai coupling warnings -------------------------------------
#
# enabling ai on a Blueprint needs a matching loop source/decider —
# the mismatch used to surface only as a run-time failure, invisible
# to the agent at apply time.


def _bp_node(**params):
    return {"op": "add_node",
            "node": {"id": "bp", "ref": "sys:blueprint:runbook",
                     "params": {"path": "sq.runbook", **params}}}


def test_bp_ai_enabled_without_agent_decider_warns(ctx):
    mkflow(ctx)
    r = apply(ctx, [_bp_node(
        ai={"enabled": True, "agent": "scout"},
        loop={"enabled": True, "source": "items",
              "binds": [{"slot": "sq.x"}], "items": [1, 2]})])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "ai.enabled" in w and "step" in w


def test_bp_agent_decider_with_ai_off_warns(ctx):
    mkflow(ctx)
    r = apply(ctx, [_bp_node(
        loop={"enabled": True, "source": "step", "decider": "agent",
              "binds": [{"slot": "sq.x"}]})])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "off" in w and "ai" in w


def test_bp_consistent_ai_config_no_warning(ctx):
    mkflow(ctx)
    r = apply(ctx, [_bp_node(
        ai={"enabled": True, "agent": "scout"},
        loop={"enabled": True, "source": "step", "decider": "agent",
              "binds": [{"slot": "sq.x"}]})])
    assert r["ok"], r
    assert not [w for w in (r["result"].get("warnings") or [])
                if "'bp'" in w]


# -- per-instance `desc` ------------------------------------------------


def test_add_node_carries_desc(ctx):
    mkflow(ctx)
    r = apply(ctx, [{"op": "add_node", "node": {
        "id": "sq", "ref": "sys:script:python",
        "desc": "Score ligands against the pocket"}}])
    assert r["ok"], r
    n = next(n for n in doc(ctx)["nodes"] if n["id"] == "sq")
    assert n["desc"] == "Score ligands against the pocket"


def test_set_desc_updates_and_clears(ctx):
    mkflow(ctx)
    apply(ctx, [{"op": "add_node", "node": {
        "id": "sq", "ref": "sys:script:python"}}])
    r = apply(ctx, [{"op": "set_desc", "id": "sq",
                     "desc": "Filter short reads"}])
    assert r["ok"], r
    n = next(n for n in doc(ctx)["nodes"] if n["id"] == "sq")
    assert n["desc"] == "Filter short reads"
    r = apply(ctx, [{"op": "set_desc", "id": "sq", "desc": ""}])
    assert r["ok"], r
    n = next(n for n in doc(ctx)["nodes"] if n["id"] == "sq")
    assert "desc" not in n


def test_bare_script_node_warns_the_model_to_describe_it(ctx):
    """the exact case that prompted this: the agent adds a script node
    ('Random Draw') and the card shows 'python script — runs as its own
    process'. The nudge must land IN THE TOOL RESULT the model reads."""
    mkflow(ctx)
    r = apply(ctx, [{"op": "add_node", "node": {
        "id": "draw", "ref": "sys:script:python",
        "params": {"code": "import random\n"
                           "def draw():\n"
                           "    return {'n': random.randint(1, 6)}"}}}])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "'draw' has no desc" in w and "set_desc" in w
    # the model reads the warning and fixes it — card now shows the
    # one-liner instead of the ref's generic line
    r2 = apply(ctx, [{"op": "set_desc", "id": "draw",
                      "desc": "Roll a die, return 1–6"}])
    assert r2["ok"], r2
    n = next(n for n in doc(ctx)["nodes"] if n["id"] == "draw")
    assert n["desc"] == "Roll a die, return 1–6"


def test_script_node_with_desc_is_quiet(ctx):
    mkflow(ctx)
    r = apply(ctx, [{"op": "add_node", "node": {
        "id": "draw", "ref": "sys:script:python",
        "desc": "Roll a die",
        "params": {"code": "def draw():\n"
                           "    return {'n': 3}"}}}])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "no desc" not in w


def test_catalog_node_keeps_its_own_description_no_nag(ctx):
    """only script refs ship the generic line — a vina/blueprint node
    already has a real catalog description, so no warning"""
    mkflow(ctx)
    r = apply(ctx, [_bp_node()])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "no desc" not in w


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def test_agent_loop_sees_desc_warning_and_fixes_it(ctx, store, ws_id):
    """end to end through the real turn loop: the model adds a script
    node with no desc, the tool result carries the nudge, the next
    turn calls set_desc — the loop's own recovery path."""
    sid = store.create_agent_session(model="q:test")["id"]
    ctx.session_id = sid
    # canvas_apply mutates — under adept the call would open a
    # permission ask and pin the turn; archmage auto-approves
    store.set_setting("agent.flags", {"permission_mode": "archmage"})
    provider = FakeProvider([
        [FakeProvider.call(
            "canvas_apply", ws=ws_id, path="gen.runbook", init=True,
            ops=[{"op": "add_node", "node": {
                "id": "draw", "ref": "sys:script:python",
                "title": "Random Draw",
                "params": {"code": "import random\n"
                                   "def draw():\n"
                                   "    return {'n': random.randint(1, 6)}"}}}]),
         FakeProvider.done()],
        [FakeProvider.call(
            "canvas_apply", ws=ws_id, path="gen.runbook",
            ops=[{"op": "set_desc", "id": "draw",
                  "desc": "Roll a die, return 1–6"}]),
         FakeProvider.done()],
        [FakeProvider.text("done — node described"),
         FakeProvider.done()],
    ])
    run(_runner(provider)._turn(ctx))

    msgs = store.list_agent_messages(sid)
    tool_rows = [m for m in msgs if m["role"] == "tool"]
    assert len(tool_rows) == 2
    first = json.loads(tool_rows[0]["content"])
    # the warning is IN the transcript the provider replays — the
    # model's only way to learn the card shows the generic line
    assert "has no desc" in json.dumps(first["result"])
    p = ctx.files.resolve(ws_id, "gen.runbook")
    n = next(n for n in json.loads(p.read_text())["nodes"]
             if n["id"] == "draw")
    assert n["desc"] == "Roll a die, return 1–6"


def test_authored_node_description_comes_off_the_docstring(ctx):
    """the analyzer reads the function's docstring into the node's
    `description` — the card renders it (no set_desc needed), and no
    no-desc warning fires"""
    mkflow(ctx)
    r = apply(ctx, [{"op": "add_node", "node": {
        "id": "scatter", "ref": "sys:script:python",
        "title": "Scatter 5 times",
        "source_code": 'def draw(args=None):\n'
                       '    """Scatter the input values five times."""\n'
                       "    return {'count': 5, 'result': args}"}}])
    assert r["ok"], r
    w = " ".join(r["result"].get("warnings") or [])
    assert "no desc" not in w
    n = next(n for n in doc(ctx)["nodes"] if n["id"] == "scatter")
    assert n["description"] == "Scatter the input values five times."
