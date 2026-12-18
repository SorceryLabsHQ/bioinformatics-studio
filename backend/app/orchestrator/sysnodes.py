# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Built-in `sys:*` node catalog — the backend's mirror of the
frontend palette (frontend/.../model/registry.ts).

The agent's `db=nodes` surface merges this with installed hub/custom
nodes so "is there already a node for X?" covers the WHOLE palette —
a request for a variable OR a file path lands on sys:data:* (a path
is a String; string feeds `file` ports), and only a genuinely novel
capability should become a script node. Keep this table in sync
with registry.ts.
"""

from __future__ import annotations

from typing import Any

_DTYPES: list[tuple[str, str, str, Any, str]] = [
    ("string", "String", "Type", "", "A text value"),
    ("int", "Integer", "Hash", 0, "An integer"),
    ("float", "Float", "Sigma", 0.0, "A floating-point number"),
    ("bool", "Boolean", "ToggleLeft", False, "True / false"),
    ("list", "List", "List", [], "An array of values"),
    ("dict", "Dict", "Braces", {}, "A key/value mapping"),
]

_SCRIPT_LANGS = [("python", "Python Script"), ("r", "R Script"),
                 ("bash", "Bash Script")]


def _data(dtype: str, title: str, value: Any, desc: str,
          ins: list | None = None, tags: list[str] | None = None,
          extra_params: dict | None = None) -> dict[str, Any]:
    return {
        "node_id": f"sys:data:{dtype}", "ref": f"sys:data:{dtype}",
        "title": title, "pack": "system", "builtin": True,
        "kind": "tool", "category": "Data",
        "description": desc,
        "params": {"value": value, **(extra_params or {})},
        "in": ins or [],
        "out": [{"id": "value", "dtype": dtype}],
        "tags": tags or [],
    }


def _node(ref: str, title: str, category: str, desc: str,
          params: dict, ins: list, outs: list,
          kind: str = "tool", tags: list[str] | None = None,
          language: str = "") -> dict[str, Any]:
    return {
        "node_id": ref, "ref": ref, "title": title, "pack": "system",
        "builtin": True, "kind": kind, "category": category,
        "language": language,
        "description": desc, "params": params,
        "in": ins, "out": outs,
        "tags": tags or [],
    }


def system_nodes() -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = [
        _data(d, t, v, desc, tags=[d, "value", "literal", "variable",
                                   "constant", "param"])
        for d, t, _icon, v, desc in _DTYPES
    ]
    nodes.append(_data(
        "structure", "Structure", "",
        "NGL structure config: file path or PDB ID, file type, "
        "representation, color scheme. Connect to NGL Viewer.",
        ins=[{"id": "file_path", "dtype": "file"}],
        tags=["structure", "protein", "pdb", "ngl", "molecule",
              "fold", "visualize"],
        extra_params={"file_path": "", "pdb_id": "", "file_type": "auto",
                      "representation": "cartoon",
                      "color_scheme": "default",
                      # role:"ligand"|"protein" marks the entry for the
                      # viewer's auto ProLIF fingerprint; smiles is the
                      # bond-order template for pdbqt poses;
                      # ligand_resname extracts a ligand out of THIS
                      # structure file (the docked-complex-PDB case)
                      "role": "auto", "smiles": "",
                      "ligand_resname": ""}))
    nodes.append(_data(
        "track", "Track", "",
        "HiGlass track config: file path, file type, track type, "
        "position. Connect to Genome Browser.",
        ins=[{"id": "file_path", "dtype": "file"}],
        tags=["track", "genomics", "higlass", "cooler", "bigwig",
              "chromosome", "visualize"],
        extra_params={"file_path": "", "file_type": "cooler",
                      "track_type": "auto", "position": "center"}))
    nodes += [
        _node(f"sys:script:{lang}", title, "Scripts",
              f"{title} — runs as its own process",
              {"code": ""},
              [{"id": "args", "dtype": "list"}],
              [{"id": "result", "dtype": "any"}],
              kind="script", language=lang,
              tags=["script", lang, "code", "custom logic",
                    "last resort"])
        for lang, title in _SCRIPT_LANGS
    ]
    nodes += [
        _node("sys:view:higlass", "Genome Browser (HiGlass)", "Viewers",
              "Interactive genome browser — aggregates Track node "
              "configs into one view",
              {}, [{"id": "tracks", "dtype": "track", "multi": True}],
              [{"id": "viewconf", "dtype": "dict"}],
              tags=["higlass", "genome", "browser", "genomics",
                    "tracks", "view"]),
        _node("sys:view:spatial", "Spatial Viewer", "Viewers",
              "Spatial transcriptomics viewer — Vitessce panels over "
              "h5ad/zarr",
              {"cluster_key": "", "feature": "", "color_by": "cluster"},
              [{"id": "file", "dtype": "file"}],
              [{"id": "view", "dtype": "dict"}],
              tags=["spatial", "h5ad", "vitessce", "view"]),
        _node("sys:view:ngl", "NGL Viewer", "Viewers",
              "Interactive NGL 3D viewer for protein structures "
              "(PDB, mmCIF, GRO, PQR, MOL2, SDF)",
              # auto ProLIF fingerprint when the wired structures carry
              # a ligand — interactions:"off" disables; ligand_resname
              # pulls the ligand out of the protein file itself; smiles
              # is the bond-order template for pdbqt/resname ligands
              {"interactions": "auto", "ligand_resname": "",
               "smiles": ""},
              [{"id": "structures", "dtype": "structure",
                    "multi": True}],
              [{"id": "scene", "dtype": "dict"}],
              tags=["ngl", "3d", "protein", "structure", "viewer",
                    "molecular"]),
        _node("sys:io:write", "Write Output", "IO",
              "Write an upstream output to a workspace file",
              {"path": ""}, [{"id": "data", "dtype": "any"}],
              [{"id": "path", "dtype": "file"}],
              tags=["write", "save", "export", "output", "file"]),
        _node("sys:chem:ketcher", "Ketcher", "Chemistry",
              "2D molecular editor — draw or paste SMILES/molfile",
              {"value": ""},
              [{"id": "molecule", "dtype": "molecule"}],
              [{"id": "value", "dtype": "molecule"}],
              tags=["molecule", "smiles", "draw", "chem", "ketcher",
                    "compound"]),
        _node("sys:blueprint:runbook", "Blueprint", "Blueprints",
              "Run another .runbook as a step — its interface becomes "
              "this node's sockets. With params.loop enabled it is a "
              "campaign: propose→bind→run→score→select per iteration, "
              "journaled to a .tracebook. Candidates come from wired "
              "extra_inputs lists, the seeded optimizer "
              "(params.optimizer), or an agent routine (params.ai). "
              "Needs the runbook's experimental flag "
              "(schema_hints.experimental via set_hints) for the full "
              "config surface.",
              {"path": "", "iface": {"inputs": [], "outs": []},
               "input_map": {}, "output_map": [], "extra_inputs": [],
               "hidden_inputs": [], "loop": {}, "optimizer": {},
               "ai": {}},
              [], [],
              tags=["blueprint", "subgraph", "reuse", "runbook",
                    "template", "campaign", "repeat", "optimize",
                    "search"]) | {
            "param_docs": {
                "path": "body .runbook/.blueprint this node executes — "
                        "its iface in/outs become this node's sockets",
                "extra_inputs": "extra iface sockets feeding binds — "
                        "wire a list in and one element binds per "
                        "iteration; several lists zip in lockstep, a "
                        "wired scalar is a constant feed",
                "loop": "repeat block — {enabled, iters, on_error "
                        "'stop'|'continue', trace_every (journal "
                        "cadence), keep (top-N best pool on `best` "
                        "out), source 'items'|'count'|'range'|'plan'|"
                        "'step', decider 'rules'|'search'|'agent', "
                        "rules (stop/reject conditions, deterministic "
                        "before any ai call), seeds (node whose "
                        "results warm-start)} — an iteration reads ok "
                        "when its body scope ended without failure, "
                        "NOT proof the work ran: check the body nodes' "
                        "rows (status skipped = never executed)",
                "optimizer": "search block — {policy 'grid'|'random'|"
                        "'evolutionary'|'mcmc', tunables: per-slot "
                        "domain {target:'node.port', values:[...]} | "
                        "{min,max} | {iter:true} | {seq:{...}}, scores "
                        "[{out, weight}] — 'out' is an output_map name "
                        "or 'node.port.field' (dotted paths walk dict "
                        "outputs), direction 'min'|'max' (min for "
                        "energies like affinity), seed, evolutionary/"
                        "mcmc knobs}",
                "ai": "routine participation — {enabled, agent "
                        "'rt-…', prompt}: loop.decider='agent' asks it "
                        "for each iteration's bindings inside the "
                        "declared tunable domains; the prompt, history "
                        "and reply journal on the proposal span",
                "output_map": "friendly names → body node.port rows "
                        "{name, node, port} — score/rule refs resolve "
                        "through these names first",
                "iface": "the body's interface — inputs[].slot is the "
                        "bind target written 'inner_node.port' (never "
                        "prefixed with this node's id)"}},
        _node("sys:blueprint:gate", "Gate", "Blueprints",
              "Human checkpoint — pauses for approval/rejection, "
              "optional auto-rules over upstream outputs",
              {"message": "", "approvers": [], "timeout": 0,
               "on_timeout": "abort", "rules": [],
               "rules_mode": "all", "when_true": "approve",
               "when_false": "ask"},
              [{"id": "in", "dtype": "any", "required": True}],
              [{"id": "approved", "dtype": "any"},
               {"id": "rejected", "dtype": "any"},
               {"id": "feedback", "dtype": "string"}],
              tags=["gate", "approve", "review", "human", "checkpoint",
                    "signoff"]) | {
            # hidden — off the palette/agent catalog for now; the def
            # still resolves via get() so saved runbooks keep running
            "hidden": True,
            "options": {"on_timeout": ["abort", "continue"],
                        "rules_mode": ["all", "any"],
                        "when_true": ["approve", "reject", "ask"],
                        "when_false": ["approve", "reject", "ask"],
                        "rules[].op": ["is", "is_not", "lt", "le",
                                       "gt", "ge", "contains",
                                       "exists", "missing"]},
            "param_docs": {
                "approvers": "list of user ids allowed to resolve",
                "timeout": "minutes; 0 waits forever",
                "rules": "list of {node?, path, op, value} — evaluated "
                         "before the human wait; node optional when the "
                         "value is wired into `in`; path = "
                         "'port.field.sub' inside the source output. "
                         "Run the source node first (cast_node) and "
                         "read its artifacts to learn the real keys — "
                         "an unknown field defers to a human, so a "
                         "guessed path silently breaks automation",
                "rules_mode": "all=AND, any=OR",
                "when_true/when_false": "verdict on pass/fail; 'ask' "
                                        "falls through to the human"}},
        _node("sys:blueprint:notebook", "Notebook", "Blueprints",
              "Recorder — writes tagged nodes' outputs into a .nbook/"
              ".nbk journal (append/replace/timestamped); optional "
              "ai_parse fires a picked agent (default Quill, the "
              "built-in notebook analyst) — append mode adds its "
              "analysis after the raw log, overwrite lets it author "
              "the section itself (raw capture only as fallback)",
              {"path": "", "title": "", "stamp": "none",
               "mode": "append", "captures": [],
               "ai_parse": False, "ai_agent": "rt-builtin-quill",
               "ai_mode": "append"},
              [{"id": "in", "dtype": "any"}],
              [{"id": "path", "dtype": "string"}],
              tags=["notebook", "record", "log", "journal", "nbk",
                    "nbook", "capture", "report", "ai", "agent"]) | {
            "options": {"stamp": ["none", "prefix", "suffix"],
                        "mode": ["append", "replace"],
                        "ai_parse": [True, False],
                        "ai_mode": ["append", "overwrite"]},
            "param_docs": {
                "path": "must end in .nbook/.nbk — prefer .nbook for "
                        "new journals",
                "stamp": "timestamped filename per run; none = fixed "
                         "path",
                "captures": "list of {node, label?} — `node` is a "
                            "canvas node id whose outputs get "
                            "journaled, `label` the block caption. A "
                            "wired `in` edge is captured too — wire "
                            "OR tag an output, not both",
                "ai_parse": "off = deterministic capture only; on = "
                            "fire the ai_agent routine with the "
                            "captured data",
                "ai_agent": "routine id or unique name — defaults to "
                            "'rt-builtin-quill' (Quill, the built-in "
                            "notebook analyst); keep it unless the "
                            "user names another agent. Empty with "
                            "ai_parse on = raw capture plus a "
                            "'no agent selected' log line (overwrite "
                            "falls back to the raw section)",
                "ai_mode": "'append' = agent adds an analysis section "
                           "after the verbatim raw capture; "
                           "'overwrite' = the agent authors THIS "
                           "run's section itself — tables, images, "
                           "any nbook block — the raw JSON is only "
                           "written if the agent can't run"}},
        _node("sys:agent:router", "Router", "AI Agent",
              "Judged branch — rule or LLM strategy picks the route "
              "socket to activate; non-chosen branches skip; "
              "mode 'optimize' may request a rerun with overrides",
              {"model_type": "llm", "model": "", "strategy": "llm",
               "mode": "route", "inputs": [], "prompt": "",
               "routes": [], "objective": {}, "tunables": [],
               "budget": {}, "seed": 0, "rerun_from": "",
               "decide_timeout": None, "decide_retries": None},
              [{"id": "input", "dtype": "any", "required": True}],
              [{"id": "decision", "dtype": "dict"}],
              tags=["router", "branch", "route", "ai", "condition",
                    "optimizer"]) | {
            # hidden — same treatment as the gate
            "hidden": True,
            "options": {"strategy": ["llm", "rule", "search"],
                        "mode": ["route", "optimize"]},
            "param_docs": {
                "strategy": "'rule' = first route whose gate-style "
                            "rules pass (route.rules: [{node,path,op,"
                            "value}]); 'llm' = injected decision "
                            "service; 'search' = seeded deterministic "
                            "policy over campaign history (optimize "
                            "mode + 'tunables' required)",
                "mode": "'route' = pick a branch once; 'optimize' also "
                        "allows the rerun verdict — a campaign "
                        "controller picks it up",
                "objective": "{metric, goal:'max'|'min', target?} — "
                             "copied onto the campaign; 'target' "
                             "converges early when the metric crosses",
                "tunables": "optimize-mode search space "
                            "[{target:'node.port', values:[...]|"
                            "min,max,step}] — the LLM contract shows "
                            "it and the validator enforces it; empty "
                            "= every declared plan tunable",
                "budget": "campaign ceilings merged over defaults: "
                          "max_runs/max_iterations/max_llm_calls/"
                          "max_total_seconds/max_depth/"
                          "max_children_per_run/replicates",
                "seed": "search-policy RNG seed — same seed + same "
                        "history = same proposal (replayable)",
                "rerun_from": "node children restart from; empty = "
                              "first tunable's node",
                "decide_timeout": "seconds per LLM decision attempt "
                                  "(default flags.router_decide_timeout_s)",
                "decide_retries": "extra attempts on transient model "
                                  "failure",
                "routes": "list of {name, desc, node?, rules?, "
                          "rules_mode?, default?} — each name becomes "
                          "a sanitized out-port; a ruleless route is "
                          "the fallback",
                "decision": "every verdict is committed on the "
                            "'decision' out-port as JSON and persisted "
                            "in run state"}},
    ]
    return nodes


SYSTEM_NODES: list[dict[str, Any]] = system_nodes()
_BY_ID = {n["node_id"]: n for n in SYSTEM_NODES}


def get(node_id: str) -> dict[str, Any] | None:
    return _BY_ID.get(node_id)


def search(query: str) -> list[dict[str, Any]]:
    """Multi-term AND match over title/description/ref/tags — same
    convention as CustomNodeStore.search."""
    # hidden defs are registered (get() resolves them for saved
    # canvases) but never offered by search/list surfaces
    visible = [e for e in SYSTEM_NODES if not e.get("hidden")]
    q = query.strip().lower()
    if not q:
        return visible
    terms = q.split()

    def hay(e: dict[str, Any]) -> str:
        return " ".join(str(e.get(k) or "") for k in
                        ("title", "description", "node_id",
                         "category")) + " " + " ".join(
            map(str, e.get("tags") or []))

    hits = [e for e in visible
            if all(t in hay(e).lower() for t in terms)]

    def rank(e: dict[str, Any]) -> tuple[int, str]:
        title = str(e.get("title") or "").lower()
        return (0 if any(t in title for t in terms) else 1, title)

    return sorted(hits, key=rank)
