# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""User working profile: rules (user-stated) vs habits (inferred),
scoping, supersession, cross-chat visibility, prompt injection."""

import dataclasses

import pytest

from app.agent import profile as P
from app.agent.catalog import CatalogError, dispatch as cat
from app.agent.context import compose_system


def q(ctx, op, **p):
    return cat(ctx, "profile", op, p)["result"]


def rule(ctx, **kw):
    kw.setdefault("quote", "keep it that way")
    kw.setdefault("confirmed", True)       # guard has its own tests below
    return q(ctx, "add_rule", **kw)


def test_rule_requires_the_users_own_words(ctx):
    with pytest.raises(ValueError, match="quote"):
        q(ctx, "add_rule", text="keep min_score at 0.7")
    with pytest.raises(ValueError, match="scope_value"):
        rule(ctx, text="x", scope_kind="tool")
    with pytest.raises(ValueError, match="scope_kind"):
        rule(ctx, text="x", scope_kind="galaxy")


def test_rule_is_evidenced_and_scoped_in_the_profile_graph(ctx):
    out = rule(ctx, text="keep min_score at 0.7", scope_kind="tool",
               scope_value="bio_fetch:string", param="min_score", value=0.7,
               quote="always keep the STRING threshold at 0.7")
    assert out["added"] and out["rule"]["scope"] == "tool:bio_fetch:string"
    sg = cat(ctx, "graph", "describe", {"graph_id": "profile"})["result"]
    assert sg["node_types"]["rule"] == 1 and sg["node_types"]["scope"] == 1
    assert sg["confidence"] == {"extracted": 1}     # user's words = evidence


def test_new_value_supersedes_old_and_history_is_kept(ctx):
    kw = dict(text="keep min_score at 0.7", scope_kind="tool",
              scope_value="bio_fetch:string", param="min_score")
    rule(ctx, value=0.7, **kw)
    out = rule(ctx, **{**kw, "text": "keep min_score at 0.9"}, value=0.9)
    assert out["superseded"]
    assert [r["value"] for r in q(ctx, "list", status="active")] == [0.9]
    assert len(q(ctx, "list", status="superseded")) == 1
    # exact repeat is a no-op, not a new version
    again = rule(ctx, **{**kw, "text": "keep min_score at 0.9"}, value=0.9)
    assert again["added"] is False
    assert len(q(ctx, "list")) == 2


def test_habits_merge_and_only_become_rules_with_confirmation(ctx):
    for _ in range(2):
        q(ctx, "observe", text="excludes GO terms from rankings")
    r = q(ctx, "observe", text="user excludes GO terms from the rankings")
    assert r["habit"]["count"] == 3 and r["promotable"]
    assert q(ctx, "list", tier="rule") == []          # never auto-enforced
    out = q(ctx, "promote", id=r["habit"]["id"], quote="yes, make it a rule")
    assert out["promoted"] and out["rule"]["status"] == "active"
    assert q(ctx, "list", status="promoted")[0]["promoted_to"]


def test_dismissed_habit_stays_dismissed(ctx):
    h = q(ctx, "observe", text="likes dark mode")["habit"]["id"]
    q(ctx, "dismiss", id=h)
    again = q(ctx, "observe", text="likes dark mode")
    assert again["recorded"] is False


def test_disable_enable_delete(ctx):
    rid = rule(ctx, text="never delete files")["rule"]["id"]
    held = q(ctx, "disable", id=rid)               # agent can't, unasked
    assert held["needs_confirmation"] and len(q(ctx, "applicable")["rules"]) == 1
    q(ctx, "disable", id=rid, confirmed=True)
    assert q(ctx, "applicable")["rules"] == []
    q(ctx, "enable", id=rid)
    assert len(q(ctx, "applicable")["rules"]) == 1
    assert q(ctx, "delete", id=rid)["needs_confirmation"]
    q(ctx, "delete", id=rid, confirmed=True)
    assert q(ctx, "list") == []
    with pytest.raises(KeyError):
        q(ctx, "delete", id=rid)


def test_scope_matching(ctx):
    rule(ctx, text="G global")
    rule(ctx, text="T string", scope_kind="tool", scope_value="bio_fetch:string")
    rule(ctx, text="T uniprot", scope_kind="tool", scope_value="bio_fetch:uniprot")
    rule(ctx, text="P pipeline", scope_kind="project", scope_value="rna-seq")
    rule(ctx, text="K graph", scope_kind="graph", scope_value="dna-repair")
    names = lambda **kw: sorted(r["text"] for r in q(ctx, "applicable", **kw)["rules"])
    assert names(tool="bio_fetch", provider="string") == ["G global", "T string"]
    assert names(workspace="/home/me/rna-seq") == [
        "G global", "P pipeline", "T string", "T uniprot"]   # tool unknown: all tool rules
    assert names(graph_id="dna-repair", tool="x") == ["G global", "K graph"]
    assert names(graph_id="other", tool="x") == ["G global"]


def test_visible_to_every_chat_and_injected_each_turn(ctx):
    rule(ctx, text="keep min_score at 0.7", scope_kind="tool",
         scope_value="bio_fetch:string", quote="keep STRING at 0.7")
    other = dataclasses.replace(ctx, session_id="a-different-chat")
    sys = compose_system(flags={}, model="m", ctx=other, recall="fetch TP53")
    assert "Working profile" in sys and "keep min_score at 0.7" in sys
    assert "keep STRING at 0.7" in sys           # the user's own words
    off = compose_system(flags={"profile_enabled": False}, model="m",
                         ctx=other, recall="fetch TP53")
    assert "Working profile" not in off


def test_empty_profile_still_teaches_the_agent_to_record(ctx):
    sys = compose_system(flags={}, model="m", ctx=ctx, recall="hello there")
    assert "no standing rules yet" in sys and "add_rule" in sys


def test_prompt_caps_and_habit_threshold(ctx):
    topics = "alpha bravo charlie delta echo foxtrot golf hotel india juliet " \
             "kilo lima mike november oscar papa quebec romeo sierra tango".split()
    for t in topics:
        rule(ctx, text=f"always handle {t} specially")
    q(ctx, "observe", text="once only habit")
    txt = P.render_for_prompt(ctx.store)
    assert txt.count("- [rule:") == P.MAX_RULES
    assert "once only habit" not in txt          # needs >=2 sightings


def test_agents_cannot_write_the_profile_through_db_graph(ctx):
    rule(ctx, text="x")
    for op, p in (("add_node", {"node": {"id": "n", "label": "n"}}),
                  ("clear", {})):
        with pytest.raises(CatalogError, match="profile"):
            cat(ctx, "graph", op, {"graph_id": "profile", **p})
    # a user graph titled 'profile' can't squat the reserved id
    assert cat(ctx, "graph", "create", {"title": "profile"})["result"][
        "graph_id"] != "profile"


def test_profile_graph_is_listed_for_the_knowledge_tab(ctx):
    rule(ctx, text="x")
    row = [g for g in cat(ctx, "graph", "list", {})["result"]
           if g["id"] == "profile"][0]
    # listed but flagged backend-only — the Knowledge tab hides system graphs
    assert row["kind"] == "profile" and row["title"] == "User patterns"
    assert row["system"] is True


def test_scope_the_user_never_named_is_held_for_confirmation(ctx):
    out = q(ctx, "add_rule", text="threshold 0.5", scope_kind="tool",
            scope_value="bio_fetch:string", quote="Keep the threshold at 0.5")
    assert out["added"] is False and out["needs_confirmation"]
    assert "infer" in out["reasons"][0] and q(ctx, "list") == []
    # the user said STRING -> no hold
    ok = q(ctx, "add_rule", text="min 0.7", scope_kind="tool",
           scope_value="bio_fetch:string", quote="for STRING keep it at 0.7")
    assert ok["added"]
    # confirmed after asking
    ok2 = q(ctx, "add_rule", text="alpha 0.05", scope_kind="project",
            scope_value="rna-seq", confirmed=True,
            quote="I meant the DESeq2 cutoff for my RNA-seq runs")
    assert ok2["added"]


def test_replacing_a_live_rule_needs_confirmation_and_shows_the_old_one(ctx):
    kw = dict(scope_kind="tool", scope_value="bio_fetch:string",
              param="min_score", quote="STRING threshold")
    q(ctx, "add_rule", text="min 0.9", value=0.9, **kw)
    held = q(ctx, "add_rule", text="min 0.5", value=0.5, **kw)
    assert held["needs_confirmation"] and held["would_supersede"][0]["value"] == 0.9
    assert [r["value"] for r in q(ctx, "list", status="active")] == [0.9]
    done = q(ctx, "add_rule", text="min 0.5", value=0.5, confirmed=True, **kw)
    assert done["added"] and done["superseded"]


def test_rule_values_are_typed(ctx):
    r = rule(ctx, text="x", param="p", value="0.9")["rule"]
    assert r["value"] == 0.9
    assert rule(ctx, text="y", param="q", value="12")["rule"]["value"] == 12
    assert rule(ctx, text="z", param="r", value="high")["rule"]["value"] == "high"


@pytest.mark.parametrize("msg,expect", [
    ("Rank the key entities in the dna-repair graph, leave out the GO terms.",
     ["excludes go from results"]),
    ("top 8 by importance, no GO terms please.",
     ["excludes go from results", "asks for ranked top-N results"]),
    ("most important proteins, ignoring GO annotations.",
     ["excludes go from results"]),
    ("keep it short and show me the p-values", ["prefers short, concise answers",
                                               "wants the underlying numbers shown"]),
    ("Fetch the UniProt record for P04637", []),
    ("No problem, thanks!", []),
])
def test_habit_mining_phrasings(msg, expect):
    assert P.mine_habits(msg) == expect


def test_mined_habits_accumulate_across_chats_but_never_become_rules(ctx):
    for m in ("leave out the GO terms", "no GO terms please",
              "ignoring GO annotations"):
        P.observe_message(ctx.store, m, session_id="s")
    h = q(ctx, "list", tier="habit")
    assert len(h) == 1 and h[0]["count"] == 3
    assert q(ctx, "list", tier="rule") == []
    txt = P.render_for_prompt(ctx.store)
    assert "excludes go from results" in txt and "seen 3" in txt
    assert "propose making it a rule" in txt


def test_posting_a_message_records_habits(ctx):
    from app.routes.agent import service
    sid = ctx.store.create_agent_session("t")["id"]
    service.post_message(ctx.store, type("B", (), {
        "publish": lambda *a, **k: None})(), sid, "leave out the GO terms")
    assert [h["text"] for h in q(ctx, "list", tier="habit")] == [
        "excludes go from results"]


def test_a_reworded_rule_in_the_same_scope_replaces_not_duplicates(ctx):
    rule(ctx, text="Use adjusted p-value < 0.05 for DESeq2 results",
         scope_kind="project", scope_value="rna-seq", param="padj", value=0.05)
    held = q(ctx, "add_rule", text="Use adjusted p-value < 0.01 for DESeq2 "
             "results in the rna-seq project", scope_kind="project",
             scope_value="rna-seq", quote="for my rna-seq project use 0.01")
    assert held["needs_confirmation"] and held["would_supersede"]
    done = q(ctx, "add_rule", text="Use adjusted p-value < 0.01 for DESeq2 "
             "results in the rna-seq project", scope_kind="project",
             scope_value="rna-seq", quote="yes replace it", confirmed=True)
    assert done["superseded"]
    assert len(q(ctx, "list", status="active")) == 1
    assert len(q(ctx, "list", status="superseded")) == 1
    # unrelated rule in the same scope is NOT swept up
    rule(ctx, text="Always plot volcano plots", scope_kind="project",
         scope_value="rna-seq")
    assert len(q(ctx, "list", status="active")) == 2
