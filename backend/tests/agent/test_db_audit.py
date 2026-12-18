# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Exhaustive catalog audit — every op in every db is invoked and
fetches structured data (or a typed error for genuinely-missing
entities). This is the 'are all the databases working' check, kept
as permanent coverage instead of a one-off script."""

import os

import pytest

from app.agent.catalog import CatalogError, REGISTRY, dispatch
from app.agent.catalog import bio as _bio
from app.agent.memory import remember
from app.agent.knowledge import add as kadd
from app.agent.tasks import TaskInfo, _store_row


@pytest.fixture()
def seeded(ctx, workspace):
    """Enough rows that every db has something to return."""
    remember(ctx.store, "seeded semantic memory about pipelines")
    kadd(ctx.store, "seeded knowledge about runbooks", category="project",
         title="runbooks")
    _store_row(ctx.store, TaskInfo(id="task-seed", kind="subagent",
                                name="seed", status="running"))
    root = workspace.list()[0].path
    os.makedirs(f"{root}/.sorcery/skills", exist_ok=True)
    with open(f"{root}/.sorcery/skills/playbook.md", "w") as f:
        f.write("---\nname: playbook\ndescription: test skill\n---\nbody\n")
    with open(f"{root}/audit_graph.json", "w") as f:
        f.write('{"nodes": [{"id": "n9", "label": "z"}], "edges": []}')
    ctx.store.set_setting("agent.testkey", {"v": 1})
    dispatch(ctx, "graph", "add_node",
             {"node": {"id": "n1", "label": "gene", "type": "gene"}})
    dispatch(ctx, "graph", "add_node",
             {"node": {"id": "n2", "label": "protein", "type": "protein"}})
    dispatch(ctx, "graph", "add_edge",
             {"edge": {"source": "n1", "target": "n2",
                       "type": "interacts_with"}})
    dispatch(ctx, "profile", "add_rule", {"text": "audit rule", "quote": "q"})
    dispatch(ctx, "profile", "observe", {"text": "alpha habit"})
    dispatch(ctx, "profile", "observe", {"text": "bravo tendency"})
    # state.envs reads through ctx.packages (PackageService) — a bare
    # stub so the catalog op has something to fetch
    class _Pkgs:
        async def envs(self, user):
            return [{"id": "conda:base", "manager": "conda",
                     "name": "base", "path": "", "is_default": True,
                     "kind": "env", "exe": None, "origin": "user"}]
    ctx.packages = _Pkgs()
    return ctx


# every op -> the params it needs to fetch (ops with a truly missing
# entity assert their typed error instead)
PARAMS = {
    ("nodes", "search"): {"query": "bwa"},
    ("nodes", "search_many"): {"queries": ["bwa", "string"]},
    ("nodes", "get"): {"node_id": "missing"},          # -> KeyError
    ("nodes", "get_many"): {"node_ids": ["missing"]},
    ("nodes", "list"): {},
    ("nodes", "by_pack"): {},
    ("runs", "active"): {},                            # orch-dependent
    ("runs", "get"): {"run_id": "missing"},
    ("runs", "status"): {"run_id": "missing"},
    ("runs", "node_status"): {"run_id": "r", "node_id": "n"},
    ("runs", "events_after"): {"run_id": "r"},
    ("runs", "artifacts"): {"run_id": "r"},
    ("runs", "list"): {},
    ("campaigns", "list"): {},                       # orch-dependent
    ("campaigns", "get"): {"campaign_id": "missing"},
    ("campaigns", "tree"): {"campaign_id": "missing"},
    ("campaigns", "history"): {"campaign_id": "missing"},
    ("state", "get"): {"key": "agent.testkey"},
    ("state", "set"): {"key": "agent.testkey2", "value": {"v": 2}},
    ("state", "workspaces"): {},
    ("state", "recents"): {},
    ("state", "sessions"): {},
    ("state", "history"): {"session_id": "__fill__"},
    ("state", "envs"): {},
    ("graph", "stats"): {},
    ("graph", "get"): {"node_id": "n1"},
    ("graph", "neighbors"): {"node_id": "n1"},
    ("graph", "path"): {"source": "n1", "target": "n2"},
    ("graph", "subgraph"): {"node_ids": ["n1", "n2"]},
    ("graph", "neighborhood"): {"node_id": "n1"},
    ("graph", "find"): {"node_type": "gene"},
    ("graph", "cytoscape"): {},
    ("graph", "communities"): {},
    ("graph", "hubs"): {},
    ("graph", "surprising"): {},
    ("graph", "diff"): {"graph": {"nodes": [], "edges": []}},
    ("graph", "add_node"): {"node": {"id": "n3", "label": "x"}},
    ("graph", "add_edge"): {"edge": {"source": "n2", "target": "n3"}},
    ("graph", "merge"): {"graph": {"nodes": [], "edges": []}},
    ("graph", "add_nodes"): {"nodes": [{"id": "n4", "label": "y"}]},
    ("graph", "add_edges"): {"edges": [{"source": "n2", "target": "n4"}]},
    ("graph", "import_file"): {"path": "audit_graph.json"},
    ("graph", "ingest"): {"provider": "unknown_db_x",
                          "data": {"id": "rec1"}},
    ("graph", "remove_node"): {"node_id": "n3"},
    ("graph", "create"): {"title": "audit graph"},
    ("graph", "list"): {},
    ("graph", "search"): {"query": "gene"},
    ("graph", "describe"): {},
    ("graph", "update_node"): {"node_id": "n1",
                               "properties": {"k": "v"}},
    ("graph", "add_hyperedge"): {"label": "audit complex",
                                 "members": ["n1", "n2"]},
    ("graph", "overlap"): {"graph_ids": ["main", "audit-graph"]},
    ("graph", "combine"): {"graph_ids": ["main", "audit-graph"],
                           "title": "audit combined"},
    ("graph", "conflicts"): {},
    ("graph", "stale"): {},
    ("graph", "summarize"): {},
    ("graph", "resolve_entities"): {},
    ("graph", "clear"): {},
    ("profile", "add_rule"): {"text": "second distinct instruction", "quote": "q"},
    ("profile", "observe"): {"text": "alpha habit"},
    ("profile", "promote"): {"id": "habit:scope-global-alpha-habit",
                             "quote": "yes"},
    ("profile", "list"): {},
    ("profile", "applicable"): {"tool": "bio_fetch"},
    ("profile", "disable"): {"id": "rule:scope-global-audit-rule",
                             "confirmed": True},
    ("profile", "enable"): {"id": "rule:scope-global-audit-rule"},
    ("profile", "dismiss"): {"id": "habit:scope-global-bravo-tendency"},
    ("profile", "delete"): {"id": "rule:scope-global-second-distinct-instruction",
                            "confirmed": True},
    ("memory", "remember"): {"content": "second memory"},
    ("memory", "recall"): {"query": "pipeline"},
    ("memory", "get"): {"memory_id": "__fill__"},
    ("memory", "list"): {},
    ("memory", "forget"): {"memory_id": "__fill__"},
    ("memory", "stats"): {},
    ("knowledge", "add"): {"content": "second entry"},
    ("knowledge", "search"): {"query": "runbook"},
    ("knowledge", "get"): {"entry_id": "__fill__"},
    ("knowledge", "list"): {},
    ("knowledge", "instructions"): {},
    ("knowledge", "remove"): {"entry_id": "__fill__"},
    ("bio", "list"): {},
    ("bio", "get"): {"db": "uniprot"},
    ("bio", "endpoints"): {"db": "uniprot"},
    ("bio", "search"): {"query": "kegg"},
    ("skills", "list"): {},
    ("skills", "index"): {},
    ("skills", "search"): {"query": "playbook"},
    ("skills", "get"): {"name": "playbook"},
    ("skills", "invoke"): {"name": "playbook"},
    ("skills", "hub_search"): {"query": "rna-seq"},
    ("skills", "hub_get"): {"spell": "nobody__nothing"},
    ("skills", "hub_runbook"): {"slug": "nothing"},
    ("tasks", "list"): {},
    ("tasks", "get"): {"task_id": "task-seed"},
    ("tasks", "cancel"): {"task_id": "task-seed"},
    # hub ops need a registry — no HubClient is bound to the unit-test
    # ctx, so each must fail as a typed `unavailable` (see HUB_UNAVAILABLE).
    # The fetching paths are covered by tests/test_agent_hub.py.
    ("hub", "search"): {"query": "docking"},
    ("hub", "get"): {"pack": "alice/bio-tools"},
    ("hub", "nodes"): {"pack": "alice/bio-tools"},
    ("hub", "readme"): {"pack": "alice/bio-tools"},
    ("hub", "tree"): {"pack": "alice/bio-tools"},
    ("hub", "file"): {"pack": "alice/bio-tools", "path": "install.sh"},
    ("hub", "versions"): {"pack": "alice/bio-tools"},
    ("hub", "installed"): {},
    ("hub", "verify"): {"pack": "alice/bio-tools"},
    ("hub", "install"): {"pack": "alice/bio-tools"},
    ("hub", "install_status"): {"pack": "alice/bio-tools"},
    ("hub", "wait_install"): {"install_id": "missing"},
    ("hub", "remove"): {"pack": "alice/bio-tools"},
}

# ops whose typed error is the expected outcome in this audit: the
# entity is deliberately missing, the orchestrator isn't wired, or the
# external surface (hub) has no client bound under pytest
EXPECTED_ERRORS = {
    ("nodes", "get"),
    ("skills", "hub_search"), ("skills", "hub_get"),
    ("skills", "hub_runbook"),
    *{(db, op) for db, r in REGISTRY.items() if db == "hub"
      for op in r["ops"]},
}


def _fill(ctx, db, op, params):
    """__fill__ placeholders get a real id from a prior list."""
    params = dict(params)
    for k, v in list(params.items()):
        if v != "__fill__":
            continue
        if k == "memory_id":
            rows = dispatch(ctx, "memory", "list")["result"]
            params[k] = rows[0]["id"]
        elif k == "entry_id":
            rows = dispatch(ctx, "knowledge", "list")["result"]
            params[k] = rows[0]["id"]
        elif k == "session_id":
            rows = dispatch(ctx, "state", "sessions")["result"]
            params[k] = (rows[0]["id"] if rows else
                         ctx.store.create_agent_session(
                             title="seed")["id"])
    return params


def test_every_db_op_fetches(seeded):
    """Walk REGISTRY — every registered op must dispatch and return
    a structured envelope. Unknown/missing entities must raise typed
    catalog errors, not tracebacks."""
    covered = {(db, op) for db, r in REGISTRY.items() for op in r["ops"]}
    assert covered == set(PARAMS), (
        f"PARAMS drifted from the catalog — missing: "
        f"{sorted(covered - set(PARAMS))}, extra: "
        f"{sorted(set(PARAMS) - covered)}")

    failures = []
    for (db, op), params in PARAMS.items():
        params = _fill(seeded, db, op, params)
        try:
            out = dispatch(seeded, db, op, params)
            assert out["ok"] is True and "result" in out, \
                f"{db}.{op} -> {out}"
        except (CatalogError, KeyError) as e:
            # expected only for deliberately-missing entities / no orch;
            # hub ops raise unavailable — no HubClient under pytest
            if (db, op) not in EXPECTED_ERRORS \
                    and db not in ("runs", "campaigns"):
                failures.append(f"{db}.{op}: {e}")
        except Exception as e:
            failures.append(f"{db}.{op}: {type(e).__name__} {e}")
    assert not failures, "ops failed to fetch:\n" + "\n".join(failures)


def test_db_results_are_actually_populated(seeded):
    """Fetching isn't just 'didn't error' — the dbs return the data."""
    assert len(dispatch(seeded, "bio", "list")["result"]) >= 30
    assert dispatch(seeded, "graph", "stats")["result"]["nodes"] >= 2
    assert dispatch(seeded, "memory", "recall",
                    {"query": "pipelines"})["result"]
    assert dispatch(seeded, "knowledge", "search",
                    {"query": "runbooks"})["result"]
    assert "local:playbook" in dispatch(
        seeded, "skills", "list")["result"]["skills"]
    assert dispatch(seeded, "tasks", "list")["result"][0]["id"] \
        == "task-seed"
    assert dispatch(seeded, "state", "get",
                    {"key": "agent.testkey"})["result"]["value"] \
        == {"v": 1}
    assert dispatch(seeded, "nodes", "list")["result"] is not None
