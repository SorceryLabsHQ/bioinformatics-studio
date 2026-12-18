# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""The replicated subsystems — memory, knowledge, graph, bio catalog,
compaction, skills, tasks, review — plus the gate's new flag surface
(disabled tools, deny rules)."""

import asyncio
import json

import pytest

from app.agent import compaction, knowledge, memory, review, skills, tasks
from app.agent.catalog import dispatch as catalog_dispatch
from app.agent.gate import decide
from app.agent.tools import dispatch, tool_schemas


# -- memory -------------------------------------------------------------------

class TestRecallContext:
    """_recall_text — the per-turn reader for memory/knowledge/graph."""

    def _kg(self, ctx):
        ctx.store.set_setting("agent.knowledge_graph", {
            "nodes": [{"id": "gene:TP53", "label": "TP53",
                       "node_type": "gene", "source": "uniprot"},
                      {"id": "uniprot:P04637",
                       "label": "Cellular tumor antigen p53",
                       "node_type": "protein", "source": "uniprot"}],
            "edges": [{"source": "gene:TP53", "target": "uniprot:P04637",
                       "relation": "encodes", "confidence": "extracted",
                       "evidence": ["uniprot:P04637"]}]})

    def test_graph_entities_surface_when_ask_mentions_them(self, ctx):
        self._kg(ctx)
        from app.agent.context import _recall_text
        out = _recall_text(ctx, {}, "what do we know about TP53?")
        assert "gene:TP53" in out
        assert "db=graph" in out

    def test_graph_silent_when_ask_names_nothing_known(self, ctx):
        self._kg(ctx)
        from app.agent.context import _recall_text
        out = _recall_text(ctx, {}, "align these reads with bwa")
        assert out is None or "graph" not in out

    def test_memory_disabled_hides_graph_too(self, ctx):
        self._kg(ctx)
        from app.agent.context import _recall_text
        out = _recall_text(ctx, {"memory_enabled": False},
                           "tell me about TP53")
        assert out is None or "gene:TP53" not in out

    def test_status_failure_writes_episodic_memory(self, ctx):
        """runbook status observing failed nodes → one deduped
        episodic memory — the machinery's writer."""
        from app.agent.tools.runbook_ops import _remember_failures
        status = {"nodes": [
            {"node_id": "score", "status": "failed",
             "error": {"stderr_tail": "Traceback...\n"
                       "ModuleNotFoundError: No module named 'skbio'"}},
            {"node_id": "qc", "status": "ok"}]}
        _remember_failures(ctx, "r-9", "assay.runbook", status)
        hits = memory.recall(ctx.store, "skbio")
        assert len(hits) == 1 and hits[0]["type"] == "episodic"
        assert "assay.runbook" in hits[0]["content"]
        # repeated polls reinforce, never dupe
        _remember_failures(ctx, "r-9", "assay.runbook", status)
        assert memory.stats(ctx.store)["count"] == 1
        # a clean status writes nothing
        _remember_failures(ctx, "r-10", None,
                           {"nodes": [{"node_id": "a",
                                       "status": "ok"}]})
        assert memory.stats(ctx.store)["count"] == 1


class TestMemory:
    def test_remember_recall(self, store):
        memory.remember(store, "the reference build is hg38",
                        mtype="semantic", importance="high",
                        tags=["genome"])
        hits = memory.recall(store, "reference genome")
        assert hits and "hg38" in hits[0]["content"]

    def test_duplicate_reinforces_not_duplicates(self, store):
        memory.remember(store, "lab uses DESeq2")
        memory.remember(store, "lab uses DESeq2")
        assert memory.stats(store)["count"] == 1

    def test_forget_and_types(self, store):
        m = memory.remember(store, "tmp note", mtype="episodic")
        assert memory.forget(store, m["id"]) is True
        assert memory.recall(store, "tmp note") == []
        with pytest.raises(ValueError):
            memory.remember(store, "x", mtype="bogus")


# -- knowledge ----------------------------------------------------------------

class TestKnowledge:
    def test_add_search(self, store):
        knowledge.add(store, "Hi-C pipelines use cooler for matrices",
                      category="domain", tags=["hic"])
        hits = knowledge.search(store, "hic matrices")
        assert hits and "cooler" in hits[0]["content"]

    def test_categories_enforced(self, store):
        with pytest.raises(ValueError):
            knowledge.add(store, "x", category="nope")

    def test_instruction_files_discovered(self, ctx, files, ws_id):
        files.write(files.resolve(ws_id, "AGENTS.md"),
                    b"always use pytest -q")
        found = knowledge.instruction_files(ctx)
        assert found and "pytest" in found[0]["content"]


# -- graph catalog ------------------------------------------------------------

class TestGraphDb:
    def test_add_and_traverse(self, ctx):
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "BRCA1", "label": "BRCA1",
                                   "node_type": "gene"}})
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "TP53", "label": "TP53",
                                   "node_type": "gene"}})
        r = catalog_dispatch(ctx, "graph", "add_edge",
                             {"edge": {"source": "BRCA1",
                                       "target": "TP53",
                                       "relation": "interacts_with",
                                       "evidence": ["test:1"]}})
        assert r["result"]["added"] is True

        n = catalog_dispatch(ctx, "graph", "neighbors",
                             {"node_id": "BRCA1"})
        assert n["result"][0]["id"] == "TP53"
        p = catalog_dispatch(ctx, "graph", "path",
                             {"source": "BRCA1", "target": "TP53"})
        assert p["result"] == [["BRCA1", "TP53"]]
        s = catalog_dispatch(ctx, "graph", "stats")
        assert s["result"]["nodes"] == 2

    def test_bulk_neighbors_and_endpoint_aliases(self, ctx):
        for nid in ("uniprot:P04637", "uniprot:Q00987", "organism:9606"):
            catalog_dispatch(ctx, "graph", "add_node",
                             {"node": {"id": nid, "label": nid}})
        for prot in ("uniprot:P04637", "uniprot:Q00987"):
            catalog_dispatch(ctx, "graph", "add_edge",
                             {"edge": {"source": prot,
                                       "target": "organism:9606",
                                       "relation": "related_to"}})
        # node_ids list → one bulk call answers both
        r = catalog_dispatch(ctx, "graph", "neighbors",
                             {"node_ids": ["uniprot:P04637",
                                           "uniprot:Q00987"]})
        assert set(r["result"]) == {"uniprot:P04637",
                                    "uniprot:Q00987"}
        assert r["result"]["uniprot:P04637"][0]["id"] == "organism:9606"
        # natural endpoint spellings — from/to alias to source/target
        p = catalog_dispatch(ctx, "graph", "path",
                             {"from": "uniprot:P04637",
                              "to": "organism:9606"})
        assert p["result"]
        # a missing node names near matches, not a bare 404
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "neighbors",
                             {"query": "P04637"})   # query → node_id
        assert ei.value.code == "not_found"
        assert "uniprot:P04637" in ei.value.message


class TestSchemaDiscoverability:
    """Arg-shape teaching: help carries generated write shapes, errors
    include working examples, and corrections persist to the knowledge
    layer (category tool_pattern) for later sessions."""

    def test_graph_help_has_generated_shapes(self, ctx):
        r = catalog_dispatch(ctx, "graph", "help")["result"]
        shapes = r["shapes"]
        assert shapes["node"]["required"]["id"]
        assert "gene" in shapes["node"]["optional"]["node_type"]
        assert "uniprot" in shapes["node"]["optional"]["source"]
        assert "associated_with" in \
            shapes["edge"]["optional"]["relation"]
        assert "inferred" in shapes["edge"]["optional"]["confidence"]
        assert '"node"' in shapes["write_examples"]["add_node"]

    def test_bad_node_args_teach_the_shape(self, ctx):
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "add_node",
                             {"node": {"label": "no id"}})
        assert ei.value.code == "bad_args"
        assert '"id"' in ei.value.message and "gene:BRCA1" in \
            ei.value.message
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "add_edge",
                             {"edge": {"source": "a", "target": "b",
                                       "relation": "bogus_rel"}})
        assert "associated_with" in ei.value.message  # valid list

    def test_arg_errors_record_learned_pattern(self, ctx):
        from app.agent.catalog import CatalogError
        for _ in range(2):  # dedupes by title — second overwrites
            with pytest.raises(CatalogError):
                catalog_dispatch(ctx, "graph", "add_node",
                                 {"node": {"label": "no id"}})
        rows = knowledge.list_entries(ctx.store,
                                      category="tool_pattern")
        mine = [e for e in rows if e["title"] == "tool:graph.add_node"]
        assert len(mine) == 1
        assert "rejected args" in mine[0]["content"]

    def test_user_stated_facts_carry_user_source(self, ctx):
        """Chat-stated facts land in the graph with honest provenance
        — source 'user', distinct from provider-extracted data."""
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "cohort:mice_A",
                                   "label": "Mouse cohort A",
                                   "node_type": "study",
                                   "source": "user"}})
        n = catalog_dispatch(ctx, "graph", "get",
                             {"node_id": "cohort:mice_A"})["result"]
        assert n["source"] == "user"
        assert n["node_type"] == "study"

    def test_help_surfaces_learned_patterns(self, ctx):
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError):
            catalog_dispatch(ctx, "graph", "add_edge",
                             {"edge": {"source": "a", "target": "b",
                                       "relation": "bogus_rel"}})
        r = catalog_dispatch(ctx, "graph", "help")["result"]
        assert any(e["title"] == "tool:graph.add_edge"
                   for e in r["learned"])

    def test_persists_across_loads(self, ctx):
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "X", "label": "X"}})
        # a second dispatch re-loads from the store
        s = catalog_dispatch(ctx, "graph", "stats")
        assert s["result"]["nodes"] == 1

    def test_bad_enum_is_typed_error(self, ctx):
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "add_node",
                             {"node": {"id": "x", "node_type": "bogus"}})
        assert ei.value.code == "bad_args"
        assert "NodeType" in ei.value.message


# -- memory/knowledge via db_query ---------------------------------------------

class TestCatalogDbs:
    def test_memory_db_roundtrip(self, ctx):
        catalog_dispatch(ctx, "memory", "remember",
                         {"content": "ampliseq on nf-core",
                          "importance": "high"})
        r = catalog_dispatch(ctx, "memory", "recall",
                             {"query": "ampliseq"})
        assert r["result"] and "nf-core" in r["result"][0]["content"]

    def test_knowledge_db(self, ctx):
        catalog_dispatch(ctx, "knowledge", "add",
                         {"content": "run tests with pytest -q",
                          "category": "procedural"})
        r = catalog_dispatch(ctx, "knowledge", "search",
                             {"query": "pytest"})
        assert r["result"]

    def test_bio_db_lists_schemas(self, ctx):
        r = catalog_dispatch(ctx, "bio", "list")
        names = {d["db"] for d in r["result"]}
        assert {"kegg", "uniprot", "pdb", "ensembl"} <= names
        g = catalog_dispatch(ctx, "bio", "get", {"db": "kegg"})
        assert g["result"]["base_url"].startswith("http")
        assert g["result"]["endpoints"]

    def test_bio_unknown_db_typed(self, ctx):
        with pytest.raises(KeyError, match="available"):
            catalog_dispatch(ctx, "bio", "get", {"db": "bogus"})

    def test_dispatch_param_aliases(self, ctx):
        # models send 'text'/'note' for content — dispatch normalizes
        r = catalog_dispatch(ctx, "memory", "remember",
                             {"text": "always use hg38",
                              "type": "profile"})
        assert r["ok"]
        hits = catalog_dispatch(
            ctx, "memory", "recall", {"q": "hg38"})["result"]
        assert hits and "hg38" in hits[0]["content"]
        # canonical wins when both are sent — the alias never clobbers
        r = catalog_dispatch(ctx, "memory", "remember",
                             {"content": "canonical wins",
                              "text": "alias loses"})
        assert r["result"]["content"] == "canonical wins"

    def test_dispatch_alias_still_typed_error(self, ctx):
        # a truly unknown key still fails with the signature in the
        # message — tolerance is not silence
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "memory", "remember",
                             {"the_thing": "x"})
        assert ei.value.code == "bad_args"


class TestGraphAnalysis:
    """graphify-inspired layer: confidence tiers + analysis ops."""

    def _graph(self, ctx):
        from app.agent.catalog import dispatch as cat
        cat(ctx, "graph", "add_node",
            {"node": {"id": "a", "label": "A", "type": "gene"}})
        cat(ctx, "graph", "add_node",
            {"node": {"id": "b", "label": "B", "type": "protein"}})
        cat(ctx, "graph", "add_edge", {"edge": {
            "source": "a", "target": "b", "relation": "interacts_with",
            "confidence": "extracted"}})
        return cat

    def test_edge_confidence_roundtrip(self, ctx):
        cat = self._graph(ctx)
        sub = cat(ctx, "graph", "subgraph",
                  {"node_ids": ["a", "b"]})["result"]
        assert sub["edges"][0]["confidence"] == "extracted"

    def test_evidence_promotes_to_extracted(self):
        from app.agent.graph import Edge, EdgeConfidence
        e = Edge("a", "b")
        assert e.confidence == EdgeConfidence.INFERRED
        e2 = e.with_evidence("pubmed:123")
        assert e2.confidence == EdgeConfidence.EXTRACTED
        # deserialize legacy edge (no confidence field) with evidence
        e3 = Edge.from_dict({"source": "a", "target": "b",
                             "evidence": ["kegg:hsa"]})
        assert e3.confidence == EdgeConfidence.EXTRACTED

    def test_communities_and_surprising(self, ctx):
        cat = self._graph(ctx)
        for nid in ("c", "d"):
            cat(ctx, "graph", "add_node",
                {"node": {"id": nid, "label": nid}})
        cat(ctx, "graph", "add_edge",
            {"edge": {"source": "c", "target": "d"}})
        out = cat(ctx, "graph", "communities")["result"]
        assert out["communities"]  # detected groups exist
        hubs = cat(ctx, "graph", "hubs")["result"]
        assert hubs[0]["degree"] >= 1
        # a-b and c-d are two clusters; bridge them to see a surprise
        cat(ctx, "graph", "add_edge",
            {"edge": {"source": "b", "target": "c"}})
        sur = cat(ctx, "graph", "surprising")["result"]
        assert isinstance(sur, list)  # may or may not surprise — algorithmic

    def test_diff_and_merge_validation(self, ctx):
        cat = self._graph(ctx)
        out = cat(ctx, "graph", "diff",
                  {"graph": {"nodes": [], "edges": []}})["result"]
        assert set(out["nodes_added"]) == {"a", "b"}
        assert out["edges_added"][0]["relation"] == "interacts_with"
        with pytest.raises(Exception) as e:
            cat(ctx, "graph", "merge",
                {"graph": {"nodes": [{"noid": True}], "edges": []}})
        assert "id" in str(e.value)


# -- compaction ----------------------------------------------------------------

class TestCompaction:
    def test_old_node_specs_keep_all_wiring_contracts(self):
        nodes = {f"node{i}": {
            "title": f"Step {i}", "description": "documentation " * 400,
            "params": {"code": "source " * 500, "fmt": "csv"},
            "in": [{"id": "path", "dtype": "file", "role": "data",
                    "required": True, "description": "input " * 100}],
            "out": [{"id": "data", "dtype": "file"}],
            "options": {"fmt": ["csv", "h5ad"]}}
            for i in range(5)}
        body = {"ok": True, "db": "nodes", "operation": "get_many",
                "result": {"nodes": nodes, "missing": {"absent": []}}}
        content = json.dumps(body)
        msgs = [{"role": "tool", "tool_call_id": "spec", "content": content}]
        msgs += [{"role": "tool", "content": "small"} for _ in range(5)]
        out = compaction.prune_tool_outputs(msgs)
        kept = json.loads(out[0]["content"])["result"]
        assert set(kept["nodes"]) == set(nodes)
        assert kept["missing"] == {"absent": []}
        assert kept["nodes"]["node4"]["params"] == {"fmt": "csv"}
        assert kept["nodes"]["node4"]["in"][0]["role"] == "data"
        assert kept["nodes"]["node4"]["options"] == {"fmt": ["csv", "h5ad"]}
        assert out[0]["tool_call_id"] == "spec"
        assert msgs[0]["content"] == content  # stored history remains untouched
        assert len(out[0]["content"]) < len(content)
        # Oversized fresh results also preserve contracts before transcript capping.
        from app.agent.loop import _tool_content
        assert json.loads(_tool_content(body))["result"] == kept

    def test_contract_retention_is_bounded_and_errors_are_not_rewritten(self):
        body = {"ok": True, "db": "nodes", "operation": "get",
                "result": {"params": {"value": "x" * 4000}}}
        msgs = [{"role": "tool", "content": json.dumps(body)} for _ in range(20)]
        out = compaction.prune_tool_outputs(msgs, keep_last=0)
        contracts = [m for m in out if "context_note" in m["content"]]
        assert sum(len(m["content"]) for m in contracts) <= compaction.NODE_CONTRACT_BUDGET
        assert any("chars pruned" in m["content"] for m in out)
        for content in ('invalid json', json.dumps({**body, "ok": False}),
                        json.dumps({**body, "operation": "search_many"})):
            assert compaction.node_contract_content(content) is None

    def test_budget_counts_tool_arguments(self):
        msgs = [{"role": "system", "content": "policy"},
                {"role": "user", "content": "old"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "big", "function": {"name": "canvas_apply",
                      "arguments": {"source_code": "x" * 20000}}}]},
                {"role": "tool", "tool_call_id": "big", "content": "ok"},
                {"role": "user", "content": "latest"}]
        out = compaction.collapse_history(msgs, budget_chars=4000)
        assert "collapsed" in out[1]["content"]
        assert out[-1]["content"] == "latest"
        assert not any(m.get("tool_calls") for m in out)

    def test_prune_old_tool_outputs(self):
        msgs = [{"role": "tool", "name": "f", "content": "x" * 5000}
                for _ in range(6)]
        msgs.append({"role": "user", "content": "now"})
        out = compaction.prune_tool_outputs(msgs, keep_last=2)
        pruned = [m for m in out if "chars pruned" in (m["content"] or "")]
        assert len(pruned) == 4
        assert out[-2]["content"] == "x" * 5000  # fresh ones intact

    def test_collapse_keeps_latest_user(self):
        msgs = [{"role": "user", "content": f"q{i} " + "z" * 3000}
                for i in range(40)]
        msgs += [{"role": "assistant", "content": "a"},
                 {"role": "user", "content": "latest question"}]
        out = compaction.collapse_history(msgs, budget_chars=10_000)
        assert out[0]["role"] == "system"
        assert "collapsed" in out[0]["content"]
        assert out[-1]["content"] == "latest question"

    def test_compact_pipeline_fits(self):
        msgs = [{"role": "tool", "content": "y" * 9000}] * 30
        msgs.append({"role": "user", "content": "end"})
        out = compaction.compact(msgs, context_tokens=8_000)
        assert sum(len(m["content"]) for m in out) < 8_000 * 3.5

    def test_system_message_pinned_through_collapse(self):
        """The composed system prompt (identity + capabilities roster)
        can never be collapsed away — that's how an agent forgets its
        tools. Regression: per-message collapse used to drop it when
        newer history filled the budget."""
        big_system = "BASE " + "capabilities roster " * 300
        msgs = [{"role": "system", "content": big_system}]
        msgs += [{"role": "user", "content": "q " + "z" * 9000}
                 for _ in range(10)]
        msgs.append({"role": "user", "content": "latest"})
        out = compaction.collapse_history(msgs, budget_chars=20_000)
        assert out[0]["content"] == big_system
        assert out[-1]["content"] == "latest"

    def test_history_trim_drops_whole_units(self, ctx):
        """history_to_messages' char trim can't orphan a tool row —
        it drops whole user-delimited units from the front."""
        from app.agent.context import history_to_messages
        rows = []
        for i in range(6):
            rows += [
                {"role": "user", "content": "q" + "z" * 2000},
                {"role": "assistant", "content": "",
                 "tool_calls": [{"id": f"c{i}"}]},
                {"role": "tool", "content": "r" * 2000,
                 "meta": {"name": "file_op"}},
                {"role": "assistant", "content": "a" * 2000},
            ]
        out = history_to_messages(rows, max_chars=10_000)
        for i, m in enumerate(out):
            if m["role"] == "tool":
                assert out[i - 1].get("tool_calls")
        assert out[0]["role"] == "user"  # units start at boundaries

    def test_tool_pairs_never_split(self):
        """assistant tool_calls and their tool results collapse as one
        unit — an orphaned tool row is an invalid transcript."""
        msgs = [{"role": "system", "content": "sys"}]
        for i in range(8):
            msgs += [
                {"role": "user", "content": f"q{i} " + "z" * 3000},
                {"role": "assistant", "content": "",
                 "tool_calls": [{"id": f"c{i}"}]},
                {"role": "tool", "name": "file_op",
                 "content": "r" * 3000},
                {"role": "assistant", "content": f"a{i}"},
            ]
        msgs.append({"role": "user", "content": "latest"})
        out = compaction.collapse_history(msgs, budget_chars=15_000)
        roles = [m["role"] for m in out]
        # every surviving tool row must follow a tool_calls assistant
        for i, m in enumerate(out):
            if m["role"] == "tool":
                assert out[i - 1].get("tool_calls"), \
                    f"orphaned tool row at {i}: {roles}"
            if m.get("tool_calls"):
                assert any(out[j]["role"] == "tool"
                           for j in range(i + 1, len(out))), \
                    "tool_calls with no tool result"


# -- skills --------------------------------------------------------------------

class TestSkills:
    def test_workspace_skill_discovered(self, ctx, ws_id, files):
        p = files.resolve(ws_id, ".sorcery/skills/align/SKILL.md")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("---\nname: align\ndescription: align reads\n---\n"
                     "Use bwa mem for short reads.")
        found = skills.discover(ctx)
        assert any(s.name == "align" and s.enabled for s in found)
        inv = skills.invoke(ctx, "align")
        assert "bwa" in inv.content
        aliased = catalog_dispatch(ctx, "skills", "invoke", {"skill_id": "align"})
        assert "bwa" in aliased["result"]["content"]
        from app.agent.context import compose_system
        system = compose_system(ctx=ctx, flags={}, model="test")
        assert "align: align reads" in system
        assert 'params={"name":"skill-name"}' in system

    def test_disabled_flag(self, ctx, ws_id, files):
        p = files.resolve(ws_id, ".sorcery/skills/x.md")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("---\nname: x\n---\nbody")
        out = skills.discover(ctx, {"agent.skills.disabled": ["x"]})
        x = next(s for s in out if s.name == "x")
        assert x.enabled is False

    def _many(self, ctx, ws_id, files, n=40):
        """n filler skills named a-00.. plus one relevant skill that
        sorts LAST — past the old names[:20] cut."""
        for i in range(n):
            p = files.resolve(ws_id, f".sorcery/skills/a-{i:02d}/SKILL.md")
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"---\nname: a-{i:02d}\ndescription: filler {i}\n"
                         "---\nbody")
        p = files.resolve(ws_id, ".sorcery/skills/zz-atac-seq/SKILL.md")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("---\nname: zz-atac-seq\ndescription: ATAC-seq peak "
                     "calling and QC\ntags: [atac, chromatin]\n---\nbody")

    def test_prompt_lists_relevant_skill_past_the_alphabetical_cut(
            self, ctx, ws_id, files):
        """666 installed skills: the prompt used to show only the first
        20 names, so a relevant skill late in the alphabet was
        invisible to the planner."""
        from app.agent.context import compose_system
        self._many(ctx, ws_id, files)
        blind = compose_system(ctx=ctx, flags={}, model="t")
        assert "zz-atac-seq" not in blind  # no ask → alphabetical cap
        system = compose_system(
            ctx=ctx, flags={}, model="t",
            recall="call peaks on my ATAC-seq data")
        assert "- zz-atac-seq: ATAC-seq peak calling" in system
        # only matches are listed — filler skills stay out of the index
        idx = system.split("## Available skills")[1]
        assert "a-00" not in idx
        # 40 fillers + zz-atac-seq + the suite's shipped skills
        total = len(skills.discover(ctx))
        assert f"({total} skills installed" in system
        assert 'operation="search"' in system

    def test_search_op_ranks_and_validates(self, ctx, ws_id, files):
        self._many(ctx, ws_id, files, n=5)
        r = catalog_dispatch(ctx, "skills", "search",
                             {"query": "atac-seq peak calling"})
        names = [s["name"] for s in r["result"]]
        assert names[0] == "zz-atac-seq"
        assert not any(n.startswith("a-") for n in names)  # no overlap
        assert r["result"][0]["content"] == ""  # index rows, no bodies
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError, match="needs query"):
            catalog_dispatch(ctx, "skills", "search", {"query": "  "})

    def test_ws_id_resolves_basename_for_unnamed_folder(
            self, ctx, workspace, tmp_path):
        """Registered folders can carry name=NULL — the model reads
        '…/demo' off the path and sends {"ws": "demo"} (real failure)."""
        from app.agent.tools.base import ws_id
        d = tmp_path / "demo"
        d.mkdir()
        folder = workspace.add(d, name="demo")
        folder.name = ""  # legacy row shape — name stored NULL
        assert ws_id(ctx, "demo") == folder.id
        # error lists the basename so the model can retry with the id
        try:
            ws_id(ctx, "nope")
        except Exception as e:
            assert "(demo)" in str(e)
        else:
            raise AssertionError("expected a ToolError")

    def test_queued_steer_gets_started_at_when_seen(self, ctx, store,
                                                    ws_id):
        """A steer sent mid-turn is typed at t0 but its task begins
        when the loop first shows it to the model — the row gets
        started_at so the UI can split queued-vs-run time."""
        from app.agent.loop import AgentRunner
        sid = store.create_agent_session(title="t")["id"]
        store.append_agent_message(sid, "user", "typed at t0")
        store.append_agent_message(sid, "user", "nudge",
                                   meta={"system_nudge": True})
        rows = store.list_agent_messages(sid)
        AgentRunner._stamp_seen(
            AgentRunner.__new__(AgentRunner), ctx, rows,
            waiters={rows[0]["id"]})
        stamped = store.list_agent_messages(sid)
        assert stamped[0]["meta"]["started_at"]   # real user row stamped
        # the pickup anchors at the last history row in the read — the
        # UI pins its bubble exactly after it, timestamps or not
        assert stamped[0]["meta"]["read_after"] == stamped[1]["id"]
        assert "started_at" not in (stamped[1].get("meta") or {})
        # idempotent — a second sweep (resume) keeps the first stamp
        AgentRunner._stamp_seen(
            AgentRunner.__new__(AgentRunner), ctx, rows,
            waiters={rows[0]["id"]})
        assert store.list_agent_messages(sid)[0]["meta"]["started_at"] \
            == stamped[0]["meta"]["started_at"]
        # rows outside the waiter set are never stamped — history the
        # model already had must not pick up a fake read point
        m = store.list_agent_messages(sid)[0]["meta"]
        AgentRunner._stamp_seen(
            AgentRunner.__new__(AgentRunner), ctx, rows, waiters=set())
        assert store.list_agent_messages(sid)[0]["meta"] == m

    def test_new_folders_get_their_basename_as_name(
            self, ctx, workspace, tmp_path):
        d = tmp_path / "rna"
        d.mkdir()
        f = ctx.workspaces.add(d, name=None)
        assert f.name == "rna"

    def test_rank_orders_name_over_tag_over_description(self):
        mk = lambda n, d="", t=None: skills.Skill(  # noqa: E731
            name=n, description=d, path="", tags=t or [])
        out = skills.rank([
            mk("x-desc", "covers chip seq"),
            mk("x-tag", "", ["chip"]),
            mk("chip-seq", ""),
            mk("unrelated", "rna only"),
        ], "chip analysis")
        assert [s.name for s in out] == ["chip-seq", "x-tag", "x-desc"]

    def test_extra_dir_flag_persists_and_discovers(
            self, ctx, bus, tmp_path):
        """PATCH /flags sends the flat field (pydantic can't name
        dots) — patch_flags must land it as agent.skills.dir in the
        setting AND discovery must pick the extra root up through the
        catalog's flags read, the same path a turn uses."""
        from app.routes.agent import service
        d = tmp_path / "extskills" / "bwa"
        d.mkdir(parents=True)
        (d / "SKILL.md").write_text(
            "---\nname: bwa\ndescription: short reads\n---\nbody")
        flags = service.patch_flags(
            ctx.store, bus,
            {"agent_skills_dir": str(tmp_path / "extskills")})
        assert flags["agent.skills.dir"] == str(tmp_path / "extskills")
        assert "agent_skills_dir" not in flags  # flat name never stored
        # the catalog path re-reads the setting per call — no caching
        rows = catalog_dispatch(ctx, "skills", "list", {"verbose": True})
        assert any(r["name"] == "bwa" and r["origin"] == "extra"
                   for r in rows["result"]["skills"])
        # clearing the path ("") drops the root on the next read
        service.patch_flags(
            ctx.store, bus, {"agent_skills_dir": ""})
        assert service.get_flags(ctx.store)["agent.skills.dir"] == ""
        rows = catalog_dispatch(ctx, "skills", "list", {})
        assert "local:bwa" not in rows["result"]["skills"]


# -- review --------------------------------------------------------------------

class TestReview:
    def test_write_snapshots_then_reject_restores(
            self, ctx, files, ws_id):
        files.write(files.resolve(ws_id, "d.txt"), b"original")
        dispatch(ctx, "file_op", {
            "action": "write", "ws": ws_id, "path": "d.txt",
            "payload": {"content": "ai version"}})
        pending = review.list_pending(ctx.store, ctx.session_id)
        assert len(pending) == 1
        assert pending[0]["before"] == "original"

        d = review.diff(ctx.store, ctx.session_id,
                        pending[0]["id"], files)
        assert d["after"] == "ai version" and d["changed"]

        # accept/reject is user-only — the agent's own tool refuses
        out = dispatch(ctx, "review_op",
                       {"action": "reject",
                        "review_id": pending[0]["id"]})
        assert out["ok"] is False
        assert out["error"]["code"] == "user_only"
        # the REST surface (what the user's button calls) restores
        assert review.reject(ctx.store, ctx.session_id,
                             pending[0]["id"], files)
        assert files.read(files.resolve(ws_id, "d.txt")
                          )["content"] == "original"

    def test_reject_refuses_when_snapshot_failed(
            self, ctx, files, ws_id, monkeypatch):
        """A file that EXISTED but couldn't be snapshotted must never
        be deleted by reject — that would be data loss."""
        files.write(files.resolve(ws_id, "big.bin"), b"precious")
        real_read = files.read
        monkeypatch.setattr(files, "read",
                            lambda *a, **k: (_ for _ in ()
                                             ).throw(OSError("too big")))
        review.snapshot_before_write(ctx.store, ctx.session_id,
                                     ws_id, "big.bin", files)
        monkeypatch.setattr(files, "read", real_read)
        rid = review.list_pending(ctx.store, ctx.session_id)[0]["id"]
        assert review.reject(ctx.store, ctx.session_id, rid,
                             files) is False
        assert files.read(files.resolve(ws_id, "big.bin")
                          )["content"] == "precious"

    def test_reject_deletes_created_file(self, ctx, files, ws_id):
        dispatch(ctx, "file_op", {
            "action": "write", "ws": ws_id, "path": "new.txt",
            "payload": {"content": "made by ai"}})
        rid = review.list_pending(ctx.store, ctx.session_id)[0]["id"]
        review.reject(ctx.store, ctx.session_id, rid, files)
        with pytest.raises(Exception, match="not found"):
            files.read(files.resolve(ws_id, "new.txt"))


# -- tasks ---------------------------------------------------------------------

class TestTasks:
    def test_task_lifecycle(self, store):
        async def job():
            await asyncio.sleep(0)
            return "done-output"

        async def go():
            info = tasks.TASKS.spawn(store, "j", job())
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            rows = tasks.list_tasks(store)
            assert any(r["id"] == info.id and r["status"] == "completed"
                       and "done-output" in r["output"] for r in rows)
        asyncio.run(go())

    def test_cancel(self, store):
        async def go():
            async def never():
                await asyncio.sleep(60)
            info = tasks.TASKS.spawn(store, "n", never())
            assert tasks.TASKS.cancel(store, info.id)
            assert _find_status(store, info.id) == "cancelled"
        asyncio.run(go())


def _find_status(store, tid):
    return next(r["status"] for r in tasks.list_tasks(store, limit=500)
                if r["id"] == tid)


class TestSubagentSpawn:
    def test_subagent_spawn_runs_child_turn(self, ctx, store):
        """task_op spawn drives a real child session through the runner —
        the parent's session gets a task id + the child session id to poll."""
        from app.agent.loop import AgentRunner
        from app.agent.providers import ModelRegistry
        from app.agent.providers.base import ModelInfo
        from agent.fakes import FakeProvider, run

        prov = FakeProvider([[FakeProvider.text("child did it")]])
        reg = ModelRegistry(providers=[prov])
        reg._cache["q:test"] = (ModelInfo(
            name="q:test", provider="ollama", context_length=32768,
            supports_tools=True), 1e18)
        ctx.runner = AgentRunner(reg)

        async def go():
            # spawn runs the child turn as a background task
            ctx.session_id = store.create_agent_session(
                title="p", model="q:test")["id"]
            res = dispatch(ctx, "task_op", {
                "action": "spawn", "task": "summarize the plan"})
            assert res["ok"]
            child_sid = res["result"]["session_id"]
            for _ in range(200):
                done = [r for r in tasks.list_tasks(store)
                        if r.get("session_id") == child_sid
                        and r["status"] == "completed"]
                if done:
                    break
                await asyncio.sleep(0.02)
            else:
                raise AssertionError("child turn never completed")
            tail = dispatch(ctx, "task_op",
                            {"action": "read", "session_id": child_sid})
            texts = [m["content"] for m in tail["result"]["messages"]]
            assert any("child did it" in c for c in texts)
        run(go())

    def test_subagent_inherits_parent_model(self, ctx, store):
        """A spawned child session must run the caller's model — before
        this fix it got none and _turn fell back to the env default
        (ollama qwen3.5:0.8b), not the model the user picked."""
        from app.agent.loop import AgentRunner
        from app.agent.providers import ModelRegistry
        from app.agent.providers.base import ModelInfo
        from agent.fakes import FakeProvider, run

        prov = FakeProvider([[FakeProvider.text("ok")]])
        reg = ModelRegistry(providers=[prov])
        reg._cache["zai:glm-5.3-flash"] = (ModelInfo(
            name="zai:glm-5.3-flash", provider="openai",
            context_length=131072, supports_tools=True), 1e18)
        ctx.runner = AgentRunner(reg)
        ctx.session_id = store.create_agent_session(
            title="p", model="zai:glm-5.3-flash")["id"]

        async def go():
            res = dispatch(ctx, "task_op",
                           {"action": "spawn", "task": "wave"})
            assert res["ok"]
            child = store.get_agent_session(res["result"]["session_id"])
            assert child["model"] == "zai:glm-5.3-flash"
        run(go())

    def test_subagent_falls_back_to_user_model_setting(self, ctx, store):
        """No parent model → the user's agent.model default, still not
        the bare env default."""
        from app.agent.loop import AgentRunner
        from app.agent.providers import ModelRegistry
        from agent.fakes import FakeProvider, run

        ctx.runner = AgentRunner(ModelRegistry(providers=[FakeProvider([[]])]))
        ctx.session_id = store.create_agent_session(title="p")["id"]
        ctx.store.set_setting("agent.model", "zai:glm-5.3-flash")

        async def go():
            res = dispatch(ctx, "task_op",
                           {"action": "spawn", "task": "wave"})
            child = store.get_agent_session(res["result"]["session_id"])
            assert child["model"] == "zai:glm-5.3-flash"
        run(go())


class TestTransientRetry:
    def test_transient_error_event_retries_once(self, ctx, store):
        """Provider error EVENTS (how ollama reports a dead daemon)
        earn one retry before the turn fails."""
        from app.agent.loop import AgentRunner
        from app.agent.providers import ModelRegistry
        from app.agent.providers.base import ModelInfo, StreamEvent
        from agent.fakes import FakeProvider, run

        class FlakyProvider(FakeProvider):
            pass

        prov = FlakyProvider([
            [StreamEvent(kind="error",
                         error="ollama unreachable at x")],
            [FakeProvider.text("recovered")],
        ])
        reg = ModelRegistry(providers=[prov])
        reg._cache["q:test"] = (ModelInfo(
            name="q:test", provider="ollama", context_length=32768,
            supports_tools=True), 1e18)
        sid = store.create_agent_session(title="t", model="q:test")["id"]
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "hi")
        run(AgentRunner(reg)._turn(ctx))
        assert prov.calls == 2
        last = store.list_agent_messages(sid)[-1]
        assert last["content"] == "recovered"


# -- gate flags -----------------------------------------------------------------

class TestGateFlags:
    def test_disabled_tool_denied_in_archmage(self):
        flags = {"permission_mode": "archmage",
                 "disabled_tools": ["file_op"]}
        r = decide(flags, "file_op", {"action": "read"})
        assert r.decision == "deny" and "disabled" in r.reason

    def test_disabled_tool_filtered_from_schemas(self):
        names = {t["function"]["name"]
                 for t in tool_schemas({"disabled_tools": ["db_query"]})}
        assert "db_query" not in names
        assert "file_op" in names

    def test_deny_rule_tool_wide(self):
        r = decide({"deny": ["terminal_op"]}, "terminal_op",
                   {"action": "spawn"})
        assert r.decision == "deny"

    def test_deny_rule_arg_glob(self):
        flags = {"permission_mode": "archmage",
                 "deny": ["file_op:secrets/*"]}
        r = decide(flags, "file_op",
                   {"action": "read", "path": "secrets/key.pem"})
        assert r.decision == "deny"
        ok_ = decide(flags, "file_op",
                     {"action": "read", "path": "src/main.py"})
        assert ok_.decision == "allow"

    def test_deny_beats_archmage(self):
        r = decide({"permission_mode": "archmage",
                    "deny": ["*:/etc/*"]},
                   "file_op", {"action": "write", "path": "/etc/x"})
        assert r.decision == "deny"


# -- db_query wiring for new dbs -------------------------------------------------

class TestDbQueryNewDbs:
    def test_new_dbs_routable(self, ctx):
        r = dispatch(ctx, "db_query",
                     {"db": "graph", "operation": "stats"})
        assert r["ok"] and r["result"]["nodes"] == 0
        r = dispatch(ctx, "db_query",
                     {"db": "memory", "operation": "stats"})
        assert r["ok"]

    def test_state_set_cannot_self_grant(self, ctx):
        """agent.flags IS the permission system — state.set must not
        let the model rewrite it (archmage by prompt)."""
        r = dispatch(ctx, "db_query", {
            "db": "state", "operation": "set",
            "params": {"key": "agent.flags",
                       "value": {"permission_mode": "archmage"}}})
        assert not r["ok"] and r["error"]["code"] == "gated"
        # adjacent keys still set fine
        r = dispatch(ctx, "db_query", {
            "db": "state", "operation": "set",
            "params": {"key": "agent.note", "value": "x"}})
        assert r["ok"]

    def test_graph_mutate_class_gated(self):
        # graph.add_node is mutate-class: scribe denies, adept asks
        r = decide({"permission_mode": "scribe"}, "db_query",
                   {"db": "graph", "operation": "add_node"})
        assert r.decision == "deny"
        r = decide({"permission_mode": "adept"}, "db_query",
                   {"db": "graph", "operation": "add_node"})
        assert r.decision == "ask"
        r = decide({"permission_mode": "adept"}, "db_query",
                   {"db": "graph", "operation": "stats"})
        assert r.decision == "allow"


class TestHistoryToolCallId:
    def test_tool_row_propagates_call_id(self):
        """meta.call_id must reach the wire message — OpenAI-shape
        providers pair tool rows to the assistant call by id."""
        from app.agent.context import history_to_messages
        rows = [
            {"role": "user", "content": "q"},
            {"role": "assistant", "content": "",
             "tool_calls": [{"id": "call_1"}]},
            {"role": "tool", "content": "{}",
             "meta": {"name": "file_op", "call_id": "call_1"}},
        ]
        out = history_to_messages(rows)
        tool = next(m for m in out if m["role"] == "tool")
        assert tool["tool_call_id"] == "call_1"
        assert tool["name"] == "file_op"

    def test_missing_call_id_omits_field(self):
        """An id-less tool row with no call to answer isn't a valid
        wire tool message — strict providers 400 on role:"tool" with
        no tool_call_id — so it rides as a user note instead."""
        from app.agent.context import history_to_messages
        rows = [{"role": "user", "content": "q"},
                {"role": "tool", "content": "{}",
                 "meta": {"name": "file_op"}}]
        out = history_to_messages(rows)
        assert not any(m["role"] == "tool" and not m.get("tool_call_id")
                       for m in out)
        assert any(m["role"] == "user" and m.get("content") == "{}"
                   for m in out)

    def test_guard_row_rerolled_and_positional_answer_stamped(self):
        """Regression for the wedged session: a loop_guard note must
        not reach the wire as a bare tool row, and a legacy id-less
        row answering a call positionally gets the call id stamped."""
        from app.agent.context import history_to_messages
        rows = [
            {"role": "user", "content": "go", "meta": {}},
            {"role": "assistant", "content": "", "meta": {},
             "tool_calls": [{"id": "c1", "type": "function",
                             "function": {"name": "x",
                                          "arguments": "{}"}}]},
            {"role": "tool", "content": "{\"ok\":true}",
             "meta": {"name": "x"}},                     # positional answer
            {"role": "tool", "content": "{\"ok\":false}",
             "meta": {"name": "_guard", "call_id": ""}},  # steer note
            {"role": "user", "content": "next", "meta": {}},
        ]
        out = history_to_messages(rows)
        bare = [m for m in out
                if m["role"] == "tool" and not m.get("tool_call_id")]
        assert bare == []
        tool = next(m for m in out if m["role"] == "tool")
        assert tool["tool_call_id"] == "c1"
        assert tool["content"] == "{\"ok\":true}"
        guard = next(m for m in out
                     if m["role"] == "user" and "ok" in m["content"])
        assert guard["content"] == "{\"ok\":false}"


class TestBulkGraphWrites:
    """Regression for the Fabry ingest: 2,017 variants must not need
    2,017 model calls, and a misspelt graph selector must not silently
    land writes in the default graph."""

    def test_graph_string_aliases_to_graph_id(self, ctx):
        catalog_dispatch(ctx, "graph", "create", {"title": "Topic A"})
        catalog_dispatch(ctx, "graph", "add_node",
                         {"graph": "topic-a",
                          "node": {"id": "x:1", "label": "x"}})
        assert catalog_dispatch(ctx, "graph", "stats",
                                {"graph_id": "topic-a"}
                                )["result"]["nodes"] == 1
        assert catalog_dispatch(ctx, "graph", "stats"
                                )["result"]["nodes"] == 0   # not main

    def test_merge_still_takes_graph_dict(self, ctx):
        r = catalog_dispatch(ctx, "graph", "merge", {"graph": {
            "nodes": [{"id": "a", "label": "a"}], "edges": []}})
        assert r["result"]["merged"] == 1

    def test_import_file_loads_thousands_in_one_call(self, ctx, ws_id):
        import json
        from pathlib import Path
        root = Path(ctx.workspaces.get(ws_id).path)
        nodes = [{"id": f"clinvar:{i}", "label": f"v{i}",
                  "node_type": "variant", "source": "clinvar"}
                 for i in range(2000)] + [
            {"id": "gene:GLA", "label": "GLA", "node_type": "gene"}]
        edges = [{"source": f"clinvar:{i}", "target": "gene:GLA",
                  "relation": "associated_with"} for i in range(2000)]
        (root / "g.json").write_text(
            json.dumps({"nodes": nodes, "edges": edges}))
        catalog_dispatch(ctx, "graph", "create", {"title": "Fabry"})
        r = catalog_dispatch(ctx, "graph", "import_file",
                             {"graph_id": "fabry", "ws": ws_id,
                              "path": "g.json"})["result"]
        assert r["nodes_added"] == 2001 and r["edges_added"] == 2000
        again = catalog_dispatch(ctx, "graph", "import_file",
                                 {"graph_id": "fabry", "ws": ws_id,
                                  "path": "g.json"})["result"]
        assert again["nodes_added"] == 0     # idempotent

    def test_batch_is_atomic_unless_skip_invalid(self, ctx):
        from app.agent.catalog import CatalogError
        rows = [{"id": "a:1", "label": "a"}, {"label": "no id"}]
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "add_nodes", {"nodes": rows})
        assert "nothing written" in ei.value.message
        assert catalog_dispatch(ctx, "graph", "stats"
                                )["result"]["nodes"] == 0
        r = catalog_dispatch(ctx, "graph", "add_nodes",
                             {"nodes": rows, "skip_invalid": True})
        assert r["result"]["nodes_added"] == 1
        assert r["result"]["skipped"]

    def test_import_file_missing_is_typed_error(self, ctx, ws_id):
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError) as ei:
            catalog_dispatch(ctx, "graph", "import_file",
                             {"ws": ws_id, "path": "nope.json"})
        assert ei.value.code == "bad_args"

    def test_create_collision_warns_loudly(self, ctx):
        catalog_dispatch(ctx, "graph", "create", {"title": "Fabry GLA"})
        r = catalog_dispatch(ctx, "graph", "create",
                             {"title": "fabry: gla"})["result"]
        assert r["graph_id"].endswith("-2")
        assert "already exists" in r["note"]

    def test_help_for_one_op_is_scoped(self, ctx):
        r = catalog_dispatch(ctx, "graph", "help",
                             {"op": "import_file"})["result"]
        assert [o["op"] for o in r["operations"]] == ["import_file"]
        assert "guide" not in r
