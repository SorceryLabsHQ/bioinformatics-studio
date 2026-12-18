/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import {
  emptyRunbook,
  parseRunbook,
  serializeRunbook,
  RunbookParseError,
  splitRef,
  joinRef,
  type Runbook,
} from "./model/types"
import { applyOps, type GraphOp } from "./model/ops"
import { checkEdge, topoOrder, validateGraph, wouldCycle } from "./model/validate"
import { compatible, dtypeInfo } from "./model/dtypes"
import { nodeDef, instantiate, SYSTEM_NODES } from "./model/registry"

/* helpers */
const node = (id: string, over: Partial<Runbook["nodes"][number]> = {}) => ({
  id,
  kind: "tool" as const,
  ref: "sys:test",
  params: {},
  in: over.in ?? [],
  out: over.out ?? [],
  ui: { x: 0, y: 0 },
  ...over,
})

const rb = (nodes: Runbook["nodes"], edges: Runbook["edges"] = []): Runbook => ({
  ...emptyRunbook("t"),
  nodes,
  edges,
})

const fastq = () => node("src", { out: [{ id: "file", dtype: "file:fastq" }] })
const coolerIn = () => node("dst", { in: [{ id: "file", dtype: "file:cooler", required: true }] })

describe("runbook file format", () => {
  it("round-trips canonically", () => {
    const r = rb([node("a")], [])
    const text = serializeRunbook(r)
    expect(parseRunbook(text).nodes).toEqual(r.nodes)
    // canonical: serialize(parse(x)) === x for well-formed input
    expect(serializeRunbook(parseRunbook(text))).toBe(text)
  })

  it("empty file → fresh document", () => {
    expect(parseRunbook("  \n").format).toBe("sorcery-runbook")
  })

  it("rejects non-runbook JSON and newer versions", () => {
    expect(() => parseRunbook("[]")).toThrow(RunbookParseError)
    expect(() => parseRunbook('{"format":"other"}')).toThrow(RunbookParseError)
    expect(() =>
      parseRunbook('{"format":"sorcery-runbook","format_version":99}')
    ).toThrow(/newer/)
    expect(() => parseRunbook("not json")).toThrow(RunbookParseError)
  })

  it("tolerates missing subtrees and normalizes nodes", () => {
    const r = parseRunbook('{"format":"sorcery-runbook","nodes":[{"id":"n1","ref":"x"}]}')
    expect(r.nodes[0]).toMatchObject({ id: "n1", params: {}, in: [], out: [], kind: "tool" })
    expect(r.view.zoom).toBe(1)
  })

  it("splits and joins node.port refs", () => {
    expect(splitRef("n_a.out")).toEqual({ node: "n_a", port: "out" })
    expect(splitRef("nope")).toBeNull()
    expect(splitRef(".out")).toBeNull()
    expect(joinRef("n_a", "out")).toBe("n_a.out")
  })

  it("structure/track expose a file_path input for wired paths", () => {
    for (const ref of ["sys:data:structure", "sys:data:track"]) {
      const def = nodeDef(ref)!
      const p = def.in.find((x) => x.id === "file_path")
      expect(p?.dtype).toBe("file")
      expect(instantiate(def, { x: 0, y: 0 }).in).toContainEqual(
        expect.objectContaining({ id: "file_path" })
      )
    }
  })

  it("viewer nodes take sockets, not textboxes", () => {
    // the NGL viewer's only params are the ProLIF fingerprint knobs —
    // interaction compute, not display config (that's still sockets)
    const ng = nodeDef("sys:view:ngl")!
    expect(ng.params).toEqual(
      { interactions: "auto", ligand_resname: "", smiles: "" })
    expect(ng.in.map((p) => p.id)).toEqual(["structures"])
    const hg = nodeDef("sys:view:higlass")!
    expect(hg.params).toEqual({})
    // tracks only — no config sockets, no textboxes
    expect(hg.in.map((p) => p.id)).toEqual(["tracks"])
  })

  it("def-declared sockets wire onto older saved nodes at connect", () => {
    // a file written before file_path shipped parses LOSSLESS — the
    // port isn't smuggled in at parse (round-trip must stay exact)
    const r = parseRunbook(JSON.stringify(rb([
      {
        id: "s", ref: "sys:data:structure", kind: "tool",
        params: { value: { file_path: "a.pdb" } }, in: [], out: [],
        ui: { x: 0, y: 0 },
      },
      {
        id: "f", ref: "sys:data:string", kind: "tool",
        params: { value: "a.pdb" }, in: [], out: [],
        ui: { x: 0, y: 0 },
      },
    ], [])))
    const s = r.nodes[0]!
    expect(s.in).toEqual([]) // parse never mutates the file's node

    // but the def socket is wireable — checkEdge resolves node ∪ def
    // (String's `value` feeds file_path's `file` dtype)
    expect(checkEdge(r, "f.value", "s.file_path")).toBeNull()
    // and add_edge materializes it onto the node so the serialized
    // file carries the port the backend compiles
    const res = applyOps(r, [
      { op: "add_edge", from: "f.value", to: "s.file_path", id: "e1" },
    ])
    const wired = res.model.nodes.find((n) => n.id === "s")!
    expect(wired.in).toContainEqual(
      expect.objectContaining({ id: "file_path", dtype: "file" })
    )
    expect(res.results[0]!.ok).toBe(true)

    // non-def sockets still refuse — the union isn't "any port goes"
    const bad = applyOps(r, [
      { op: "add_edge", from: "f.file", to: "s.nope", id: "e2" },
    ])
    expect(bad.results[0]!.ok).toBe(false)
    expect(bad.model.nodes.find((n) => n.id === "s")!.in).toEqual([])
  })
})

describe("dtypes", () => {
  it("any bridges; identity connects; int↔float coerce", () => {
    expect(compatible("string", "any")).toBe(true)
    expect(compatible("file:vcf", "file:vcf")).toBe(true)
    expect(compatible("int", "float")).toBe(true)
    expect(compatible("float", "int")).toBe(true)
  })

  it("file subtypes feed file/string but never sibling subtypes", () => {
    expect(compatible("file:cooler", "file")).toBe(true)
    expect(compatible("file:cooler", "string")).toBe(true)
    expect(compatible("file:fastq", "file:cooler")).toBe(false)
    expect(compatible("file", "file:cooler")).toBe(false)
    expect(compatible("file", "string")).toBe(true)
  })

  it("a string feeds file ports — a path is a string", () => {
    // the warning that fired on output_path edges: string params are
    // how paths flow; backend dtypes_compatible already accepts this
    expect(compatible("string", "file")).toBe(true)
    expect(compatible("string", "file:fastq")).toBe(true)
    // unrelated types still warn, and a bare file can't prove a subtype
    expect(compatible("string", "int")).toBe(false)
    expect(compatible("file", "file:cooler")).toBe(false)
  })

  it("rejects unrelated dtypes", () => {
    expect(compatible("string", "int")).toBe(false)
    expect(compatible("dict", "list")).toBe(false)
  })

  it("unknown file:* resolves to the file family", () => {
    expect(dtypeInfo("file:wgs").label).toBe("wgs")
    expect(dtypeInfo("nonsense").label).toBe("any")
  })

  it("dtype colors are theme vars — light/dark steps live in index.css", () => {
    expect(dtypeInfo("file:pdb").color).toBe("var(--dtype-file-pdb)")
    expect(dtypeInfo("structure").color).toBe("var(--dtype-structure)")
    // fallbacks keep the family color rather than a hardcoded hex
    expect(dtypeInfo("file:wgs").color).toBe("var(--dtype-file)")
    expect(dtypeInfo("nonsense").color).toBe("var(--dtype-any)")
  })
})

describe("applyOps", () => {
  it("add_node stamps a node; duplicate ids rejected", () => {
    const r = applyOps(rb([]), [
      { op: "add_node", node: { kind: "tool", ref: "sys:data:int", ui: { x: 0, y: 0 }, id: "n1" } },
    ])
    expect(r.results[0].ok).toBe(true)
    expect(r.model.nodes[0].id).toBe("n1")
    const dup = applyOps(r.model, [
      { op: "add_node", node: { kind: "tool", ref: "x", ui: { x: 0, y: 0 }, id: "n1" } },
    ])
    expect(dup.results[0].error?.code).toBe("duplicate_id")
    expect(dup.model.nodes).toHaveLength(1)
  })

  it("rejects dup port ids inside a node spec", () => {
    const r = applyOps(rb([]), [
      {
        op: "add_node",
        node: {
          kind: "tool", ref: "x", ui: { x: 0, y: 0 }, id: "n1",
          in: [{ id: "a", dtype: "any" }, { id: "a", dtype: "any" }],
        },
      },
    ])
    expect(r.results[0].error?.code).toBe("duplicate_port")
  })

  it("remove_node cascades edges and the inverse restores them", () => {
    const m = rb(
      [node("a", { out: [{ id: "o", dtype: "string" }] }), node("b", { in: [{ id: "i", dtype: "string" }] })],
      [{ id: "e1", from: "a.o", to: "b.i" }]
    )
    const r = applyOps(m, [{ op: "remove_node", id: "a" }])
    expect(r.model.nodes).toHaveLength(1)
    expect(r.model.edges).toHaveLength(0)
    const back = applyOps(r.model, r.inverse)
    expect(back.model.nodes.map((n) => n.id).sort()).toEqual(["a", "b"])
    expect(back.model.edges).toEqual(m.edges)
  })

  it("add_edge allows dtype mismatches — they surface as warnings, not refusals", () => {
    const m = rb([fastq(), coolerIn()])
    const r = applyOps(m, [{ op: "add_edge", from: "src.file", to: "dst.file" }])
    expect(r.results[0].ok).toBe(true)
    expect(r.model.edges).toHaveLength(1)
    // the incompatibility still annotates — as a warning, not an error
    const issues = validateGraph(r.model)
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: "type_mismatch",
        severity: "warning",
        node: "dst",
        socket: "file",
      })
    )
  })

  it("accepts compatible edges and refuses a second edge on a single port", () => {
    const m = rb([
      node("a", { out: [{ id: "o", dtype: "file:fastq" }] }),
      node("b", { out: [{ id: "o", dtype: "file:fastq" }] }),
      node("c", { in: [{ id: "i", dtype: "file:fastq" }] }),
    ])
    const r1 = applyOps(m, [{ op: "add_edge", from: "a.o", to: "c.i", id: "e1" }])
    expect(r1.results[0].ok).toBe(true)
    const r2 = applyOps(r1.model, [{ op: "add_edge", from: "b.o", to: "c.i" }])
    expect(r2.results[0].error?.code).toBe("port_occupied")
    // multi ports accept more
    const m2 = rb([
      node("a", { out: [{ id: "o", dtype: "file:fastq" }] }),
      node("b", { out: [{ id: "o", dtype: "file:fastq" }] }),
      node("c", { in: [{ id: "i", dtype: "file:fastq", multi: true }] }),
    ])
    const r3 = applyOps(m2, [
      { op: "add_edge", from: "a.o", to: "c.i" },
      { op: "add_edge", from: "b.o", to: "c.i" },
    ])
    expect(r3.results.every((x) => x.ok)).toBe(true)
    expect(r3.model.edges).toHaveLength(2)
  })

  it("self-loops and cycles rejected", () => {
    const n1 = node("n1", { in: [{ id: "i", dtype: "any" }], out: [{ id: "o", dtype: "any" }] })
    expect(checkEdge(rb([n1]), "n1.o", "n1.i")?.code).toBe("self_loop")
    const n2 = node("n2", { in: [{ id: "i", dtype: "any" }], out: [{ id: "o", dtype: "any" }] })
    const m = rb([n1, n2], [{ id: "e1", from: "n1.o", to: "n2.i" }])
    expect(checkEdge(m, "n2.o", "n1.i")?.code).toBe("cycle")
    expect(wouldCycle(m.edges, "n2", "n1")).toBe(true)
  })

  it("missing endpoints return node/socket_not_found", () => {
    const m = rb([node("a", { out: [{ id: "o", dtype: "any" }] }), node("b")])
    expect(checkEdge(m, "a.o", "zzz.i")?.code).toBe("node_not_found")
    expect(checkEdge(m, "a.o", "b.i")?.code).toBe("socket_not_found")
    expect(checkEdge(m, "a.missing", "b.i")?.code).toBe("socket_not_found")
    expect(checkEdge(m, "a", "b.i")?.code).toBe("invalid_ref")
  })

  it("set_param round-trips through inverse (del vs restore)", () => {
    const m = rb([node("a", { params: { v: 1 } })])
    const set = applyOps(m, [{ op: "set_param", id: "a", key: "v", value: 2 }])
    expect(set.model.nodes[0].params.v).toBe(2)
    expect(applyOps(set.model, set.inverse).model.nodes[0].params.v).toBe(1)
    const add = applyOps(m, [{ op: "set_param", id: "a", key: "w", value: "x" }])
    expect(applyOps(add.model, add.inverse).model.nodes[0].params).toEqual({ v: 1 })
  })

  it("batch errors don't abort the batch — later ops still apply", () => {
    const m = rb([node("a")])
    const r = applyOps(m, [
      { op: "move_node", id: "zzz", x: 1, y: 1 },
      { op: "move_node", id: "a", x: 5, y: 5 },
    ])
    expect(r.results[0].ok).toBe(false)
    expect(r.results[1].ok).toBe(true)
    expect(r.model.nodes[0].ui).toMatchObject({ x: 5, y: 5 })
  })
})

describe("validateGraph", () => {
  it("flags required inputs left unconnected", () => {
    const issues = validateGraph(rb([coolerIn()]))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "required_unconnected", node: "dst", socket: "file" })
    )
  })

  it("flags dangling edge endpoints and cycles", () => {
    const issues = validateGraph(rb([node("a")], [{ id: "e", from: "a.o", to: "b.i" }]))
    expect(issues.some((i) => i.code === "node_not_found" || i.code === "socket_not_found")).toBe(true)
    const cyc = rb(
      [
        node("a", { in: [{ id: "i", dtype: "any" }], out: [{ id: "o", dtype: "any" }] }),
        node("b", { in: [{ id: "i", dtype: "any" }], out: [{ id: "o", dtype: "any" }] }),
      ],
      [
        { id: "e1", from: "a.o", to: "b.i" },
        { id: "e2", from: "b.o", to: "a.i" },
      ]
    )
    expect(validateGraph(cyc).some((i) => i.code === "cycle")).toBe(true)
  })

  it("clean graph → no issues", () => {
    const m = rb([
      node("a", { out: [{ id: "o", dtype: "string" }] }),
      node("b", { in: [{ id: "i", dtype: "string", required: true }] }),
    ], [{ id: "e1", from: "a.o", to: "b.i" }])
    expect(validateGraph(m)).toEqual([])
  })
})

describe("registry", () => {
  it("every dtype node exists and instantiates with its typed port", () => {
    for (const dt of ["string", "int", "float", "bool", "list", "dict", "structure", "track"]) {
      const def = nodeDef(`sys:data:${dt}`)
      expect(def, `sys:data:${dt}`).toBeDefined()
      const spec = instantiate(def!, { x: 1, y: 2 })
      expect(spec.out[0].dtype).toBe(dt)
      // ui merges def.defaultSize (e.g. structure's wider card)
      expect(spec.ui).toMatchObject({ x: 1, y: 2 })
    }
  })

  it("instances never share param/port objects with the def", () => {
    const def = SYSTEM_NODES[0]
    const a = instantiate(def, { x: 0, y: 0 })
    const b = instantiate(def, { x: 0, y: 0 })
    a.params.value = "mutated"
    a.out[0].dtype = "mutated"
    expect(b.params.value).toEqual(def.params.value)
    expect(def.out[0].dtype).not.toBe("mutated")
  })
})

/* Stress: ops stay cheap and correct at pipeline scale — Hi-C runbooks
 * reach hundreds of nodes; an agent may batch hundreds of ops. */
describe("stress", () => {
  it("2000 sequential ops stay correct and fast", () => {
    let m = rb([])
    const t0 = performance.now()
    const N = 500
    // 500 int nodes + 500 table consumers chained pairwise
    for (let i = 0; i < N; i++) {
      const r = applyOps(m, [
        { op: "add_node", node: { kind: "tool", ref: "sys:data:int", id: `s${i}`, ui: { x: (i % 10) * 200, y: Math.floor(i / 10) * 120 }, out: [{ id: "value", dtype: "int" }] } },
        { op: "add_node", node: { kind: "script", ref: "sys:script:python", id: `t${i}`, ui: { x: (i % 10) * 200 + 80, y: Math.floor(i / 10) * 120 }, in: [{ id: "v", dtype: "int" }], out: [{ id: "r", dtype: "any" }] } },
        { op: "add_edge", from: `s${i}.value`, to: `t${i}.v` },
        { op: "set_param", id: `s${i}`, key: "value", value: i },
      ])
      expect(r.results.every((x) => x.ok)).toBe(true)
      m = r.model
    }
    expect(m.nodes).toHaveLength(N * 2)
    expect(m.edges).toHaveLength(N)
    expect(validateGraph(m)).toEqual([])
    const ms = performance.now() - t0
    expect(ms).toBeLessThan(30_000) // generous bound — correctness is the assertion
  })

  it("deep undo chain: 200 move ops revert exactly", () => {
    let m = rb([node("a")])
    const undos: GraphOp[][] = []
    for (let i = 0; i < 200; i++) {
      const r = applyOps(m, [{ op: "move_node", id: "a", x: i, y: i }])
      undos.push(r.inverse)
      m = r.model
    }
    for (const inv of undos.reverse()) m = applyOps(m, inv).model
    expect(m.nodes[0].ui).toMatchObject({ x: 0, y: 0 })
  })
})

/* Reproducibility: the schema is open — hub nodes carry fields this
 * version doesn't know (env, resources, port defaults/options/groups,
 * future top-level sections). Parse→serialize must be lossless, or a
 * save silently destroys pack-authored metadata. */
describe("schema passthrough", () => {
  it("unknown fields survive parse→serialize at every level", () => {
    const doc = JSON.stringify({
      format: "sorcery-runbook",
      format_version: 2,
      id: "rb_x",
      name: "Hub",
      meta: { created: "c", modified: "m", author: "a", tags: [], pack: "hic-qc@1.2" },
      ports: "typed",
      nodes: [
        {
          id: "n1",
          kind: "tool",
          ref: "hub:hic-qc@1.2",
          label: "QC",
          params: {},
          in: [
            {
              id: "reads",
              dtype: "file:fastq",
              required: true,
              name: "Input reads",
              description: "fastq files",
              default: 4,
              options: [1, 2, 4],
              group: "io",
              repeatable: true,
              hub_meta: { widget: "picker" },
            },
          ],
          out: [],
          ui: { x: 1, y: 2, w: 220, collapsed_groups: ["adv"], snap: true },
          env: { conda: "hic@1.2" },
          resources: { mem_gb: 16, cores: 8, gpu: false },
          retry: 2,
          when: "inputs.reads",
          on_fail: "continue",
          zone: "z1",
          signature: "sha256:abc",
        },
      ],
      edges: [{ id: "e1", from: "n1.o", to: "n1.i", lane: "data" }],
      view: { pan: { x: 5, y: 6 }, zoom: 1.4, minimap: false },
      schema_hints: { execution_mode: "dag", strict_ports: false },
      zones: [{ id: "z1", for_each: "samples" }],
      env: { default: "base" },
      future_section: { anything: [1, 2, { three: 3 }] },
    })
    const out = serializeRunbook(parseRunbook(doc))
    const parsed = JSON.parse(out)
    // every exotic key survived — byte-level losslessness for values
    expect(parsed.meta.pack).toBe("hic-qc@1.2")
    expect(parsed.nodes[0].in[0]).toMatchObject({
      name: "Input reads",
      description: "fastq files",
      default: 4,
      options: [1, 2, 4],
      group: "io",
      repeatable: true,
      hub_meta: { widget: "picker" },
    })
    expect(parsed.nodes[0].ui).toMatchObject({ collapsed_groups: ["adv"], snap: true })
    expect(parsed.nodes[0]).toMatchObject({
      env: { conda: "hic@1.2" },
      resources: { mem_gb: 16, cores: 8, gpu: false },
      retry: 2,
      when: "inputs.reads",
      on_fail: "continue",
      zone: "z1",
      signature: "sha256:abc",
    })
    expect(parsed.edges[0].lane).toBe("data")
    expect(parsed.view.minimap).toBe(false)
    expect(parsed.zones).toEqual([{ id: "z1", for_each: "samples" }])
    expect(parsed.env).toEqual({ default: "base" })
    expect(parsed.future_section).toEqual({ anything: [1, 2, { three: 3 }] })
  })

  it("legacy port 'type' key normalizes to dtype", () => {
    const r = parseRunbook(
      '{"format":"sorcery-runbook","nodes":[{"id":"n","ref":"x","in":[{"id":"i","type":"int"}]}]}'
    )
    expect(r.nodes[0].in[0].dtype).toBe("int")
    expect("type" in r.nodes[0].in[0]).toBe(false)
    // and it stays normalized on write
    expect(serializeRunbook(r)).not.toContain('"type"')
  })
})

/* Scalability: clone-on-write — an op must not copy the whole graph, and
 * untouched subtrees keep identity so memoized render layers skip them. */
describe("structural sharing", () => {
  it("an op on one node leaves every other node's identity intact", () => {
    const m = rb([node("a"), node("b"), node("c")])
    const r = applyOps(m, [{ op: "set_param", id: "b", key: "k", value: 1 }])
    expect(r.model.nodes[0]).toBe(m.nodes[0])
    expect(r.model.nodes[2]).toBe(m.nodes[2])
    expect(r.model.nodes[1]).not.toBe(m.nodes[1]) // only b cloned
    expect(r.model).not.toBe(m)
  })

  it("edge ops share the node array; node ops share the edge array", () => {
    const m = rb(
      [
        node("s", { out: [{ id: "o", dtype: "int" }] }),
        node("t", { in: [{ id: "i", dtype: "int" }] }),
      ],
      []
    )
    const withEdge = applyOps(m, [{ op: "add_edge", from: "s.o", to: "t.i" }]).model
    expect(withEdge.nodes).toBe(m.nodes) // untouched container — shared
    expect(withEdge.edges).not.toBe(m.edges)
    const moved = applyOps(withEdge, [{ op: "move_node", id: "s", x: 9, y: 9 }]).model
    expect(moved.edges).toBe(withEdge.edges) // edge array untouched — shared
    expect(moved.edges[0]).toBe(withEdge.edges[0])
  })

  it("an all-rejected batch returns the same model object (no-op signal)", () => {
    const m = rb([node("a")])
    const r = applyOps(m, [
      { op: "set_param", id: "missing", key: "k", value: 1 },
      { op: "remove_node", id: "missing" },
    ])
    expect(r.model).toBe(m) // zero-cost reject — store skips the write
  })

  it("params/ui clones are isolated — mutating the draft can't alias the source", () => {
    const n = node("a", { params: { deep: { x: 1 } } })
    const m = rb([n])
    const r = applyOps(m, [{ op: "set_param", id: "a", key: "deep", value: { x: 2 } }])
    expect(r.model.nodes[0].params.deep).not.toBe(n.params.deep)
    expect(m.nodes[0].params.deep).toEqual({ x: 1 }) // source untouched
  })
})

describe("inverse ordering & new ops", () => {
  it("batched same-key edits undo to the ORIGINAL value, not the middle", () => {
    const m = rb([node("a", { params: { k: 0 } })])
    const r = applyOps(m, [
      { op: "set_param", id: "a", key: "k", value: 1 },
      { op: "set_param", id: "a", key: "k", value: 2 },
    ])
    const undone = applyOps(r.model, r.inverse).model
    expect(undone.nodes[0].params.k).toBe(0)
  })

  it("update_params merges and restores per-key", () => {
    const m = rb([node("a", { params: { keep: 1, swap: "old" } })])
    const r = applyOps(m, [
      { op: "update_params", id: "a", params: { swap: "new", add: 3 } },
    ])
    expect(r.model.nodes[0].params).toEqual({ keep: 1, swap: "new", add: 3 })
    const undone = applyOps(r.model, r.inverse).model
    expect(undone.nodes[0].params).toEqual({ keep: 1, swap: "old" })
  })

  it("resize_node writes ui.w/ui.h and the inverse restores both", () => {
    const m = rb([node("a")])
    const r = applyOps(m, [{ op: "resize_node", id: "a", w: 240, h: 140 }])
    expect(r.model.nodes[0].ui).toMatchObject({ w: 240, h: 140 })
    // partial resize — only the given axis changes
    const wOnly = applyOps(r.model, [{ op: "resize_node", id: "a", w: 300 }])
    expect(wOnly.model.nodes[0].ui).toMatchObject({ w: 300, h: 140 })
    const undone = applyOps(wOnly.model, wOnly.inverse).model
    expect(undone.nodes[0].ui.w).toBe(240)
    const undone2 = applyOps(undone, r.inverse).model
    expect(undone2.nodes[0].ui.w).toBeUndefined()
    expect(undone2.nodes[0].ui.h).toBeUndefined()
  })

  it("edge ops report endpoint nodes as touched", () => {
    const m = rb([
      node("s", { out: [{ id: "o", dtype: "int" }] }),
      node("t", { in: [{ id: "i", dtype: "int" }] }),
    ])
    const r = applyOps(m, [{ op: "add_edge", from: "s.o", to: "t.i" }])
    expect(r.touched.sort()).toEqual(["s", "t"])
    const rm = applyOps(r.model, [{ op: "remove_edge", id: r.model.edges[0].id }])
    expect(rm.touched.sort()).toEqual(["s", "t"])
  })
})

describe("strict_ports opt-in + rewire preview", () => {
  const ports = () =>
    rb([
      node("s", { out: [{ id: "o", dtype: "file:fastq" }] }),
      node("t", { in: [{ id: "i", dtype: "file:cooler" }, { id: "j", dtype: "int" }] }),
      node("u", { in: [{ id: "i", dtype: "int" }] }),
    ])

  it("schema_hints.strict_ports restores dtype refusals", () => {
    const m = { ...ports(), schema_hints: { strict_ports: true } }
    expect(checkEdge(m, "s.o", "t.j")?.code).toBe("type_mismatch")
    // permissive default unchanged
    expect(checkEdge(ports(), "s.o", "t.j")).toBeNull()
  })

  it("ignoreEdgeId frees the port the rewiring edge still occupies", () => {
    const m = ports()
    const wired = applyOps(m, [{ op: "add_edge", from: "s.o", to: "u.i" }]).model
    const eid = wired.edges[0].id
    // rewiring e1's source to t — without ignore, u.i looks occupied
    expect(checkEdge(wired, "s.o", "u.i")).not.toBeNull() // dup anyway
    // a second source into u.i blocked; ignoring e1 it's free
    const s2 = applyOps(wired, [
      { op: "add_node", node: { kind: "tool", ref: "x", id: "s2", ui: { x: 0, y: 0 }, out: [{ id: "o", dtype: "int" }] } },
    ]).model
    expect(checkEdge(s2, "s2.o", "u.i")?.code).toBe("port_occupied")
    expect(checkEdge(s2, "s2.o", "u.i", { ignoreEdgeId: eid })).toBeNull()
  })
})

describe("rewire_edge", () => {
  const base = () =>
    rb(
      [
        node("s", { out: [{ id: "o", dtype: "any" }] }),
        node("s2", { out: [{ id: "o", dtype: "any" }] }),
        node("t", { in: [{ id: "i", dtype: "any" }] }),
        node("t2", { in: [{ id: "i", dtype: "any" }] }),
      ],
      [
        // passthrough extra on the edge — rewire must not drop it
        { id: "e1", from: "s.o", to: "t.i", lane: "main" } as Runbook["edges"][number],
      ]
    )

  it("moves an endpoint keeping id + passthrough fields, one undoable op", () => {
    const r = applyOps(base(), [{ op: "rewire_edge", id: "e1", to: "t2.i" }])
    expect(r.results[0].ok).toBe(true)
    const e = r.model.edges[0]
    expect(e.id).toBe("e1")
    expect(e.to).toBe("t2.i")
    expect(e.from).toBe("s.o")
    expect((e as Record<string, unknown>).lane).toBe("main")
    // touched reports the new endpoints
    expect(r.touched.sort()).toEqual(["s", "t2"])
    // one inverse op restores the whole edge — no remove+add pair
    expect(r.inverse).toHaveLength(1)
    const back = applyOps(r.model, r.inverse)
    expect(back.model.edges[0].to).toBe("t.i")
    expect((back.model.edges[0] as Record<string, unknown>).lane).toBe("main")
  })

  it("source-side rewire ignores the edge's own occupancy", () => {
    // target t.i is occupied by e1; rewire must validate as if e1 were
    // already moved — the old port must not block it
    const r = applyOps(base(), [
      { op: "rewire_edge", id: "e1", from: "s2.o" },
    ])
    expect(r.results[0].ok).toBe(true)
    expect(r.model.edges[0].from).toBe("s2.o")
  })

  it("rejects a rewire onto an occupied port / missing edge", () => {
    const m = base()
    const wired = applyOps(m, [{ op: "add_edge", id: "e2", from: "s2.o", to: "t2.i" }]).model
    // t.i single-input already taken by e1 → rewire e2 onto it fails
    const r = applyOps(wired, [{ op: "rewire_edge", id: "e2", to: "t.i" }])
    expect(r.results[0].error?.code).toBe("port_occupied")
    expect(r.model.edges.find((e) => e.id === "e2")?.to).toBe("t2.i")
    const gone = applyOps(wired, [{ op: "rewire_edge", id: "nope", to: "t.i" }])
    expect(gone.results[0].error?.code).toBe("not_found")
    // but optional swallows it (xyflow races)
    const opt = applyOps(wired, [{ op: "rewire_edge", id: "nope", to: "t.i", optional: true }])
    expect(opt.results[0].ok).toBe(true)
  })
})

describe("topoOrder — execution-order badges", () => {
  const mk = (ids: string[], edges: [string, string][] = []) =>
    rb(
      ids.map((id) => node(id)),
      edges.map(([from, to], i) => ({
        id: `e${i}`,
        from: `${from}.o`,
        to: `${to}.i`,
      }))
    )

  it("numbers a linear chain 1..n in dependency order", () => {
    const m = mk(["a", "b", "c"], [["a", "b"], ["b", "c"]])
    const o = topoOrder(m)!
    expect([o.get("a"), o.get("b"), o.get("c")]).toEqual([1, 2, 3])
  })

  it("the cow graph: String=1, its two consumers 2,3 (document order)", () => {
    const m = mk(["s", "p1", "p2"], [["s", "p1"], ["s", "p2"]])
    const o = topoOrder(m)!
    expect(o.get("s")).toBe(1)
    expect(o.get("p1")).toBe(2)
    expect(o.get("p2")).toBe(3)
  })

  it("diamond: join node is last, independent nodes fill gaps in doc order", () => {
    // a → b,c → d; e independent and last in doc order
    const m = mk(["a", "b", "c", "d", "e"], [["a", "b"], ["a", "c"], ["b", "d"], ["c", "d"]])
    const o = topoOrder(m)!
    expect(o.get("a")).toBe(1)
    expect(o.get("e")).toBe(2) // level 0, doc order among ready
    expect(o.get("d")).toBe(5)
    expect([o.get("b"), o.get("c")].sort()).toEqual([3, 4])
  })

  it("two edges between the same pair count once", () => {
    const m = mk(["a", "b"], [["a", "b"], ["a", "b"]])
    const o = topoOrder(m)!
    expect([o.get("a"), o.get("b")]).toEqual([1, 2])
  })

  it("cycle → null (nothing runs, no badges)", () => {
    const m = mk(["a", "b"], [["a", "b"], ["b", "a"]])
    expect(topoOrder(m)).toBeNull()
  })

  it("dangling edge refs are ignored", () => {
    const m = mk(["a"], [])
    m.edges.push({ id: "e9", from: "ghost.o", to: "a.i" })
    expect(topoOrder(m)!.get("a")).toBe(1)
  })
})

describe("persisted node view state (ui.collapsed / ui.output_open)", () => {
  const withUi = (ui: Record<string, unknown>) =>
    serializeRunbook({
      ...emptyRunbook("v"),
      nodes: [node("a", { ui: { x: 0, y: 0, ...ui } as never })],
    })

  it("round-trips both keys and is byte-stable across repeated passes", () => {
    const text = withUi({ collapsed: true, output_open: false })
    const once = serializeRunbook(parseRunbook(text))
    const twice = serializeRunbook(parseRunbook(once))
    expect(once).toBe(text)
    expect(twice).toBe(text)
    const ui = parseRunbook(text).nodes[0].ui
    expect(ui.collapsed).toBe(true)
    expect(ui.output_open).toBe(false)
  })

  it("an old file without the keys parses expanded and re-serializes without them", () => {
    const text = withUi({})
    const n = parseRunbook(text).nodes[0]
    expect(n.ui.collapsed).toBeUndefined()
    expect(n.ui.output_open).toBeUndefined()
    const out = JSON.parse(serializeRunbook(parseRunbook(text))).nodes[0].ui
    expect("collapsed" in out).toBe(false)
    expect("output_open" in out).toBe(false)
  })

  it("garbage values are dropped, not trusted", () => {
    const n = parseRunbook(withUi({ collapsed: "yes", output_open: 1 })).nodes[0]
    expect(n.ui.collapsed).toBeUndefined()
    expect(n.ui.output_open).toBeUndefined()
  })

  it("collapsed:false is the default and is not persisted", () => {
    const n = parseRunbook(withUi({ collapsed: false })).nodes[0]
    expect(n.ui.collapsed).toBeUndefined()
  })

  it("unknown ui keys still survive next to the new ones", () => {
    const out = JSON.parse(
      serializeRunbook(parseRunbook(withUi({ collapsed: true, snap: true })))
    ).nodes[0].ui
    expect(out).toMatchObject({ collapsed: true, snap: true })
  })
})
