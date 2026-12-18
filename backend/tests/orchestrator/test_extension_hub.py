# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Extension-hub corpus — every node in
/app/extension-hub-repos/rdkit/rdkit.json:

  1. analyze_code(entry_fn=function_name) must derive the SAME handles
     the package declares (names + dtype compat)
  2. validate_node accepts hub nodes via function_name (no @node needed)
  3. each node RUNS for real in the rdkit-sorcery conda env and emits
     artifacts on its declared out-ports
  4. a wrongly-typed input fails with a python-level TypeError that
     names the port (expected file, got int: 123) — not an opaque
     orchestrator exit code
"""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator import analyze_code, validate_node  # noqa: E402
from app.orchestrator.hubnode import hub_to_node, hub_dtype  # noqa: E402
from app.orchestrator.infer import dtypes_compatible  # noqa: E402
from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags  # noqa: E402

HUB_JSON = Path("/app/extension-hub-repos/rdkit/rdkit.json")
RDKIT_PY = "/opt/conda/envs/rdkit-sorcery/bin/python"
HAVE_RDKIT_ENV = Path(RDKIT_PY).exists() and HUB_JSON.exists()

pytestmark = pytest.mark.skipif(
    not HAVE_RDKIT_ENV, reason="rdkit hub corpus/env not installed")

NODES = json.loads(HUB_JSON.read_text()) if HUB_JSON.exists() else []

SMILES_CAFFEINE = "Cn1cnc2c1c(=O)n(C)c(=O)n2C"
SMILES_LIB = ["CCO", "c1ccccc1", "CC(=O)Oc1ccccc1C(=O)O", SMILES_CAFFEINE]


def _input_value(name: str, fn: str, tmp_path: Path):
    """Sensible live value per input NAME — every node in this pack runs
    end-to-end on these."""
    smi_file = tmp_path / "lib.smi"
    smi_file.write_text("\n".join(SMILES_LIB) + "\n")
    v = {
        "smiles": SMILES_CAFFEINE,
        "isomeric_smiles": True,
        "molecule": "CCO",
        "input_format": "auto",
        "file_path": str(smi_file),
        "smiles_column": "smiles",
        "name_column": "",
        "delimiter": "",
        "records": [{"smiles": "CCO", "name": "ethanol"},
                    {"smiles": "c1ccccc1", "name": "benzene"}],
        "output_path": str(tmp_path / f"{fn}_out.sdf"),
        "smiles_key": "smiles",
        "name_key": "name",
        "keep_largest_fragment": True,
        "neutralize": True,
        "canonical_tautomer": True,
        "remove_stereo": False,
        "max_tautomers": 100,
        "max_isomers": 32,
        "only_unassigned": True,
        "random_seed": 42,
        "optimize": True,
        "fp_type": "morgan",
        "radius": 2,
        "n_bits": 2048,
        "chirality": False,
        "query_smiles": "CCO",
        "smiles_list": SMILES_LIB,
        "threshold": 0.0,
        "top_k": 0,
        "cutoff": 0.5,
        "smarts": "[#6]",
        "max_matches_per_mol": 10,
        "catalogs": "PAINS",
        "timeout": 15,
        "include_chirality": False,
        "method": "brics",
        "min_fragment_size": 1,
        "fragment_smiles": ["[1*]C(=O)O", "[2*]N", "[4*]c1ccccc1"],
        "max_products": 20,
        "max_iters": 100,
        "reference": SMILES_CAFFEINE,
        "probe": SMILES_CAFFEINE,
        "reaction_smarts": "[C:1](=[O:2])O.[N:3]>>[C:1](=[O:2])[N:3]",
        "reactant_smiles": ["CC(=O)O", "N"],
        "sanitize_products": True,
        "width": 300,
        "height": 200,
        "highlight_smarts": "",
        "mols_per_row": 2,
        "cell_width": 150,
        "cell_height": 150,
        "legends": "",
        "add_hs": True,
        "add_coords": False,
        "molblock_3d": "fake molblock\nM  END\n",
        "name": "mol",
        "representation": "ball+stick",
    }
    if fn == "draw_molecule":
        v["output_path"] = str(tmp_path / "mol.png")
    if fn == "draw_molecule_grid":
        v["output_path"] = str(tmp_path / "grid.png")
    if fn == "molblock_to_ngl_structures":
        v["output_path"] = str(tmp_path / "out" / "conf.sdf")
    return v.get(name)


def _names(ports):
    return [p.get("name") or p.get("id") for p in ports]


# ── handle parity ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("spec", NODES, ids=[n["function_name"] for n in NODES])
def test_handles_match_declared(spec):
    """Analyzer output == declared inputs/outputs (names exactly;
    dtype must be compatible or 'any' — name-sniff may weaken, never
    contradict)."""
    fn = spec["function_name"]
    a = analyze_code(spec["source_code"], "python", entry_fn=fn)
    assert a.ok, f"{fn}: analysis failed — {a.error}"
    assert a.function_name == fn

    got_in = {p.name: p for p in a.inputs}
    want_in = _names(spec["inputs"])
    assert set(got_in) == set(want_in), (
        f"{fn} inputs: derived {sorted(got_in)} != declared {sorted(want_in)}")

    for p in spec["inputs"]:
        want = hub_dtype(p.get("type"))
        got = got_in[p.get("name") or p.get("id")].dtype
        if want != "any" and got != "any":
            assert dtypes_compatible(got, want) or dtypes_compatible(want, got), (
                f"{fn}.{p.get('name')}: declared {want}, derived {got}")

    got_out = {p.name for p in a.outputs}
    want_out = set(_names(spec["outputs"]))
    assert want_out <= got_out, (
        f"{fn} outputs: declared {sorted(want_out)} "
        f"not all derived {sorted(got_out)}")


@pytest.mark.parametrize("spec", NODES, ids=[n["function_name"] for n in NODES])
def test_hub_node_validates(spec):
    """function_name satisfies the entry-point contract — no @node."""
    v = validate_node(spec["source_code"], "python",
                      entry_fn=spec["function_name"])
    assert v.valid, f"{spec['function_name']}: {v.errors}"


def test_missing_function_name_is_clear_error():
    a = analyze_code("def f(x): return x\n", "python", entry_fn="nope")
    assert not a.ok and "nope" in a.error


# ── live execution in the rdkit env ───────────────────────────────────────

@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(store, tmp_path,
                            flags=OrchestratorFlags(log_flush_ms=0))
    yield s
    s.shutdown()


def _wait(svc, run_id, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            return agg
        time.sleep(0.1)
    raise TimeoutError(run_id)


def _run_node(svc, spec, tmp_path, overrides=None):
    fn = spec["function_name"]
    node = hub_to_node(spec, interpreter=RDKIT_PY)
    for p in spec["inputs"]:
        name = p.get("name") or p.get("id")
        val = (overrides or {}).get(name, _input_value(name, fn, tmp_path))
        node["params"][name] = val
    doc = {"format": "sorcery-runbook", "format_version": 2,
           "name": fn, "nodes": [node], "edges": []}
    run = svc.cast_doc(doc, f"rdkit/{fn}.runbook")
    return fn, node["id"], _wait(svc, run["id"]), run["id"]


@pytest.mark.parametrize("spec", NODES, ids=[n["function_name"] for n in NODES])
def test_node_runs_in_rdkit_env(svc, spec, tmp_path):
    fn, nid, agg, run_id = _run_node(svc, spec, tmp_path)
    assert agg["state"] == "completed", (
        f"{fn} failed: "
        f"{svc.rt.node_run(run_id, nid)['error']}")
    nr = svc.rt.node_run(run_id, nid)
    assert nr["status"] == "completed"
    # declared out-ports all produced artifacts
    arts = {a["port_id"] for a in svc.artifacts.for_node(run_id, nid)}
    want = set(_names(spec["outputs"]))
    missing = want - arts
    assert not missing, f"{fn}: no artifact for {sorted(missing)}"


# ── typed errors come from the code, not the orchestrator ─────────────────

def test_wrong_type_is_python_level_error(svc, tmp_path):
    """file_path=123 → the wrapper warns 'expected file, got int' (naming
    the port) and lets the call proceed; the real TypeError then comes
    from the code itself — surfaced as a runtime NodeError with the
    python traceback, not 'exit 3'."""
    spec = next(n for n in NODES if n["function_name"] == "read_molecule_file")
    fn, nid, agg, run_id = _run_node(svc, spec, tmp_path,
                                    overrides={"file_path": 123})
    assert agg["state"] == "failed"
    nr = svc.rt.node_run(run_id, nid)
    blob = json.dumps(nr["error"]) + (nr["last_log"] or "")
    assert "file_path" in blob
    assert "expected" in blob and "int" in blob
    assert "warning" in blob or "TypeError" in blob


def test_string_passed_to_int_param_named(svc, tmp_path):
    spec = next(n for n in NODES if n["function_name"] == "generate_fingerprint")
    fn, nid, agg, run_id = _run_node(svc, spec, tmp_path,
                                    overrides={"radius": "two"})
    assert agg["state"] == "failed"
    nr = svc.rt.node_run(run_id, nid)
    blob = json.dumps(nr["error"]) + (nr["last_log"] or "")
    assert "radius" in blob and "int" in blob
