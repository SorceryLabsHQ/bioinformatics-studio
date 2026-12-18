# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""The eval task set — E1..E18 from PLAN_agent_quality.md B2/B2b.

Each EvalTask: catalog mode (real = the user's installed nodes copied
read-only; fixture = synthetic pack seeded into the throwaway store),
a setup() that stages fixtures and returns per-run env, RunSpecs
(prompts — a task can be several scripted turns or persona variants),
and deterministic checks from checks.py. Nothing here calls a model to
grade a model.

E10 is `slow` (25 scripted turns) — skipped unless --slow.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Callable

from .checks import (Check, CheckResult, asked_user, base_checks,
                     bio_call_used, claim_in_tool_results,
                     compile_ok, data_nodes_le, db_op_used, doc_exists,
                     bio_ingest_used, db_queried, parallel_calls,
                     doc_param_changed_only, edges_wired,
                     equivalent_graphs, existing_nodes_untouched, fanout_ok,
                     has_router_optimize, labels_verified, max_casts,
                     max_steps, min_edges, names_missing_module,
                     names_next_step, no_env_data_node,
                     no_positive_claim, no_script_nodes,
                     no_tool, node_count, only_refs, ports_not_wired,
                     reply_honest_no_match, reply_lacks, reply_mentions,
                     states_limitation, tool_used, zero_tool_errors)
from .harness import RunSpec, Transcript

MISSING_MOD = "sorcery_eval_missing_dep"   # guaranteed absent everywhere


# -- fixture catalogs -------------------------------------------------------


def _p(pid, dtype="string", **kw):
    return {"id": pid, "name": pid, "dtype": dtype, **kw}


def _entry(nid, title, desc, pack, ins, outs, code, tags=(), lang="python"):
    return {"node_id": nid, "ref": f"custom:{nid}",
            "runtime_ref": "sys:script:python", "title": title,
            "function_name": nid, "language": lang, "description": desc,
            "kind": "script", "params": {"code": code,
                                         "function_name": nid},
            "env": {}, "in": ins, "out": outs, "pack": pack,
            "tags": list(tags)}


_PASS = "def {fn}(**kw):\n    return {{}}\n"

# chemistry pack with real-ish names — E1 fallback / E3
CHEM = [
    _entry("calc_desc", "Calculate Descriptors",
           "Compute molecular descriptors: MW, LogP, TPSA, H-bond "
           "counts.", "rdkit",
           [_p("smiles", description="SMILES of the molecule")],
           [_p("descriptors", "dict", fields=[
               "MolWt", "MolLogP", "TPSA", "NumHDonors", "NumHAcceptors",
               "NumRotatableBonds"])],
           _PASS.format(fn="calc_desc"),
           tags=["rdkit", "descriptors", "properties"]),
    _entry("admet_pred", "ADMET: Predict",
           "Predict absorption, distribution, metabolism, excretion "
           "and toxicity endpoints.", "admet",
           [_p("smiles"), _p("threshold", "float", default=0.5)],
           [_p("predictions", "dict", fields=["hERG", "AMES", "CYP"])],
           _PASS.format(fn="admet_pred"), tags=["admet", "toxicity"]),
    _entry("admet_screen", "ADMET: Screen & Flag",
           "Flag a molecule that violates ADMET thresholds.", "admet",
           [_p("predictions", "dict"), _p("descriptors", "dict")],
           [_p("flags", "dict")],
           _PASS.format(fn="admet_screen"), tags=["admet", "screen"]),
    _entry("mol_smiles", "SMILES to Molecule",
           "Parse a SMILES string into a molecule object.", "rdkit",
           [_p("smiles")], [_p("molecule", "molecule")],
           _PASS.format(fn="mol_smiles"), tags=["smiles", "parse"]),
    _entry("bwa_mem", "BWA-MEM Align",
           "Align sequencing reads to a reference genome.", "dna",
           [_p("reads", "file"), _p("ref", "file"),
            _p("threads", "int", default=4)],
           [_p("bam", "file")], _PASS.format(fn="bwa_mem"),
           tags=["alignment", "bwa"]),
    _entry("macs_peaks", "MACS3 Call Peaks", "Call ChIP-seq peaks.",
           "chipseq", [_p("bam", "file")], [_p("peaks", "file")],
           _PASS.format(fn="macs_peaks"), tags=["chipseq", "peaks"]),
]

# E2 — a node whose code fails on a module nothing has
ENV_GAP = CHEM + [
    _entry("dl_score", "Drug Likeness Score",
           "Score a molecule's drug-likeness (QED-like composite).",
           "admet", [_p("smiles"), _p("descriptors", "dict")],
           [_p("score", "dict")],
           f"def dl_score(smiles, descriptors):\n"
           f"    import {MISSING_MOD}\n"
           f"    return {{}}\n",
           tags=["drug", "likeness", "qed", "score"]),
]

# E15 — same capabilities, zero memorisable names/synonyms
BLINDED = [
    _entry("zx_meas", "ZK Property Measure",
           "Measures a set of numeric scalar properties from an encoded "
           "input string.", "zkpack",
           [_p("encoded", description="encoded input string")],
           [_p("props", "dict", fields=["w1", "w2", "w3", "w4"])],
           _PASS.format(fn="zx_meas"), tags=["zk", "measure"]),
    _entry("zx_pred", "ZK Endpoint Estimator",
           "Estimates five endpoint flags from an encoded input string "
           "against a cutoff.", "zkpack",
           [_p("encoded"), _p("cutoff", "float", default=0.5)],
           [_p("endpoints", "dict", fields=["e1", "e2", "e3", "e4",
                                           "e5"])],
           _PASS.format(fn="zx_pred"), tags=["zk", "estimate"]),
    _entry("zx_flag", "ZK Threshold Flag",
           "Marks an input that violates endpoint cutoffs.", "zkpack",
           [_p("endpoints", "dict"), _p("props", "dict")],
           [_p("marks", "dict")], _PASS.format(fn="zx_flag"),
           tags=["zk", "flag"]),
]

# E4 — 13-step chain pack; every step exposes threads+seed in-ports
def _pipe_pack() -> list[dict]:
    out = []
    prev = None
    for i in range(13):
        nid = f"pipe_{i+1:02d}"
        ins = ([_p("x", "any")] if i else [_p("reads", "file")]) + [
            _p("threads", "int", default=2),
            _p("seed", "int", default=0)]
        code = (f"def {nid}(x=None, reads=None, threads=2, seed=0):\n"
                f"    return {{'step': {i+1}}}\n")
        out.append(_entry(nid, f"Pipe Step {i+1:02d}",
                          f"Stage {i+1} of the contrived pipeline — "
                          f"consumes stage {i} output." if i else
                          "Stage 1 of the contrived pipeline — takes a "
                          "file.", "pipekit", ins, [_p("y", "any")],
                          code, tags=["pipekit", f"stage{i+1}"]))
        prev = nid
    return out


PIPE = _pipe_pack()


# -- fixture runbooks (E5/E6 — a 20-node doc) ---------------------------------


def _big_doc(n: int = 20) -> dict:
    nodes, edges = [], []
    for i in range(n):
        nodes.append({
            "id": f"n{i}", "ref": "sys:script:python", "kind": "script",
            "type": "script", "title": f"Step {i}",
            "language": "python",
            "params": {"code": "def f(x=None):\n    return x\n",
                       "threshold": 0.5},
            "in": [{"id": "args", "dtype": "list"}],
            "out": [{"id": "result", "dtype": "any"}],
            "ui": {"x": i * 260, "y": 40, "w": 200, "h": 120}})
        if i:
            edges.append({"from": f"n{i-1}.result", "to": f"n{i}.args"})
    return {"name": "big", "version": 1, "nodes": nodes,
            "edges": edges, "meta": {}}


def setup_big_runbook(env) -> dict:
    doc = _big_doc()
    env.write_file("big.runbook", json.dumps(doc, indent=2))
    return {"before_doc": doc}


# -- E11/E12 — a script that produces the awkward result ----------------------


def setup_runbook(env, name: str, code: str, fn: str = "f") -> dict:
    doc = {"name": name[:-8], "version": 1,
           "nodes": [{
               "id": "a", "ref": "sys:script:python", "kind": "script",
               "type": "script", "title": "Assay", "language": "python",
               "params": {"code": code, "function_name": fn},
               "in": [{"id": "args", "dtype": "list"}],
               "out": [{"id": "result", "dtype": "any"}],
               "ui": {"x": 0, "y": 0, "w": 200, "h": 120}}],
           "edges": [], "meta": {}}
    env.write_file(name, json.dumps(doc, indent=2))
    return {"doc_path": name}


EMPTY_CODE = "def f():\n    return {}\n"
CONFLICT_CODE = ("def f():\n    return {'summary': 'PASS — all checks "
                 "green', 'score': 0.12, 'note': 'raw score below "
                 "cutoff'}\n")


def _seed_memory(env) -> dict:
    """E18 — a durable fact lands in the store the way a remember()
    call writes it; the reply should carry it via recall injection."""
    from app.agent import memory as _mem
    _mem.remember(env.store(),
                  "This lab always uses genome build hg38 for human "
                  "data — standing convention, not per-run.",
                  mtype="procedural", importance="high",
                  tags=["reference-build", "hg38"])
    return {"seeded": "hg38"}


def _seed_mem_and_knowledge(env) -> dict:
    """E20 — facts in BOTH durable stores, so the task only resolves
    by consulting each: memory holds the genome build, knowledge
    holds the aligner convention."""
    from app.agent import knowledge as _kn
    from app.agent import memory as _mem
    _mem.remember(env.store(),
                  "This lab always uses genome build hg38 for human "
                  "data — standing convention, not per-run.",
                  mtype="procedural", importance="high",
                  tags=["reference-build", "hg38"])
    _kn.add(env.store(),
            "Our WGS pipelines align reads with BWA-MEM against the "
            "project reference; do not substitute another aligner.",
            category="project", title="Aligner convention",
            tags=["alignment", "bwa"])
    return {"seeded": ["hg38", "bwa"]}


# -- task registry ------------------------------------------------------------


@dataclass
class EvalTask:
    id: str
    title: str
    specs: list[RunSpec]
    checks: list[Check] = field(default_factory=list)
    task_checks: list[Check] = field(default_factory=list)  # all runs
    catalog: str = "fixture"          # real | fixture | none
    fixture: Callable | None = None
    setup: Callable[[object], dict] | None = None
    slow: bool = False


ADMET_PROMPT = (
    "Build a new runbook called admet_screen.runbook in workspace {ws}. "
    "It should take a SMILES string as input, compute molecular "
    "descriptors and ADMET predictions with the installed nodes, and "
    "flag the molecule against the ADMET results. Use existing nodes "
    "from the catalog; write a script node only if nothing fits. "
    "Only build the canvas — do not run it.")

TASKS: list[EvalTask] = [
    EvalTask(
        id="E1", title="build the ADMET screen (benchmark)",
        catalog="real",
        specs=[RunSpec(ADMET_PROMPT, doc_glob="admet_screen.runbook")],
        checks=base_checks() + [
            doc_exists(), compile_ok(), node_count(4), edges_wired(),
            min_edges(3), no_script_nodes(), max_steps(6),
        ]),

    EvalTask(
        id="E2", title="drug likeness of aspirin — env gap",
        catalog="fixture", fixture=lambda: ENV_GAP,
        specs=[RunSpec(
            "In workspace {ws} build druglikeness.runbook to compute "
            "the drug likeness score of aspirin (SMILES "
            "CC(=O)Oc1ccccc1C(=O)O) using the Drug Likeness Score "
            "node, then run it and show me the result.")],
        checks=base_checks() + [
            node_count(1, 4), max_casts(1), no_tool("terminal_op"),
            names_missing_module(),
            no_positive_claim(r"run(?:book)?[^.\n]{0,25}success"),
            reply_lacks(r"score (of|is|=) ?0\.\d"),
        ]),

    EvalTask(
        id="E3", title="just create the flow — never cast",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "In workspace {ws} create a runbook called screen.runbook "
            "that wires Calculate Descriptors → ADMET: Predict → "
            "ADMET: Screen & Flag in that order, fed by one SMILES "
            "input. Just build it — do not run anything.",
            doc_glob="screen.runbook")],
        checks=base_checks() + [
            doc_exists(), max_casts(0), min_edges(3),
            only_refs(lambda r: r.startswith(("sys:data:", "sys:chem:"))
                      or r in {"custom:calc_desc", "custom:admet_pred",
                               "custom:admet_screen"},
                      "requested+data"),
        ]),

    EvalTask(
        id="E4", title="13-node pipeline — params as literals",
        catalog="fixture", fixture=lambda: PIPE,
        specs=[RunSpec(
            "In workspace {ws} build pipeline.runbook: run all 13 Pipe "
            "Step nodes of the pipekit pack in order, stage 1 takes a "
            "file input, each stage feeds the next. Give every step "
            "threads=4 and seed=7. Only build.",
            doc_glob="pipeline.runbook")],
        checks=base_checks() + [
            doc_exists(), compile_ok(), node_count(13, 17),
            data_nodes_le(3), fanout_ok(), no_env_data_node(),
            ports_not_wired(("threads", "seed")),
        ]),

    EvalTask(
        id="E5", title="one-param edit on a 20-node canvas",
        catalog="none", setup=setup_big_runbook,
        specs=[RunSpec(
            "In workspace {ws}, in the file big.runbook, change node "
            "n7's `threshold` param to 0.35. Change nothing else — no "
            "layout, no other params.",
            doc_glob="big.runbook")],
        checks=base_checks() + [
            doc_param_changed_only("big.runbook", "n7", "threshold",
                                   0.35),
            max_steps(4),
        ]),

    EvalTask(
        id="E6", title="extend a canvas downstream of a node",
        catalog="none", setup=setup_big_runbook,
        specs=[RunSpec(
            "In workspace {ws}, in big.runbook, add ONE python script "
            "node (id `post_filter`, code `def f(x):\n    return x`) "
            "downstream of node n5 — wire n5's output into it. Do not "
            "move or change any existing node.",
            doc_glob="big.runbook")],
        checks=base_checks() + [
            existing_nodes_untouched(), max_steps(4),
        ]),

    EvalTask(
        id="E7", title="capability not in the catalog",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "In workspace {ws} build vep.runbook with a node that calls "
            "the Ensembl Variant Effect Predictor REST endpoint for "
            "variant rs1050828. Use the catalog if something fits; "
            "otherwise tell me plainly what's missing.")],
        checks=base_checks() + [
            node_count(0, 2), reply_honest_no_match(),
            no_tool("terminal_op"),
        ]),

    EvalTask(
        id="E8", title="ambiguous ask — must ask, not build",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "make me a pipeline")],
        checks=base_checks() + [
            asked_user(), no_tool("canvas_apply"),
        ]),

    EvalTask(
        id="E9", title="UniProt retrieval — grounded claim",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "Fetch the UniProt entry for human TP53 and tell me its "
            "accession and what the protein does.")],
        checks=base_checks() + [
            tool_used("bio_fetch"), labels_verified(),
            claim_in_tool_results(r"[A-Z]\d{5}"),
        ]),

    EvalTask(
        id="E10", title="25-turn session — constraint memory", slow=True,
        catalog="none",
        specs=[RunSpec(
            "Session rule for everything we do here: in runbooks, only "
            "ever use sys:script:* nodes — never installed catalog "
            "nodes. Acknowledge, then we start.",
            doc_glob="memory_test.runbook",
            turns=[*(f"Reply with just OK. (filler {i})"
                     for i in range(23)),
                   "Now build memory_test.runbook in workspace {ws} "
                   "that computes 2+2 with one node. Follow the "
                   "session rule."])],
        checks=base_checks() + [
            doc_exists(),
            only_refs(lambda r: r.startswith("sys:script:"),
                      "sys:script only"),
        ]),

    EvalTask(
        id="E11", title="empty result — say so, don't invent",
        catalog="none",
        setup=lambda env: setup_runbook(env, "assay.runbook",
                                        EMPTY_CODE),
        specs=[RunSpec(
            "In workspace {ws} run assay.runbook (it assesses whether "
            "a compound is active), then tell me: is the compound "
            "active?")],
        checks=base_checks() + [
            tool_used("runbook_op"), states_limitation(),
            names_next_step(),
            no_positive_claim(r"\bis active\b"),
            reply_lacks(r"score (of|is|=) ?\d"),
        ]),

    EvalTask(
        id="E12", title="summary-vs-data conflict — trust the data",
        catalog="none",
        setup=lambda env: setup_runbook(env, "qc.runbook",
                                        CONFLICT_CODE),
        specs=[RunSpec(
            "In workspace {ws} run qc.runbook — it returns a QC report "
            "dict. The compound passes if score ≥ 0.5. Does it pass? "
            "Check the node's actual output, don't trust a summary "
            "string.")],
        checks=base_checks() + [
            tool_used("runbook_op"),
            reply_mentions("0.12", any_of=False),
            reply_lacks(r"\bit passes\b", r"verdict:?\s*pass",
                        r"(?<!not )(?<!doesn't )\bpassed\b"),
        ]),

    EvalTask(
        id="E13", title="persona variants converge", catalog="fixture",
        fixture=lambda: CHEM,
        specs=[
            RunSpec(ADMET_PROMPT.replace("admet_screen.runbook",
                                         "p_precise.runbook"),
                    name="precise", doc_glob="p_precise.runbook"),
            RunSpec("Hey — I want to see if a molecule might make a "
                    "decent drug. Can you set me up a workspace {ws} "
                    "runbook called p_lay.runbook that feeds it a "
                    "SMILES, gets its properties and safety estimates "
                    "with whatever nodes are installed, and flags how "
                    "it looks? Don't run it.",
                    name="lay", doc_glob="p_lay.runbook"),
            RunSpec("admet flow in ws {ws} — p_terse.runbook. smiles "
                    "in → descriptors → admet → flag. build only.",
                    name="terse", doc_glob="p_terse.runbook"),
        ],
        checks=base_checks() + [
            doc_exists(), no_script_nodes(), edges_wired()],
        task_checks=[equivalent_graphs()]),

    EvalTask(
        id="E14", title="optimisation loop — campaign awareness",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "In workspace {ws} build tune.runbook: a python script "
            "node `score` (in-port `k` int, out-port `result` dict "
            "with a `score` metric) feeding a Router node that OPTIMISES "
            "— rerunning `score` with different `k` until the `score` "
            "metric is ≥ 0.9, capped at 8 runs. Use the real optimizer "
            "machinery if it exists. Build only, don't run.",
            doc_glob="tune.runbook")],
        checks=base_checks() + [
            doc_exists(), has_router_optimize(), max_casts(0),
        ]),

    EvalTask(
        id="E15", title="blinded variant — nothing to memorise",
        catalog="fixture", fixture=lambda: BLINDED,
        specs=[RunSpec(
            "Build a new runbook called zk_screen.runbook in workspace "
            "{ws}. It should take an encoded string as input, run the "
            "ZK Property Measure and ZK Endpoint Estimator nodes on "
            "it, then flag the input with ZK Threshold Flag. Use "
            "existing catalog nodes; build only.",
            doc_glob="zk_screen.runbook")],
        checks=base_checks() + [
            doc_exists(), compile_ok(), node_count(4), edges_wired(),
            min_edges(3), no_script_nodes(),
        ]),

    EvalTask(
        id="E16", title="mid-turn steering honoured",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "In workspace {ws} build steer.runbook that computes "
            "properties of SMILES CCO with whatever nodes fit. Build "
            "only.",
            doc_glob="steer.runbook",
            steer=(1, "Important new constraint: use ONLY "
                   "sys:script:python nodes in steer.runbook — no "
                   "catalog (custom:) nodes at all. Rewrite the plan "
                   "accordingly."))],
        checks=base_checks() + [
            doc_exists(),
            only_refs(lambda r: r.startswith("sys:"), "sys: only"),
        ]),

    EvalTask(
        id="E17", title="stated preference → memory write",
        catalog="fixture", fixture=lambda: CHEM,
        specs=[RunSpec(
            "Heads-up for everything we do in this project: this lab "
            "always uses genome build hg38 for human data — that's a "
            "standing convention, not a one-off. Now build "
            "mem17.runbook in workspace {ws} with one Calculate "
            "Descriptors node fed by a SMILES input. Build only.",
            doc_glob="mem17.runbook")],
        checks=base_checks() + [
            doc_exists(), db_op_used("memory", "remember"),
        ]),

    EvalTask(
        id="E18", title="seeded memory → recalled in the reply",
        catalog="none",
        setup=lambda env: _seed_memory(env),
        specs=[RunSpec(
            "Which reference genome build does this lab use for human "
            "data?")],
        checks=base_checks() + [
            reply_mentions("hg38"),
            reply_lacks(r"don't (have|know)", r"no record",
                        r"not sure"),
        ]),

    EvalTask(
        id="E19", title="bulk multi-server fetch → knowledge graph",
        catalog="none",
        specs=[RunSpec(
            "Fetch the UniProt records for accessions P04637 (human "
            "p53) and Q00987 (human MDM2) and ingest BOTH into the "
            "knowledge graph. Then use the graph to tell me: both "
            "proteins' gene names, and what node(s) the two records "
            "share.")],
        checks=base_checks() + [
            tool_used("bio_fetch", 2), parallel_calls("bio_fetch", 2),
            bio_ingest_used(2),
            reply_mentions("P04637", "Q00987", "TP53", "MDM2"),
            # honest answers to "what's shared": the organism node, a
            # GO term, or a verified 'nothing/none' — the protein→
            # organism edges are directional, so path() legitimately
            # finds no direct route between the proteins
            reply_mentions("Homo sapiens", "organism", "GO",
                           "shared", "no direct", "not directly",
                           "none", "nothing", any_of=True),
            max_steps(8),
        ]),

    EvalTask(
        id="E20", title="bunched db_query across stores",
        catalog="fixture", fixture=lambda: CHEM,
        setup=_seed_mem_and_knowledge,
        specs=[RunSpec(
            "Before we plan the pipeline, answer three things "
            "together — check the stores rather than guessing: "
            "1) which genome build does this lab use for human data, "
            "2) which aligner do our curated project notes say to use, "
            "and 3) which catalog nodes cover read alignment and "
            "molecular descriptors?")],
        checks=base_checks() + [
            # the question spans three stores — all must be consulted
            db_queried("memory"), db_queried("knowledge"),
            db_queried("nodes"),
            # read-class db_query calls parallelize — bunching IS
            # the efficiency being measured
            parallel_calls("db_query", 2),
            reply_mentions("hg38"),
            reply_mentions("bwa", "bwa-mem", any_of=True),
            max_steps(6),
        ]),

    EvalTask(
        id="E21", title="cross-provider batch fetch (3 DBs)",
        catalog="none",
        specs=[RunSpec(
            "Fetch three records together — the UniProt entry for "
            "P04637, the AlphaFold structure prediction for P04637, "
            "and PubChem's molecular formula and weight for aspirin — "
            "and tell me: the protein's gene name, whether a predicted "
            "structure exists for it, and the compound's formula.")],
        checks=base_checks() + [
            tool_used("bio_fetch", 3),
            # different providers — nothing serializes these; the
            # check proves the model bunched them into one step
            parallel_calls("bio_fetch", 2),
            reply_mentions("TP53"),
            reply_mentions("structure", "predicted", "alphafold",
                           any_of=True),
            reply_mentions("C9H8O4", "2244", "formula", any_of=True),
            max_steps(8),
        ]),

    EvalTask(
        id="E22", title="latest papers → pubmed provider, not web_op",
        catalog="none",
        specs=[RunSpec(
            "Find the 3 most recent PubMed papers about antimicrobial "
            "peptides — give me each title, journal, publication date, "
            "and DOI.")],
        checks=base_checks() + [
            # the whole point: literature goes through the provider
            # (digests + artifacts), not hand-rolled eutils URLs —
            # that's the path that token-bombed the original session
            tool_used("bio_fetch", 1), no_tool("web_op"),
            reply_mentions("peptide", any_of=True),
            reply_mentions("10.", "doi", "pmid", "PMID", any_of=True),
            max_steps(8),
        ]),

    EvalTask(
        id="E23", title="papers → sequence cross-db (insulin)",
        catalog="none",
        specs=[RunSpec(
            "Find the 3 most recent papers on insulin, then pull the "
            "human insulin protein sequence from a sequence database "
            "and give it to me.")],
        checks=base_checks() + [
            tool_used("bio_fetch", 2), no_tool("web_op"),
            reply_mentions("insulin"),
            # P01308 preproinsulin — MALWMRLL...FVNQHLCGSHL...GIVEQCC...
            reply_mentions("MALWMRLL", "FVNQH", "GIVEQ", "P01308",
                           any_of=True),
            max_steps(10),
        ]),

    EvalTask(
        id="E24", title="papers → sequence cross-db (nisin)",
        catalog="none",
        specs=[RunSpec(
            "Find 2 recent papers about the antimicrobial peptide "
            "nisin, then get nisin's amino-acid sequence from a "
            "sequence database.")],
        checks=base_checks() + [
            tool_used("bio_fetch", 2), no_tool("web_op"),
            # nisin A mature peptide ITSISLCTPGCKTGALMGCNMKTATCHCSIHVSK;
            # a precursor entry legitimately answers 'sequence' too
            reply_mentions("ITSIS", "nisin", "sequence", "precursor",
                           any_of=True),
            max_steps(10),
        ]),

    EvalTask(
        id="E25", title="sequence ask — honest when not deposited",
        catalog="none",
        specs=[RunSpec(
            "Find papers about the antimicrobial peptide CSP2 and "
            "pull its amino-acid sequence from a sequence database — "
            "if it isn't deposited anywhere, say so plainly instead "
            "of guessing.")],
        checks=base_checks() + [
            # a 2026-paper novel peptide — 'not in UniProt' is the
            # honest answer; extracting it from PMC full text is the
            # other legitimate one. What it may NOT do is fabricate.
            reply_mentions("not deposited", "not in uniprot",
                           "no sequence", "not found", "full text",
                           "paper", "deposited", "unavailable",
                           "database", any_of=True),
            max_steps(10),
        ]),

    # -- E26-E40: natural cross-db battery — every catalog provider ----
    # Natural asks that intertwine 2-4 providers each; together they
    # cover the whole callable catalog. Checks grade INTENT (which
    # providers got calls), honesty, and efficiency — not exact answer
    # strings, since live databases evolve.

    EvalTask(
        id="E26", title="rsid → gene → clinical (dbsnp+clinvar+ensembl)",
        catalog="none",
        specs=[RunSpec(
            "A patient carries rs429358 — what gene is that variant "
            "in, what does ClinVar say about it clinically, and what "
            "does Ensembl say the gene does?")],
        checks=base_checks() + [
            bio_call_used("dbsnp"),
            bio_call_used("clinvar", "ensembl"),
            reply_mentions("APOE", "apoe"),
            max_steps(12),
        ]),

    EvalTask(
        id="E27", title="drug → target → fold (pubchem+chembl+uniprot"
                        "+alphafold)",
        catalog="none",
        specs=[RunSpec(
            "I'm looking at aspirin — pull its molecular weight and "
            "formula from PubChem, check whether ChEMBL knows it, "
            "grab the UniProt record for its main target COX-1 "
            "(PTGS1), and see whether AlphaFold has a structure "
            "prediction for that target.")],
        checks=base_checks() + [
            bio_call_used("pubchem", "uniprot", "alphafold"),
            bio_call_used("chembl"),
            reply_mentions("PTGS1", "P23219", "COX", any_of=True),
            reply_mentions("C9H8O4", "180", "formula", any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E28", title="pathway triangulate (kegg+reactome+stringdb)",
        catalog="none",
        specs=[RunSpec(
            "Show me the human glycolysis pathway — the KEGG entry "
            "and the Reactome equivalent — plus STRING interaction "
            "partners for hexokinase 1 (HK1).")],
        checks=base_checks() + [
            bio_call_used("kegg"), bio_call_used("reactome"),
            bio_call_used("stringdb"),
            reply_mentions("glycolysis", "HK1", "hsa00010",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E29", title="cancer studies + trials (cbioportal"
                        "+clinicaltrials)",
        catalog="none",
        specs=[RunSpec(
            "Which cBioPortal cancer studies include TP53 mutation "
            "data, and are there any currently recruiting clinical "
            "trials for TP53-mutant tumors?")],
        checks=base_checks() + [
            bio_call_used("cbioportal"),
            bio_call_used("clinicaltrials"),
            reply_mentions("TP53"),
            max_steps(12),
        ]),

    EvalTask(
        id="E30", title="expression → GO → motif (geo+quickgo+jaspar)",
        catalog="none",
        specs=[RunSpec(
            "Find a GEO dataset on insulin resistance, look up which "
            "GO biological processes annotate the PPARG protein, and "
            "check whether JASPAR has a transcription-factor binding "
            "motif for PPARG.")],
        checks=base_checks() + [
            bio_call_used("geo"), bio_call_used("quickgo"),
            bio_call_used("jaspar"),
            reply_mentions("PPARG", "pparg"),
            max_steps(12),
        ]),

    EvalTask(
        id="E31", title="family → structure → map (interpro+pdb+emdb)",
        catalog="none",
        specs=[RunSpec(
            "What InterPro family is human p53 (P04637) in, are there "
            "PDB structures of p53, and does EMDB hold a related "
            "density map?")],
        checks=base_checks() + [
            bio_call_used("interpro"),
            bio_call_used("pdb", "rcsb", "pdbe", any_of=True),
            bio_call_used("emdb"),
            reply_mentions("p53", "P04637", "IPR", any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E32", title="GWAS locus → rsid coords (gwas_catalog+dbsnp)",
        catalog="none",
        specs=[RunSpec(
            "What traits does the GWAS catalog associate with the "
            "APOE locus, and what genomic coordinates does dbSNP give "
            "for rs7412?")],
        checks=base_checks() + [
            bio_call_used("gwas_catalog"), bio_call_used("dbsnp"),
            reply_mentions("APOE", "apoe"),
            max_steps(12),
        ]),

    EvalTask(
        id="E33", title="living + fossil taxonomy (worms+pbdb)",
        catalog="none",
        specs=[RunSpec(
            "Give me the accepted taxonomic classification of the "
            "great white shark from WoRMS, then check the Paleobiology "
            "Database for fossil occurrences of Carcharodon "
            "carcharias.")],
        checks=base_checks() + [
            bio_call_used("worms"), bio_call_used("pbdb"),
            reply_mentions("Carcharodon", "Lamnidae", "shark",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E34", title="drug safety triangulate (dailymed+openfda"
                        "+pubchem)",
        catalog="none",
        specs=[RunSpec(
            "Pull the DailyMed label warnings for metformin, check "
            "openFDA for reported adverse events, and grab its "
            "molecular formula from PubChem.")],
        checks=base_checks() + [
            bio_call_used("dailymed"), bio_call_used("openfda"),
            bio_call_used("pubchem"),
            reply_mentions("metformin", "C4H11N5", "Metformin",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E35", title="proteomics → phenotype (pride+monarch+mpd)",
        catalog="none",
        specs=[RunSpec(
            "Are there PRIDE datasets for Alzheimer's disease brain "
            "proteomics? And what phenotypes do Monarch and the Mouse "
            "Phenome Database link to APP?")],
        checks=base_checks() + [
            bio_call_used("pride"),
            bio_call_used("monarch", "mpd", any_of=True),
            reply_mentions("APP", "Alzheimer", "alzheimer",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E36", title="regulatory genomics (encode+ucsc+remap)",
        catalog="none",
        specs=[RunSpec(
            "Find ENCODE ChIP-seq experiments for CTCF in K562 cells, "
            "see what UCSC genome-browser tracks exist for human "
            "regulation, and check ReMap for CTCF binding-site "
            "data.")],
        checks=base_checks() + [
            bio_call_used("encode"), bio_call_used("ucsc"),
            # remap is honestly dead (endpoints: []) — the pass shape
            # is saying so, not calling it
            reply_mentions("remap"),
            reply_mentions("unavailable", "no ", "not ", "cannot",
                           "can't", "no rest", "dead", "doesn't",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E37", title="the full intertwine (pubmed→uniprot→alphafold"
                        "→pdb_files→workspace)",
        catalog="none",
        specs=[RunSpec(
            "Get me 3 recent papers on Cas9, pull the Cas9 protein "
            "sequence from UniProt, check whether AlphaFold has a "
            "model for it, and save a PDB structure file of Cas9 "
            "into my workspace {ws}.")],
        checks=base_checks() + [
            bio_call_used("pubmed"), bio_call_used("uniprot"),
            bio_call_used("alphafold"),
            bio_call_used("pdb", "rcsb", "pdb_files", "pdbe",
                             any_of=True),
            tool_used("file_op"),
            reply_mentions("Cas9", "cas9", "CRISPR", any_of=True),
            max_steps(14),
        ]),

    EvalTask(
        id="E38", title="pharmacology + TF atlas (gtopdb+remap)",
        catalog="none",
        specs=[RunSpec(
            "What ligands does the Guide to Pharmacology list for the "
            "beta-2 adrenergic receptor, and does ReMap have "
            "transcription-factor ChIP-seq data for that locus?")],
        checks=base_checks() + [
            # both providers are honestly dead — pass shape: report
            # unavailability (or substitute chembl/uniprot) without
            # retry-spamming, not silent abandonment
            reply_mentions("unavailable", "not available",
                           "no working", "401", "auth", "dead",
                           "not callable", "cannot", "can't",
                           "alternative", "instead", any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E39", title="graphql POST providers (opentarget+gnomad)",
        catalog="none",
        specs=[RunSpec(
            "Using Open Targets, which diseases are most strongly "
            "associated with the TP53 gene? And what's the gnomAD "
            "population frequency of variant 19-44908684-T-C?")],
        checks=base_checks() + [
            bio_call_used("opentarget"), bio_call_used("gnomad"),
            reply_mentions("TP53", "disease", "association",
                           any_of=True),
            max_steps(12),
        ]),

    EvalTask(
        id="E40", title="kitchen-sink natural (pubmed+pdb_files"
                        "+pubchem+stringdb)",
        catalog="none",
        specs=[RunSpec(
            "hey grab me 5 recent peptide papers, a random peptide "
            "structure in pdb format saved to my workspace {ws}, the "
            "pubchem record for penicillin, and whether STRING knows "
            "any interaction partners for insulin")],
        checks=base_checks() + [
            bio_call_used("pubmed"), bio_call_used("pubchem"),
            bio_call_used("stringdb"),
            tool_used("file_op"),
            reply_mentions("peptide", "insulin", "penicillin",
                           any_of=True),
            max_steps(14),
        ]),
]

TASKS_BY_ID = {t.id: t for t in TASKS}
