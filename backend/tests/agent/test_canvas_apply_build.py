# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""canvas_apply as a BUILD surface — the failure modes a live agent hit
while wiring a pipeline: nodes referenced by name before their ids were
known, `node.port` endpoints, omitted handles, typo'd refs and param
keys, and compile errors discovered a round trip too late."""

import json
from types import SimpleNamespace

import pytest

from app.agent.tools import dispatch
from app.orchestrator.nodepacks import CustomNodeStore


def call(ctx, name, **args):
    return dispatch(ctx, name, args)


def _p(pid, dtype="string", **kw):
    return {"id": pid, "name": pid, "dtype": dtype, **kw}


def _node(nid, title, ins, outs, tags=()):
    return {"node_id": nid, "ref": f"custom:{nid}", "title": title,
            "runtime_ref": "sys:script:python", "function_name": nid,
            "language": "python", "description": title, "kind": "script",
            "params": {"code": "def f(): pass", "function_name": nid},
            "env": {}, "in": ins, "out": outs, "pack": "p",
            "tags": list(tags)}


CATALOG = [
    _node("calc_desc", "Calculate Descriptors", [_p("smiles")],
          [_p("descriptors", "dict")]),
    _node("admet_pred", "ADMET: Predict",
          [_p("smiles"), _p("threshold", "float", default=0.5),
           _p("threads", "int", default=4)],
          [_p("predictions", "dict")]),
    _node("admet_screen", "ADMET: Screen & Flag",
          [_p("predictions", "dict")], [_p("flags", "dict")]),
]


@pytest.fixture()
def cx(ctx, ws_id):
    CustomNodeStore(ctx.store).put_many(json.loads(json.dumps(CATALOG)))
    ctx.ws = ws_id
    return ctx


def apply(cx, ops, path="b.runbook", **kw):
    return call(cx, "canvas_apply", ws=cx.ws, path=path, ops=ops,
                init=True, **kw)


def doc(cx, path="b.runbook"):
    return json.loads(cx.files.resolve(cx.ws, path).read_text())


STRING = {"op": "add_node", "node": {"id": "smi", "ref": "sys:data:string",
                                     "title": "smiles_input",
                                     "params": {"value": "CCO"}}}
DESC = {"op": "add_node", "node": {"id": "desc", "ref": "custom:calc_desc"}}
ADMET = {"op": "add_node", "node": {"id": "adm", "ref": "custom:admet_pred"}}


class TestWiringTolerance:
    def test_report_lists_created_nodes_with_ids(self, cx):
        r = apply(cx, [{"op": "add_node",
                        "node": {"ref": "custom:calc_desc"}}])
        added = r["result"]["nodes_added"]
        assert added[0]["title"] == "Calculate Descriptors"
        assert added[0]["id"] and added[0]["ref"] == "custom:calc_desc"

    def test_catalog_add_stamps_label_and_origin(self, cx):
        """The canvas renders label first — a catalog node must carry
        its catalog title there, plus the pack origin for def lookup."""
        apply(cx, [DESC])
        n = doc(cx)["nodes"][0]
        assert n["label"] == "Calculate Descriptors"
        assert n["origin"] == "custom:calc_desc"

    def test_rename_updates_visible_label_and_preserves_identity(self, cx):
        apply(cx, [DESC])
        r = apply(cx, [{"op": "set_label", "id": "desc", "label": "Descriptors"}])
        assert r["ok"]
        n = doc(cx)["nodes"][0]
        assert n["title"] == n["label"] == "Descriptors"
        assert n["ref"] == "custom:calc_desc" and n["id"] == "desc"

    @pytest.mark.parametrize("ops", [[DESC, "add_edge"], [None], {"op": "add_node"}])
    def test_malformed_batch_is_not_silently_applied(self, cx, ops):
        r = apply(cx, ops)
        assert not r["ok"] and r["error"]["code"] == "bad_args"
        assert not cx.files.resolve(cx.ws, "b.runbook").exists()

    def test_named_data_node_labels_itself(self, cx):
        apply(cx, [{"op": "add_node",
                    "node": {"ref": "sys:data:string",
                             "title": "smiles_input"}}])
        n = doc(cx)["nodes"][0]
        assert n["label"] == n["id"]

    def test_edge_by_title_for_nodes_added_in_the_same_batch(self, cx):
        """No ids given — the model wires by what it called things."""
        r = apply(cx, [
            {"op": "add_node", "node": {"ref": "sys:data:string",
                                        "title": "smiles_input"}},
            {"op": "add_node", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_edge",
             "edge": {"src": "smiles_input", "dst": "Calculate Descriptors"}},
        ])
        assert r["ok"], r
        d = doc(cx)
        sid = next(n["id"] for n in d["nodes"] if n["title"] == "smiles_input")
        did = next(n["id"] for n in d["nodes"]
                   if n["title"] == "Calculate Descriptors")
        assert d["edges"][0] == {"from": f"{sid}.value", "to": f"{did}.smiles"}

    def test_node_dot_port_endpoints(self, cx):
        r = apply(cx, [STRING, DESC, {"op": "add_edge", "edge": {
            "src": "smi.value", "dst": "desc.smiles"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0] == {"from": "smi.value",
                                       "to": "desc.smiles"}

    def test_from_to_accept_titles_and_ports_too(self, cx):
        r = apply(cx, [STRING, DESC, {"op": "add_edge", "edge": {
            "from": "smiles_input.value",
            "to": "Calculate Descriptors.smiles"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0]["to"] == "desc.smiles"

    def test_missing_handle_inferred_by_dtype(self, cx):
        """smiles_input (string) → ADMET Predict has smiles:string,
        threshold:float, threads:int → only `smiles` is compatible."""
        r = apply(cx, [STRING, ADMET, {"op": "add_edge", "edge": {
            "src": "smi", "dst": "adm"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0] == {"from": "smi.value",
                                       "to": "adm.smiles"}

    def test_missing_handle_inferred_by_matching_port_name(self, cx):
        r = apply(cx, [
            ADMET,
            {"op": "add_node", "node": {"id": "scr",
                                        "ref": "custom:admet_screen"}},
            {"op": "add_edge", "edge": {"src": "adm", "dst": "scr"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0] == {"from": "adm.predictions",
                                       "to": "scr.predictions"}

    def test_ambiguous_handle_error_lists_ports_with_dtypes(self, cx):
        two = _node("two", "Two Strings", [_p("a"), _p("b")], [_p("o")])
        CustomNodeStore(cx.store).put_many([two])
        r = apply(cx, [
            {"op": "add_node", "node": {"id": "x", "ref": "sys:data:string",
                                        "title": "thing"}},
            {"op": "add_node", "node": {"id": "t", "ref": "custom:two"}},
            {"op": "add_edge", "edge": {"src": "x", "dst": "t"}}])
        assert r["error"]["code"] == "bad_args"
        assert "dst_handle" in r["error"]["message"]
        assert "a:string" in r["error"]["message"]

    def test_wrong_port_name_falls_back_to_the_only_port(self, cx):
        """desc.molecule on a node whose only in-port is 'smiles' —
        one port, one meaning (the live 'smiles→args' failure)."""
        r = apply(cx, [STRING, DESC, {"op": "add_edge", "edge": {
            "src": "smi.value", "dst": "desc.molecule"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0]["to"] == "desc.smiles"

    def test_wrong_port_name_on_a_multi_port_node_still_errors(self, cx):
        r = apply(cx, [STRING, ADMET, {"op": "add_edge", "edge": {
            "src": "smi.value", "dst": "adm.molecule"}}])
        assert r["error"]["code"] == "bad_args"
        assert "smiles:string" in r["error"]["message"]

    def test_wiring_artifact_into_a_sink_port_is_rejected(self, cx):
        """output_path sniffs as a write destination — the tool refuses
        BEFORE the doc write (a compile error lands a round trip too
        late and the bad edge persists). A produced artifact stays
        banned: it would hand the node the upstream file's path to
        overwrite."""
        tads = _node("call_tads", "TADs",
                     [_p("mcool", "file"), _p("output_path", "file")],
                     [_p("dots_df", "table")])
        CustomNodeStore(cx.store).put_many([tads])
        apply(cx, [DESC,
                   {"op": "add_node",
                    "node": {"id": "t", "ref": "custom:call_tads"}}])
        r = apply(cx, [{"op": "add_edge", "edge": {
            "src": "desc.result", "dst": "t.output_path"}}])
        assert r["error"]["code"] == "sink_port"
        assert "set_param" in r["error"]["message"]
        assert doc(cx)["edges"] == []

    def test_wiring_literal_into_a_sink_port_is_allowed(self, cx):
        """sys:data:* carriers are the legal way to give a sink a
        path — the edge resolves to the literal VALUE, same as a
        set_param."""
        tads = _node("call_tads", "TADs",
                     [_p("mcool", "file"), _p("output_path", "file")],
                     [_p("dots_df", "table")])
        CustomNodeStore(cx.store).put_many([tads])
        apply(cx, [STRING,
                   {"op": "add_node",
                    "node": {"id": "t", "ref": "custom:call_tads"}}])
        r = apply(cx, [{"op": "add_edge", "edge": {
            "src": "smi.value", "dst": "t.output_path"}}])
        assert r.get("error") is None
        assert doc(cx)["edges"] == [
            {"from": "smi.value", "to": "t.output_path"}]

    def test_declared_data_role_makes_a_sink_named_port_wireable(self, cx):
        """role:'data' on the port opts a destination-LOOKING name out
        of the sink rule — the declared role wins over the sniff."""
        tads = _node("call_tads", "TADs",
                     [_p("mcool", "file"),
                      _p("output_path", "file", role="data")],
                     [_p("dots_df", "table")])
        CustomNodeStore(cx.store).put_many([tads])
        apply(cx, [STRING,
                   {"op": "add_node",
                    "node": {"id": "t", "ref": "custom:call_tads"}}])
        r = apply(cx, [{"op": "add_edge", "edge": {
            "src": "smi.value", "dst": "t.output_path"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0]["to"] == "t.output_path"

    def test_unknown_node_error_lists_the_nodes_that_exist(self, cx):
        r = apply(cx, [STRING, {"op": "add_edge", "edge": {
            "src": "smi", "dst": "ghost"}}])
        assert r["error"]["code"] == "not_found"
        assert "smi" in r["error"]["message"]

    def test_ambiguous_title_asks_for_an_id(self, cx):
        r = apply(cx, [
            {"op": "add_node", "node": {"id": "a1", "ref": "custom:calc_desc"}},
            {"op": "add_node", "node": {"id": "a2", "ref": "custom:calc_desc"}},
            {"op": "set_param", "id": "Calculate Descriptors",
             "key": "smiles", "value": "C"}])
        assert r["error"]["code"] == "ambiguous"
        assert "a1" in r["error"]["message"] and "a2" in r["error"]["message"]

    def test_workspace_prefixed_path_is_accepted(self, cx):
        apply(cx, [STRING])
        r = call(cx, "canvas_read", ws=cx.ws, path=f"{cx.ws}:b.runbook",
                 scope="summary")
        assert r["ok"] and r["result"]["nodes"] == 1

    def test_ops_by_title_use_canonical_ids_in_the_report(self, cx):
        apply(cx, [STRING])
        r = apply(cx, [{"op": "set_param", "id": "smiles_input",
                        "key": "value", "value": "CCN"}])
        assert r["result"]["touched"] == ["smi"]


class TestReadableIdsAndLooseWiring:
    def test_nodes_without_ids_get_readable_unique_ids(self, cx):
        r = apply(cx, [
            {"op": "add_node", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_node", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_node", "node": {"ref": "sys:data:string"}}])
        ids = [a["id"] for a in r["result"]["nodes_added"]]
        assert ids == ["calculate_descriptors", "calculate_descriptors_2",
                       "string"]

    def test_unique_loose_name_wires_edges(self, cx):
        """'descriptors' for 'Calculate Descriptors' — the live miss"""
        r = apply(cx, [
            {"op": "add_node", "node": {"id": "input_smiles",
                                        "ref": "sys:data:string"}},
            {"op": "add_node", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_edge", "edge": {"src": "input_smiles",
                                        "dst": "descriptors.smiles"}}])
        assert r["ok"], r
        assert doc(cx)["edges"][0]["to"] == "calculate_descriptors.smiles"

    def test_loose_match_never_applies_to_destructive_ops(self, cx):
        apply(cx, [{"op": "add_node", "node": {"ref": "custom:calc_desc"}}])
        r = apply(cx, [{"op": "remove_node", "id": "descriptors"}])
        assert r["error"]["code"] == "not_found"
        assert len(doc(cx)["nodes"]) == 1

    def test_several_loose_candidates_do_not_guess(self, cx):
        r = apply(cx, [
            {"op": "add_node", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_node", "node": {"ref": "custom:admet_pred"}},
            {"op": "add_node", "node": {"ref": "custom:admet_screen"}},
            {"op": "add_edge", "edge": {"src": "calculate_descriptors",
                                        "dst": "admet"}}])
        assert r["error"]["code"] == "not_found"

    def test_failed_batch_says_nothing_was_written(self, cx):
        r = apply(cx, [STRING, {"op": "set_param", "id": "ghost",
                                "key": "x", "value": 1}])
        assert "NOT applied" in r["error"]["message"]
        assert not cx.files.resolve(cx.ws, "b.runbook").exists()


class TestAddNodeForms:
    def test_op_level_id_names_the_node(self, cx):
        """the live failure: id beside `node`, then wired by that id"""
        r = apply(cx, [
            {"op": "add_node", "id": "input_smiles",
             "node": {"ref": "sys:data:string"}},
            {"op": "add_node", "id": "descriptors",
             "node": {"ref": "custom:calc_desc",
                      "title": "Molecular Descriptors"}},
            {"op": "add_edge", "edge": {"src": "input_smiles.value",
                                        "dst": "descriptors.smiles"}}])
        assert r["ok"], r
        d = doc(cx)
        assert [n["id"] for n in d["nodes"]] == ["input_smiles", "descriptors"]
        assert d["edges"][0] == {"from": "input_smiles.value",
                                 "to": "descriptors.smiles"}

    def test_node_level_id_wins_over_op_level(self, cx):
        apply(cx, [{"op": "add_node", "id": "outer",
                    "node": {"id": "inner", "ref": "sys:data:string"}}])
        assert doc(cx)["nodes"][0]["id"] == "inner"

    def test_flat_form_without_a_node_wrapper(self, cx):
        r = apply(cx, [{"op": "add_node", "id": "s", "ref": "sys:data:string",
                        "params": {"value": "CCO"}}])
        assert r["ok"], r
        n = doc(cx)["nodes"][0]
        assert n["id"] == "s" and n["params"]["value"] == "CCO"

    def test_add_node_without_ref_or_node_is_a_clear_error(self, cx):
        r = apply(cx, [{"op": "add_node", "id": "x"}])
        assert r["error"]["code"] == "bad_args"


class TestPositions:
    """The canvas reads node.ui.{x,y,w,h} — anything else is ignored."""

    def test_move_and_resize_write_ui_not_position(self, cx):
        apply(cx, [STRING])
        apply(cx, [{"op": "move_node", "id": "smi", "x": 40, "y": 60},
                   {"op": "resize_node", "id": "smi", "width": 300,
                    "height": 150}])
        n = doc(cx)["nodes"][0]
        assert n["ui"]["x"] == 40 and n["ui"]["y"] == 60
        assert n["ui"]["w"] == 300 and n["ui"]["h"] == 150
        assert "position" not in n and "width" not in n

    def test_move_clears_a_legacy_position_key(self, cx):
        apply(cx, [STRING])
        raw = doc(cx)
        raw["nodes"][0]["position"] = {"x": 1, "y": 1}
        cx.files.write(cx.files.resolve(cx.ws, "b.runbook"),
                       json.dumps(raw).encode())
        apply(cx, [{"op": "move_node", "id": "smi", "x": 5, "y": 6}])
        assert "position" not in doc(cx)["nodes"][0]


class TestAutoLayout:
    def _chain(self, cx):
        return apply(cx, [
            {"op": "add_node", "id": "a", "node": {"ref": "sys:data:string"}},
            {"op": "add_node", "id": "b", "node": {"ref": "custom:calc_desc"}},
            {"op": "add_node", "id": "c", "node": {"ref": "custom:admet_pred"}},
            {"op": "add_node", "id": "d",
             "node": {"ref": "custom:admet_screen"}},
            {"op": "add_edge", "edge": {"src": "a.value", "dst": "b.smiles"}},
            {"op": "add_edge", "edge": {"src": "a.value", "dst": "c.smiles"}},
            {"op": "add_edge", "edge": {"src": "c.predictions",
                                        "dst": "d.predictions"}}])

    def test_new_nodes_get_columns_by_depth_without_any_move_ops(self, cx):
        assert self._chain(cx)["ok"]
        ui = {n["id"]: n["ui"] for n in doc(cx)["nodes"]}
        assert ui["a"]["x"] < ui["b"]["x"] == ui["c"]["x"] < ui["d"]["x"]
        assert ui["a"]["x"] == 0

    def test_nodes_in_a_column_do_not_overlap(self, cx):
        self._chain(cx)
        ui = {n["id"]: n for n in doc(cx)["nodes"]}
        from app.agent.tools.graph_layout import est_height
        b, c = sorted((ui["b"], ui["c"]), key=lambda n: n["ui"]["y"])
        assert b["ui"]["y"] + est_height(b) <= c["ui"]["y"]

    def test_model_positioned_nodes_are_left_alone(self, cx):
        r = apply(cx, [
            {"op": "add_node", "id": "a", "node": {"ref": "sys:data:string"}},
            {"op": "move_node", "id": "a", "x": 500, "y": 700},
            {"op": "add_node", "id": "b", "node": {"ref": "custom:calc_desc"}}])
        assert r["ok"], r
        a = next(n for n in doc(cx)["nodes"] if n["id"] == "a")
        assert (a["ui"]["x"], a["ui"]["y"]) == (500, 700)

    def test_existing_canvas_is_never_rearranged(self, cx):
        apply(cx, [{"op": "add_node", "id": "old",
                    "node": {"ref": "sys:data:string"}},
                   {"op": "move_node", "id": "old", "x": 300, "y": 40}])
        before = next(n for n in doc(cx)["nodes"] if n["id"] == "old")["ui"]
        apply(cx, [{"op": "add_node", "id": "new",
                    "node": {"ref": "custom:calc_desc"}}])
        d = {n["id"]: n for n in doc(cx)["nodes"]}
        assert d["old"]["ui"] == before
        # the new block starts below the existing one, same left edge
        assert d["new"]["ui"]["y"] > before["y"]
        assert d["new"]["ui"]["x"] == 300

    def test_cycles_do_not_hang(self, cx):
        r = apply(cx, [
            {"op": "add_node", "id": "x", "node": {"ref": "custom:admet_pred"}},
            {"op": "add_node", "id": "y",
             "node": {"ref": "custom:admet_screen"}},
            {"op": "add_edge", "edge": {"src": "x.predictions",
                                        "dst": "y.predictions"}},
            {"op": "add_edge", "edge": {"src": "y.flags", "dst": "x.threshold"}}])
        assert r["ok"], r
        assert all("x" in n["ui"] for n in doc(cx)["nodes"])


class TestNamedDataNodes:
    def test_a_named_value_node_is_titled_by_its_name(self, cx):
        apply(cx, [{"op": "add_node", "node": {
            "id": "input_smiles", "ref": "sys:data:string"}}])
        assert doc(cx)["nodes"][0]["title"] == "input_smiles"

    def test_an_explicit_title_is_kept_and_unnamed_nodes_keep_defaults(
            self, cx):
        apply(cx, [
            {"op": "add_node", "node": {
                "id": "a", "ref": "sys:data:string", "title": "Sample ID"}},
            {"op": "add_node", "node": {"ref": "sys:data:string"}}])
        titles = [n["title"] for n in doc(cx)["nodes"]]
        assert titles == ["Sample ID", "String"]

    def test_script_and_pack_nodes_are_not_retitled(self, cx):
        apply(cx, [{"op": "add_node", "node": {
            "id": "desc", "ref": "custom:calc_desc"}}])
        assert doc(cx)["nodes"][0]["title"] == "Calculate Descriptors"


class TestNodeAndParamValidation:
    def test_unknown_ref_is_rejected_with_nearest_matches(self, cx):
        r = apply(cx, [{"op": "add_node",
                        "node": {"ref": "custom:admet_predict"}}])
        assert r["error"]["code"] == "unknown_ref"
        assert "custom:admet_pred" in r["error"]["message"]
        assert not cx.files.resolve(cx.ws, "b.runbook").exists()  # atomic

    def test_bare_catalog_id_still_resolves(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {"ref": "calc_desc"}}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["ref"] == "custom:calc_desc"

    def test_unknown_sys_ref_warns_but_is_accepted(self, cx):
        r = apply(cx, [{"op": "add_node",
                        "node": {"ref": "sys:future:thing"}}])
        assert r["ok"]
        assert any("not in the backend catalog" in w
                   for w in r["result"]["warnings"])

    def test_self_describing_node_with_unknown_ref_is_accepted(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {
            "id": "z", "ref": "mypack:thing", "in": [_p("x")],
            "out": [_p("y")]}}])
        assert r["ok"], r

    def test_duplicate_id_same_ref_merges_params(self, cx):
        """re-declaring an existing node with the SAME ref is a
        satisfied no-op plus a params merge — models re-state nodes in
        later stage batches, and the evals showed duplicate_id storms
        dead-ending whole tasks."""
        r = apply(cx, [STRING, STRING])
        assert r["ok"], r
        assert len(doc(cx)["nodes"]) == 1
        # a second declare carrying a param merges just that key
        r2 = apply(cx, [{"op": "add_node", "node": {
            "id": "smi", "ref": "sys:data:string",
            "params": {"value": "CCC"}}}])
        assert r2["ok"], r2
        assert doc(cx)["nodes"][0]["params"]["value"] == "CCC"
        assert doc(cx)["nodes"][0]["title"] == "smiles_input"

    def test_duplicate_id_different_ref_is_rejected(self, cx):
        """same id, different ref = a real collision — still errors."""
        r = apply(cx, [STRING, {"op": "add_node", "node": {
            "id": "smi", "ref": "custom:calc_desc"}}])
        assert r["error"]["code"] == "duplicate_id"

    def test_port_setting_is_a_valid_literal_on_a_pack_node(self, cx):
        r = apply(cx, [ADMET, {"op": "set_param", "id": "adm",
                               "key": "threads", "value": 8}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["params"]["threads"] == 8

    def test_typo_in_a_setting_is_rejected_with_the_valid_names(self, cx):
        r = apply(cx, [ADMET, {"op": "set_param", "id": "adm",
                               "key": "thread", "value": 8}])
        assert r["error"]["code"] == "bad_param"
        assert "threads" in r["error"]["message"]
        assert "threshold" in r["error"]["message"]
        assert "code" not in r["error"]["message"].split("settable")[-1]

    def test_update_params_and_add_node_params_are_checked_too(self, cx):
        r = apply(cx, [ADMET, {"op": "update_params", "id": "adm",
                               "params": {"threads": 2, "bogus": 1}}])
        assert r["error"]["code"] == "bad_param"
        r = apply(cx, [{"op": "add_node", "node": {
            "ref": "custom:admet_pred", "params": {"bogus": 1}}}])
        assert r["error"]["code"] == "bad_param"

    def test_open_ended_nodes_are_not_restricted(self, cx):
        r = apply(cx, [{"op": "add_node", "node": {"id": "g",
                                                   "ref": "sys:blueprint:gate"}},
                       {"op": "set_param", "id": "g", "key": "anything",
                        "value": 1}])
        assert r["ok"], r


class TestFanoutLint:
    def test_hub_of_data_wires_warns(self, cx):
        ops = [STRING]
        for i in range(5):
            ops.append({"op": "add_node",
                        "node": {"id": f"d{i}", "ref": "custom:calc_desc"}})
            ops.append({"op": "add_edge",
                        "edge": {"src": "smi.value", "dst": f"d{i}.smiles"}})
        r = apply(cx, ops)
        assert r["ok"], r
        w = " ".join(r["result"].get("warnings") or [])
        assert "feeds 5 nodes" in w and "set_param" in w

    def test_small_fanout_is_quiet(self, cx):
        r = apply(cx, [STRING, DESC,
                       {"op": "add_edge", "edge": {"src": "smi.value",
                                                   "dst": "desc.smiles"}}])
        assert not r["result"].get("warnings")

    def test_edge_only_edit_warns_for_existing_input(self, cx):
        apply(cx, [STRING, DESC, ADMET,
                   {"op": "add_edge", "edge": {"src": "smi.value",
                                               "dst": "desc.smiles"}}])
        r = apply(cx, [{"op": "add_edge", "edge": {"src": "smi.value",
                                                  "dst": "adm.smiles"}}])
        assert r["ok"]
        assert "feeds 2 nodes" in " ".join(r["result"]["warnings"])


class TestCompileReport:
    def _stub_orch(self, ctx, plan=None, boom=False):
        def compile_file(path):
            if boom:
                raise RuntimeError("compiler exploded")
            return plan
        ctx.orch = SimpleNamespace(compile_file=compile_file)

    def test_apply_returns_the_compile_result(self, cx):
        self._stub_orch(cx, SimpleNamespace(
            ok=False, errors=["bad_socket: node 'adm' has no input 'x'"],
            warnings=["w1"]))
        r = apply(cx, [STRING])
        assert r["ok"]
        c = r["result"]["compile"]
        assert c["ok"] is False and "bad_socket" in c["errors"][0]
        assert c["warnings"] == ["w1"]
        # write-and-report: the doc is on disk despite the compile error
        assert doc(cx)["nodes"][0]["id"] == "smi"

    def test_compiler_crash_does_not_fail_the_write(self, cx):
        self._stub_orch(cx, boom=True)
        r = apply(cx, [STRING])
        assert r["ok"]
        assert r["result"]["compile"]["ok"] is None
        assert "compiler exploded" in r["result"]["compile"]["error"]

    def test_without_an_orchestrator_it_says_so(self, cx):
        r = apply(cx, [STRING])
        assert r["result"]["compile"]["ok"] is None
        assert "parse-only" in r["result"]["compile"]["note"]


class TestOpFormTolerance:
    """The live-eval failure shapes: op dicts with no `op` key, `type`
    or `action` carrying the op name, `ref` naming the target node,
    and node.port ids on node-targeting ops."""

    def test_bare_node_dict_means_add_node(self, cx):
        r = apply(cx, [{"id": "s", "ref": "sys:data:string",
                        "params": {"value": "CCO"}}])
        assert r["ok"], r
        n = doc(cx)["nodes"][0]
        assert n["id"] == "s" and n["ref"] == "sys:data:string"

    def test_bare_node_wrapper_means_add_node(self, cx):
        r = apply(cx, [{"node": {"id": "s", "ref": "sys:data:string"}}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["id"] == "s"

    def test_type_and_action_carry_the_op_name(self, cx):
        r = apply(cx, [{"type": "add_node",
                        "node": {"id": "s", "ref": "sys:data:string"}},
                       {"action": "set_param", "id": "s",
                        "key": "value", "value": "CC"}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["params"]["value"] == "CC"

    def test_node_port_id_on_set_param(self, cx):
        """the live 'no node post_filter.args' failure — the dotted
        suffix is the param key the model meant"""
        apply(cx, [{"op": "add_node", "node": {"id": "s",
                                              "ref": "sys:data:string"}}])
        r = apply(cx, [{"op": "set_param", "id": "s.value",
                        "value": "CC"}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["params"]["value"] == "CC"

    def test_ref_names_the_target_node(self, cx):
        apply(cx, [{"op": "add_node", "node": {"id": "s",
                                              "ref": "sys:data:string"}}])
        r = apply(cx, [{"op": "set_param", "ref": "s",
                        "key": "value", "value": "CC"}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["params"]["value"] == "CC"

    def test_node_dict_names_the_target_node(self, cx):
        apply(cx, [{"op": "add_node", "node": {"id": "s",
                                              "ref": "sys:data:string"}}])
        r = apply(cx, [{"op": "set_param", "node": {"id": "s"},
                        "key": "value", "value": "CC"}])
        assert r["ok"], r

    def test_truly_empty_op_still_errors_with_the_valid_list(self, cx):
        r = apply(cx, [{"value": 3}])
        assert r["error"]["code"] == "unknown_op"
        assert "add_node" in r["error"]["message"]

    def test_same_ref_redeclare_merges_params(self, cx):
        """the live 'duplicate_id' storm — naming an existing node in
        a later stage batch merges its params instead of erroring"""
        apply(cx, [{"op": "add_node", "node": {"id": "s",
                                              "ref": "sys:data:string",
                                              "params": {"value": "A"}}}])
        r = apply(cx, [{"op": "add_node", "node": {"id": "s",
                        "ref": "sys:data:string",
                        "params": {"value": "B"}}}])
        assert r["ok"], r
        assert doc(cx)["nodes"][0]["params"]["value"] == "B"

    def test_different_ref_redeclare_still_errors(self, cx):
        apply(cx, [{"op": "add_node", "node": {"id": "s",
                                              "ref": "sys:data:string"}}])
        r = apply(cx, [{"op": "add_node", "node": {"id": "s",
                        "ref": "custom:calc_desc"}}])
        assert r["error"]["code"] == "duplicate_id"
