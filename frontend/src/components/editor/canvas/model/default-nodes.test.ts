// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { planDefaultNodes } from "./default-nodes"
import { applyOps } from "./ops"
import { emptyRunbook, joinRef, type RunbookNode } from "./types"

const nodeWith = (
  id: string,
  ins: { id: string; dtype: string; default?: unknown; description?: string }[],
  params: Record<string, unknown> = {},
  ui = { x: 600, y: 300 }
): RunbookNode =>
  ({
    id,
    kind: "script",
    ref: "sys:script:python",
    params,
    in: ins.map((p) => ({ ...p, required: false, multi: false })),
    out: [{ id: "result", dtype: "any", required: false, multi: false }],
    ui,
  }) as unknown as RunbookNode

describe("planDefaultNodes", () => {
  it("explodes unwired data-dtype inputs into wired literal nodes, one batch", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith(
        "n_target",
        [
          { id: "smiles", dtype: "string" },
          { id: "add_hs", dtype: "bool", default: true },
          { id: "count", dtype: "int" },
        ],
        { count: 42 }
      )
    )
    const ops = planDefaultNodes(model, "n_target")
    // three inputs → three nodes + three edges in a single batch
    expect(ops).toHaveLength(6)
    const nodes = ops.filter((o) => o.op === "add_node")
    const edges = ops.filter((o) => o.op === "add_edge")
    expect(nodes).toHaveLength(3)
    expect(edges).toHaveLength(3)

    // each edge wires the new node's value output into the right socket
    for (const e of edges) {
      if (e.op !== "add_edge") continue
      const srcNode = e.from.split(".")[0]
      expect(e.from).toBe(joinRef(srcNode, "value"))
      expect(nodes.some((n) => n.op === "add_node" && n.node.id === srcNode)).toBe(true)
    }
    const sockets = edges.map((e) => (e.op === "add_edge" ? e.to : "")).sort()
    expect(sockets).toEqual(["n_target.add_hs", "n_target.count", "n_target.smiles"])

    // value resolution: param wins over default, default over zero
    const bySocket = Object.fromEntries(
      edges.map((e) => {
        if (e.op !== "add_edge") return ["", ""]
        const src = e.from.split(".")[0]
        const n = nodes.find((x) => x.op === "add_node" && x.node.id === src)
        return [e.to.split(".")[1], n && n.op === "add_node" ? n.node.params?.value : undefined]
      })
    )
    expect(bySocket.count).toBe(42) // param beats everything
    expect(bySocket.add_hs).toBe(true) // port default fills in
    expect(bySocket.smiles).toBe("") // dtype zero as the last resort

    // the batch actually applies — nodes land, edges validate
    const res = applyOps(model, ops)
    expect(res.results.filter((r) => !r.ok)).toHaveLength(0)
    expect(res.model.nodes).toHaveLength(4)
    expect(res.model.edges).toHaveLength(3)
    // refs point at the sys:data family with matching dtypes
    const refs = res.model.nodes.filter((n) => n.id !== "n_target").map((n) => n.ref).sort()
    expect(refs).toEqual(["sys:data:bool", "sys:data:int", "sys:data:string"])
  })

  it("skips wired sockets and non-data dtypes; empty when nothing convertible", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith("n_target", [
        { id: "smiles", dtype: "string" },
        { id: "mol", dtype: "structure" },
        { id: "flag", dtype: "bool" },
      ])
    )
    // smiles already wired — hands off
    model.nodes.push(
      nodeWith("n_src", [], {}, { x: 0, y: 0 })
    )
    model.edges.push({
      id: "e1",
      from: "n_src.result",
      to: "n_target.smiles",
    } as never)
    const ops = planDefaultNodes(model, "n_target")
    // only flag converts — structure has no literal node, smiles is wired
    expect(ops).toHaveLength(2)
    const edge = ops.find((o) => o.op === "add_edge")
    expect(edge && edge.op === "add_edge" ? edge.to : "").toBe("n_target.flag")
  })

  it("empty batch for unknown nodes or fully wired/non-data inputs", () => {
    const model = emptyRunbook("T")
    expect(planDefaultNodes(model, "n_missing")).toEqual([])
    model.nodes.push(nodeWith("n_target", [{ id: "mol", dtype: "structure" }]))
    expect(planDefaultNodes(model, "n_target")).toEqual([])
  })

  it("positions the column left of the node, vertically centered", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith(
        "n_target",
        [
          { id: "a", dtype: "string" },
          { id: "b", dtype: "bool" },
        ],
        {},
        { x: 600, y: 300 }
      )
    )
    const ops = planDefaultNodes(model, "n_target")
    const xs = ops.filter((o) => o.op === "add_node").map((o) => (o.op === "add_node" ? o.node.ui.x : 0))
    expect(xs.every((x) => x < 600)).toBe(true)
    const ys = ops.filter((o) => o.op === "add_node").map((o) => (o.op === "add_node" ? o.node.ui.y : 0))
    // centered: the pair straddles the node's vertical midpoint
    expect(Math.min(...ys)).toBeLessThan(400)
    expect(Math.max(...ys)).toBeGreaterThan(400)
  })
  it("precedence: explicit param > code default > spec default > zero", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith(
        "n_target",
        [
          { id: "explicit", dtype: "int" },       // param wins even over code
          { id: "from_code", dtype: "bool" },     // code beats spec default
          { id: "from_spec", dtype: "string" },   // spec fills where code silent
          { id: "from_zero", dtype: "float" },    // nothing knows → dtype zero
        ],
        { explicit: 7 }
      )
    )
    // spec-level defaults on the ports themselves
    const t = model.nodes[0]
    t.in[1].default = false // spec says false, code will say true
    t.in[2].default = "spec-value"

    const ops = planDefaultNodes(model, "n_target", {
      explicit: 99, // must LOSE to the user's param
      from_code: true,
    })
    const nodes = ops.filter((o) => o.op === "add_node")
    const edges = ops.filter((o) => o.op === "add_edge")
    const bySocket = Object.fromEntries(
      edges.map((e) => {
        if (e.op !== "add_edge") return ["", undefined]
        const src = e.from.split(".")[0]
        const n = nodes.find((x) => x.op === "add_node" && x.node.id === src)
        return [e.to.split(".")[1], n && n.op === "add_node" ? n.node.params?.value : undefined]
      })
    )
    expect(bySocket.explicit).toBe(7)
    expect(bySocket.from_code).toBe(true)
    expect(bySocket.from_spec).toBe("spec-value")
    expect(bySocket.from_zero).toBe(0)
  })

  it("extracts documented examples from port descriptions — the docking case", () => {
    /* Docking: Compute Search Box — center=None / size=None sentinels
     * in the signature (auto-compute), so neither code analysis nor the
     * stored spec carries a literal. the author documents the examples
     * in the docstring, which lands verbatim in the port description */
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith("n_target", [
        { id: "center", dtype: "list", description: "[15.1, 54.0, 17.1] — box centre x,y,z for mode=manual" },
        { id: "size", dtype: "list", description: "[22, 22, 22] — box size x,y,z (\u00c5) for mode=manual" },
      ])
    )
    const ops = planDefaultNodes(model, "n_target")
    const nodes = ops.filter((o) => o.op === "add_node")
    const edges = ops.filter((o) => o.op === "add_edge")
    const bySocket = Object.fromEntries(
      edges.map((e) => {
        if (e.op !== "add_edge") return ["", undefined]
        const src = e.from.split(".")[0]
        const n = nodes.find((x) => x.op === "add_node" && x.node.id === src)
        return [e.to.split(".")[1], n && n.op === "add_node" ? n.node.params?.value : undefined]
      })
    )
    expect(bySocket.center).toEqual([15.1, 54.0, 17.1])
    expect(bySocket.size).toEqual([22, 22, 22])
  })

  it("live docstring examples outrank stored descriptions; defaults still outrank examples", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith("n_target", [
        { id: "center", dtype: "list", description: "[1, 1, 1] — stale install-time example" },
        { id: "padding", dtype: "float", description: "9.9 — example that must lose", default: 5.0 },
      ])
    )
    const ops = planDefaultNodes(model, "n_target", undefined, {
      center: [15.1, 54.0, 17.1], // the live docstring, fresher than the spec
    })
    const nodes = ops.filter((o) => o.op === "add_node")
    const edges = ops.filter((o) => o.op === "add_edge")
    const bySocket = Object.fromEntries(
      edges.map((e) => {
        if (e.op !== "add_edge") return ["", undefined]
        const src = e.from.split(".")[0]
        const n = nodes.find((x) => x.op === "add_node" && x.node.id === src)
        return [e.to.split(".")[1], n && n.op === "add_node" ? n.node.params?.value : undefined]
      })
    )
    expect(bySocket.center).toEqual([15.1, 54.0, 17.1])
    expect(bySocket.padding).toBe(5.0) // a real default always beats an example
  })

  it("prose never becomes a value; python literals normalize", () => {
    const model = emptyRunbook("T")
    model.nodes.push(
      nodeWith("n_target", [
        { id: "prose", dtype: "string", description: "the box centre — x,y,z coordinates" },
        { id: "no_dash", dtype: "list", description: "just a description without separator" },
        { id: "pylit", dtype: "list", description: "['a', 'b'] — single-quoted python literal" },
        { id: "scalar", dtype: "string", description: "A:315,A:286 — chain:resno pairs" },
        { id: "flag", dtype: "bool", description: "true — enable the thing" },
      ])
    )
    const ops = planDefaultNodes(model, "n_target")
    const nodes = ops.filter((o) => o.op === "add_node")
    const edges = ops.filter((o) => o.op === "add_edge")
    const bySocket = Object.fromEntries(
      edges.map((e) => {
        if (e.op !== "add_edge") return ["", undefined]
        const src = e.from.split(".")[0]
        const n = nodes.find((x) => x.op === "add_node" && x.node.id === src)
        return [e.to.split(".")[1], n && n.op === "add_node" ? n.node.params?.value : undefined]
      })
    )
    expect(bySocket.prose).toBe("") // multi-word unquoted prose rejected
    expect(bySocket.no_dash).toEqual([]) // no separator, no extraction
    expect(bySocket.pylit).toEqual(["a", "b"])
    expect(bySocket.scalar).toBe("A:315,A:286")
    expect(bySocket.flag).toBe(true)
  })

})
