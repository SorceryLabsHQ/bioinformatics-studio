/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Custom node pack → palette → runbook-node contract. An installed
 * pack entry (GET /api/orch/nodes) becomes a NodeDef the palette can
 * drag; instantiate() must stamp the shape the backend executes —
 * runtime ref, params {code, function_name}, env, derived ports. */

import { describe, expect, it } from "vitest"
import {
  customDef,
  customGroups,
  setCustomNodes,
  toNodeDef,
  type CustomNodeEntry,
} from "./model/custom"
import { instantiate, nodeDef } from "./model/registry"
import { applyOps } from "./model/ops"
import { validateGraph } from "./model/validate"
import { emptyRunbook, parseRunbook, serializeRunbook } from "./model/types"

const ENTRY: CustomNodeEntry = {
  node_id: "hub_upper",
  ref: "custom:hub_upper",
  runtime_ref: "sys:script:python",
  title: "Shout",
  function_name: "shout",
  language: "python",
  description: "uppercases a string",
  kind: "script",
  params: {
    code: "def shout(value):\n    return {\"shouted\": value.upper()}\n",
    function_name: "shout",
  },
  env: { python: "/opt/conda/envs/rdkit-sorcery/bin/python" },
  in: [{ id: "value", name: "value", dtype: "string" }],
  out: [{ id: "shouted", name: "shouted", dtype: "string" }],
  pack: "rdkit",
}

describe("installed pack → NodeDef", () => {
  it("registry resolves custom refs after setCustomNodes", () => {
    setCustomNodes([ENTRY])
    expect(customDef("custom:hub_upper")?.title).toBe("Shout")
    // the SAME resolution path the canvas drop handler uses
    expect(nodeDef("custom:hub_upper")?.runtime_ref).toBe("sys:script:python")
    expect(nodeDef("sys:data:string")?.title).toBe("String")  // system unaffected
    expect(nodeDef("custom:missing")).toBeUndefined()
  })

  it("custom groups surface in the palette", () => {
    setCustomNodes([ENTRY])
    const g = customGroups()
    expect(g).toHaveLength(1)
    expect(g[0].defs[0].ref).toBe("custom:hub_upper")
  })

  it("instantiate stamps the runtime contract, not the palette ref", () => {
    const spec = instantiate(toNodeDef(ENTRY), { x: 5, y: 7 })
    expect(spec.ref).toBe("sys:script:python")   // backend language dispatch
    expect(spec.label).toBe("Shout")             // PlanNode.title
    // provenance marker — the card hides execution internals (code,
    // function_name) and resolves THIS def for icon/description
    expect(spec.origin).toBe("custom:hub_upper")
    expect(spec.params.function_name).toBe("shout")
    expect(spec.params.code).toContain("def shout")
    expect(spec.env?.python).toContain("rdkit-sorcery")
    expect(spec.in[0].id).toBe("value")
    expect(spec.out[0].id).toBe("shouted")
  })

  it("a dropped custom node produces a compilable runbook", () => {
    setCustomNodes([ENTRY])
    const spec = instantiate(toNodeDef(ENTRY), { x: 0, y: 0 })
    const res = applyOps(emptyRunbook(), [
      { op: "add_node", node: { id: "n_shout", ...spec } },
    ])
    expect(res.results[0].ok).toBe(true)
    const doc = JSON.parse(serializeRunbook(res.model))
    const n = doc.nodes[0]
    expect(n.ref).toBe("sys:script:python")
    expect(n.env.python).toContain("rdkit")
    // origin survives add_node extras + serialize round-trip, and the
    // backend ignores it (lands in RbNode.raw)
    expect(n.origin).toBe("custom:hub_upper")
    const reparsed = parseRunbook(serializeRunbook(res.model))
    expect(reparsed.nodes[0].origin).toBe("custom:hub_upper")
    expect(n.in[0].dtype).toBe("string")
    // ports carry the canonical normalization after add_node
    expect(n.in[0].required).toBe(false)
  })

  it("a port id shared between in and out is legal — namespaces are directional", () => {
    // rdkit-style passthrough: smiles in → canonical smiles out
    const passthrough: CustomNodeEntry = {
      ...ENTRY,
      node_id: "hub_canon",
      ref: "custom:hub_canon",
      in: [{ id: "smiles", name: "smiles", dtype: "string" }],
      out: [{ id: "smiles", name: "smiles", dtype: "string" }],
    }
    setCustomNodes([passthrough])
    const spec = instantiate(toNodeDef(passthrough), { x: 0, y: 0 })
    const res = applyOps(emptyRunbook(), [
      { op: "add_node", node: { id: "n_canon", ...spec } },
    ])
    expect(res.results[0].ok).toBe(true)
    expect(validateGraph(res.model).filter((i) => i.code === "duplicate_port")).toHaveLength(0)
    // and both directions still wire
    const wired = applyOps(res.model, [
      {
        op: "add_node",
        node: {
          kind: "script", ref: "sys:script:python", id: "n_src", ui: { x: 0, y: 0 },
          out: [{ id: "o", dtype: "string" }],
        },
      },
      {
        op: "add_node",
        node: {
          kind: "script", ref: "sys:script:python", id: "n_snk", ui: { x: 0, y: 0 },
          in: [{ id: "i", dtype: "string" }],
        },
      },
      { op: "add_edge", from: "n_src.o", to: "n_canon.smiles" },
      { op: "add_edge", from: "n_canon.smiles", to: "n_snk.i" },
    ])
    for (const r of wired.results) expect(r.ok).toBe(true)
  })
})
