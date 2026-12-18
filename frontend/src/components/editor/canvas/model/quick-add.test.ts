/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Quick-add pure logic — every exported fn gets its own suite, and the
 * op batch a pick produces is pushed through the REAL applyOps so the
 * end-to-end contract (node + edge land in one undoable batch) is
 * verified, not just the op shapes. */

import { describe, expect, it } from "vitest"
import {
  bestSocket,
  dropFromHandle,
  fileItem,
  filterItems,
  quickAddItems,
  quickAddOps,
  rankItems,
  sourceDtype,
  type ConnectEnd,
  type QuickAddFrom,
} from "./quick-add"
import { applyOps, type GraphOp } from "./ops"
import { instantiate, nodeDef, type NodeDef } from "./registry"
import { customGroups, setCustomNodes } from "./custom"
import type { CustomNodeEntry } from "@/lib/api"
import { emptyRunbook, type Runbook } from "./types"

/* A small helper: a model with one FASTA file node (out "file") and one
 * Write Output node (in "data") — the two anchor shapes quick-add
 * actually encounters on a real canvas. */
function fixture(): { model: Runbook; fasta: string; write: string } {
  const fasta = "n_fasta"
  const write = "n_write"
  const res = applyOps(emptyRunbook("t"), [
    {
      op: "add_node",
      node: { id: fasta, ...instantiate(nodeDef("sys:data:string")!, { x: 0, y: 0 }) },
    },
    {
      op: "add_node",
      node: { id: write, ...instantiate(nodeDef("sys:io:write")!, { x: 300, y: 0 }) },
    },
  ])
  return { model: res.model, fasta, write }
}

describe("dropFromHandle — which connection-ends qualify", () => {
  it("accepts a drop that started on a source handle and ended on open canvas", () => {
    const state: ConnectEnd = {
      fromNode: { id: "n1" },
      fromHandle: { id: "file", type: "source" },
      toHandle: null,
    }
    expect(dropFromHandle(state)).toEqual({
      nodeId: "n1",
      portId: "file",
      dir: "out",
    })
  })

  it("maps a target-handle drag to dir 'in' (wire flows new-node → dragged socket)", () => {
    const state: ConnectEnd = {
      fromNode: { id: "n2" },
      fromHandle: { id: "data", type: "target" },
      toHandle: null,
    }
    expect(dropFromHandle(state)).toEqual({
      nodeId: "n2",
      portId: "data",
      dir: "in",
    })
  })

  it("rejects a drop that landed on ANY handle — that's a connect attempt, valid or refused", () => {
    const state: ConnectEnd = {
      fromNode: { id: "n1" },
      fromHandle: { id: "file", type: "source" },
      toHandle: { id: "data" },
    }
    expect(dropFromHandle(state)).toBeNull()
  })

  it("rejects states with no origin node or no origin handle", () => {
    expect(
      dropFromHandle({ fromNode: null, fromHandle: { id: "f", type: "source" } })
    ).toBeNull()
    expect(
      dropFromHandle({ fromNode: { id: "n1" }, fromHandle: null, toHandle: null })
    ).toBeNull()
  })

  it("rejects a handle without an id — 'node.' is not a port ref and would silently fail to wire", () => {
    const state: ConnectEnd = {
      fromNode: { id: "n1" },
      fromHandle: { id: "", type: "source" },
      toHandle: null,
    }
    expect(dropFromHandle(state)).toBeNull()
    expect(
      dropFromHandle({
        fromNode: { id: "n1" },
        fromHandle: { id: undefined, type: "source" },
        toHandle: null,
      })
    ).toBeNull()
  })
})

describe("sourceDtype — dtype of the dragged socket", () => {
  it("resolves the dtype from the node's port list", () => {
    const { model, fasta } = fixture()
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    expect(sourceDtype(model, from)).toBe("string")
  })

  it("reads the input list when dir is 'in'", () => {
    const { model, write } = fixture()
    const from: QuickAddFrom = { nodeId: write, portId: "data", dir: "in" }
    expect(sourceDtype(model, from)).toBe("any")
  })

  it("falls back to 'any' when the node or port can't be resolved", () => {
    const { model } = fixture()
    expect(
      sourceDtype(model, { nodeId: "ghost", portId: "file", dir: "out" })
    ).toBe("any")
    const { fasta } = fixture()
    expect(
      sourceDtype(model, { nodeId: fasta, portId: "missing", dir: "out" })
    ).toBe("any")
  })
})

describe("bestSocket — which port on the new node gets the wire", () => {
  const write = nodeDef("sys:io:write")! // in: [{data,any}] out: [{path,file}]
  const outFrom: QuickAddFrom = { nodeId: "n1", portId: "file", dir: "out" }

  it("prefers a dtype-compatible socket over positional order", () => {
    const def: NodeDef = {
      ...write,
      // incompatible port FIRST — the compatible one must still win
      in: [
        { id: "cooler", dtype: "file:cooler" },
        { id: "path_in", dtype: "string" },
      ],
    }
    // file:fasta feeds file and string but never file:cooler
    expect(bestSocket(outFrom, "file:fasta", def)?.id).toBe("path_in")
  })

  it("falls back to the first socket when nothing is compatible", () => {
    const def: NodeDef = { ...write, in: [{ id: "a", dtype: "file:cooler" }] }
    // dtype mismatches are advisory — the edge still forms
    expect(bestSocket(outFrom, "bool", def)?.id).toBe("a")
  })

  it("looks at outputs when the drag started on an input", () => {
    const inFrom: QuickAddFrom = { nodeId: "n1", portId: "data", dir: "in" }
    const str = nodeDef("sys:data:string")!
    expect(bestSocket(inFrom, "any", str)?.id).toBe("value")
  })

  it("returns null when the def has no ports on the facing side", () => {
    // a data source node has no inputs — a drop off an out handle can't wire
    const str = nodeDef("sys:data:string")!
    expect(bestSocket(outFrom, "any", str)).toBeNull()
  })
})

describe("quickAddOps — the batch a pick commits", () => {
  it("dragged off an OUTPUT → new node's input, edge from→new", () => {
    const { model, fasta } = fixture()
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    const { ops, wired } = quickAddOps(
      model,
      from,
      nodeDef("sys:io:write")!,
      { x: 400, y: 200 },
      "n_new"
    )
    expect(wired).toBe(true)
    expect(ops).toHaveLength(2)
    expect(ops[0].op).toBe("add_node")
    expect(ops[1]).toEqual({
      op: "add_edge",
      from: `${fasta}.value`,
      to: "n_new.data",
    })
  })

  it("dragged off an INPUT → new node's output, edge new→from", () => {
    const { model, write } = fixture()
    const from: QuickAddFrom = { nodeId: write, portId: "data", dir: "in" }
    const { ops, wired } = quickAddOps(
      model,
      from,
      nodeDef("sys:data:string")!,
      { x: 100, y: 100 },
      "n_new"
    )
    expect(wired).toBe(true)
    expect(ops[1]).toEqual({
      op: "add_edge",
      from: "n_new.value",
      to: `${write}.data`,
    })
  })

  it("a def with no facing socket still lands the node, unwired", () => {
    const { model, fasta } = fixture()
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    // String is a pure source — nothing to wire an output into
    const { ops, wired } = quickAddOps(
      model,
      from,
      nodeDef("sys:data:string")!,
      { x: 0, y: 0 },
      "n_new"
    )
    expect(wired).toBe(false)
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe("add_node")
  })

  it("a bare spawn (Shift+A, from=null) adds just the node at the point", () => {
    const { model } = fixture()
    const { ops, wired } = quickAddOps(
      model,
      null,
      nodeDef("sys:io:write")!,
      { x: 150, y: 250 },
      "n_new"
    )
    expect(wired).toBe(false)
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe("add_node")
    const node = (ops[0] as Extract<GraphOp, { op: "add_node" }>).node
    expect(node.ui).toEqual({ x: 150, y: 250 })
  })

  it("merges item params into the spawned node (the @ file pick)", () => {
    const { model } = fixture()
    const { ops } = quickAddOps(
      model,
      null,
      nodeDef("sys:data:string")!,
      { x: 0, y: 0 },
      "n_new",
      { value: "data/alpha.pdb" }
    )
    const node = (ops[0] as Extract<GraphOp, { op: "add_node" }>).node
    expect(node.params?.value).toBe("data/alpha.pdb")
  })
})

describe("rankItems — dragged-socket context sorts compatible first", () => {
  it("defs with a compatible facing socket rank first and mark wirable", () => {
    const { model, fasta } = fixture()
    // dragged off a string output — defs taking any/string are
    // wirable; pure-structure consumers are not
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    const ranked = rankItems(quickAddItems(), model, from)
    const wirable = ranked.filter((i) => i.wirable)
    const not = ranked.filter((i) => !i.wirable)
    expect(wirable.length).toBeGreaterThan(0)
    expect(not.length).toBeGreaterThan(0)
    // every wirable precedes every non-wirable
    expect(ranked.indexOf(not[0])).toBeGreaterThan(
      ranked.indexOf(wirable[wirable.length - 1])
    )
    // sanity: Write Output takes `any` — wirable; NGL takes structure — not
    expect(ranked.find((i) => i.def.ref === "sys:io:write")!.wirable).toBe(true)
    expect(ranked.find((i) => i.def.ref === "sys:view:ngl")!.wirable).toBe(false)
  })

  it("a bare spawn leaves the list untouched — nothing to rank", () => {
    const { model } = fixture()
    const items = quickAddItems()
    expect(rankItems(items, model, null)).toBe(items)
  })
})

describe("fileItem — @ search hits map to String nodes", () => {
  it("a file becomes a String node carrying the path as its value", () => {
    const item = fileItem({ path: "data/alpha.pdb", name: "alpha.pdb", type: "file" })!
    expect(item.def.ref).toBe("sys:data:string")
    expect(item.params).toEqual({ value: "data/alpha.pdb" })
    expect(item.fileType).toBe("file")
  })

  it("extension is irrelevant — every file is the same String node", () => {
    const item = fileItem({ path: "a.b/q.xyz123", name: "q.xyz123", type: "file" })!
    expect(item.def.ref).toBe("sys:data:string")
    expect(item.params).toEqual({ value: "a.b/q.xyz123" })
  })

  it("a directory becomes a String node carrying the path", () => {
    const item = fileItem({ path: "data", name: "data", type: "directory" })!
    expect(item.def.ref).toBe("sys:data:string")
    expect(item.params).toEqual({ value: "data" })
  })
})

describe("quickAddOps through the real op pipeline", () => {
  it("adds node + edge atomically — one batch, valid edge, undoable together", () => {
    const { model, fasta } = fixture()
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    const { ops } = quickAddOps(model, from, nodeDef("sys:io:write")!, { x: 10, y: 10 }, "n_new")
    const res = applyOps(model, ops)
    expect(res.results.every((r) => r.ok)).toBe(true)
    expect(res.model.nodes.map((n) => n.id)).toContain("n_new")
    expect(res.model.edges).toHaveLength(1)
    expect(res.model.edges[0]).toMatchObject({
      from: `${fasta}.value`,
      to: "n_new.data",
    })
    // one batch → the inverse restores BOTH halves under a single undo
    expect(res.inverse.map((o) => o.op).sort()).toEqual([
      "remove_edge",
      "remove_node",
    ])
  })

  it("lands the node at the requested canvas position", () => {
    const { model, fasta } = fixture()
    const from: QuickAddFrom = { nodeId: fasta, portId: "value", dir: "out" }
    const { ops } = quickAddOps(model, from, nodeDef("sys:data:int")!, { x: 42, y: 7 }, "n_new")
    const res = applyOps(model, ops)
    const n = res.model.nodes.find((x) => x.id === "n_new")!
    expect(n.ui).toMatchObject({ x: 42, y: 7 })
    expect(res.model.edges).toHaveLength(0) // no input sockets → unwired
  })
})

describe("quickAddItems — the menu's offer list", () => {
  it("lists system defs, then custom defs, each with a namespaced key", () => {
    const ENTRY: CustomNodeEntry = {
      node_id: "hub_upper",
      ref: "custom:hub_upper",
      runtime_ref: "sys:script:python",
      title: "Shout",
      function_name: "shout",
      language: "python",
      description: "uppercases a string",
      kind: "script",
      params: {},
      env: {},
      in: [{ id: "value", dtype: "string" }],
      out: [{ id: "shouted", dtype: "string" }],
      pack: "rdkit",
    }
    setCustomNodes([ENTRY])
    // the composition the hook runs: fetch → setCustomNodes → customGroups
    const items = quickAddItems(customGroups().flatMap((g) => g.defs))
    expect(items.length).toBeGreaterThanOrEqual(20) // every system node
    const custom = items.find((i) => i.key === "custom:hub_upper")
    expect(custom?.def.title).toBe("Shout")
    expect(items.filter((i) => i.key.startsWith("sys:")).length).toBeGreaterThanOrEqual(20)
    setCustomNodes([])
  })

  it("an injected custom list is appended without touching the registry", () => {
    const items = quickAddItems([nodeDef("sys:data:string")!])
    expect(items.at(-1)?.key).toBe("custom:sys:data:string")
  })
})

describe("filterItems — the menu's search", () => {
  const items = quickAddItems()

  it("empty or whitespace queries return everything", () => {
    expect(filterItems(items, "")).toHaveLength(items.length)
    expect(filterItems(items, "   ")).toHaveLength(items.length)
  })

  it("matches titles and refs case-insensitively", () => {
    const fasta = filterItems(items, "STRUCTURE")
    expect(fasta.some((i) => i.def.ref === "sys:data:structure")).toBe(true)
    const py = filterItems(items, "python")
    expect(py.some((i) => i.def.ref === "sys:script:python")).toBe(true)
  })

  it("matches descriptions and categories", () => {
    expect(filterItems(items, "file").length).toBeGreaterThan(5)
    expect(
      filterItems(items, "script").every((i) =>
        ["script", "Scripts"].includes(i.def.category) ||
        i.def.title.toLowerCase().includes("script") ||
        i.def.description?.toLowerCase().includes("script")
      )
    ).toBe(true)
  })

  it("returns [] for a query nothing matches", () => {
    expect(filterItems(items, "zzz-no-such-node")).toHaveLength(0)
  })
})
