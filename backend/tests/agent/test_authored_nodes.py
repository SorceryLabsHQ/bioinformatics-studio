# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent-authored nodes go through the SAME validation layer as hub/pack
nodes (nodepacks.validate_node_spec) before they reach the canvas.

The flaws these pin (found by reading the agent's authoring path):
  1. add_node on sys:script:* pre-filled the generic `args:list` →
     `result:any` ports, so the compiler's derive-from-code never fired
     — the function signature never became sockets.
  2. no function_name → the executor ran the code as a SCRIPT: the
     `def` was defined, never called, and the node "succeeded" empty.
  3. no function_name → the canvas treated it as a builtin script and
     showed `code` as an editable input bar (packNode keys off
     params.function_name).
  4. nothing validated the code (declared-vs-returned drift, missing
     function, syntax) before handing the node to the user.
"""

import json

import pytest

from app.agent.tools import dispatch

CODE = '''def fetch_stats(input_path, threshold=0.5, verbose=False):
    import json
    rows = 3
    return {"n_rows": rows, "report": input_path}
'''


def call(ctx, name, **args):
    return dispatch(ctx, name, args)


@pytest.fixture()
def cx(ctx, ws_id):
    ctx.ws = ws_id
    return ctx


def apply(cx, ops, path="a.runbook"):
    return call(cx, "canvas_apply", ws=cx.ws, path=path, ops=ops, init=True)


def doc(cx, path="a.runbook"):
    return json.loads(cx.files.resolve(cx.ws, path).read_text())


def node_by(d, nid):
    return next(n for n in d["nodes"] if n["id"] == nid)


def add(code=CODE, **extra):
    return {"op": "add_node", "node": {
        "id": "stats", "ref": "sys:script:python", "title": "Fetch Stats",
        "params": {"code": code}, **extra}}


class TestAuthoredScriptNode:
    def test_ports_derive_from_signature_not_generic_args_result(self, cx):
        r = apply(cx, [add()])
        assert r["ok"], r
        n = node_by(doc(cx), "stats")
        assert [p["id"] for p in n["in"]] == [
            "input_path", "threshold", "verbose"]
        assert [p["id"] for p in n["out"]] == ["n_rows", "report"]
        assert "args" not in {p["id"] for p in n["in"]}
        assert "result" not in {p["id"] for p in n["out"]}

    def test_dtypes_come_from_the_analyzer(self, cx):
        apply(cx, [add()])
        n = node_by(doc(cx), "stats")
        by = {p["id"]: p["dtype"] for p in n["in"]}
        assert by["input_path"] == "file"
        assert by["threshold"] == "float"
        assert by["verbose"] == "bool"

    def test_function_name_is_set_so_it_is_a_pack_style_node(self, cx):
        """params.function_name is what makes the canvas hide `code`
        and the executor CALL the function instead of running a script"""
        apply(cx, [add()])
        n = node_by(doc(cx), "stats")
        assert n["params"]["function_name"] == "fetch_stats"
        assert n["params"]["code"].startswith("def fetch_stats")

    def test_card_metadata_present(self, cx):
        apply(cx, [add(description="Count rows.", tags=["qc", "stats"])])
        n = node_by(doc(cx), "stats")
        assert n["label"] == "Fetch Stats"
        assert n["tags"] == ["qc", "stats"]
        assert n["kind"] == "script" and n["language"] == "python"

    def test_response_lists_the_real_ports_for_wiring(self, cx):
        r = apply(cx, [add()])
        added = r["result"]["nodes_added"][0]
        assert added["in"] == ["input_path", "threshold", "verbose"]
        assert added["out"] == ["n_rows", "report"]

    def test_wires_by_real_port_names(self, cx):
        r = apply(cx, [
            {"op": "add_node", "node": {
                "id": "src", "ref": "sys:data:string",
                "params": {"value": "x.csv"}}},
            add(),
            {"op": "add_edge", "edge": {
                "src": "src.value", "dst": "stats.input_path"}},
        ])
        assert r["ok"], r
        assert doc(cx)["edges"] == [
            {"from": "src.value", "to": "stats.input_path"}]

    def test_explicit_function_name_picks_among_several_defs(self, cx):
        code = ("def _helper(x):\n    return x\n\n"
                "def main(path):\n    return {'out': _helper(path)}\n")
        r = apply(cx, [add(code, function_name="main")])
        assert r["ok"], r
        n = node_by(doc(cx), "stats")
        assert [p["id"] for p in n["in"]] == ["path"]
        assert n["params"]["function_name"] == "main"

    def test_hub_shaped_spec_accepted(self, cx):
        """the exact shape the pack/hub JSON uses also works"""
        r = apply(cx, [{"op": "add_node", "node": {
            "id": "stats", "title": "Fetch Stats", "language": "python",
            "function_name": "fetch_stats", "source_code": CODE,
            "description": "Count rows.", "tags": ["qc"]}}])
        assert r["ok"], r
        n = node_by(doc(cx), "stats")
        assert n["ref"] == "sys:script:python"
        assert [p["id"] for p in n["out"]] == ["n_rows", "report"]

    def test_declared_ports_checked_against_code(self, cx):
        r = apply(cx, [add(outputs=[{"name": "nope", "type": "int"}])])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "declared_output_missing" in r["error"]["message"]

    def test_declared_metadata_enriches_derived_ports(self, cx):
        apply(cx, [add(inputs=[{"name": "input_path", "type": "file",
                                "description": "input table"}])])
        n = node_by(doc(cx), "stats")
        port = next(p for p in n["in"] if p["id"] == "input_path")
        assert port["description"] == "input table"


class TestValidationGate:
    def test_syntax_error_rejected_and_nothing_written(self, cx):
        r = apply(cx, [add("def f(x:\n    return x")])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "analysis_failed" in r["error"]["message"]
        assert "NOT applied" in r["error"]["message"]
        assert not cx.files.resolve(cx.ws, "a.runbook").exists()

    def test_missing_function_name_target(self, cx):
        r = apply(cx, [add(function_name="ghost")])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "ghost" in r["error"]["message"]

    def test_script_without_a_function_is_refused_with_guidance(self, cx):
        r = apply(cx, [add("print('hi')\nresult = 1\n")])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "function" in r["error"]["message"].lower()

    def test_ambiguous_entry_point_asks_for_function_name(self, cx):
        code = "def a(x):\n    return {'o': x}\n\ndef b(y):\n    return {'o': y}\n"
        r = apply(cx, [add(code)])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "function_name" in r["error"]["message"]
        assert "a" in r["error"]["message"] and "b" in r["error"]["message"]

    def test_module_level_call_is_refused(self, cx):
        """the pack call-trailer / a stray `main()` executes at import
        time, before inputs are injected — the epilogue owns the call"""
        code = CODE + "\nfetch_stats('x.csv')\n"
        r = apply(cx, [add(code)])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert "module level" in r["error"]["message"]

    def test_unknown_language_rejected(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {
            "id": "x", "language": "cobol", "function_name": "f",
            "source_code": "def f(): pass"}}])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"


R_CODE = '''hello <- function(n = 3) {
  for (i in 1:n) cat("Hello R\\n")
  return(list(result = n, note = "done"))
}
'''


def add_r(code=R_CODE, **extra):
    return {"op": "add_node", "node": {
        "id": "hello", "ref": "sys:script:r", "title": "Hello R",
        "params": {"code": code}, **extra}}


class TestAuthoredRNode:
    def test_function_name_inferred_and_ports_derived(self, cx):
        """`name <- function(...)` is R's entry point — inferred like a
        lone python def; the named list it returns binds the outputs."""
        r = apply(cx, [add_r()])
        assert r["ok"], r
        n = node_by(doc(cx), "hello")
        assert n["params"]["function_name"] == "hello"
        assert [p["id"] for p in n["in"]] == ["n"]
        assert [p["id"] for p in n["out"]] == ["result", "note"]

    def test_script_style_with_label_still_authors(self, cx):
        """top-level R is a real convention — an explicit function_name
        label (the corpus's 'r_script') keeps it working"""
        r = apply(cx, [add_r('y <- 1:10\ncat(sum(y))\n',
                             function_name="r_script")])
        assert r["ok"], r
        n = node_by(doc(cx), "hello")
        assert n["params"]["function_name"] == "r_script"
        assert [p["id"] for p in n["out"]] == ["y"]

    def test_bare_script_without_function_name_is_guided(self, cx):
        r = apply(cx, [add_r('y <- 1:10\ncat(sum(y))\n')])
        assert not r["ok"]
        assert "function" in r["error"]["message"].lower()

    def test_ambiguous_functions_ask_for_function_name(self, cx):
        r = apply(cx, [add_r('a <- function() 1\nb <- function() 2\n')])
        assert not r["ok"]
        assert "function_name" in r["error"]["message"]

    def test_top_level_call_is_refused(self, cx):
        """`hello(2)` beside the def runs at source-eval time AND again
        in the epilogue — same rule as python's module_level_call"""
        r = apply(cx, [add_r(R_CODE + 'x <- hello(2)\n')])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"

    def test_wrapper_calls_the_function(self, cx):
        """the generated R script must contain the auto-call epilogue —
        without it the def is dead code and the node 'succeeds' empty"""
        from app.orchestrator.executor.scripts import build_r
        from app.orchestrator.plan import PlanNode
        from app.orchestrator.models import PortDecl
        node = PlanNode(
            id="hello", ref="sys:script:r", kind="script", language="r",
            code=R_CODE, entry_fn="hello",
            in_ports=[PortDecl(id="n", name="n", dtype="int")],
            out_ports=[PortDecl(id="result", name="result", dtype="int")],
            title="Hello R")
        w = build_r(node, {"n"})
        assert 'do.call("hello"' in w
        assert '.sorcery_args[["n"]]' in w


class TestEditingAuthoredCode:
    def _seed(self, cx):
        assert apply(cx, [add()])["ok"]

    def test_set_param_code_revalidates_and_rederives_ports(self, cx):
        self._seed(cx)
        new = "def fetch_stats(input_path, top_n=5):\n    return {'n_rows': top_n}\n"
        r = call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "set_param", "id": "stats", "key": "code",
             "value": new}])
        assert r["ok"], r
        n = node_by(doc(cx), "stats")
        assert [p["id"] for p in n["in"]] == ["input_path", "top_n"]
        assert [p["id"] for p in n["out"]] == ["n_rows"]

    def test_set_param_bad_code_rejected_and_file_unchanged(self, cx):
        self._seed(cx)
        before = doc(cx)
        r = call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "set_param", "id": "stats", "key": "code",
             "value": "def fetch_stats(:\n"}])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_node"
        assert doc(cx) == before

    def test_edit_that_drops_a_wired_port_is_refused(self, cx):
        self._seed(cx)
        assert call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "add_node", "node": {
                "id": "src", "ref": "sys:data:string"}},
            {"op": "add_edge", "edge": {
                "src": "src.value", "dst": "stats.input_path"}}])["ok"]
        r = call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "set_param", "id": "stats", "key": "code",
             "value": "def fetch_stats(other):\n    return {'n_rows': 1}\n"}])
        assert not r["ok"]
        assert "input_path" in r["error"]["message"]

    def test_tuning_a_port_value_is_still_free(self, cx):
        self._seed(cx)
        r = call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "set_param", "id": "stats", "key": "threshold",
             "value": 0.9}])
        assert r["ok"], r
        assert node_by(doc(cx), "stats")["params"]["threshold"] == 0.9


class TestLegacyBehaviourPreserved:
    def test_plain_script_node_without_code_unchanged(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {
            "id": "s", "ref": "sys:script:python"}}])
        assert r["ok"], r
        n = node_by(doc(cx), "s")
        assert [p["id"] for p in n["in"]] == ["args"]
        assert [p["id"] for p in n["out"]] == ["result"]

    def test_catalog_nodes_untouched(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {
            "id": "v", "ref": "sys:data:string",
            "params": {"value": "hi"}}}])
        assert r["ok"], r
        assert node_by(doc(cx), "v")["out"] == [
            {"id": "value", "dtype": "string"}]


class TestRuntimeContract:
    """the authored node must actually RUN as a function — the silent
    no-op (def defined, never called) was the worst symptom"""

    def test_wrapper_calls_the_function(self, cx):
        from app.orchestrator.executor.scripts import build_python

        apply(cx, [add()])
        plan = _compile(doc(cx))
        node = next(n for n in plan.nodes if n.id == "stats")
        assert node.entry_fn == "fetch_stats"
        wrapper = build_python(node, set())
        assert "fetch_stats" in wrapper.split("# ---- user code ----")[-1]
        assert [p.name for p in node.out_ports] == ["n_rows", "report"]


class TestLoopGuidance:
    """The agent spent ~30 tool calls on a loop that 'completed' with its
    last body node skipped, because nothing told it how the Blueprint
    campaign binds items (and nothing told it to stop and report a
    runtime skip instead of patching the user's node code). The facts
    live where the model reads them: the node catalog entry + the run
    tool doc."""

    def _bp(self):
        from app.orchestrator import sysnodes
        return sysnodes.get("sys:blueprint:runbook")

    def test_loop_doc_says_items_bind_via_extra_inputs(self):
        d = self._bp()
        text = (d["description"] + " " + " ".join(
            d["param_docs"].values())).lower()
        assert "extra_inputs" in text
        assert "per iteration" in text

    def test_item_slot_doc_names_the_exact_slot_form(self):
        slot = self._bp()["param_docs"]["iface"]
        assert "slot" in slot and "never" in slot.lower()
        assert "prefix" in slot.lower()     # NOT prefixed with the bp node

    def test_loop_doc_explains_results_come_from_output_map(self):
        d = self._bp()
        text = (d["description"] + " " + " ".join(
            d["param_docs"].values())).lower()
        assert "output_map" in text

    def test_loop_doc_says_ok_item_is_not_proof(self):
        d = self._bp()
        text = (d["description"] + " " + " ".join(
            d["param_docs"].values())).lower()
        assert "skipped" in text

    def test_run_tool_doc_says_report_runtime_skips_dont_patch_nodes(self):
        from app.agent.prompts import prompt
        doc = prompt("suite/tools/runbook_op").lower()
        assert "skipped" in doc and "never edit" in doc

    def test_prompt_stays_in_budget(self, ctx):
        import json
        from app.agent.context import compose_system
        from app.agent.tools import tool_schemas
        system = compose_system(flags={}, model="zai:glm-5.3-flash",
                                ctx=ctx, recall="x")
        total = (len(system) + len(json.dumps(tool_schemas({})))) // 4
        # up-front write shapes + endpoint index cost ~500 tokens and
        # eliminate arg-guess retries that each resend the whole prompt;
        # the port-role/wait/staged-runbook contracts added ~700 tokens
        # of per-step guidance (12k → 13k cap); the skills block's
        # "search before planning" directive adds ~30 tokens — the
        # agent never consulted skills while planning without it;
        # hub spell ops + committed drift take it to ~13.4k (see
        # test_prompt_budget.py for the ceiling rationale — it owns the
        # number and its history); committed drift to ~15.3k + trace_op
        # (~630) moved the cap to 16k
        assert total <= 16_000, total


class TestSilentFailureGuards:
    def test_inert_def_without_entry_point_warns_at_compile(self):
        """legacy/hand-made node: a def, no function_name, no call →
        the executor runs it as a script and it 'succeeds' empty"""
        from app.orchestrator.compiler import Compiler
        raw = {"name": "t", "nodes": [{
            "id": "a", "kind": "script", "ref": "sys:script:python",
            "params": {"code": "def f(x):\n    return {'y': x}\n"},
            "in": [{"id": "args", "dtype": "list"}],
            "out": [{"id": "result", "dtype": "any"}]}], "edges": []}
        w = Compiler().compile(raw).warnings
        assert any(x["code"] == "never_called" and x["node_id"] == "a"
                   for x in w)

    def test_script_that_calls_its_def_does_not_warn(self):
        from app.orchestrator.compiler import Compiler
        raw = {"name": "t", "nodes": [{
            "id": "a", "kind": "script", "ref": "sys:script:python",
            "params": {"code": "def f(x):\n    return x\nresult = f(1)\n"},
            "in": [], "out": [{"id": "result", "dtype": "any"}]}],
            "edges": []}
        assert not [x for x in Compiler().compile(raw).warnings
                    if x["code"] == "never_called"]

    def test_authored_node_never_warns(self, cx):
        apply(cx, [add()])
        from app.orchestrator.compiler import Compiler
        assert not [x for x in Compiler().compile(doc(cx)).warnings
                    if x["code"] == "never_called"]

    def test_typod_port_on_authored_node_is_rejected(self, cx):
        """a dead param nothing reads — authored nodes' ports are
        authoritative, same guard as pack nodes"""
        apply(cx, [add()])
        r = call(cx, "canvas_apply", ws=cx.ws, path="a.runbook", ops=[
            {"op": "set_param", "id": "stats", "key": "thresold",
             "value": 0.9}])
        assert not r["ok"]
        assert r["error"]["code"] == "bad_param"
        assert "threshold" in r["error"]["message"]


def _compile(raw):
    from app.orchestrator.compiler import Compiler
    plan = Compiler().compile(raw)
    assert plan.ok, plan.errors
    return plan
